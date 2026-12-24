import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { renderPage } from "../canvas-page.mjs";
import { validateState } from "../schema.mjs";
import {
    MissionFlowError, loadState, missionFilePath, projectedFinish, restorePlanRevision, saveState, setPlan,
    summarize, summarizeSession, updateStep, updateStepEstimate,
} from "../store.mjs";

const at = (minutes) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();

test("mixed plan steps preserve, replace, and clear estimates across revisions", () => {
    const first = setPlan(null, { mission: "First", steps: [
        "Design", { title: "Build", estimateMinutes: 30, subSteps: ["Compile"] }, { title: "Test", estimateMinutes: 10 },
    ] });
    const revised = setPlan(first, { mission: "First", steps: [
        "BUILD", { title: "Design", estimateMinutes: 5 }, { title: "Test", estimateMinutes: null },
    ] });
    assert.deepEqual(revised.steps.map((step) => step.estimateMinutes), [30, 5, undefined]);
    assert.equal(revised.steps[0].subSteps[0].title, "Compile");
    const next = setPlan(revised, { mission: "Second", steps: ["Build"], newMission: true });
    assert.equal(next.steps[0].estimateMinutes, undefined);
    assert.equal(next.pastMissions[0].steps[0].estimateMinutes, 30);
    for (const invalid of [0, -1, 1.5, "30", Infinity, 525601]) {
        assert.throws(() => setPlan(first, {
            mission: "First", steps: [{ title: "Build", estimateMinutes: invalid }],
        }), MissionFlowError);
    }
});

test("schema preserves valid estimates in live, archived and revision steps and repairs invalid values", () => {
    const first = setPlan(null, { mission: "First", steps: [{ title: "Archive", estimateMinutes: 7 }] });
    const input = setPlan(first, { mission: "Second", newMission: true, steps: [
        { title: "Build", estimateMinutes: 10, subSteps: ["Compile"] }, "Test",
    ] });
    input.steps[0].subSteps[0].estimateMinutes = 1;
    input.steps[1].estimateMinutes = "30";
    input.planHistory[0].steps[1].estimateMinutes = 0;
    const { state, repairs } = validateState(input);
    assert.equal(state.steps[0].estimateMinutes, 10);
    assert.equal(state.pastMissions[0].steps[0].estimateMinutes, 7);
    assert.equal(state.planHistory[0].steps[0].estimateMinutes, 10);
    assert.equal(state.steps[0].subSteps[0].estimateMinutes, undefined);
    assert.equal(state.steps[1].estimateMinutes, undefined);
    assert.equal(state.planHistory[0].steps[1].estimateMinutes, undefined);
    assert.equal(repairs.filter((r) => r.includes("estimateMinutes")).length, 3);
});

test("canvas estimate edits persist without changing step status and reject stale targets", async () => {
    const original = updateStep(setPlan(null, { mission: "First", steps: ["Build"] }, at(0)),
        { step: 1, status: "active" }, at(1));
    const edit = { step: 1, title: "Build", missionStartedAt: summarize(original).startedAt, estimateMinutes: 20 };
    const estimated = updateStepEstimate(original, edit, at(2));
    assert.equal(estimated.steps[0].status, "active");
    assert.equal(estimated.steps[0].startedAt, at(1));
    assert.equal(original.steps[0].estimateMinutes, undefined);
    const dir = await mkdtemp(join(tmpdir(), "sf-estimate-"));
    try {
        const file = missionFilePath(dir);
        await saveState(file, estimated);
        const saved = await loadState(file);
        assert.equal(saved.steps[0].estimateMinutes, 20);
        assert.deepEqual(saved.planHistory.at(-1).diff.estimateChanged, [{ title: "Build", from: null, to: 20 }]);
        const cleared = updateStepEstimate(saved, { ...edit, estimateMinutes: null });
        assert.equal(cleared.steps[0].estimateMinutes, undefined);
        assert.deepEqual(cleared.planHistory.at(-1).diff.estimateChanged, [{ title: "Build", from: 20, to: null }]);
        assert.equal(restorePlanRevision(cleared, saved.planRevision).steps[0].estimateMinutes, 20);
        assert.equal(restorePlanRevision(saved, original.planRevision).steps[0].estimateMinutes, undefined);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
    const next = setPlan(estimated, { mission: "New", steps: ["Build"], newMission: true }, at(3));
    assert.throws(() => updateStepEstimate(next, edit), /mission or step changed/);
    const reordered = setPlan(estimated, { mission: "First", steps: ["Design", "Build"] }, at(3));
    assert.throws(() => updateStepEstimate(reordered, edit), /mission or step changed/);
});

test("ETA blends archived and current timings, subtracts elapsed time and ignores skipped work", () => {
    let first = setPlan(null, { mission: "First", steps: ["Design", "Skipped"] }, at(0));
    first = updateStep(first, { step: 1, status: "active" }, at(0));
    first = updateStep(first, { step: 1, status: "done", evidence: "Approved" }, at(10));
    first = updateStep(first, { step: 2, status: "active" }, at(10));
    first = updateStep(first, { step: 2, status: "skipped" }, at(50));
    let state = setPlan(first, { mission: "Second", newMission: true, steps: [
        "Prep", { title: "Build", estimateMinutes: 10 }, "Test", { title: "Extra", estimateMinutes: 60 },
    ] }, at(50));
    state = updateStep(state, { step: 1, status: "active" }, at(50));
    state = updateStep(state, { step: 1, status: "done", evidence: "Ready" }, at(70));
    state = updateStep(state, { step: 2, status: "active" }, at(70));
    state = updateStep(state, { step: 4, status: "skipped" }, at(71));
    for (const mission of [summarize(state), summarizeSession(state, []).currentMission]) {
        assert.equal(projectedFinish(mission, Date.parse(at(73))), Date.parse(at(95)));
        assert.equal(projectedFinish(mission, Date.parse(at(82))), Date.parse(at(97)));
    }
    assert.equal(projectedFinish(summarize(first), Date.parse(at(50))), null);
    const missing = setPlan(null, { mission: "Fresh", steps: [{ title: "Build", estimateMinutes: 5 }, "Test"] }, at(0));
    assert.equal(projectedFinish(summarize(missing), Date.parse(at(0))), null);
});

test("rendered canvas marks running and completed step slips, not skipped or on-budget steps", () => {
    const script = renderPage("test").split("<script>")[1].split("</script>")[0];
    new Script(script);
    const renderers = script.slice(0, script.indexOf("const gear ="));
    const now = Date.parse(at(3));
    const steps = [
        { number: 1, title: "Running", startedAt: at(0), estimateMinutes: 2, status: "active" },
        { number: 2, title: "Completed", startedAt: at(0), finishedAt: at(2), estimateMinutes: 1, status: "done" },
        { number: 3, title: "Skipped", startedAt: at(0), finishedAt: at(3), estimateMinutes: 1, status: "skipped" },
        { number: 4, title: "Within budget", startedAt: at(0), finishedAt: at(2), estimateMinutes: 2, status: "done" },
    ];
    const { timeline, eta } = new Script(renderers + `
        ({ timeline: timelineView(steps.map((s) => ({ ...s, start: s.startedAt, end: s.finishedAt })), ""),
            eta: missionEta({ steps }) })
    `).runInNewContext({ steps, scope: "mission", lastState: null, Date: class extends Date { static now() { return now; } } });
    assert.equal(timeline.match(/Over estimate by 1 min/g)?.length, 2);
    assert.match(eta, /Projected finish: <span>[^<]+/);
    assert.doesNotMatch(eta, /Not enough timing data/);
});
