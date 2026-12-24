import { test } from "node:test";
import assert from "node:assert/strict";
import {
    MAX_PLAN_HISTORY,
    MissionFlowError,
    diffPlans,
    planHistory,
    recordToolActivity,
    restorePlanRevision,
    setBlocker,
    setPlan,
    summarize,
    undoPlanChange,
    updateStep,
} from "../store.mjs";
import { validateState } from "../schema.mjs";

const T = (n) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;
const base = () => setPlan(null, { mission: "Ship", steps: ["Design", "Build", "Test"] }, T(0));

test("each plan change records a revision with source, action and diff", () => {
    let s = base();
    s = updateStep(s, { step: 1, status: "done", evidence: "Design approved" }, T(1));
    s = setPlan(s, { mission: "Ship v2", steps: ["design", "Implement", "Test", "Release"] }, T(2), { source: "user" });
    s = setBlocker(s, { step: 3, reason: "CI down" }, T(3));

    const h = s.planHistory;
    assert.deepEqual(h.map((r) => [r.revision, r.source, r.action]), [
        [1, "agent", "set-plan"],
        [2, "agent", "update-step"],
        [3, "user", "revise-plan"],
        [4, "agent", "set-blocker"],
    ]);
    assert.equal(h[0].diff, null);
    assert.deepEqual(h[1].diff.statusChanged, [{ title: "Design", from: "pending", to: "done" }]);
    assert.equal(h[1].steps[0].evidence, "Design approved");

    const d = h[2].diff;
    assert.deepEqual(d.mission, { from: "Ship", to: "Ship v2" });
    assert.deepEqual(d.renamed, [{ from: "Design", to: "design" }, { from: "Build", to: "Implement" }]);
    assert.deepEqual(d.added, ["Release"]);
    assert.deepEqual(d.removed, []);
    assert.deepEqual(h[3].diff.blocker.to, { step: 3, reason: "CI down" });
    assert.equal(summarize(s).planRevision, 4);
});

test("diffPlans reports removals, additions and reordering", () => {
    const before = { mission: "M", steps: [{ title: "A", status: "done" }, { title: "B", status: "pending" }, { title: "C", status: "pending" }] };
    const after = { mission: "M", steps: [{ title: "C", status: "active" }, { title: "A", status: "done" }, { title: "D", status: "pending" }, { title: "E", status: "pending" }] };
    const d = diffPlans(before, after);
    assert.deepEqual(d.removed, ["B"]);
    assert.deepEqual(d.added, ["D", "E"]);
    assert.equal(d.reordered, true);
    assert.deepEqual(d.statusChanged, [{ title: "C", from: "pending", to: "active" }]);
});

test("identical revisions are not recorded and history is bounded", () => {
    let s = base();
    s = setPlan(s, { mission: "Ship", steps: ["Design", "Build", "Test"] }, T(1));
    assert.equal(s.planHistory.length, 1);
    for (let i = 0; i < MAX_PLAN_HISTORY + 5; i++) {
        s = updateStep(s, { step: 2, status: i % 2 ? "pending" : "active" }, T(2));
    }
    assert.equal(s.planHistory.length, MAX_PLAN_HISTORY);
    assert.equal(s.planHistory.at(-1).revision, MAX_PLAN_HISTORY + 6);
});

test("undo restores the previous revision as a new user revision and keeps evidence", () => {
    let s = updateStep(base(), { step: 1, status: "active" }, T(1));
    s = recordToolActivity(s, { files: ["src/a.js"] }, T(2));
    s = updateStep(s, { step: 1, status: "done", evidence: "Reviewed by team" }, T(3));

    const undone = undoPlanChange(s, T(4), { source: "user" });
    const latest = undone.planHistory.at(-1);
    assert.equal(latest.revision, 4);
    assert.equal(latest.action, "undo");
    assert.equal(latest.source, "user");
    assert.deepEqual(latest.diff.statusChanged, [{ title: "Design", from: "done", to: "active" }]);
    assert.equal(undone.steps[0].status, "active");
    assert.equal(undone.steps[0].evidence, undefined);
    assert.deepEqual(undone.steps[0].priorEvidence.map((e) => e.evidence), ["Reviewed by team"]);
    assert.equal(undone.steps[0].artifacts.files[0].value, "src/a.js");
    // The undone revision itself stays in history with its evidence.
    assert.equal(undone.planHistory[2].steps[0].evidence, "Reviewed by team");
    assert.equal(undone.planHistory.length, 4);
});

test("restoring an older revision keeps removed steps' evidence in retiredSteps", () => {
    let s = updateStep(base(), { step: 1, status: "done", evidence: "Design approved" }, T(1));
    s = setPlan(s, { mission: "Ship", steps: ["Design", "Build", "Test", "Docs"] }, T(2));
    s = updateStep(s, { step: 4, status: "done", evidence: "README updated" }, T(3));
    s = setBlocker(s, { reason: "Waiting on review" }, T(4));

    const restored = restorePlanRevision(s, 1, T(5));
    assert.equal(restored.planHistory.at(-1).action, "restore");
    assert.deepEqual(restored.planHistory.at(-1).diff.removed, ["Docs"]);
    assert.deepEqual(restored.steps.map((x) => [x.title, x.status]), [["Design", "pending"], ["Build", "pending"], ["Test", "pending"]]);
    assert.equal(restored.blocker, null);
    assert.deepEqual(restored.steps[0].priorEvidence.map((e) => e.evidence), ["Design approved"]);
    const retired = planHistory(restored).retiredSteps;
    assert.deepEqual(retired.map((x) => [x.title, x.evidence, x.retiredByRevision]), [["Docs", "README updated", 6]]);

    // Restoring is itself reversible.
    const back = undoPlanChange(restored, T(6));
    assert.deepEqual(back.steps.map((x) => x.title), ["Design", "Build", "Test", "Docs"]);
    assert.equal(back.steps[3].evidence, "README updated");
    assert.equal(back.blocker.reason, "Waiting on review");
});

