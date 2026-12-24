import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { renderPage } from "../canvas-page.mjs";
import { normalizeConfiguration } from "../configurations.mjs";
import { parallelBranchAttempt, parallelLaunchPrompt, PARALLEL_REPORT_PREFIX, parseParallelReport } from "../parallel-stages.mjs";
import { buildCatalogStages, mergeCatalog } from "../stage-catalog.mjs";
import {
    bindParallelBranch, completeConfiguredStage, configuredStagePrompt, editConfiguredRun, parallelBranches,
    prepareConfiguredStage, recoverConfiguredRun, reportParallelBranch, requestConfiguredRunPause,
    resumeConfiguredRun, settleConfiguredRunTurn, startConfiguredRun,
} from "../store.mjs";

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
    state = reportParallelBranch(state, outcome("b", "batch:1"), "child-b");
    assert.equal(state.run.currentStageId, "fix");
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

test("configured graph fans out visually and leaves the join incomplete until all branches finish", () => {
    const script = renderPage("test").match(/<script>([\s\S]*?)<\/script>/)[1];
    const graph = runInNewContext(script.slice(script.indexOf("function configuredGraph("), script.indexOf("// rows:")) +
        "\nconfiguredGraph", { esc: String });
    const stages = [stage("before", { status: "done" }), branch("a", { status: "done" }),
        branch("b", { status: "active", childSessionId: "child-b" }), stage("after")];
    const waiting = graph(stages, "a");
    assert.match(waiting, /Fan out: checks.*wf-parallel.*wf-branch.*A.*wf-branch.*B.*data-open-session="child-b".*wf-join">Join: all branches complete.*AFTER/);
    stages[2].status = "done";
    assert.match(graph(stages), /wf-join done">Join: all branches complete/);
    assert.doesNotMatch(graph([stage("linear")]), /wf-parallel|wf-join|Fan out/);
});
