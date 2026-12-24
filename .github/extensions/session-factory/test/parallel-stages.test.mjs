import assert from "node:assert/strict";
import test from "node:test";
import { validateState } from "../schema.mjs";
import { normalizeConfiguration } from "../configurations.mjs";
import { parallelBranchAttempt, parallelLaunchPrompt, PARALLEL_REPORT_PREFIX, parseParallelReport } from "../parallel-stages.mjs";
import { buildCatalogStages, mergeCatalog } from "../stage-catalog.mjs";
import {
    bindParallelBranch, completeConfiguredStage, configuredStagePrompt, editConfiguredRun, parallelBranches,
    prepareConfiguredStage, recoverConfiguredRun, reportParallelBranch, requestConfiguredRunPause,
    resumeConfiguredRun, settleConfiguredRunTurn, startConfiguredRun,
    replayConfiguredRun, stopConfiguredRun, summarizeConfiguredRunHistory, summarizeSession,
} from "../store.mjs";
import { exportFlow } from "../export.mjs";

const stage = (id, fields = {}) => ({
    id, title: id.toUpperCase(), instructions: `Run ${id}.`, completionCriterion: `${id} passes.`, ...fields,
});
const branch = (id, fields) => stage(id, { parallelGroup: "checks", ...fields });
const start = (stages) => startConfiguredRun(null, { id: "flow", name: "Flow", stages }, { runId: "run", attemptId: "first" });
const outcome = (stageId, attemptId, result = "completed") => ({ stageId, attemptId, outcome: result, evidence: `${stageId} result` });

test("parallel dispatch fans out to coordinated children and joins only on two verified branch reports", () => {
    let state = start([branch("a"), branch("b"), stage("join")]);
    const branches = parallelBranches(state.run);
    assert.deepEqual(branches.map((s) => [s.attemptId, s.dispatchState]), [["first", "sending"], ["first:1", "sending"]]);
    const prompts = branches.map((s) => configuredStagePrompt(state.run, s, { parentSessionId: "parent" }));
    assert.deepEqual(prompts.map(parallelBranchAttempt), ["first", "first:1"]);
    assert.match(prompts[1], /send_session_message with session_id parent/);
    const launch = parallelLaunchPrompt(state.run, branches, "parent", prompts, "[Run]", "feature");
    const calls = JSON.parse(launch.slice(launch.indexOf("\n[\n") + 1));
    assert.deepEqual(calls.map((call) => [call.coordinate_with_creator, call.kickoff.mode, call.kickoff.prompt]),
        prompts.map((prompt) => [true, "interactive", prompt]));
    assert.ok(calls.every((call) => call.workspace_type === "worktree" && call.base_branch === "feature"));
    state = bindParallelBranch(state, "first", "child-a");
    assert.equal(bindParallelBranch(state, "first:1", "child-a"), state);
    state = bindParallelBranch(state, "first:1", "child-b");
    assert.equal(settleConfiguredRunTurn(state, "completed"), state);
    const report = parseParallelReport(`${PARALLEL_REPORT_PREFIX} ${JSON.stringify(outcome("b", "first:1"))}`);
    assert.throws(() => completeConfiguredStage(state, report), /does not match/);
    assert.equal(reportParallelBranch(state, report, "child-a"), state);
    assert.equal(reportParallelBranch(state, { ...report, evidence: "   " }, "child-b"), state);
    assert.equal(reportParallelBranch(state, { ...report, attemptId: "stale" }, "child-b"), state);
    state = reportParallelBranch(state, report, "child-b");
    assert.equal(state.run.stages[2].status, "pending");
    assert.equal(reportParallelBranch(state, report, "child-b"), state);
    state = reportParallelBranch(state, outcome("a", "first"), "child-a");
    assert.equal(state.run.currentStageId, "join");
    assert.deepEqual(state.run.stages.map((s) => s.status), ["done", "done", "active"]);
});

