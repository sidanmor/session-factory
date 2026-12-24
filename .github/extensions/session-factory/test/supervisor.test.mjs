import assert from "node:assert/strict";
import { test } from "node:test";
import { carryLinks, createDraft, emptyState, recordPrompt, recordToolActivity, recordTurnEnd, setPlan, updateStep } from "../store.mjs";
import {
    isSupervisorRequest, recommendSupervisorAction, reviewSupervisorTurn, shouldReviewSupervisorTurn,
    SUPERVISOR_PREFIX, supervisorSnapshot,
} from "../supervisor.mjs";

function mission() {
    const state = setPlan(null, { mission: "Ship the fix", steps: ["Implement the fix", "Run focused tests"] });
    return recordTurnEnd(updateStep(state, { step: 1, status: "done", evidence: "Fix implemented." }), { outcome: "completed" });
}

function fixture(state = mission()) {
    const sent = [];
    const ui = {
        agentTurnActive: false,
        processing: false,
        pendingUserInputRequests: [],
        pendingElicitationRequests: [],
        pendingExitPlanModeRequests: [],
    };
    const permissions = { items: [] };
    const options = {
        requestId: "original-request",
        isCurrent: () => true,
        updateState: async (update) => { state = update(state); },
        rpc: {
            mode: { get: async () => "interactive" },
            ui: { snapshot: async () => ui },
            permissions: { pendingRequests: async () => permissions },
        },
        send: async (message) => { sent.push(message); return "follow-up-message"; },
    };
    return { options, sent, ui, permissions, state: () => state };
}

test("Suggest finds unfinished validation; stalled steps and blockers get distinct recommendations", async () => {
    const f = fixture();
    await reviewSupervisorTurn(f.options);
    assert.equal(f.sent.length, 0);
    assert.equal(supervisorSnapshot(f.state()).recommendation.kind, "verify");
    assert.equal(supervisorSnapshot(f.state()).recommendation.step, 2);

    let stalled = updateStep(mission(), { step: 2, status: "active" });
    for (let i = 0; i < 3; i++) {
        stalled = recordTurnEnd(recordPrompt(stalled, "Check progress"), { outcome: "completed" });
    }
    assert.equal(recommendSupervisorAction(stalled).kind, "stalled");
    assert.equal(recommendSupervisorAction({ ...stalled, blocker: { reason: "Waiting for input" } }).kind, "blocked");
    assert.equal(recommendSupervisorAction({ ...stalled, supervisorMode: "off" }), null);
    assert.equal(recommendSupervisorAction(recordTurnEnd(stalled, { outcome: "interrupted" })), null);
    assert.equal(recommendSupervisorAction(updateStep(stalled, { step: 2, status: "done", evidence: "Passed" })), null);
});

test("live check alerts follow open PRs on the active step and respect Off", async () => {
    const pr = "https://github.com/example/project/pull/1";
    const closed = "https://github.com/example/project/pull/2";
    const unrelated = "https://github.com/example/project/pull/3";
    const statuses = {
        [pr]: { kind: "pr", state: "open", checks: "failing" },
        [closed]: { kind: "pr", state: "closed", checks: "failing" },
        [unrelated]: { kind: "pr", state: "open", checks: "failing" },
    };
    const state = recordToolActivity(updateStep(mission(), { step: 2, status: "active" }), { links: [pr, closed] });
    const f = fixture(state);
    await reviewSupervisorTurn(f.options);
    const live = supervisorSnapshot(f.state(), statuses);
    assert.deepEqual(live.checkAlert, { step: 2, title: "Run focused tests", links: [pr] });
    assert.equal(live.recommendation.kind, "verify");
    assert.equal(supervisorSnapshot(state, { ...statuses, [pr]: { ...statuses[pr], checks: "passing" } }).checkAlert, undefined);
    assert.deepEqual(supervisorSnapshot({ ...state, supervisorMode: "off" }, statuses), { mode: "off" });
    assert.equal(supervisorSnapshot(updateStep(state, { step: 2, status: "done", evidence: "Passed" }), statuses).checkAlert, undefined);
});

test("Guide sends one bounded, non-user message even when idle is processed twice", async () => {
    const f = fixture({ ...mission(), supervisorMode: "guide" });
    await Promise.all([reviewSupervisorTurn(f.options), reviewSupervisorTurn(f.options)]);
    assert.equal(f.sent.length, 1);
    const message = f.sent[0];
    assert.equal(message.source, "system");
    assert.equal(message.mode, "enqueue");
    assert.ok(message.displayPrompt.startsWith(SUPERVISOR_PREFIX));
    assert.match(message.prompt, /smallest validation check still missing/);
    assert.match(message.prompt, /Do not execute the next step/);
    assert.equal(supervisorSnapshot(f.state()).recommendation.delivery, "sent");
    assert.equal(f.state().steps[1].status, "pending");

    const newMission = setPlan(f.state(), { mission: "New goal", steps: ["Plan it"], newMission: true });
    assert.deepEqual(supervisorSnapshot(newMission), { mode: "guide" });
    const firstDraft = carryLinks({ ...emptyState(), supervisorMode: "off" }, createDraft(["First request"]));
    assert.equal(supervisorSnapshot(firstDraft).mode, "off");
    assert.equal(supervisorSnapshot(recordPrompt(f.state(), "A different request")).recommendation, undefined);
    assert.equal(recordPrompt(f.state(), "A different request").activity.filter(({ kind }) => kind === "supervisor").length, 1);
});

