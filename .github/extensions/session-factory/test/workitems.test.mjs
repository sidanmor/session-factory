import assert from "node:assert/strict";
import { test } from "node:test";
import { validateState } from "../schema.mjs";
import { contextReminder, setPlan, summarize, updateStep } from "../store.mjs";
import {
    applySyncResult, createCliRunner, linkWorkItem, MARKER_END, MARKER_START, parseManagedChecks,
    syncWorkItems, unlinkWorkItem, workItemLines,
} from "../workitems.mjs";

const T0 = new Date("2026-01-01T10:00:00Z");
const at = (seconds) => new Date(T0.getTime() + seconds * 1000);

function mission() {
    return setPlan(null, { mission: "Ship the fix", steps: ["Implement the fix", "Run focused tests", "Open the PR"] });
}

// In-memory stand-ins for `gh api` and `az boards work-item`.
function fakeCli({ issues = {}, items = {}, missing = [], fail } = {}) {
    const calls = [];
    const comments = new Map();
    let nextComment = 100;
    const ok = (value) => ({ ok: true, stdout: JSON.stringify(value), stderr: "" });
    const run = async (cmd, args, { input } = {}) => {
        calls.push({ cmd, args, input });
        if (missing.includes(cmd)) return { ok: false, missing: true, stdout: "", stderr: "" };
        const failure = fail?.(cmd, args);
        if (failure) return { ok: false, stdout: "", stderr: failure };
        if (cmd === "gh") {
            const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
            const path = args.find((arg) => arg.startsWith("repos/"));
            const body = input ? JSON.parse(input).body : undefined;
            let match;
            if ((match = /^repos\/(.+)\/issues\/comments\/(\d+)$/.exec(path))) {
                const id = Number(match[2]);
                if (!comments.has(id)) return { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
                comments.set(id, body);
                return ok({ id, body });
            }
            if ((match = /^repos\/(.+)\/issues\/(\d+)\/comments$/.exec(path))) {
                const id = nextComment++;
                comments.set(id, body);
                return ok({ id, body });
            }
            if ((match = /^repos\/(.+)\/issues\/(\d+)$/.exec(path))) {
                const issue = issues[`${match[1]}#${match[2]}`];
                if (!issue) return { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
                if (method === "PATCH") issue.body = body;
                return ok({ html_url: `https://github.com/${match[1]}/issues/${match[2]}`, state: "open", body: "", ...issue });
            }
        }
        if (cmd === "az") {
            const id = args[args.indexOf("--id") + 1];
            const item = items[id];
            if (!item) return { ok: false, stdout: "", stderr: `work item ${id} does not exist` };
            if (args[2] === "update") item.state = args[args.indexOf("--state") + 1];
            return ok({ id: Number(id), fields: { "System.State": item.state } });
        }
        throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
    };
    const writes = () => calls.filter(({ cmd, args }) => (cmd === "gh" && args.includes("--method")) || args[2] === "update");
    return { run, calls, comments, writes };
}

async function sync(state, cli, options = {}) {
    const result = await syncWorkItems(state, { run: cli.run, now: T0, ...options });
    return { result, state: applySyncResult(state, result) };
}

test("Sync is an explicit per-mission opt-in that survives revisions but not a new mission", async () => {
    assert.throws(() => linkWorkItem(null, { provider: "github", repo: "o/r", number: 1 }), /Set a mission plan/);
    assert.throws(() => linkWorkItem(mission(), { provider: "github", step: 1, repo: "o/r", number: 2 }), /Link the mission/);
    assert.throws(() => linkWorkItem(mission(), { provider: "github", repo: "bad repo", number: 1 }), /owner\/name/);
    assert.throws(() => linkWorkItem(mission(), { provider: "ado", id: 5, org: "https://evil.example.com/x" }), /organization URL/);
    assert.throws(() => linkWorkItem(mission(), { provider: "ado", id: 5, states: { done: "Done\"&calc" } }), /state name/);
    assert.deepEqual(await syncWorkItems(mission(), { run: fakeCli().run }), { skipped: "Work-item sync is not enabled for this mission." });

    const linked = linkWorkItem(mission(), { provider: "github", url: "https://github.com/o/r/issues/7" });
    assert.deepEqual(linked.workItems.github, { repo: "o/r", number: 7, mode: "comment" });
    const stepLinked = linkWorkItem(linked, { provider: "ado", step: 2, url: "https://dev.azure.com/org/proj/_workitems/edit/42" });
    assert.deepEqual(stepLinked.steps[1].workItem.ado, { id: 42, org: "https://dev.azure.com/org" });
    assert.equal(summarize(stepLinked).workItems.github.number, 7);

    const revised = setPlan(stepLinked, { mission: "Ship the fix", steps: ["Implement the fix", "Run focused tests"] });
    assert.equal(revised.workItems.github.number, 7);
    assert.equal(revised.steps[1].workItem.ado.id, 42);
    assert.equal(setPlan(revised, { mission: "Other goal", steps: ["Plan"], newMission: true }).workItems, undefined);
    assert.equal(unlinkWorkItem(revised, { provider: "github" }).workItems, undefined);
});

test("GitHub comment mode posts one checklist comment, edits it in place, and is rate-limited", async () => {
    const cli = fakeCli({ issues: { "o/r#7": {}, "o/r#9": {} } });
    let state = updateStep(linkWorkItem(mission(), { provider: "github", repo: "o/r", number: 7 }), { step: 1, status: "done", evidence: "unit tests" });
    state = linkWorkItem(state, { provider: "github", step: 3, number: 9 });
    ({ state } = await sync(state, cli));
    const [posted] = cli.writes();
    assert.deepEqual(posted.args.slice(0, 4), ["api", "--method", "POST", "repos/o/r/issues/7/comments"]);
    const body = cli.comments.get(100);
    assert.ok(body.startsWith(MARKER_START) && body.endsWith(MARKER_END));
    assert.match(body, /- \[x\] Implement the fix\n- \[ \] Run focused tests\n- \[ \] Open the PR \(#9\)/);
    assert.equal(state.workItems.github.commentId, 100);
    assert.equal(state.workItems.lastSyncAt, T0.toISOString());

    assert.match((await syncWorkItems(state, { run: cli.run, now: at(30) })).skipped, /Rate-limited: .* 30s/);
    assert.match((await syncWorkItems(state, { run: cli.run, now: at(5), manual: true })).skipped, /in 5s/);

    ({ state } = await sync(state, cli, { now: at(61) }));
    assert.equal(cli.writes().length, 1, "unchanged checklist is not rewritten");

    state = updateStep(state, { step: 2, status: "active" });
    ({ state } = await sync(state, cli, { now: at(200) }));
    const edit = cli.writes()[1];
    assert.deepEqual(edit.args.slice(0, 4), ["api", "--method", "PATCH", "repos/o/r/issues/comments/100"]);
    assert.match(cli.comments.get(100), /- \[ \] Run focused tests _\(in progress\)_/);
    assert.equal(cli.comments.size, 1);

    // A deleted comment is recreated; any other failure must not create a duplicate.
    cli.comments.clear();
    state = updateStep(state, { step: 2, status: "done", evidence: "tests pass" });
    ({ state } = await sync(state, cli, { now: at(300) }));
    assert.equal(state.workItems.github.commentId, 101);
    assert.equal(state.workItems.lastError, null);
    const flaky = fakeCli({ issues: { "o/r#7": {}, "o/r#9": {} }, fail: (cmd, args) => args.includes("PATCH") && "HTTP 502" });
    const failed = await sync(updateStep(state, { step: 3, status: "active" }), flaky, { now: at(400) });
    assert.equal(flaky.writes().length, 1);
    assert.match(failed.state.workItems.lastError, /HTTP 502/);
    assert.equal(failed.state.workItems.lastSyncAt, at(300).toISOString());
});

test("External closure and ticks become non-binding hints; step status never changes", async () => {
    const cli = fakeCli({ issues: { "o/r#7": { body: "Original description" }, "o/r#9": { state: "closed" } } });
    let state = linkWorkItem(mission(), { provider: "github", repo: "o/r", number: 7, mode: "checklist" });
    state = linkWorkItem(state, { provider: "github", step: 3, number: 9 });
    ({ state } = await sync(state, cli));
    const issue = JSON.parse(cli.writes()[0].input).body;
    assert.ok(issue.startsWith("Original description\n\n" + MARKER_START));
    assert.deepEqual(parseManagedChecks(issue), [false, false, false]);
    assert.equal(state.workItems.hints.length, 1);
    assert.match(state.workItems.hints[0].text, /Step 3 .*o\/r#9 is closed/);

    // Someone ticks step 2 and closes the mission issue on GitHub.
    const ticked = issue.replace("- [ ] Run focused tests", "- [x] Run focused tests");
    const external = fakeCli({ issues: { "o/r#7": { body: ticked, state: "closed", state_reason: "completed" }, "o/r#9": {} } });
    ({ state } = await sync(state, external, { now: at(120) }));
    assert.deepEqual(state.steps.map((s) => s.status), ["pending", "pending", "pending"]);
    const texts = state.workItems.hints.map((h) => h.text);
    assert.equal(texts.length, 2);
    assert.match(texts[0], /o\/r#7 was closed \(completed\)/);
    assert.match(texts[1], /"Run focused tests" was ticked/);
    assert.equal(external.writes().length, 0, "the human tick is preserved rather than reverted");
    assert.match(contextReminder(state), /External work-item hint \(non-binding; verify before changing any step\): .*ticked/);
    assert.ok(workItemLines(state).some((line) => line.startsWith("External hint (non-binding)")));
});

test("ADO state follows the mission and step checklist, pushes only on change, and never reopens", async () => {
    const cli = fakeCli({ items: { 5: { state: "New" }, 6: { state: "New" } } });
    let state = linkWorkItem(mission(), { provider: "ado", id: 5, org: "https://dev.azure.com/contoso", states: { done: "Done" } });
    state = linkWorkItem(state, { provider: "ado", step: 1, id: 6 });
    ({ state } = await sync(state, cli));
    assert.equal(cli.writes().length, 0, "New already matches a mission with no started steps");
    assert.ok(cli.calls.every(({ args }) => args.includes("--org") && args.includes("https://dev.azure.com/contoso")));

    state = updateStep(state, { step: 1, status: "active" });
    ({ state } = await sync(state, cli, { now: at(61) }));
    assert.deepEqual(cli.writes().map(({ args }) => [args[args.indexOf("--id") + 1], args[args.indexOf("--state") + 1]]), [["5", "Active"], ["6", "Active"]]);
    assert.equal(state.workItems.ado.lastPushedState, "Active");

    for (const step of [1, 2, 3]) state = updateStep(state, { step, status: "done", evidence: "verified" });
    ({ state } = await sync(state, cli, { now: at(122) }));
    assert.equal(cli.writes().at(-2).args.at(cli.writes().at(-2).args.indexOf("--state") + 1), "Done");
    assert.equal(state.workItems.ado.state, "Done");

    // Closed outside the session while work is still open: hint only, never reopened.
    const closed = fakeCli({ items: { 5: { state: "Closed" }, 6: { state: "New" } } });
    let fresh = linkWorkItem(mission(), { provider: "ado", id: 5 });
    fresh = updateStep(fresh, { step: 1, status: "active" });
    ({ state: fresh } = await sync(fresh, closed));
    assert.equal(closed.writes().length, 0);
    assert.match(fresh.workItems.hints[0].text, /ADO work item 5 is closed/);
    assert.equal(fresh.steps[0].status, "active");
});

test("Missing or failing CLIs are reported without throwing", async () => {
    const cli = fakeCli({ missing: ["gh", "az"] });
    let state = linkWorkItem(mission(), { provider: "github", repo: "o/r", number: 7 });
    state = linkWorkItem(state, { provider: "ado", id: 5 });
    state = linkWorkItem(state, { provider: "github", step: 2, number: 8 });
    const { result, state: next } = await sync(state, cli);
    assert.equal(cli.calls.filter(({ cmd }) => cmd === "gh").length, 1, "gh is not retried after it is found missing");
    assert.equal(result.errors.length, 2);
    assert.match(next.workItems.lastError, /GitHub CLI \(gh\) not found.*Azure CLI \(az\) not found/);
    assert.equal(next.workItems.lastSyncAt, undefined);
    assert.equal(next.workItems.lastAttemptAt, T0.toISOString());

    const throwing = await syncWorkItems(state, { run: async () => { throw new Error("spawn EPERM"); }, now: T0 });
    assert.match(throwing.errors[0], /spawn EPERM/);

    const real = await createCliRunner()("session-factory-missing-cli-for-tests", ["--version"]);
    assert.equal(real.ok, false);
    assert.equal(real.missing, true);
});

test("Work-item links and sync state survive schema validation; malformed ones are dropped", async () => {
    const cli = fakeCli({ issues: { "o/r#7": {} }, items: { 5: { state: "New" } } });
    let state = linkWorkItem(mission(), { provider: "github", repo: "o/r", number: 7, mode: "checklist" });
    state = linkWorkItem(state, { provider: "ado", id: 5, org: "https://dev.azure.com/contoso" });
    state = linkWorkItem(state, { provider: "github", step: 2, number: 9 });
    ({ state } = await sync(state, cli));
    const roundTrip = validateState(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(roundTrip.repairs, []);
    assert.deepEqual(roundTrip.state.workItems, state.workItems);
    assert.deepEqual(roundTrip.state.steps[1].workItem, { github: { repo: "o/r", number: 9 } });

    const broken = JSON.parse(JSON.stringify(state));
    broken.workItems.ado.org = "https://evil.example.com/x";
    broken.workItems.hints = [{ text: "ok" }, "bad"];
    broken.steps[1].workItem.github.repo = "o/r && calc";
    const repaired = validateState(broken);
    assert.equal(repaired.state.workItems.ado, undefined);
    assert.equal(repaired.state.workItems.github.number, 7);
    assert.deepEqual(repaired.state.workItems.hints.map((h) => h.text), ["ok"]);
    assert.equal(repaired.state.steps[1].workItem, undefined);
    assert.equal(repaired.repairs.length, 3);

    const noLinks = validateState({ ...JSON.parse(JSON.stringify(state)), workItems: { enabled: true, github: { repo: "o/r" } } });
    assert.equal(noLinks.state.workItems, undefined);
    assert.equal(noLinks.state.steps[1].workItem, undefined, "step links need the mission opt-in");
});

test("Sub-steps sync as nested task-list items and external sub-step ticks become hints", async () => {
    let state = setPlan(null, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Compile", "Package"] }, "Release"] });
    state = updateStep(state, { step: 1, subStep: 1, status: "done", evidence: "compiled" });
    state = linkWorkItem(state, { provider: "github", repo: "o/r", number: 7, mode: "checklist" });
    const cli = fakeCli({ issues: { "o/r#7": { body: "" } } });
    ({ state } = await sync(state, cli));
    const body = JSON.parse(cli.writes()[0].input).body;
    assert.match(body, /- \[ \] Build\n  - \[x\] Compile\n  - \[ \] Package\n- \[ \] Release/);
    assert.deepEqual(parseManagedChecks(body), [false, true, false, false]);

    const ticked = body.replace("  - [ ] Package", "  - [x] Package");
    const external = fakeCli({ issues: { "o/r#7": { body: ticked } } });
    ({ state } = await sync(state, external, { now: at(61) }));
    assert.equal(external.writes().length, 0, "the sub-step tick is preserved");
    assert.match(state.workItems.hints[0].text, /Sub-step "Package" of "Build" was ticked/);
    assert.equal(state.steps[0].subSteps[1].status, "pending");
    assert.deepEqual(validateState(JSON.parse(JSON.stringify(state))).repairs, []);
});
