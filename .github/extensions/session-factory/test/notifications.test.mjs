import { test } from "node:test";
import assert from "node:assert/strict";
import { desktopNotifier, notificationEvents, notifyTransitions, webhookNotifier } from "../notifications.mjs";
import { validateState } from "../schema.mjs";
import {
    approveConfiguredStage, completeConfiguredStage, failConfiguredStage, recordTurnEnd,
    setBlocker, setPlan, STALL_TURNS, startConfiguredRun, updateStep,
} from "../store.mjs";

const reloaded = (state) => validateState(JSON.parse(JSON.stringify(state))).state;

test("a stall notifies on threshold crossing, not every turn, and can recur", () => {
    let state = setPlan(null, { mission: "Notifications", steps: ["Work", "Verify"] });
    state = updateStep(state, { step: 1, status: "active" });
    const turn = (state) => recordTurnEnd(state, { outcome: "completed" });
    state = turn(state); // Consume the turn that updated the plan.
    for (let i = 1; i < STALL_TURNS; i++) {
        const next = turn(state);
        assert.deepEqual(notificationEvents(state, next), []);
        state = next;
    }
    const stalled = turn(state);
    assert.deepEqual(notificationEvents(state, stalled), ["stalled"]);
    assert.deepEqual(notificationEvents(reloaded(stalled), turn(reloaded(stalled))), []);
    state = updateStep(stalled, { step: 1, status: "active" });
    state = turn(state);
    for (let i = 1; i < STALL_TURNS; i++) state = turn(state);
    assert.deepEqual(notificationEvents(state, turn(state)), ["stalled"]);
});

test("repeated and renumbered blockers are quiet, but clearing rearms the alert", () => {
    const state = setPlan(null, { mission: "Notifications", steps: ["Work", "Verify"] });
    const blocked = setBlocker(state, { step: 1, reason: "Missing approval" });
    assert.deepEqual(notificationEvents(state, blocked), ["blocker"]);
    const saved = reloaded(blocked);
    assert.deepEqual(notificationEvents(saved, setBlocker(saved, { step: 1, reason: "Missing approval" })), []);
    const reordered = setPlan(blocked, { mission: "Notifications", steps: ["Verify", "Work"] });
    assert.deepEqual(notificationEvents(blocked, reordered), []);
    const cleared = setBlocker(reordered, { reason: "" });
    assert.deepEqual(notificationEvents(reordered, cleared), []);
    assert.deepEqual(notificationEvents(cleared, setBlocker(cleared, { step: 2, reason: "Missing approval" })), ["blocker"]);
});

test("each approval wait and failed attempt notifies, including retries", () => {
    const stage = (id, extra) => ({ id, title: id, instructions: "Do the work", completionCriterion: "Verified", ...extra });
    const running = startConfiguredRun(null, {
        id: "flow", name: "Flow", stages: [
            stage("start"), stage("gate", { manualApproval: true }), stage("work", { retryTargetId: "gate" }),
        ],
    }, { runId: "run", attemptId: "first" });
    const waiting = completeConfiguredStage(running, { stageId: "start", attemptId: "first", evidence: "Ready" });
    assert.deepEqual(notificationEvents(running, waiting), ["approval"]);
    assert.deepEqual(notificationEvents(reloaded(waiting), structuredClone(waiting)), []);
    const attempt = approveConfiguredStage(waiting, "second");
    const retry = failConfiguredStage(attempt, { stageId: "work", attemptId: "second", evidence: "Check failed" });
    assert.deepEqual(notificationEvents(attempt, retry), ["approval", "failure"]);
    const saved = reloaded(retry);
    assert.deepEqual(notificationEvents(saved, recordTurnEnd(saved, { outcome: "completed" })), []);
    const retryAttempt = approveConfiguredStage(retry, "third");
    const failedAgain = failConfiguredStage(retryAttempt, { stageId: "work", attemptId: "third", evidence: "Check failed again" });
    assert.deepEqual(notificationEvents(retryAttempt, failedAgain), ["approval", "failure"]);
});

test("a run starting at an approval gate alerts again when it advances directly to another gate", () => {
    const gate = (id) => ({ id, title: id, instructions: "Review", completionCriterion: "Approved", manualApproval: true });
    const first = startConfiguredRun(null, {
        id: "flow", name: "Flow", stages: [gate("first-gate"), gate("second-gate")],
    }, { runId: "run", attemptId: "first" });
    assert.deepEqual(notificationEvents(null, first), ["approval"]);
    const second = approveConfiguredStage(reloaded(first), "second");
    assert.deepEqual(notificationEvents(first, second), ["approval"]);
    assert.deepEqual(notificationEvents(reloaded(second), second), []);
});

test("delivery is opt-in and transports fail independently without logging secrets", async () => {
    const state = setPlan(null, { mission: "Notifications", steps: ["Work"] });
    const blocked = setBlocker(state, { reason: "Private evidence" });
    const url = "https://example.test/hooks?token=private";
    const sent = [];
    const warnings = [];
    const delivery = {
        desktop: () => { throw new Error(url); },
        webhook: (target) => (message) => sent.push({ target, ...message }),
        warn: (message) => warnings.push(message),
    };
    await notifyTransitions(state, blocked, { ...delivery, loadSettings: () => ({ webhookUrl: url }) });
    assert.deepEqual(sent, []);
    assert.deepEqual(warnings, []);
    await notifyTransitions(state, blocked, {
        ...delivery, loadSettings: () => ({ notifyDesktop: true, notifyWebhook: true, webhookUrl: url }),
    });
    assert.deepEqual(sent.map(({ target, event }) => ({ target, event })), [{ target: url, event: "blocker" }]);
    assert.doesNotMatch(sent[0].text, /Private evidence/);
    assert.deepEqual(warnings, ["session-factory: desktop notification delivery failed (blocker)."]);
});

test("desktop transports pass text as data and webhook sends a Teams card without following redirects", async () => {
    const text = "'; example <>&";
    for (const [platform, command] of [["win32", "powershell.exe"], ["darwin", "osascript"], ["linux", "notify-send"]]) {
        await desktopNotifier({ platform, exec: (file, args, options) => {
            assert.equal(file, command);
            assert.ok(options.timeout > 0);
            if (platform === "win32") {
                assert.equal(options.env.SESSION_FACTORY_TOAST, text);
                assert.ok(!args.join(" ").includes(text));
            } else {
                assert.ok(args.includes(text));
            }
        } })({ text });
    }
    const url = "https://example.test/hook";
    const webhook = webhookNotifier(url, async (target, request) => {
        assert.equal(target, url);
        assert.equal(request.method, "POST");
        assert.equal(request.redirect, "error");
        assert.ok(request.signal instanceof AbortSignal);
        const body = JSON.parse(request.body);
        assert.equal(body.attachments[0].content.body[1].text, text);
        return new Response("unavailable", { status: 503 });
    });
    await assert.rejects(webhook({ text }), /HTTP 503/);
});