test("Guide yields to other work, gates, and configured runs", async () => {
    for (const block of [
        (f) => { f.ui.processing = true; },
        (f) => { f.ui.pendingExitPlanModeRequests.push({}); },
        (f) => { f.ui.pendingElicitationRequests.push({}); },
        (f) => { f.ui.pendingUserInputRequests.push({}); },
        (f) => { f.permissions.items.push({}); },
        (f) => { f.options.rpc.mode.get = async () => "plan"; },
    ]) {
        const f = fixture({ ...mission(), supervisorMode: "guide" });
        block(f);
        await reviewSupervisorTurn(f.options);
        assert.equal(f.sent.length, 0);
        assert.equal(supervisorSnapshot(f.state()).recommendation.delivery, "held");
    }
    const f = fixture({ ...mission(), supervisorMode: "guide", run: { status: "awaiting_approval" } });
    await reviewSupervisorTurn(f.options);
    assert.equal(f.sent.length, 0);
    assert.equal(supervisorSnapshot(f.state()).recommendation.kind, "blocked");

    const finished = fixture({ ...mission(), supervisorMode: "guide", run: { status: "completed" } });
    await reviewSupervisorTurn({ ...finished.options, configuredTurn: true });
    assert.equal(finished.sent.length, 0);
    await reviewSupervisorTurn(finished.options);
    assert.equal(finished.sent.length, 1);
});

test("Guide rechecks new activity and mode changes and never retries an uncertain send", async () => {
    for (const invalidate of [
        (f) => { f.options.isCurrent = () => false; },
        (f) => f.options.updateState((state) => ({ ...state, supervisorMode: "off" })),
        (f) => f.options.updateState((state) => ({ ...state, run: { status: "running" } })),
    ]) {
        const f = fixture({ ...mission(), supervisorMode: "guide" });
        let current = true;
        f.options.isCurrent = () => current;
        f.options.rpc.ui.snapshot = async () => {
            const check = f.options.isCurrent;
            await invalidate(f);
            if (check !== f.options.isCurrent) current = false;
            return f.ui;
        };
        await reviewSupervisorTurn(f.options);
        assert.equal(f.sent.length, 0);
    }
    const f = fixture({ ...mission(), supervisorMode: "guide" });
    let attempts = 0;
    f.options.send = async () => { attempts++; throw new Error("Connection closed"); };
    await assert.rejects(reviewSupervisorTurn(f.options), /Connection closed/);
    await reviewSupervisorTurn(f.options);
    assert.equal(attempts, 1);
    assert.equal(supervisorSnapshot(f.state()).recommendation.delivery, "unconfirmed");
});

test("Guide fails closed if the runtime cannot report pending permissions", async () => {
    const f = fixture({ ...mission(), supervisorMode: "guide" });
    f.options.rpc.permissions.pendingRequests = async () => ({});
    await assert.rejects(reviewSupervisorTurn(f.options), /approval state is unavailable/);
    assert.equal(f.sent.length, 0);
    assert.equal(supervisorSnapshot(f.state()).recommendation.delivery, "held");
});

test("Only original root user messages can trigger a supervisor review", () => {
    const data = { content: "Continue", messageId: "one", source: "user" };
    const internal = ["[Session Factory run]", "[Session Flow]"];
    assert.equal(isSupervisorRequest({ data }, internal), true);
    for (const event of [
        { data: { ...data, source: "system" } },
        { data: { ...data, source: "agent-example" } },
        { data: { ...data, isAutopilotContinuation: true } },
        { data: { ...data, content: `${SUPERVISOR_PREFIX} Review progress` } },
        { data: { ...data, content: "[Session Factory run] Check stage" } },
        { data: { ...data, content: "[Session Flow] Continue step" } },
        { data, agentId: "child" },
    ]) {
        assert.equal(isSupervisorRequest(event, internal), false);
    }
    assert.equal(shouldReviewSupervisorTurn("one", "one", "completed", "interactive"), true);
    assert.equal(shouldReviewSupervisorTurn("one", "two", "completed", "interactive"), false);
    assert.equal(shouldReviewSupervisorTurn("one", "one", "interrupted", "interactive"), false);
    assert.equal(shouldReviewSupervisorTurn("one", "one", "completed", "autopilot"), false);
});
