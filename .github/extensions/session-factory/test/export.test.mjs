import assert from "node:assert/strict";
import test from "node:test";
import { Script } from "node:vm";
import { renderPage } from "../canvas-page.mjs";
import { exportFilename, exportFlow, normalizeExportFormat } from "../export.mjs";
import { buildCatalogStages } from "../stage-catalog.mjs";
import {
    completeConfiguredStage, failConfiguredStage, prepareConfiguredStage, recordConfiguredRollback,
    recordCompletionSignals, recordToolActivity, setBlocker, setPlan, startConfiguredRun, summarizeSession, updateStep,
} from "../store.mjs";

const at = (minute) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`;
const render = (state, format, scope = "mission") =>
    exportFlow({ format, scope }, summarizeSession(state, [], { includeExportDetails: true }));

test("PR description respects scope, deduplicates artifacts and does not infer test results", () => {
    let state = setPlan(null, { mission: "First change", steps: ["Implement"] }, at(0));
    state = updateStep(state, { step: 1, status: "active" }, at(1));
    state = recordToolActivity(state, { files: ["shared.js", "old.js"], commits: ["abcdef1"] });
    state = updateStep(state, { step: 1, status: "done", evidence: "12 tests passed." }, at(2));
    state = setPlan(state, { mission: "Second change", steps: ["Implement", "Verify"], newMission: true }, at(3));
    state = updateStep(state, { step: 1, status: "active" }, at(4));
    state = recordToolActivity(state, { files: ["shared.js", "new.js"], commits: ["abcdef1", "abcdef2"] });
    state = updateStep(state, { step: 1, status: "done", evidence: "Read the resulting file." }, at(5));
    state = updateStep(state, { step: 2, status: "active" }, at(6));
    state = recordToolActivity(state, { commands: ["node --test --test-name-pattern=private-argument"] });

    const current = render(state, "pr-description");
    assert.doesNotMatch(current, /First change|old\.js|12 tests passed|private-argument/);
    assert.match(current, /## Steps and evidence\n\n- \[x\] 1\. Implement — Read the resulting file\./);
    assert.match(current, /## Test evidence\n\n- Verify — check command recorded; no result recorded\./);
    const full = render(state, "pr-description", "session");
    assert.match(full, /First change: Implement — 12 tests passed\./);
    assert.match(full, /## Files changed\n\n- shared\.js\n- old\.js\n- new\.js\n/);
    assert.match(full, /## Commits\n\n- abcdef1\n- abcdef2\n/);
});

test("status update stays brief and shows progress, latest work and the blocker", () => {
    let state = setPlan(null, { mission: "Previous mission", steps: ["Deliver"] });
    state = updateStep(state, { step: 1, status: "done", evidence: "Delivered" });
    state = setPlan(state, {
        mission: "Ship the report", steps: ["Prepare", "Publish", "Unblock access", "Announce"], newMission: true,
    });
    state = updateStep(state, { step: 1, status: "done", evidence: "Prepared" }, at(1));
    state = updateStep(state, { step: 2, status: "active" }, at(2));
    state = setBlocker(state, { step: 3, reason: "Missing access " + "x".repeat(200) }, at(3));
    const current = render(state, "status-update").trimEnd().split("\n");
    assert.deepEqual(current.slice(0, 4), [
        "Status update: Ship the report", "Progress: 1/4 steps done.", "Done: Prepare", "In progress: Publish",
    ]);
    assert.equal(current.length, 5);
    assert.match(current[4], /^Blocked: Missing access x+…$/);
    assert.ok(current[4].length <= 129);
    assert.match(render(state, "status-update", "session"), /Progress: 2\/5 steps done across 2 missions\./);
});

test("postmortem orders blocker, stage failure, retry and rollback evidence across archived missions", () => {
    let state = setPlan(null, { mission: "Release", steps: ["Review"] }, at(0));
    state = updateStep(state, { step: 1, status: "blocked", note: "Approval missing" }, at(1));
    state = setBlocker(state, { reason: "" }, at(2));
    const stageIds = ["feature-plan", "plan-review", "implementation", "prod-env-deployment"];
    state = startConfiguredRun(state, { id: "release", name: "Release", stages: buildCatalogStages(stageIds) },
        { runId: "run", attemptId: stageIds[0] }, at(3));
    for (const [index, stageId] of stageIds.slice(0, -1).entries()) {
        state = completeConfiguredStage(state, { stageId, attemptId: stageId, evidence: "Verified" }, at(4 + index));
        state = prepareConfiguredStage(state, stageIds[index + 1], at(4 + index));
    }
    state = failConfiguredStage(state, {
        stageId: "prod-env-deployment", attemptId: "prod-env-deployment", evidence: "Health check failed",
    }, at(7));
    state = recordConfiguredRollback(state, "Restored the previous release", at(8));
    state = setPlan(state, { mission: "Follow-up", steps: ["Investigate"], newMission: true }, at(9));
    state = startConfiguredRun(state, {
        id: "follow-up", name: "Follow-up workflow", stages: buildCatalogStages(["feature-plan"]),
    }, { runId: "second-run", attemptId: "plan-again" }, at(10));

    const full = render(state, "postmortem", "session");
    const times = full.split("## Timeline\n\n")[1].split("\n\n")[0].split("\n")
        .map((line) => line.slice(2, 22));
    assert.deepEqual(times, [...times].sort());
    assert.equal(times[0], at(0));
    assert.equal(times.at(-1), at(10));
    assert.match(full, /Step 1 → blocked: Review — Approval missing/);
    assert.match(full, /Blocker cleared/);
    assert.match(full, /Prod env deployment \(attempt 1\): failed/);
    assert.match(full, /## Retries\n\n- Release: .*Prod env deployment → Implementation and fix — Health check failed/);
    assert.match(full, /## Rollback\n\n- Release: .*Restored the previous release/);
    assert.equal(full.match(/Restored the previous release/g).length, 1);
    assert.doesNotMatch(render(state, "postmortem"), /Health check failed|Restored the previous release/);
});

test("new options are available in the dialog and use distinct save filenames", () => {
    const html = renderPage("token");
    assert.doesNotThrow(() => new Script(html.split("<script>")[1].split("</script>")[0]));
    for (const [format, label, extension] of [
        ["pr-description", "PR description", "md"],
        ["status-update", "Status update", "txt"],
        ["postmortem", "Postmortem", "md"],
    ]) {
        assert.ok(html.includes(`<option value="${format}">${label}</option>`));
        assert.equal(exportFilename("session", normalizeExportFormat(format), "stamp"), `session-${format}-stamp.${extension}`);
    }
    assert.equal(exportFilename("mission", normalizeExportFormat("constructor"), "stamp"), "mission-flow-stamp.md");
    assert.equal(normalizeExportFormat(["postmortem"]), "markdown");
    assert.match(render(null, "pr-description"), /No test evidence recorded\./);
    assert.equal(render(null, "status-update"), "Status update: No mission yet.\n");
    assert.match(render(null, "postmortem"), /No rollback recorded\./);
});

test("postmortem includes a configured run started without a mission checklist", () => {
    const state = startConfiguredRun(null, {
        id: "review", name: "Independent review", stages: buildCatalogStages(["feature-plan"]),
    }, { runId: "run", attemptId: "plan" }, at(0));
    assert.match(render(state, "postmortem"), /## Summary\n\n- Independent review/);
    assert.match(render(state, "postmortem", "session"), /2026-01-01T00:00:00Z — Independent review: Configured run started/);
});

test("sub-steps appear with evidence in the PR and as a progress line in chat", () => {
    let state = setPlan(null, { mission: "Release", steps: [{ title: "Verify", subSteps: ["Unit tests", "Smoke test"] }] }, at(0));
    state = updateStep(state, { step: 1, status: "active" }, at(1));
    state = updateStep(state, { step: 1, subStep: 1, status: "done", evidence: "12 tests passed." }, at(2));
    state = updateStep(state, { step: 1, subStep: 2, status: "active" }, at(3));
    state = recordCompletionSignals(state, [{ kind: "tests", ok: true, detail: "private command" }], at(4));
    const pr = render(state, "pr-description");
    assert.match(pr, /  - \[x\] 1\.1\. Unit tests — 12 tests passed\./);
    assert.match(pr, /Verify \/ Unit tests — 12 tests passed\./);
    assert.match(pr, /suggested a passing check; no verified result recorded/);
    assert.doesNotMatch(pr, /private command/);
    assert.match(render(state, "status-update"), /Sub-steps: Verify \(1\/2 done\) — Smoke test \(active\)/);
});

test("postmortem compares completed estimates and includes archived plan revisions when available", () => {
    let state = setPlan(null, {
        mission: "Initial plan", steps: [{ title: "Implement", estimateMinutes: 3 }, { title: "Pending", estimateMinutes: 1 }],
    }, at(0));
    state = updateStep(state, { step: 1, status: "active" }, at(1));
    state = updateStep(state, { step: 1, status: "done", evidence: "Implemented" }, at(5));
    state = setPlan(state, { mission: "New plan", steps: ["Follow up"], newMission: true }, at(6));

    const full = render(state, "postmortem", "session");
    assert.match(full, /Implement — estimated 3 min; actual 4 min/);
    assert.doesNotMatch(full, /Pending — estimated/);
    assert.match(full, /## Plan history\n\n- .*Initial plan: Revision 1:/);
    assert.doesNotMatch(render(state, "postmortem"), /Estimates vs. actual|Implement — estimated|Initial plan/);
    assert.doesNotMatch(render(null, "postmortem"), /Estimates vs. actual|Plan history/);
});
