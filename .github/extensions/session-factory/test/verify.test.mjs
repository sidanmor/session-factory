import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    MissionFlowError,
    bindParallelBranch,
    completeConfiguredStage,
    configuredStagePrompt,
    configuredStageVerifySpec,
    confirmConfiguredDispatch,
    editConfiguredRun,
    parallelBranches,
    prepareConfiguredStage,
    recordConfiguredStageVerification,
    recordStepVerification,
    reportParallelBranch,
    setPlan,
    startConfiguredRun,
    stepVerifySpec,
    updateStep,
} from "../store.mjs";
import { normalizeCustomStage } from "../stage-catalog.mjs";
import { findConfiguration, listConfigurationSources, normalizeConfiguration } from "../configurations.mjs";
import {
    approveVerifyCommand, isVerifyApproved, outputTail, pickWorkingDirectory, runVerifyCommand,
    skippedVerification, VERIFY_SKIPPED, verifyApprovalKey,
} from "../verify.mjs";

const node = `"${process.execPath}"`;
const pass = (command) => ({ command, exitCode: 0, ok: true, timedOut: false, durationMs: 12, output: "ok", at: "2026-01-01T00:00:00.000Z" });
const fail = (command) => ({ command, exitCode: 1, ok: false, timedOut: false, durationMs: 12, output: "1 failing", at: "2026-01-01T00:00:00.000Z" });

async function withScript(fn) {
    const dir = await mkdtemp(join(tmpdir(), "sf-verify-"));
    await writeFile(join(dir, "check.js"), [
        "console.log('cwd=' + process.cwd());",
        "for (let i = 0; i < 30; i++) console.log('line ' + i);",
        "if (process.argv[2] === 'hang') setTimeout(() => {}, 60000);",
        "else process.exit(Number(process.argv[2] ?? 0));",
    ].join("\n"));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}

test("runVerifyCommand runs in cwd and records exit code and output tail", async () => {
    await withScript(async (dir) => {
        const ok = await runVerifyCommand(`${node} check.js 0`, { cwd: dir });
        assert.equal(ok.ok, true);
        assert.equal(ok.exitCode, 0);
        assert.equal(ok.timedOut, false);
        assert.match(ok.output, /line 29$/);
        assert.doesNotMatch(ok.output, /cwd=/, "only the tail is kept");

        const bad = await runVerifyCommand(`${node} check.js 3`, { cwd: dir });
        assert.equal(bad.ok, false);
        assert.equal(bad.exitCode, 3);

        const where = await runVerifyCommand(`${node} -p "process.cwd()"`, { cwd: dir });
        assert.equal(where.output.trim(), await realpath(dir).catch(() => dir));
    });
});

test("runVerifyCommand fails on timeout", async () => {
    await withScript(async (dir) => {
        const result = await runVerifyCommand(`${node} check.js hang`, { cwd: dir, timeoutMs: 500 });
        assert.equal(result.ok, false);
        assert.equal(result.timedOut, true);
        assert.equal(result.exitCode, null);
        assert.match(result.output, /timed out/);
    });
});

test("outputTail keeps the last lines within the character limit", () => {
    const text = Array.from({ length: 50 }, (_, i) => `row ${i}`).join("\n");
    assert.equal(outputTail(text, 2000, 3), "row 47\nrow 48\nrow 49");
    assert.equal(outputTail("x".repeat(50), 10).length, 10);
});

test("steps carry verify commands through set_plan and update_step", () => {
    let s = setPlan(null, { mission: "M", steps: [{ title: "Tests pass", verify: "npm test" }, "Docs"] });
    assert.equal(s.steps[0].verify, "npm test");
    assert.equal(s.steps[1].verify, undefined);
    s = setPlan(s, { mission: "M", steps: ["Tests pass", "Docs"] });
    assert.equal(s.steps[0].verify, "npm test", "a plain title keeps the verify command");
    s = setPlan(s, { mission: "M", steps: ["Tests pass", { title: "Docs", verify: "npm run lint" }] });
    assert.equal(stepVerifySpec(s, { step: 2 }).command, "npm run lint");
    assert.equal(stepVerifySpec(s, { step: 2, verify: "" }), null);
    s = updateStep(s, { step: 2, status: "active", verify: "" });
    assert.equal(s.steps[1].verify, undefined);
});

