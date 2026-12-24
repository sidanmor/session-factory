import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scanMissionHistory } from "../dashboard.mjs";
import { missionFilePath, saveState, setPlan } from "../store.mjs";
import { suggestTemplates } from "../template-history.mjs";
import { listTemplates, saveUserTemplate } from "../templates.mjs";

const plan = (...steps) => ({ steps: steps.map((step) => typeof step === "string" ? { title: step } : step) });
const timed = (title, minutes, status = "done") => ({
    title, status, startedAt: "2026-01-01T00:05:00Z",
    finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 5 + minutes)).toISOString(),
});

test("normalizes titles and aligns valid duration samples across an extra step", () => {
    const missions = [
        plan(timed("Plan work", 1), timed("Build", 10), timed("Test", 40, "skipped")),
        plan(timed("  plan-work! ", 3), timed("build", -1), "test"),
        plan(timed("PLAN WORK", 5), "Get approval", timed("Build", 30), timed("Test", 4)),
        plan("Build", "Plan work", "Test"),
        { ...plan("Plan work", "Build", "Test"), draft: true },
    ];
    const before = structuredClone(missions);
    const suggestions = suggestTemplates(missions);
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].count, 3);
    assert.deepEqual(suggestions[0].steps, [
        { title: "Plan work", medianDurationMs: 180_000 },
        { title: "Build", medianDurationMs: 1_200_000 },
        { title: "Test", medianDurationMs: 240_000 },
    ]);
    assert.deepEqual(suggestTemplates([...missions].reverse()), suggestions);
    assert.deepEqual(missions, before);
});

test("does not merge reordered plans, unrelated additions, or short partial matches", () => {
    assert.deepEqual(suggestTemplates([
        plan("Plan", "Review", "Build", "Test"), plan("Plan", "Build", "Test", "Release"),
    ]), []);
    const suggestions = suggestTemplates([
        plan("Plan", "Review", "Build", "Test"), plan("Plan", "Build", "Test", "Release"),
        plan("Plan", "Test", "Build"), plan("Plan", "Build", "Test"),
        plan("Plan", "Build"), plan("Plan"), plan("Plan"),
    ]);
    assert.deepEqual(suggestions.map((s) => [s.count, s.steps.map((step) => step.title)]), [
        [3, ["Plan", "Build", "Test"]],
        [2, ["Plan"]],
    ]);
    assert.equal(suggestions[1].steps[0].medianDurationMs, null);
});

test("scans saved session history and saves a suggestion without replacing a namesake", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "sf-template-history-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const steps = ["Plan work", { title: "Build", subSteps: ["Compile"] }, "Test"];
    const first = setPlan(null, { mission: "First", steps });
    first.steps[1].estimateMinutes = 12;
    Object.assign(first.steps[1].subSteps[0], timed("Compile", 4));
    const current = setPlan(first, { mission: "Current", steps, newMission: true });
    const previous = setPlan(null, { mission: "Previous", steps: [
        "plan-work", { title: "build!", estimateMinutes: 18, subSteps: ["compile"] }, "TEST",
    ] });
    const bad = missionFilePath(join(root, "bad"));
    await Promise.all([
        saveState(missionFilePath(join(root, "current")), current),
        saveState(missionFilePath(join(root, "previous")), previous),
        saveState(missionFilePath(join(root, "draft")), { ...first, draft: true }),
        saveState(bad, first).then(() => writeFile(bad, "{invalid")),
    ]);
    const missions = await scanMissionHistory(root, { currentSessionId: "current" });
    const file = join(root, "templates.json");
    const namesake = await saveUserTemplate({ name: "Plan work workflow", steps: ["Different plan"] }, file);
    const [suggestion] = suggestTemplates(missions, await listTemplates(file));
    assert.equal(suggestion.count, 2);
    assert.deepEqual(suggestion.steps[1], {
        title: "Build", medianDurationMs: null, medianEstimateMinutes: 15,
        subSteps: [{ title: "Compile", medianDurationMs: 240_000 }],
    });
    assert.deepEqual(suggestTemplates([...missions, plan("Plan work", "Build", "Test")]).map((item) => item.count), [2]);
    assert.equal(suggestTemplates(missions, [{ steps: ["Plan work", "Build", "Test"] }]).length, 1);
    const saved = await saveUserTemplate({
        name: suggestion.name,
        steps: suggestion.steps.map((step) => step.subSteps
            ? { title: step.title, subSteps: step.subSteps.map((sub) => sub.title) } : step.title),
        preserveExisting: true,
    }, file);
    const templates = await listTemplates(file);
    assert.notEqual(saved.id, namesake.id);
    assert.deepEqual(templates.filter((template) => !template.builtIn), [namesake, saved]);
    assert.deepEqual(saved.steps, steps);
    assert.deepEqual(suggestTemplates(missions, templates), []);
});
