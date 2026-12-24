import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SchemaError, isNewerFile, migrateState, readSchemaVersion, validateState, validateVerifyApprovals, verifyApprovalKey } from "../schema.mjs";
import { approveVerifyCommand, isVerifyApproved } from "../verify.mjs";
import {
    ReadOnlyStateError,
    SCHEMA_VERSION,
    STATE_VERSION,
    completeConfiguredStage,
    editConfiguredRun,
    isReadOnlyState,
    loadState,
    loadStateDetailed,
    prepareConfiguredStage,
    recordPrompt,
    replayConfiguredRun,
    saveState,
    setPlan,
    startConfiguredRun,
    stopConfiguredRun,
    summarize,
    summarizeConfiguredRunHistory,
    updateStep,
} from "../store.mjs";

const NOW = "2026-03-01T00:00:00.000Z";

// A v1 file as written before pastMissions, run history arrays and archived
// progress existed, including a configured-run stage without userInput.
const legacyV1 = () => ({
    version: 1,
    mission: "Ship feature",
    steps: [
        { title: "Design", status: "done", evidence: "Approved", updatedAt: NOW },
        { title: "Build", status: "active", updatedAt: NOW },
    ],
    blocker: null,
    turn: { state: "idle", lastOutcome: "completed", planChangedThisTurn: false },
    activity: [{ at: NOW, kind: "plan", text: "Plan set: 2 steps" }],
    pastMissions: [{ mission: "Older", steps: [{ number: 1, title: "A", status: "done" }] }],
    run: { id: "run-1", status: "running", stages: [{ id: "feature-plan", title: "Feature plan", status: "active" }] },
    createdAt: NOW,
    updatedAt: NOW,
});