test("restore rejects unknown or current revisions and undo needs history", () => {
    const s = base();
    assert.throws(() => undoPlanChange(s), MissionFlowError);
    assert.throws(() => restorePlanRevision(s, 1), /already the current plan/);
    assert.throws(() => restorePlanRevision(s, 9), /not in the history/);
});

test("legacy plans without history get a baseline revision; new missions start fresh history", () => {
    const legacy = structuredClone(updateStep(base(), { step: 1, status: "active" }, T(1)));
    delete legacy.planHistory;
    delete legacy.planRevision;
    const next = updateStep(legacy, { step: 1, status: "done", evidence: "ok" }, T(2));
    assert.deepEqual(next.planHistory.map((r) => [r.revision, r.action, r.source]), [[1, "baseline", "system"], [2, "update-step", "agent"]]);
    assert.equal(undoPlanChange(next, T(3)).steps[0].status, "active");

    const fresh = setPlan(next, { mission: "Other goal", steps: ["One"], newMission: true }, T(4));
    assert.deepEqual(fresh.planHistory.map((r) => r.action), ["new-mission"]);
    assert.equal(fresh.pastMissions.length, 1);
});

test("revisions capture sub-steps; diff and restore cover them without losing evidence", () => {
    let s = setPlan(null, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Compile", "Package"] }, "Test"] }, T(0));
    s = updateStep(s, { step: 1, subStep: 1, status: "done", evidence: "tsc clean" }, T(1));
    assert.deepEqual(s.planHistory[1].steps[0].subSteps.map((x) => [x.title, x.status, x.evidence]),
        [["Compile", "done", "tsc clean"], ["Package", "pending", undefined]]);
    assert.deepEqual(s.planHistory[1].diff.statusChanged, [{ title: "Build › Compile", from: "pending", to: "done" }]);

    s = setPlan(s, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Package", "Sign"] }, "Test"] }, T(2));
    const d = s.planHistory.at(-1).diff;
    assert.deepEqual(d.removed, ["Build › Compile"]);
    assert.deepEqual(d.added, ["Build › Sign"]);
    assert.ok(s.retiredSteps === undefined, "setPlan itself does not retire steps");

    const undone = undoPlanChange(s, T(3));
    assert.deepEqual(undone.steps[0].subSteps.map((x) => [x.title, x.status, x.evidence]),
        [["Compile", "done", "tsc clean"], ["Package", "pending", undefined]]);

    let withEvidence = updateStep(s, { step: 1, subStep: 2, status: "done", evidence: "signed" }, T(4));
    withEvidence = restorePlanRevision(withEvidence, 1, T(5));
    const retired = planHistory(withEvidence).retiredSteps;
    assert.deepEqual(retired.map((x) => [x.parentTitle, x.title, x.evidence]), [["Build", "Sign", "signed"]]);
});

test("plan history, revision and retired steps survive schema validation; malformed parts are repaired", () => {
    let s = setPlan(null, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Compile"] }, "Test"] }, T(0));
    s = setPlan(s, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Compile"] }, "Test", "Docs"] }, T(1));
    s = updateStep(s, { step: 3, status: "done", evidence: "README" }, T(2));
    s = updateStep(s, { step: 1, status: "done", evidence: "built" }, T(3));
    s = restorePlanRevision(s, 1, T(4));
    assert.ok(s.retiredSteps?.length && s.steps[0].priorEvidence?.length);

    const { state, repairs } = validateState(s);
    assert.deepEqual(repairs, []);
    assert.deepEqual(state.planHistory, s.planHistory);
    assert.equal(state.planRevision, s.planRevision);
    assert.deepEqual(state.retiredSteps, s.retiredSteps);
    assert.deepEqual(state.steps[0].priorEvidence, s.steps[0].priorEvidence);

    const broken = structuredClone(s);
    broken.planHistory.splice(1, 0, { revision: 1, at: T(9), steps: [] }, "junk");
    broken.planHistory[0].source = "robot";
    broken.planRevision = 99;
    broken.retiredSteps.push({ evidence: "no title" });
    broken.steps[0].priorEvidence.push({ status: "done" });
    const repaired = validateState(broken);
    assert.deepEqual(repaired.state.planHistory.map((r) => r.revision), s.planHistory.map((r) => r.revision));
    assert.equal(repaired.state.planHistory[0].source, "system");
    assert.equal(repaired.state.planRevision, s.planRevision);
    assert.deepEqual(repaired.state.retiredSteps, s.retiredSteps);
    assert.deepEqual(repaired.state.steps[0].priorEvidence, s.steps[0].priorEvidence);
    assert.equal(repaired.repairs.length, 6);
    assert.equal(undoPlanChange(repaired.state, T(10)).planHistory.at(-1).action, "undo");

    assert.equal(validateState({ ...s, planHistory: "nope" }).state.planHistory, undefined);
});