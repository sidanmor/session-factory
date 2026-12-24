import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { PLAN_REQUESTED, trackRecommendedOption } from "../recommended-option.mjs";
import { DEFAULT_SETTINGS } from "../settings.mjs";

function fixture() {
    const session = new EventEmitter();
    const replies = [];
    const logs = [];
    const timers = new Map();
    let time = 1000;
    let settings = DEFAULT_SETTINGS;
    let success = true;
    session.log = (text) => logs.push(text);
    session.rpc = { ui: { handlePendingExitPlanMode: async (response) => {
        replies.push(response);
        return { success };
    } } };
    const tracker = trackRecommendedOption(session, async () => settings, {
        now: () => time,
        schedule: (fn, ms) => {
            const id = Symbol();
            timers.set(id, { fn, at: time + ms });
            return id;
        },
        unschedule: (id) => timers.delete(id),
    });
    return {
        session, replies, logs, tracker,
        setTimeoutSeconds: (seconds) => { settings = { recommendedOptionTimeoutSeconds: seconds }; },
        alreadyResolved: () => { success = false; },
        request: async (requestId, data = {}, agentId) => {
            session.emit(PLAN_REQUESTED, {
                agentId, data: { requestId, recommendedAction: "autopilot", actions: ["interactive", "autopilot"], ...data },
            });
            await setImmediate();
        },
        advance: async (ms) => {
            time += ms;
            for (const [id, timer] of timers) {
                if (timer.at > time) continue;
                timers.delete(id);
                await timer.fn();
            }
        },
    };
}

test("selects the exact recommendation after 60 seconds; setting changes affect only new prompts", async () => {
    const f = fixture();
    await f.request("first");
    assert.equal(f.tracker.deadline(), 61000);
    f.setTimeoutSeconds(5);
    await f.advance(59999);
    assert.deepEqual(f.replies, []);
    await f.advance(1);
    assert.deepEqual(f.replies, [{
        requestId: "first", response: { approved: true, selectedAction: "autopilot", autoApproveEdits: false },
    }]);
    assert.match(f.logs[0], /automatically selected autopilot/);
    await f.request("second");
    assert.equal(f.tracker.deadline(), 66000);
    await f.advance(4999);
    assert.equal(f.replies.length, 1);
    await f.advance(1);
    assert.equal(f.replies[1].requestId, "second");
});

test("does not submit manually completed, aborted, replaced, or raced requests twice", async () => {
    const f = fixture();
    await f.request("answered");
    f.session.emit("exit_plan_mode.completed", { data: { requestId: "answered" } });
    await f.request("aborted");
    f.session.emit("abort", {});
    await f.request("replaced");
    await f.request("raced");
    f.alreadyResolved();
    await f.advance(60000);
    await f.advance(60000);
    assert.deepEqual(f.replies.map(({ requestId }) => requestId), ["raced"]);
    assert.deepEqual(f.logs, []);
    assert.equal(f.tracker.deadline(), null);
});

test("skips disabled or ineligible requests and leaves permission prompts alone", async () => {
    const f = fixture();
    f.setTimeoutSeconds(0);
    await f.request("off");
    f.setTimeoutSeconds(1);
    await f.advance(60000);
    await f.request("missing", { recommendedAction: undefined });
    await f.request("unavailable", { actions: ["interactive"] });
    await f.request("child", {}, "child-agent");
    f.session.emit("permission.requested", { data: { requestId: "permission" } });
    f.session.emit("user_input.requested", { data: { requestId: "question" } });
    await f.advance(60000);
    assert.deepEqual(f.replies, []);
    assert.equal(f.tracker.deadline(), null);
});
