import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateState } from "../schema.mjs";
import { setPlan, summarize, updateStep } from "../store.mjs";
import {
    loadTeamConfig, makeTeamSummary, normalizeTeamConfig, publishTeamSummary, readTeamSummaries, teamPublisher,
} from "../team-dashboard.mjs";

const at = "2026-12-24T12:00:00.000Z";
const link = "https://github.com/example/project/pull/12";
const gist = normalizeTeamConfig({ type: "gist", publishGist: "abcde", readGists: ["abcde", "ABCDE", "f9876"] });
const repo = normalizeTeamConfig({ type: "repository", repository: "Example/Project", branch: "team/status" });
const labels = { mission: "Release status", activeStep: "Verification" };
const state = {
    mission: "private mission",
    blocker: { reason: "private blocker" },
    activity: [{ kind: "prompt", text: "private prompt" }],
    steps: [
        { status: "done", evidence: "private evidence", artifacts: { links: [{ value: link }] } },
        { status: "skipped" },
        { status: "active", idleTurns: 3, title: "private title", artifacts: {
            commands: [{ value: "private command" }],
            links: [{ value: link }, { value: `${link}?secret=abc` }, { value: "https://github.com/example/project/issues/7" }],
        } },
    ],
};

test("summary includes only explicit labels and safe mission metadata", () => {
    assert.deepEqual(makeTeamSummary(state, { ...labels, includePrLinks: true }, at), {
        version: 1,
        mission: labels.mission,
        progress: { done: 1, total: 2 },
        activeStep: { number: 3, title: labels.activeStep },
        blocked: true,
        stalled: true,
        prLinks: [link],
        publishedAt: at,
    });
    assert.deepEqual(makeTeamSummary(state, labels, at).prLinks, []);
    assert.equal(makeTeamSummary({ ...state, blocker: null, steps: [{ status: "blocked" }] }, labels, at).blocked, true);
    assert.throws(() => makeTeamSummary({ ...state, draft: true }, labels), /Set a mission plan/);
    assert.throws(() => makeTeamSummary(state, { mission: labels.mission }), /active-step label/);
});

test("validated sub-steps share counts and flags without sharing their titles or evidence", async () => {
    let flow = setPlan(null, { mission: "private mission", steps: [
        { title: "private parent", subSteps: ["private completed", "private blocked", "private skipped"] },
        "private second step",
    ] }, at);
    for (const patch of [
        { status: "active" },
        { subStep: 1, status: "done", evidence: "private command output" },
        { subStep: 2, status: "blocked", note: "private blocker" },
        { subStep: 3, status: "skipped" },
    ]) flow = updateStep(flow, { step: 1, ...patch }, at);
    const { state: stored } = validateState(JSON.parse(JSON.stringify(flow)), at);
    const summary = makeTeamSummary(stored, labels, at);
    const local = summarize(stored);
    assert.deepEqual(summary.progress, local.progress);
    assert.deepEqual(summary.progress, { done: 0, total: 2 });
    assert.deepEqual(summary.activeStep.subStepProgress, local.steps[0].subStepProgress);
    assert.deepEqual(summary.activeStep.subStepProgress, { done: 1, total: 2 });
    assert.equal(summary.blocked, true);
    assert.doesNotMatch(JSON.stringify(summary), /private/);
    const { summaries } = await readTeamSummaries({ ...gist, readGists: ["abcde"] }, async () => ({
        public: false, owner: { login: "teammate" },
        files: { "session-factory-summary.json": { content: JSON.stringify(summary) } },
    }));
    assert.deepEqual(summaries[0].activeStep, summary.activeStep);
});

test("publishing needs a fresh one-time confirmation for the exact preview and destination", async () => {
    const calls = [];
    let now = Date.parse(at);
    const publisher = teamPublisher(async (...args) => { calls.push(args); }, () => now);
    assert.throws(() => publisher.preview(null, "workspace", state, labels), /No Team publishing destination/);
    await assert.rejects(publisher.confirm(gist, "workspace", "missing"), /preview expired/);
    const preview = publisher.preview(gist, "workspace", state, labels);
    assert.deepEqual(calls, []);
    await assert.rejects(publisher.confirm(repo, "workspace", preview.id), /destination changed/);
    await assert.rejects(publisher.confirm(gist, "another workspace", preview.id), /preview expired/);
    preview.summary.mission = "mutated caller copy";
    await publisher.confirm(gist, "workspace", preview.id);
    await assert.rejects(publisher.confirm(gist, "workspace", preview.id), /preview expired/);
    assert.deepEqual(calls, [[gist, makeTeamSummary(state, labels, at)]]);
    const expired = publisher.preview(gist, "workspace", state, labels);
    now += 5 * 60_000;
    await assert.rejects(publisher.confirm(gist, "workspace", expired.id), /preview expired/);
    assert.equal(calls.length, 1);
});