async function withDir(fn) {
    const dir = await mkdtemp(join(tmpdir(), "sf-schema-"));
    try {
        await fn(dir, join(dir, "mission-flow.json"));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

const write = (file, value) => writeFile(file, typeof value === "string" ? value : JSON.stringify(value), "utf-8");
const read = async (file) => JSON.parse(await readFile(file, "utf-8"));

// The load check used by Session Factory releases up to v0.8.0.
const v080Accepts = (parsed) => parsed?.version === 1;

test("readSchemaVersion prefers schemaVersion, falls back to version, and rejects unusable ones", () => {
    assert.equal(readSchemaVersion({ steps: [] }), 0);
    assert.equal(readSchemaVersion({ version: "1" }), 1);
    assert.equal(readSchemaVersion({ version: 1, schemaVersion: 2 }), 2);
    assert.equal(readSchemaVersion({ version: 1, schemaVersion: "x" }), null);
    assert.equal(readSchemaVersion({ version: "abc" }), null);
    assert.equal(readSchemaVersion({ version: -1 }), null);
    assert.equal(readSchemaVersion([]), null);
    assert.equal(isNewerFile({ version: 1, schemaVersion: SCHEMA_VERSION }), false);
    assert.equal(isNewerFile({ version: 1, schemaVersion: SCHEMA_VERSION + 1 }), true);
    assert.equal(isNewerFile({ version: STATE_VERSION + 1, schemaVersion: SCHEMA_VERSION }), true);
});

test("migrations run in order and a gap in the chain is an error", () => {
    const calls = [];
    const chain = [
        { from: 0, to: 1, up: (s) => (calls.push("0->1"), { ...s, a: true }) },
        { from: 1, to: 2, up: (s) => (calls.push("1->2"), { ...s, b: s.a }) },
    ];
    const { state, from, applied } = migrateState({ steps: [] }, { migrations: chain, target: 2 });
    assert.equal(from, 0);
    assert.deepEqual(applied, ["0->1", "1->2"]);
    assert.deepEqual(calls, ["0->1", "1->2"]);
    assert.equal(state.schemaVersion, 2);
    assert.equal(state.version, STATE_VERSION);
    assert.equal(state.b, true);
    assert.throws(() => migrateState({ version: 0 }, { migrations: [chain[1]], target: 2 }), SchemaError);
});

test("legacy v1 and unversioned files upgrade to the current version without repairs", () => {
    const { state, applied } = migrateState(legacyV1());
    assert.deepEqual(applied, ["1->2"]);
    assert.equal(state.version, 1);
    assert.equal(state.schemaVersion, SCHEMA_VERSION);
    assert.deepEqual(state.pastMissions[0].progress, { done: 1, total: 1 });
    assert.deepEqual(state.run.retryHistory, []);
    assert.deepEqual(state.run.history, []);
    assert.deepEqual(state.run.stages[0].attemptHistory, []);
    assert.deepEqual(validateState(state, NOW).repairs, []);

    const unversioned = legacyV1();
    delete unversioned.version;
    delete unversioned.turn;
    const upgraded = migrateState(unversioned);
    assert.deepEqual(upgraded.applied, ["0->1", "1->2"]);
    assert.deepEqual(upgraded.state.turn, { state: "idle", lastOutcome: null, planChangedThisTurn: false });
    assert.deepEqual(validateState(upgraded.state, NOW).repairs, []);
});

test("configured run history, revisions, evidence and replay provenance round-trip through schema validation", async () => {
    const stage = { id: "build", title: "Build", instructions: "Build the feature", completionCriterion: "Build passes" };
    const configuration = { id: "config", name: "Feature", revision: 3, stages: [stage] };
    let state = startConfiguredRun(null, configuration, { runId: "original", attemptId: "one" }, NOW);
    state = editConfiguredRun(state, [{ ...stage, instructions: "Live edit" }], NOW);
    state = completeConfiguredStage(state, { stageId: stage.id, attemptId: "one", evidence: "Passed" }, NOW);
    state = replayConfiguredRun(state, "original", { runId: "replay", attemptId: "two" }, NOW);
    state = stopConfiguredRun(state, NOW);

    await withDir(async (_dir, file) => {
        await saveState(file, state);
        const loaded = await loadStateDetailed(file);
        assert.equal(loaded.status, "ok");
        const [replay, original] = loaded.state.runHistory;
        assert.deepEqual(loaded.state.runHistory, JSON.parse(JSON.stringify(state.runHistory)));
        assert.equal(replay.replayedFromRunId, "original");
        assert.equal(original.revision, 2);
        assert.equal(original.stages[0].attemptHistory[0].evidence, "Passed");
        assert.equal(original.stages[0].attemptHistory[0].revision, 1);
        const again = replayConfiguredRun(loaded.state, "original", { runId: "again", attemptId: "three" }, NOW);
        assert.equal(again.run.stages[0].instructions, stage.instructions);
    });
});

test("conditional stages and skips survive disk validation, history summarization and replay", async () => {
    const when = { type: "env", name: "RUN_BUILD" };
    const stage = { id: "build", title: "Build", instructions: "Build", completionCriterion: "Passed", when };
    const reason = "Environment variable RUN_BUILD is not set.";
    const initial = startConfiguredRun(null, { id: "config", name: "Feature", stages: [stage] },
        { runId: "original", attemptId: "one" }, NOW);
    const skipped = prepareConfiguredStage(initial, "one", NOW, reason);
    assert.equal(skipped.runHistory.length, 1);

    await withDir(async (_dir, file) => {
        await saveState(file, skipped);
        const loaded = await loadStateDetailed(file);
        assert.equal(loaded.status, "ok");
        assert.deepEqual(validateState(loaded.state, NOW).repairs, []);
        const [original] = loaded.state.runHistory;
        assert.deepEqual(original.pinnedStages[0].when, when);
        assert.equal(original.stages[0].skipReason, reason);
        const [run] = summarizeConfiguredRunHistory(loaded.state);
        assert.deepEqual(run.stages[0], {
            id: stage.id, title: stage.title, status: "skipped", when, skipReason: reason, evidence: null,
            attempts: [{ outcome: "skipped", reason, revision: 1, completedAt: NOW }],
            durationMs: null, retries: 0, partialDuration: false,
        });

        const replay = replayConfiguredRun(loaded.state, "original", { runId: "replay", attemptId: "two" }, NOW);
        assert.deepEqual(replay.run.stages[0].when, when);
        assert.equal(replay.run.stages[0].dispatchState, "ready");
        assert.deepEqual(replay.run.stages[0].attemptHistory, []);
        assert.equal(prepareConfiguredStage(replay, "two", NOW, null).run.stages[0].dispatchState, "sending");
    });
});

test("verify commands, timeouts, sources and results round-trip through schema validation", async () => {
    const passed = (command) => ({ command, exitCode: 0, ok: true, timedOut: false, durationMs: 5, output: "ok", at: NOW });
    let state = setPlan(null, { mission: "Ship", steps: [
        { title: "Test", verify: "npm test", verifyTimeoutSeconds: 30, estimateMinutes: 5, subSteps: ["Unit"] }, "Release",
    ] }, NOW);
    state = updateStep(state, { step: 1, status: "done", evidence: "green", verification: passed("npm test") }, NOW);
    const source = join(tmpdir(), "repo", ".github", "session-factory.json");
    const stage = { id: "lint", title: "Lint", instructions: "Lint", completionCriterion: "Clean",
        verify: "npm run lint", verifyTimeoutSeconds: 60, verifySource: source };
    state = startConfiguredRun(state, { id: "config", name: "Feature", stages: [stage] }, { runId: "run", attemptId: "one" }, NOW);
    state = completeConfiguredStage(state, { stageId: "lint", attemptId: "one", evidence: "Lint clean",
        verification: { ...passed("npm run lint"), source } }, NOW);

    await withDir(async (_dir, file) => {
        await saveState(file, state);
        const loaded = await loadStateDetailed(file);
        assert.equal(loaded.status, "ok");
        assert.deepEqual(validateState(loaded.state, NOW).repairs, []);
        const [step] = loaded.state.steps;
        assert.equal(step.verify, "npm test");
        assert.equal(step.verifyTimeoutSeconds, 30);
        assert.equal(step.verification.ok, true);
        assert.equal(step.estimateMinutes, 5);
        const [run] = loaded.state.runHistory;
        assert.deepEqual(run.pinnedStages[0].verifySource, source);
        assert.equal(run.stages[0].attemptHistory[0].verification.source, source);
        const replay = replayConfiguredRun(loaded.state, "run", { runId: "again", attemptId: "two" }, NOW);
        assert.equal(replay.run.stages[0].dispatchSnapshot.verifySource, source, "a replayed repository command still needs approval");
    });
});

test("schema validation repairs malformed verify fields without letting a command skip approval", () => {
    let state = setPlan(null, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Compile"] }, "Test", "Lint"] }, NOW);
    const stage = { id: "lint", title: "Lint", instructions: "Lint", completionCriterion: "Clean", verify: "npm run lint", verifySource: "/repo/stages.json" };
    state = startConfiguredRun(state, { id: "config", name: "Feature", stages: [stage, { ...stage, id: "test", title: "Test" }] },
        { runId: "run", attemptId: "one" }, NOW);
    Object.assign(state.steps[0], { verify: "npm\ntest", verifyTimeoutSeconds: 30 });
    Object.assign(state.steps[0].subSteps[0], { verify: "npm test" });
    Object.assign(state.steps[1], { verify: "npm test", verifyTimeoutSeconds: 0, verifySource: "/x",
        verification: { command: "npm test", ok: true, exitCode: 1 } });
    Object.assign(state.steps[2], { verify: "npm run lint", verification: { command: "npm run lint", ok: false, exitCode: null, skipped: "no-working-directory", at: NOW } });
    state.run.stages[0].dispatchSnapshot.verifySource = 42;
    state.run.stages[0].attemptHistory.push({ outcome: "interrupted", evidence: "x", verification: { command: "" } });
    state.run.stages[1].verifyTimeoutSeconds = 9000;

    const { state: fixed, repairs } = validateState(state, NOW);
    const text = repairs.join(" ");
    assert.equal(fixed.steps[0].verify, undefined);
    assert.equal(fixed.steps[0].verifyTimeoutSeconds, undefined);
    assert.equal(fixed.steps[0].subSteps[0].verify, undefined);
    assert.match(text, /subSteps\[0\] verify fields dropped/);
    assert.equal(fixed.steps[1].verify, "npm test");
    assert.equal(fixed.steps[1].verifyTimeoutSeconds, undefined);
    assert.equal(fixed.steps[1].verifySource, undefined);
    assert.equal(fixed.steps[1].verification, undefined, "ok with a non-zero exit is not a passing result");
    assert.equal(fixed.steps[2].verification.skipped, "no-working-directory", "a not-run record is valid");
    assert.equal(fixed.run.stages[0].dispatchSnapshot.verify, undefined, "a damaged source drops the command, never just the source");
    assert.equal(fixed.run.stages[0].verifySource, "/repo/stages.json");
    assert.equal(fixed.run.stages[0].attemptHistory.length, 1);
    assert.equal(fixed.run.stages[0].attemptHistory[0].verification, undefined);
    assert.equal(fixed.run.stages[1].verifyTimeoutSeconds, undefined);
    assert.match(text, /verifySource was invalid; its verify command was dropped/);
    assert.deepEqual(validateState(fixed, NOW).repairs, []);
});

test("verify approvals keep only entries whose key matches their exact command and source", async () => {
    const entry = (command, source) => ({ key: verifyApprovalKey(command, source), command, source, approvedAt: NOW });
    const good = entry("npm test", "/repo/a.json");
    const tampered = { ...entry("npm test", "/repo/a.json"), command: "rm -rf /" };
    const { approvals, repairs } = validateVerifyApprovals({ version: 1, approvals: [good, tampered, null, good] });
    assert.deepEqual(approvals, [good]);
    assert.equal(repairs.length, 2);
    assert.deepEqual(validateVerifyApprovals([good]).approvals, []);

    await withDir(async (dir) => {
        const file = join(dir, "verify-approvals.json");
        await writeFile(file, JSON.stringify({ version: 1, approvals: [tampered] }));
        assert.equal(await isVerifyApproved("rm -rf /", "/repo/a.json", file), false, "an edited entry is not an approval");
        await writeFile(file, "{ not json");
        assert.equal(await isVerifyApproved("npm test", "/repo/a.json", file), false);
        await approveVerifyCommand("npm test", "/repo/a.json", file, NOW);
        assert.equal(await isVerifyApproved("npm test", "/repo/a.json", file), true);
    });
});

test("validation drops malformed history and never replays a partial pinned snapshot", () => {
    const stage = { id: "build", title: "Build", instructions: "Build", completionCriterion: "Passed" };
    const initial = startConfiguredRun(null, { id: "config", name: "Feature", stages: [stage] },
        { runId: "original", attemptId: "one" }, NOW);
    const stopped = stopConfiguredRun(initial, NOW);
    const original = stopped.runHistory[0];
    stopped.runHistory = [{ ...original, pinnedStages: [stage, { ...stage, id: "review", requires: ["missing"] }] },
        null, original, initial.run];
    const { state, repairs } = validateState(stopped, NOW);
    assert.equal(state.runHistory.length, 1);
    assert.match(repairs.join(" "), /pinnedStages was malformed; replay disabled/);
    assert.throws(() => replayConfiguredRun(state, "original", { runId: "again", attemptId: "two" }),
        /did not retain its original stage definitions/);
    assert.deepEqual(validateState(state, NOW).repairs, []);
});

test("loading a legacy file migrates in memory; the write path keeps a backup and upgrades it in a form v0.8.0 still accepts", async () => {
    await withDir(async (dir, file) => {
        await write(file, legacyV1());
        const view = await loadStateDetailed(file);
        assert.equal(view.status, "migrated");
        assert.equal(view.state.schemaVersion, SCHEMA_VERSION);
        assert.equal((await read(file)).schemaVersion, undefined, "plain reads never write");

        const upgraded = await loadStateDetailed(file, { repair: true });
        assert.equal(upgraded.status, "migrated");
        assert.equal((await read(upgraded.backupPath)).schemaVersion, undefined);
        const onDisk = await read(file);
        assert.equal(onDisk.schemaVersion, SCHEMA_VERSION);
        assert.equal(onDisk.version, 1);
        assert.ok(v080Accepts(onDisk), "a v0.8.0 reader still accepts the migrated file");
        assert.equal((await loadStateDetailed(file)).status, "ok");

        const next = updateStep(upgraded.state, { step: 2, status: "done", evidence: "Built" });
        assert.equal(summarize(next).progress.done, 2);
        assert.equal(recordPrompt(next, "go").turn.state, "running");
    });
});

test("a newer schema loads read-only and is never overwritten", async () => {
    await withDir(async (dir, file) => {
        const future = { ...legacyV1(), schemaVersion: SCHEMA_VERSION + 1, futureField: { x: 1 } };
        await write(file, future);
        const original = await readFile(file, "utf-8");
        const warnings = [];
        const state = await loadState(file, { repair: true, onWarning: (m) => warnings.push(m) });
        assert.ok(isReadOnlyState(state));
        assert.equal(state.mission, "Ship feature");
        assert.equal(summarize(state).readOnly, true);
        assert.match(warnings[0], /newer than this extension supports/);

        await assert.rejects(saveState(file, state), ReadOnlyStateError);
        await assert.rejects(saveState(file, setPlan(null, { mission: "New", steps: ["A"] })), ReadOnlyStateError);
        assert.equal(await readFile(file, "utf-8"), original);
        assert.deepEqual(await readdir(dir), ["mission-flow.json"]);
    });
});

test("unparseable or structurally hopeless files are quarantined, not crashed on", async () => {
    for (const bad of ["{not json", "[1,2]", JSON.stringify({ version: "abc" }), JSON.stringify({ version: 1, schemaVersion: 2, steps: "oops" })]) {
        await withDir(async (dir, file) => {
            await write(file, bad);
            assert.equal(await loadState(file, { onWarning: () => {} }), null);
            assert.equal(await readFile(file, "utf-8"), bad, "plain reads do not quarantine");

            const warnings = [];
            const report = await loadStateDetailed(file, { repair: true });
            assert.equal(report.status, "quarantined");
            assert.equal(report.state, null);
            assert.equal(await readFile(report.backupPath, "utf-8"), bad);
            assert.deepEqual((await readdir(dir)).filter((f) => f === "mission-flow.json"), []);
            await saveState(file, setPlan(null, { mission: "Fresh", steps: ["A"] }));
            assert.equal((await loadState(file, { onWarning: (m) => warnings.push(m) })).mission, "Fresh");
            assert.deepEqual(warnings, []);
        });
    }
});

test("fixable corruption is repaired with a backup copy of the original", async () => {
    await withDir(async (dir, file) => {
        const corrupt = {
            ...legacyV1(),
            schemaVersion: SCHEMA_VERSION,
            steps: [
                { title: "Design", status: "active" },
                { title: "Build", status: "active" },
                { status: "done" },
                { title: "Test", status: "in_progress" },
            ],
            blocker: { step: 9, reason: "Waiting" },
            turn: { state: "weird", lastOutcome: "nope", planChangedThisTurn: 0 },
            activity: "not a list",
            pastMissions: [{ mission: "Older", steps: [] }, "junk"],
            children: [{ id: "child-1" }, { name: "no id" }],
        };
        await write(file, corrupt);
        const original = await readFile(file, "utf-8");

        const report = await loadStateDetailed(file, { repair: true, now: NOW });
        assert.equal(report.status, "repaired");
        assert.ok(report.repairs.length >= 7, report.repairs.join("\n"));
        assert.equal(await readFile(report.backupPath, "utf-8"), original);
        const { state } = report;
        assert.deepEqual(state.steps.map((s) => [s.title, s.status]), [
            ["Design", "active"], ["Build", "pending"], ["Test", "pending"],
        ]);
        assert.deepEqual(state.blocker, { step: null, reason: "Waiting" });
        assert.deepEqual(state.turn, { state: "idle", lastOutcome: null, planChangedThisTurn: false });
        assert.deepEqual(state.activity, []);
        assert.deepEqual(state.pastMissions, [{ mission: "Older", steps: [], progress: { done: 0, total: 0 } }]);
        assert.deepEqual(state.children, [{ id: "child-1" }]);

        assert.equal((await loadStateDetailed(file)).status, "ok", "the repaired file is written back clean");
        assert.equal(summarize(await loadState(file)).activeStep.title, "Design");
    });
});

test("schema repair preserves valid sub-steps in current and archived plans", async () => {
    await withDir(async (_dir, file) => {
        const steps = [{ title: "Build", subSteps: ["Compile", "Package"] }];
        const done = updateStep(setPlan(null, { mission: "First", steps }), {
            step: 1, subStep: 1, status: "done", evidence: "Build passed",
        }, NOW);
        const next = setPlan(done, { mission: "Second", steps, newMission: true }, NOW);
        const state = updateStep(next, { step: 1, subStep: 1, status: "active" }, NOW);
        await saveState(file, state);
        const valid = await loadStateDetailed(file, { repair: true, now: NOW });
        assert.equal(valid.status, "ok");
        assert.deepEqual(valid.state.steps, state.steps);
        assert.deepEqual(valid.state.pastMissions, state.pastMissions);

        state.steps[0].subSteps[1].status = "unknown";
        state.steps[0].subSteps[1].subSteps = [{ title: "Too deep", status: "pending" }];
        state.steps[0].subSteps.push(null);
        state.pastMissions[0].steps[0].subSteps.push({ title: "Upload", status: "done", evidence: "Archive uploaded" });
        await write(file, state);

        const report = await loadStateDetailed(file, { repair: true, now: NOW });
        assert.equal(report.status, "repaired");
        const archived = report.state.pastMissions[0].steps[0];
        assert.deepEqual(archived.subSteps[0], done.steps[0].subSteps[0]);
        assert.deepEqual(archived.subStepProgress, { done: 2, total: 3 });
        assert.deepEqual(report.state.steps[0].subSteps.map(({ title, status }) => [title, status]), [
            ["Compile", "active"], ["Package", "pending"],
        ]);
        assert.equal(report.state.steps[0].subSteps[1].subSteps, undefined);
        assert.equal((await loadStateDetailed(file)).status, "ok");
    });
});

test("files written by the current version load unchanged with no backups", async () => {
    await withDir(async (dir, file) => {
        const state = updateStep(setPlan(null, { mission: "Ship", steps: ["A", "B"] }), { step: 1, status: "active" });
        await saveState(file, state);
        const report = await loadStateDetailed(file, { repair: true });
        assert.equal(report.status, "ok");
        assert.deepEqual(report.repairs, []);
        assert.deepEqual(report.state, { ...state, pastMissions: [] });
        assert.deepEqual(await readdir(dir), ["mission-flow.json"]);
        assert.ok(v080Accepts(await read(file)), "new files stay readable by v0.8.0");
    });
});