test("a step with a verify command is done only with a passing run of that command", () => {
    const s = setPlan(null, { mission: "M", steps: [{ title: "Tests pass", verify: "npm test" }] });
    assert.throws(() => updateStep(s, { step: 1, status: "done", evidence: "I ran it" }), /Session Factory must run it/);
    assert.throws(() => updateStep(s, { step: 1, status: "done", verification: pass("npm run other") }), MissionFlowError);
    assert.throws(() => updateStep(s, { step: 1, status: "done", verification: fail("npm test") }), /verification failed.*exited 1/);
    const done = updateStep(s, { step: 1, status: "done", verification: pass("npm test") });
    assert.equal(done.steps[0].status, "done");
    assert.equal(done.steps[0].verification.exitCode, 0);
    assert.equal(done.steps[0].verification.ok, true);
    assert.match(done.steps[0].evidence, /Verify `npm test` exited 0/);
    const withEvidence = updateStep(s, { step: 1, status: "done", evidence: "42 tests passed", verification: pass("npm test") });
    assert.equal(withEvidence.steps[0].evidence, "42 tests passed");
});

test("a failed step verification is recorded without changing status; a new command clears it", () => {
    let s = setPlan(null, { mission: "M", steps: [{ title: "Tests pass", verify: "npm test" }] });
    s = updateStep(s, { step: 1, status: "active" });
    s = recordStepVerification(s, { step: 1 }, fail("npm test"));
    assert.equal(s.steps[0].status, "active");
    assert.equal(s.steps[0].verification.ok, false);
    assert.equal(s.steps[0].verification.output, "1 failing");
    assert.equal(s.activity.at(-1).kind, "verify");
    assert.equal(recordStepVerification(s, { step: 1 }, fail("other")), s, "results for another command are ignored");
    s = setPlan(s, { mission: "M", steps: [{ title: "Tests pass", verify: "npm run test:ci" }] });
    assert.equal(s.steps[0].verification, undefined);
});

const verifiedConfig = {
    id: "verified", name: "Verified", revision: 1,
    stages: [
        { id: "build", title: "Build", instructions: "Build it.", completionCriterion: "It builds.", verify: "npm run build" },
        { id: "ship", title: "Ship", instructions: "Ship it.", completionCriterion: "It shipped." },
    ],
};

test("configured stages pin a verify command and require a passing run to complete", () => {
    let state = startConfiguredRun(null, verifiedConfig, { mission: "Ship", runId: "run-1", attemptId: "a1" });
    state = confirmConfiguredDispatch(state, "a1");
    const stage = state.run.stages[0];
    assert.equal(stage.dispatchSnapshot.verify, "npm run build");
    assert.match(configuredStagePrompt(state.run, stage), /Verify command: `npm run build`/);
    const ids = { stageId: "build", attemptId: "a1" };
    assert.equal(configuredStageVerifySpec(state, ids).command, "npm run build");
    assert.equal(configuredStageVerifySpec(state, { stageId: "build", attemptId: "stale" }), null);

    assert.throws(() => completeConfiguredStage(state, { ...ids, evidence: "Built." }), /Session Factory must run it/);
    assert.throws(() => completeConfiguredStage(state, { ...ids, evidence: "Built.", verification: fail("npm run build") }), /verification failed/);

    const failed = recordConfiguredStageVerification(state, ids, fail("npm run build"));
    assert.equal(failed.run.stages[0].status, "active");
    assert.equal(failed.run.stages[0].verification.ok, false);

    const done = completeConfiguredStage(failed, { ...ids, evidence: "Built.", verification: pass("npm run build") });
    assert.equal(done.run.stages[0].status, "done");
    assert.equal(done.run.stages[0].verification.ok, true);
    assert.equal(done.run.stages[0].attemptHistory.at(-1).verification.exitCode, 0);
    assert.equal(done.run.currentStageId, "ship");
    assert.equal(configuredStageVerifySpec(done, { stageId: "ship", attemptId: "a1" }), null);

    const editable = done.run.stages.map(({ id, title, instructions, completionCriterion, verify }) => ({ id, title, instructions, completionCriterion, verify }));
    assert.throws(() => editConfiguredRun(done, [{ ...editable[0], verify: "true" }, editable[1]]), /Completed stages \(including skipped stages\) cannot be changed/);
    const edited = editConfiguredRun(done, [editable[0], { ...editable[1], verify: "npm run smoke" }]);
    assert.equal(edited.run.stages[1].verify, "npm run smoke");
});