test("Team config is absent by default and accepts IDs or a GitHub repo/branch, not arbitrary URLs", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "sf-team-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "team-dashboard.json");
    assert.equal(await loadTeamConfig(file), null);
    assert.deepEqual(await readTeamSummaries(null, () => assert.fail("Unexpected network call")), { summaries: [], warnings: [] });
    await writeFile(file, JSON.stringify({ type: "gist", readGists: ["abcde"] }));
    assert.deepEqual(await loadTeamConfig(file), { type: "gist", publishGist: null, readGists: ["abcde"] });
    await writeFile(file, "not json");
    await assert.rejects(loadTeamConfig(file), /not valid JSON/);
    assert.throws(() => normalizeTeamConfig({ type: "gist", readGists: ["https://example.com"] }), /Gist IDs/);
    assert.throws(() => normalizeTeamConfig({ ...repo, branch: "team/../other" }), /valid branch/);
});

test("Gist transport checks visibility, replaces only the summary file, and tolerates broken peers", async () => {
    const calls = [];
    const summary = makeTeamSummary(state, labels, at);
    await assert.rejects(publishTeamSummary(gist, summary, async (_endpoint, options) => {
        assert.equal(options, undefined);
        return { public: true };
    }), /only supports secret Gists/);
    await publishTeamSummary(gist, summary, async (...args) => {
        calls.push(args);
        return { public: false };
    });
    const filename = "session-factory-summary.json";
    assert.deepEqual(calls, [
        ["gists/abcde"],
        ["gists/abcde", { method: "PATCH", body: { files: { [filename]: { content: JSON.stringify(summary, null, 2) + "\n" } } } }],
    ]);
    const team = await readTeamSummaries(gist, async (endpoint) => endpoint.endsWith("f9876")
        ? { public: false, files: {} }
        : { public: false, owner: { login: "teammate" }, files: { [filename]: {
            content: JSON.stringify({ ...summary, prLinks: [link, "javascript:alert(1)"], commands: ["private"] }),
        } } });
    const { version, ...shared } = summary;
    assert.deepEqual(team.summaries, [{ ...shared, publisher: "teammate", prLinks: [link] }]);
    assert.match(team.warnings[0], /f9876: Gist has no readable Team summary/);
});

test("repository transport addresses one file per authenticated login on the selected branch", async () => {
    const directory = "repos/example/project/contents/.github/session-factory/team";
    const endpoint = `${directory}/teammate.json`;
    const ref = "?ref=team%2Fstatus";
    const sha = "a".repeat(40);
    const summary = makeTeamSummary(state, labels, at);
    const content = Buffer.from(JSON.stringify(summary)).toString("base64");
    const calls = [];
    await publishTeamSummary(repo, summary, async (...args) => {
        calls.push(args);
        if (args[0] === "user") return { login: "Teammate" };
        if (!args[1]) return { sha, type: "file" };
    });
    assert.deepEqual(calls.map(([path]) => path), ["user", endpoint + ref, endpoint]);
    const { method, body } = calls[2][1];
    assert.equal(method, "PUT");
    assert.equal(body.branch, "team/status");
    assert.equal(body.sha, sha);
    assert.deepEqual(JSON.parse(Buffer.from(body.content, "base64")), summary);
    const missing = Object.assign(new Error("not found"), { status: 404 });
    let created = false;
    await publishTeamSummary(repo, summary, async (path, options) => {
        if (path === "user") return { login: "Teammate" };
        if (path === endpoint + ref) throw missing;
        assert.equal(path, endpoint);
        assert.equal(options.method, "PUT");
        assert.equal(Object.hasOwn(options.body, "sha"), false);
        created = true;
    });
    assert.equal(created, true);
    const team = await readTeamSummaries(repo, async (path) => {
        if (path === directory + ref) return [{ name: "teammate.json", type: "file" }, { name: "../not-a-source.json", type: "file" }];
        assert.equal(path, endpoint + ref);
        return { type: "file", encoding: "base64", content };
    });
    assert.equal(team.summaries[0].publisher, "teammate");
    assert.deepEqual(team.warnings, []);
});