test("a failed branch drains siblings then routes a retry and invalidates the old group attempts", () => {
    let state = start([stage("fix"), branch("a", { retryTargetId: "fix" }), branch("b"), stage("join")]);
    state = completeConfiguredStage(state, outcome("fix", "first"));
    state = prepareConfiguredStage(state, "batch");
    state = bindParallelBranch(state, "batch", "child-a");
    state = bindParallelBranch(state, "batch:1", "child-b");
    state = reportParallelBranch(state, outcome("a", "batch", "failed"), "child-a");
    assert.equal(state.run.currentStageId, "a");
    assert.equal(state.run.stages[2].status, "active");
    assert.equal(state.run.retryHistory.length, 0, "the retry is not routed while a sibling is active");
    state = reportParallelBranch(state, outcome("b", "batch:1"), "child-b");
    assert.equal(state.run.currentStageId, "fix");
    assert.equal(state.run.retryHistory[0].fromStageId, "a");
    assert.deepEqual(state.run.stages.map((s) => s.status), ["active", "pending", "pending", "pending"]);
    state = prepareConfiguredStage(state, "repair");
    assert.match(configuredStagePrompt(state.run, state.run.stages[0]), /Failure evidence from A: a result/);
    state = completeConfiguredStage(state, outcome("fix", "repair"));
    state = prepareConfiguredStage(state, "retry");
    state = bindParallelBranch(state, "retry:1", "new-b");
    assert.equal(reportParallelBranch(state, outcome("b", "batch:1"), "child-b"), state);
    assert.equal(state.run.stages[1].attemptHistory[0].outcome, "failed");
});

test("uncertain launch pauses without replay; explicit resume preserves completed siblings", () => {
    let state = start([branch("a"), branch("b"), stage("join")]);
    state = bindParallelBranch(state, "first", "child-a");
    state = reportParallelBranch(state, outcome("a", "first"), "child-a");
    assert.equal(settleConfiguredRunTurn(state, "completed").run.status, "paused");
    state = recoverConfiguredRun(state);
    assert.equal(state.run.status, "paused");
    assert.equal(reportParallelBranch(state, outcome("b", "first:1"), "child-b"), state);
    state = resumeConfiguredRun(state, "second");
    assert.equal(state.run.stages[0].evidence, "a result");
    assert.equal(state.run.stages[1].attemptId, "second");
    assert.equal(requestConfiguredRunPause(state).run.status, "paused");
    state = bindParallelBranch(state, "second", "new-b");
    state = reportParallelBranch(state, outcome("b", "second"), "new-b");
    assert.equal(state.run.currentStageId, "join");
});

test("a branch without a retry route pauses after its sibling reports and only that branch is retried", () => {
    let state = start([branch("a"), branch("b")]);
    state = bindParallelBranch(state, "first", "child-a");
    state = bindParallelBranch(state, "first:1", "child-b");
    state = reportParallelBranch(state, outcome("b", "first:1", "failed"), "child-b");
    state = reportParallelBranch(state, outcome("a", "first"), "child-a");
    assert.equal(state.run.status, "paused");
    assert.match(state.run.pauseReason, /Stage failed: B/);
    state = resumeConfiguredRun(state, "retry");
    state = bindParallelBranch(state, "retry", "new-b");
    state = reportParallelBranch(state, outcome("b", "retry"), "new-b");
    assert.equal(state.run.status, "completed");
});

test("resuming an interrupted group preserves reported failure routes while retrying only unreported branches", () => {
    let state = start([stage("fix"), branch("a", { retryTargetId: "fix" }), branch("b")]);
    state = completeConfiguredStage(state, outcome("fix", "first"));
    state = prepareConfiguredStage(state, "batch");
    state = bindParallelBranch(state, "batch", "child-a");
    state = reportParallelBranch(state, outcome("a", "batch", "failed"), "child-a");
    state = resumeConfiguredRun(recoverConfiguredRun(state), "resume");
    assert.equal(state.run.stages[1].status, "blocked");
    assert.equal(state.run.stages[2].attemptId, "resume");
    state = bindParallelBranch(state, "resume", "child-b");
    state = reportParallelBranch(state, outcome("b", "resume"), "child-b");
    assert.equal(state.run.currentStageId, "fix");
});

test("catalog and legacy stage definitions preserve groups and reject incompatible layouts", () => {
    const definitions = [branch("a"), branch("b")];
    assert.deepEqual(buildCatalogStages(["a", "b"], mergeCatalog(definitions)).map((s) => s.parallelGroup), ["checks", "checks"]);
    assert.equal(normalizeConfiguration({ name: "Parallel", stages: definitions }).stages[0].parallelGroup, "checks");
    assert.throws(() => start([branch("a"), stage("split"), branch("b")]), /must be consecutive/);
    assert.throws(() => start([branch("a"), branch("b", { requires: ["a"] })]), /own parallel group/);
    assert.throws(() => start([branch("a"), branch("b", { retryTargetId: "a" })]), /own parallel group/);
    assert.throws(() => start([branch("a", { manualApproval: true })]), /approval/);
    const state = start([...definitions, stage("join")]);
    assert.throws(() => editConfiguredRun(state, [branch("b"), branch("a"), stage("join")]), /cannot be moved/);
    assert.throws(() => editConfiguredRun(state, [...definitions, branch("new"), stage("join")]), /cannot be added/);
});

const when = { type: "env", name: "RUN_CHECK" };
const childA = "00000000-0000-4000-8000-000000000001";
const childB = "00000000-0000-4000-8000-000000000002";