test("custom stages and legacy configurations keep an optional verify command", () => {
    const stage = normalizeCustomStage({ title: "Dev deploy", instructions: "Deploy.", completionCriterion: "Healthy.", verify: "  curl -f http://dev/health  " });
    assert.equal(stage.verify, "curl -f http://dev/health");
    assert.equal(normalizeCustomStage({ title: "No verify", instructions: "x", completionCriterion: "y" }).verify, undefined);
    assert.throws(() => normalizeCustomStage({ title: "Long", instructions: "x", completionCriterion: "y", verify: "x".repeat(501) }), /500 characters/);
    const config = normalizeConfiguration({ name: "Legacy", stages: [{ id: "custom-a", title: "A", instructions: "x", completionCriterion: "y", verify: "make check" }] });
    assert.equal(config.stages[0].verify, "make check");
});

// ---- (1) Repository-sourced commands need a one-time approval ----

async function withTempDir(fn) {
    const dir = await mkdtemp(join(tmpdir(), "sf-verify-"));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}

test("approvals are keyed by the exact command and source file", async () => {
    await withTempDir(async (dir) => {
        const file = join(dir, "verify-approvals.json");
        const source = join(dir, ".github", "session-factory.json");
        assert.equal(await isVerifyApproved("npm test", source, file), false);
        await approveVerifyCommand("npm test", source, file);
        assert.equal(await isVerifyApproved("npm test", source, file), true);
        assert.equal(await isVerifyApproved("npm test -- --all", source, file), false, "a changed command needs approval again");
        assert.equal(await isVerifyApproved("npm test", join(dir, "other.json"), file), false, "another file needs its own approval");
        assert.notEqual(verifyApprovalKey("a", "b\nc"), verifyApprovalKey("a\nb", "c"));
        await assert.rejects(() => approveVerifyCommand("npm test", null, file), /repository files/);
    });
});

test("repository stages carry their source file into a run; edits drop it when the command changes", async () => {
    await withTempDir(async (repoRoot) => {
        const shared = join(repoRoot, ".github", "session-factory.json");
        const alice = join(repoRoot, ".github", "session-factory", "alice", "stages.json");
        await mkdir(join(repoRoot, ".github", "session-factory", "alice"), { recursive: true });
        await writeFile(shared, JSON.stringify({
            version: 1,
            customStages: [{ id: "custom-smoke", title: "Smoke", instructions: "Run smoke.", completionCriterion: "Green.", verify: "npm run smoke", verifyTimeoutSeconds: 300, verifySource: "spoofed" }],
            configurations: [{ id: "config-a", name: "A", stageIds: ["custom-smoke", "custom-alice-lint"] }],
        }));
        await writeFile(alice, JSON.stringify({ version: 1, stages: [
            { id: "custom-alice-lint", title: "Lint", instructions: "Lint.", completionCriterion: "Clean.", after: "custom-smoke", verify: "npm run lint" },
        ] }));
        const options = { repoRoot, personalFile: join(repoRoot, "personal.json") };
        const { stageCatalog } = await listConfigurationSources(options);
        assert.equal(stageCatalog.find((stage) => stage.id === "custom-smoke").verifySource, shared, "the file path wins over any value in the file");
        assert.equal(stageCatalog.find((stage) => stage.id === "custom-alice-lint").verifySource, alice);

        const configuration = await findConfiguration("config-a", options);
        let state = startConfiguredRun(null, configuration, { mission: "Ship", runId: "r", attemptId: "a1" });
        state = confirmConfiguredDispatch(state, "a1");
        const spec = configuredStageVerifySpec(state, { stageId: "custom-smoke", attemptId: "a1" });
        assert.deepEqual(spec, { command: "npm run smoke", timeoutSeconds: 300, source: shared });
        assert.match(configuredStagePrompt(state.run, state.run.stages[0]), /approves it in Session Flow/);

        const editable = state.run.stages.map(({ id, title, instructions, completionCriterion, verify, verifyTimeoutSeconds }) =>
            ({ id, title, instructions, completionCriterion, verify, verifyTimeoutSeconds }));
        const kept = editConfiguredRun(state, editable.map((stage) => ({ ...stage, verifySource: "agent-supplied" })));
        assert.equal(kept.run.stages[1].verifySource, alice, "an unchanged command keeps its repository source");
        const changed = editConfiguredRun(state, [editable[0], { ...editable[1], verify: "npm run lint:fix" }]);
        assert.equal(changed.run.stages[1].verifySource, undefined, "a user/agent edited command is no longer repository-sourced");
    });
});

