import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    MAX_ACTIVITY,
    MissionFlowError,
    contextReminder,
    loadState,
    missionFilePath,
    recordPrompt,
    recordTurnEnd,
    saveState,
    setBlocker,
    setPlan,
    summarize,
    updateStep,
} from "../store.mjs";

const plan = () => setPlan(null, { mission: "Ship feature", steps: ["Design", "Build", "Test"] });

test("setPlan creates a linear checklist with progress 0/n", () => {
    const s = summarize(plan());
    assert.equal(s.mission, "Ship feature");
    assert.deepEqual(s.steps.map((x) => [x.number, x.status]), [[1, "pending"], [2, "pending"], [3, "pending"]]);
    assert.deepEqual(s.progress, { done: 0, total: 3 });
    assert.equal(s.activeStep, null);
    assert.equal(s.activity.at(-1).kind, "plan");
});

test("setPlan rejects empty mission or steps", () => {
    assert.throws(() => setPlan(null, { mission: " ", steps: ["a"] }), MissionFlowError);
    assert.throws(() => setPlan(null, { mission: "m", steps: ["", "  "] }), MissionFlowError);
});

test("done requires evidence; a reply alone cannot complete a step", () => {
    const s = plan();
    assert.throws(() => updateStep(s, { step: 1, status: "done" }), /evidence/);
    const next = updateStep(s, { step: 1, status: "done", evidence: "design doc reviewed" });
    assert.deepEqual(summarize(next).progress, { done: 1, total: 3 });
});

test("only one step is active at a time", () => {
    let s = updateStep(plan(), { step: 1, status: "active" });
    s = updateStep(s, { step: 2, status: "active" });
    assert.deepEqual(s.steps.map((x) => x.status), ["pending", "active", "pending"]);
    assert.equal(summarize(s).activeStep.number, 2);
});

test("blocked step requires a note and sets/clears the blocker", () => {
    let s = plan();
    assert.throws(() => updateStep(s, { step: 2, status: "blocked" }), /note/);
    s = updateStep(s, { step: 2, status: "blocked", note: "waiting on API key" });
    assert.deepEqual([s.blocker.step, s.blocker.reason], [2, "waiting on API key"]);
    s = updateStep(s, { step: 2, status: "active" });
    assert.equal(s.blocker, null);
});

test("setBlocker with a step blocks it; empty reason clears and unblocks", () => {
    let s = setBlocker(plan(), { reason: "CI down", step: 3 });
    assert.equal(s.steps[2].status, "blocked");
    s = setBlocker(s, { reason: "" });
    assert.equal(s.blocker, null);
    assert.equal(s.steps[2].status, "pending");
});

test("invalid step numbers are rejected", () => {
    assert.throws(() => updateStep(plan(), { step: 4, status: "active" }), MissionFlowError);
    assert.throws(() => updateStep(null, { step: 1, status: "active" }), MissionFlowError);
});

test("revising a plan keeps status of unchanged steps and remaps the blocker", () => {
    let s = updateStep(plan(), { step: 1, status: "done", evidence: "ok" });
    s = updateStep(s, { step: 3, status: "blocked", note: "flaky" });
    s = setPlan(s, { mission: "Ship feature v2", steps: ["Design", "Docs", "Build", "Test"] });
    assert.deepEqual(s.steps.map((x) => x.status), ["done", "pending", "pending", "blocked"]);
    assert.equal(s.blocker.step, 4);
    assert.match(s.activity.at(-1).text, /revised/);
});

test("turn end never changes step status and flags incomplete turns", () => {
    let s = updateStep(plan(), { step: 2, status: "active" });
    s = recordPrompt(s, "please finish the build");
    s = recordTurnEnd(s, { outcome: "completed" });
    assert.equal(s.steps[1].status, "active");
    assert.match(s.activity.at(-1).text, /Turn completed — no plan change; step 2 still active/);

    s = recordPrompt(s, "continue");
    s = recordTurnEnd(s, { outcome: "interrupted", detail: "user_initiated" });
    assert.equal(s.steps[1].status, "active");
    assert.equal(s.turn.lastOutcome, "interrupted");
    assert.match(s.activity.at(-1).text, /interrupted .*step 2 left incomplete/);
    assert.match(contextReminder(s), /Previous turn ended: interrupted/);
});

test("turn end notes plan changes made during the turn", () => {
    let s = recordPrompt(plan(), "go");
    s = updateStep(s, { step: 1, status: "active" });
    s = recordTurnEnd(s, { outcome: "error", detail: "model_call" });
    assert.match(s.activity.at(-1).text, /Turn error \(model_call\) — plan updated/);
});

test("prompt activity is a short single-line excerpt, and the trail is capped", () => {
    let s = recordPrompt(plan(), `line one\nline two ${"x".repeat(500)}`);
    const text = s.activity.at(-1).text;
    assert.ok(text.length <= 120 && !text.includes("\n"));
    for (let i = 0; i < MAX_ACTIVITY + 10; i++) s = recordPrompt(s, `p${i}`);
    assert.equal(s.activity.length, MAX_ACTIVITY);
});

test("contextReminder is absent without a mission", () => {
    assert.equal(contextReminder(null), undefined);
    assert.match(contextReminder(plan()), /Progress: 0\/3/);
});

test("state round-trips through the session workspace file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-"));
    try {
        const file = missionFilePath(dir);
        assert.equal(await loadState(file), null);
        await saveState(file, plan());
        assert.equal((await loadState(file)).mission, "Ship feature");
        assert.ok(file.startsWith(join(dir, "files", "session-factory")));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