test("conditions are evaluated for the whole group; skipped branches do not dispatch or block the join", () => {
    const waiting = start([branch("a", { when }), branch("b", { when }), stage("join")]);
    assert.equal(prepareConfiguredStage(waiting, "attempt", undefined, new Map([["a", "unset"]])), waiting);
    let state = prepareConfiguredStage(waiting, "attempt", undefined, new Map([["a", "unset"], ["b", false]]));
    assert.deepEqual(state.run.stages.map((s) => [s.status, s.attemptId]), [["skipped", null], ["active", "attempt"], ["pending", null]]);
    state = bindParallelBranch(state, "attempt", childB);
    state = reportParallelBranch(state, outcome("b", "attempt"), childB);
    assert.equal(state.run.currentStageId, "join");

    const allSkipped = prepareConfiguredStage(start([branch("a", { when }), branch("b", { when })]),
        "attempt", undefined, new Map([["a", "unset"], ["b", "unset"]]));
    assert.equal(allSkipped.run.status, "completed");
    assert.deepEqual(allSkipped.runHistory[0].stages.map((s) => [s.attempt, s.attemptHistory[0].outcome]), [[0, "skipped"], [0, "skipped"]]);
});

test("schema preserves valid branch dispatch and attempt records, and fails closed on malformed data", () => {
    let state = start([branch("a"), branch("b")]);
    state = bindParallelBranch(state, "first", childA);
    state = bindParallelBranch(state, "first:1", childB);
    assert.deepEqual(validateState(state).repairs, []);
    const duplicate = structuredClone(state);
    duplicate.run.stages[1].attemptId = "first";
    duplicate.run.stages[1].childSessionId = childA;
    assert.equal(validateState(duplicate).state.run.status, "paused");
    state = reportParallelBranch(state, outcome("a", "first"), childA);
    state = reportParallelBranch(state, outcome("b", "first:1"), childB);
    assert.deepEqual(validateState(state).repairs, []);
    state.runHistory[0].stages[1].attemptHistory[0].childSessionId = "../bad";
    state.runHistory[0].pinnedStages[1].requires = ["a"];
    const repaired = validateState(state).state.runHistory[0];
    assert.deepEqual(repaired.pinnedStages, []);
    assert.deepEqual(repaired.stages[1].attemptHistory, []);
    assert.equal(repaired.stages[0].attemptHistory[0].childSessionId, childA);
});

test("archived history retains branch attempts, conditions, skip reasons and replay membership", () => {
    let state = start([branch("a", { when }), branch("b")]);
    state = prepareConfiguredStage(state, "attempt", "2026-01-01T00:00:00.000Z", new Map([["a", "not configured"]]));
    state = bindParallelBranch(state, "attempt", childB);
    state = reportParallelBranch(state, outcome("b", "attempt"), childB, "2026-01-01T00:00:02.000Z");
    state = validateState(state).state;
    const [run] = summarizeConfiguredRunHistory(state);
    assert.deepEqual(run.stages.map((s) => [s.parallelGroup, s.status, s.durationMs, s.retries]),
        [["checks", "skipped", null, 0], ["checks", "done", 2000, 0]]);
    assert.equal(run.stages[1].attempts[0].childSessionId, childB);
    const report = exportFlow({ scope: "session", format: "postmortem" }, summarizeSession(state, [], { includeExportDetails: true }));
    assert.match(report, /A \[parallel: checks\]: skipped — not configured/);
    assert.match(report, /B \[parallel: checks\] \(attempt 1\): completed — b result/);
    const replay = replayConfiguredRun(state, "run", { runId: "new", attemptId: "new-attempt" });
    assert.equal(replay.run.stages[0].when.name, "RUN_CHECK");
    assert.deepEqual(parallelBranches(replay.run).map((s) => [s.parallelGroup, s.dispatchState]), [["checks", "ready"], ["checks", "ready"]]);
});

test("stopping an in-flight group archives each branch attempt, including an unconfirmed launch", () => {
    let state = start([branch("a"), branch("b")]);
    state = bindParallelBranch(state, "first", childA);
    state = stopConfiguredRun(state);
    const { state: loaded, repairs } = validateState(state);
    assert.deepEqual(repairs, []);
    const [run] = summarizeConfiguredRunHistory(loaded);
    assert.deepEqual(run.stages.map((s) => s.attempts.map((a) => [a.attemptId, a.outcome, a.childSessionId])), [
        [["first", "stopped", childA]], [["first:1", "stopped", undefined]],
    ]);
    assert.equal(reportParallelBranch(loaded, outcome("a", "first"), childA), loaded);
});