test("an unapproved repository command is recorded as not run and does not block completion", () => {
    const config = { id: "c", name: "C", revision: 1, stages: [
        { id: "smoke", title: "Smoke", instructions: "x", completionCriterion: "y", verify: "npm run smoke", verifySource: "/repo/.github/session-factory.json" },
    ] };
    let state = startConfiguredRun(null, config, { mission: "M", runId: "r", attemptId: "a1" });
    state = confirmConfiguredDispatch(state, "a1");
    const ids = { stageId: "smoke", attemptId: "a1" };
    const skipped = skippedVerification("npm run smoke", VERIFY_SKIPPED.awaitingApproval, { source: "/repo/.github/session-factory.json" });
    const done = completeConfiguredStage(state, { ...ids, evidence: "Checked manually.", verification: skipped });
    assert.equal(done.run.status, "completed");
    assert.equal(done.run.stages[0].verification.skipped, "awaiting-approval");
    assert.equal(done.run.stages[0].verification.ok, false);
    assert.equal(done.run.stages[0].verification.source, "/repo/.github/session-factory.json");
    assert.throws(() => completeConfiguredStage(state, { ...ids, evidence: "x", verification: skippedVerification("other", VERIFY_SKIPPED.awaitingApproval) }), MissionFlowError);
});

// ---- (2) Working directory is resolved, never guessed ----

test("pickWorkingDirectory returns the first existing directory or null", async () => {
    await withTempDir(async (dir) => {
        const file = join(dir, "file.txt");
        await writeFile(file, "x");
        assert.equal(await pickWorkingDirectory([undefined, null, "", 42, join(dir, "missing"), file, dir]), dir);
        assert.equal(await pickWorkingDirectory([undefined, join(dir, "missing"), file]), null);
    });
});

test("a step verify skipped for no working directory allows done only with agent evidence", () => {
    let s = setPlan(null, { mission: "M", steps: [{ title: "Tests pass", verify: "npm test" }] });
    const skipped = skippedVerification("npm test", VERIFY_SKIPPED.noWorkingDirectory);
    assert.throws(() => updateStep(s, { step: 1, status: "done", verification: skipped }), /requires `evidence`/);
    s = updateStep(s, { step: 1, status: "done", evidence: "Ran npm test manually: 42 passing.", verification: skipped });
    assert.equal(s.steps[0].status, "done");
    assert.equal(s.steps[0].verification.skipped, "no-working-directory");
    assert.match(s.activity.at(-1).text, /verify not run/);
});

// ---- (3) verifyTimeoutSeconds ----

test("verifyTimeoutSeconds defaults to 120, accepts 1..900 and is pinned with the stage attempt", () => {
    let s = setPlan(null, { mission: "M", steps: [{ title: "A", verify: "npm test" }, { title: "B", verify: "make", verifyTimeoutSeconds: 900 }] });
    assert.equal(stepVerifySpec(s, { step: 1 }).timeoutSeconds, 120);
    assert.equal(stepVerifySpec(s, { step: 2 }).timeoutSeconds, 900);
    assert.equal(stepVerifySpec(s, { step: 1, verifyTimeoutSeconds: 30 }).timeoutSeconds, 30);
    s = updateStep(s, { step: 1, status: "active", verifyTimeoutSeconds: 45 });
    assert.equal(s.steps[0].verifyTimeoutSeconds, 45);
    for (const bad of [0, 901, 1.5, "abc"]) {
        assert.throws(() => setPlan(null, { mission: "M", steps: [{ title: "A", verify: "x", verifyTimeoutSeconds: bad }] }), /1 to 900/);
        assert.throws(() => normalizeCustomStage({ title: "T", instructions: "x", completionCriterion: "y", verify: "x", verifyTimeoutSeconds: bad }), /1 to 900/);
    }
    assert.equal(normalizeCustomStage({ title: "T", instructions: "x", completionCriterion: "y", verify: "x", verifyTimeoutSeconds: 600 }).verifyTimeoutSeconds, 600);
    assert.equal(normalizeConfiguration({ name: "L", stages: [{ id: "custom-a", title: "A", instructions: "x", completionCriterion: "y", verify: "x", verifyTimeoutSeconds: 10 }] }).stages[0].verifyTimeoutSeconds, 10);

    let state = startConfiguredRun(null, { id: "c", name: "C", revision: 1, stages: [
        { id: "build", title: "Build", instructions: "x", completionCriterion: "y", verify: "npm run build", verifyTimeoutSeconds: 600 },
    ] }, { mission: "M", runId: "r", attemptId: "a1" });
    state = confirmConfiguredDispatch(state, "a1");
    assert.equal(state.run.stages[0].dispatchSnapshot.verifyTimeoutSeconds, 600);
    assert.equal(configuredStageVerifySpec(state, { stageId: "build", attemptId: "a1" }).timeoutSeconds, 600);
    assert.match(configuredStagePrompt(state.run, state.run.stages[0]), /timeout 600s/);
});

test("verify belongs to the parent step: sub-step updates never run it, and estimates and sub-steps are kept", () => {
    let state = setPlan(null, { mission: "Ship", steps: [
        { title: "Test", verify: "npm test", verifyTimeoutSeconds: 45, estimateMinutes: 10, subSteps: ["Unit", "E2E"] },
    ] });
    assert.deepEqual(state.steps[0].subSteps.map((s) => s.title), ["Unit", "E2E"]);
    assert.equal(state.steps[0].estimateMinutes, 10);
    assert.deepEqual(stepVerifySpec(state, { step: 1, status: "done" }), { command: "npm test", timeoutSeconds: 45, source: null });
    assert.equal(stepVerifySpec(state, { step: 1, subStep: 1, status: "done" }), null);
    state = updateStep(state, { step: 1, subStep: 1, status: "done", evidence: "unit green" });
    assert.equal(state.steps[0].subSteps[0].status, "done");
    assert.equal(state.steps[0].verification, undefined);
    assert.throws(() => updateStep(state, { step: 1, subStep: 2, status: "active", verify: "npm run e2e" }), /belong to a step, not a sub-step/);
    assert.throws(() => updateStep(state, { step: 1, status: "done", evidence: "x" }), /must run it/);
    assert.equal(recordStepVerification(state, { step: 1, subStep: 2 }, fail("npm test")), state);

    state = setPlan(state, { mission: "Ship", steps: ["Test"] });
    assert.equal(state.steps[0].verify, "npm test", "a plain title keeps verify, estimate and sub-steps");
    assert.equal(state.steps[0].estimateMinutes, 10);
    assert.equal(state.steps[0].subSteps.length, 2);
    state = setPlan(state, { mission: "Ship", steps: [{ title: "Test", verify: "", estimateMinutes: null }] });
    assert.equal(state.steps[0].verify, undefined);
    assert.equal(state.steps[0].verifyTimeoutSeconds, 45, "verifyTimeoutSeconds is only changed when supplied");
    assert.equal(state.steps[0].estimateMinutes, undefined);
});

test("condition-skipped stages never run or keep a verify result", () => {
    const stage = { id: "smoke", title: "Smoke", instructions: "Smoke", completionCriterion: "Healthy",
        verify: "npm run smoke", when: { type: "env", name: "RUN_SMOKE" } };
    let state = startConfiguredRun(null, { id: "c", name: "Flow", stages: [stage, { ...stage, id: "next", title: "Next", when: undefined }] },
        { runId: "run", attemptId: "one" });
    state.run.stages[0].verification = fail("npm run smoke");
    state = prepareConfiguredStage(state, "one", undefined, new Map([["smoke", "RUN_SMOKE is not set."]]));
    const skipped = state.run.stages[0];
    assert.equal(skipped.status, "skipped");
    assert.equal(skipped.verification, undefined);
    assert.equal(configuredStageVerifySpec(state, { stageId: "smoke", attemptId: "one" }), null);
    assert.throws(() => completeConfiguredStage(state, { stageId: "smoke", attemptId: "one", evidence: "x", verification: pass("npm run smoke") }),
        /does not match the active stage attempt/);
    assert.equal(state.run.currentStageId, "next");
});

test("each parallel branch runs its own pinned verify; a failing verify fails only that branch", () => {
    const branch = (id, fields = {}) => ({ id, title: id.toUpperCase(), instructions: `Run ${id}.`, completionCriterion: `${id} passes.`,
        parallelGroup: "checks", ...fields });
    let state = startConfiguredRun(null, { id: "c", name: "Flow", stages: [
        branch("a", { verify: "npm run a", verifyTimeoutSeconds: 30 }), branch("b", { verify: "npm run b" }),
        { id: "join", title: "Join", instructions: "Join.", completionCriterion: "Joined." },
    ] }, { runId: "run", attemptId: "first" });
    const prompts = parallelBranches(state.run).map((s) => configuredStagePrompt(state.run, s, { parentSessionId: "parent" }));
    assert.match(prompts[0], /Verify command: `npm run a` \(timeout 30s\).*this branch session's working directory.*branch failure/);
    state = bindParallelBranch(state, "first", "child-a");
    state = bindParallelBranch(state, "first:1", "child-b");
    assert.deepEqual(configuredStageVerifySpec(state, { stageId: "a", attemptId: "first" }, "child-a"),
        { command: "npm run a", timeoutSeconds: 30, source: null });
    assert.equal(configuredStageVerifySpec(state, { stageId: "a", attemptId: "first" }, "child-b"), null, "a branch never runs a sibling's command");
    assert.equal(configuredStageVerifySpec(state, { stageId: "a", attemptId: "first" }), null);

    const report = (stageId, attemptId) => ({ stageId, attemptId, outcome: "completed", evidence: `${stageId} done` });
    assert.throws(() => reportParallelBranch(state, report("a", "first"), "child-a"), /must run it/);
    state = reportParallelBranch(state, { ...report("a", "first"), verification: fail("npm run a") }, "child-a");
    const a = state.run.stages[0];
    assert.equal(a.status, "blocked");
    assert.match(a.lastFailure.evidence, /^Verify failed: Verify `npm run a` exited 1/);
    assert.equal(a.verification.exitCode, 1);
    state = reportParallelBranch(state, { ...report("b", "first:1"), verification: pass("npm run b") }, "child-b");
    const b = state.run.stages[1];
    assert.equal(b.status, "done");
    assert.equal(b.attemptHistory.at(-1).verification.command, "npm run b");
    assert.equal(b.attemptHistory.at(-1).childSessionId, "child-b");
    assert.equal(state.run.status, "paused", "the failed branch pauses the run once its sibling reports");
});
