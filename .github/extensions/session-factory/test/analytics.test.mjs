import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext, Script } from "node:vm";
import { aggregateAnalytics, analyticsSample } from "../analytics.mjs";
import { renderPage } from "../canvas-page.mjs";
import { coreScript } from "../canvas-page/client/core.mjs";
import { DASHBOARD_SCRIPT } from "../canvas-page/client/dashboard.mjs";
import { scanSessions } from "../dashboard.mjs";
import { missionFilePath, recordTurnEnd, saveState, setBlocker, setPlan, STALL_TURNS, updateStep } from "../store.mjs";

const template = { id: "feature", name: "Feature + PR" };
const start = "2026-01-01T00:00:00Z";
const finish = "2026-01-01T00:02:00Z";
const plan = () => setPlan(null, { mission: "Ship", steps: ["Build", "Optional"] }, start, { template });

test("analytics counts archived missions, retained stall/block signals, and only valid completed durations", () => {
    let state = updateStep(plan(), { step: 1, status: "active" }, start);
    for (let i = 0; i <= STALL_TURNS; i++) state = recordTurnEnd(state, { outcome: "completed" }, start);
    state = setBlocker(state, { reason: "Waiting", step: 1 }, start);
    state = setBlocker(state, { reason: "" }, start);
    state = updateStep(state, { step: 1, status: "done", evidence: "Passed" }, finish);
    state = updateStep(state, { step: 2, status: "skipped" }, finish);
    state = setPlan(state, { mission: "Follow-up", steps: ["build", "Verify", "Publish"], newMission: true }, finish);
    state = updateStep(state, { step: 1, status: "blocked", note: "Waiting" }, finish);
    state.steps[1] = { title: "Verify", status: "done", startedAt: finish, finishedAt: start };
    state.steps[2] = { title: "Publish", status: "done", finishedAt: finish };

    const sample = analyticsSample(state, "owner/repo");
    const all = aggregateAnalytics([sample]);
    assert.equal(all.missions, 2);
    assert.equal(all.timedSteps, 1);
    assert.equal(all.averageStepDurationMs, 120_000);
    assert.equal(all.blockerRate, 1);
    assert.equal(all.completionRate, 0.5);
    assert.deepEqual(all.problemSteps, [{ title: "Build", count: 2, blocked: 2, stalled: 1 }]);
    const filtered = aggregateAnalytics([sample], { template: template.id });
    assert.equal(filtered.missions, 1);
    assert.equal(filtered.completionRate, 1);
});

test("filters intersect, unknown plans stay in the unfiltered counts, and retries exclude initial attempts", () => {
    const configured = (repository, attempt, title) => analyticsSample({
        ...plan(),
        run: { id: "run", stages: [
            { id: "build", title, attempt },
            { id: "test", title: "Test", attempt: 1 },
        ] },
    }, repository);
    const unknown = analyticsSample(setPlan(null, { mission: "Manual", steps: ["Verify"] }), null);
    const draft = analyticsSample({ draft: true, steps: [] }, null);
    const samples = [configured("a/repo", 3, "Build"), configured("b/repo", 2, "Renamed build"), unknown, draft];
    assert.equal(aggregateAnalytics(samples).missions, 3);
    assert.deepEqual(aggregateAnalytics(samples).stageRetries, [{ title: "Build", count: 3 }]);
    assert.deepEqual(aggregateAnalytics(samples, { repository: "b/repo" }).stageRetries, [{ title: "Renamed build", count: 1 }]);
    const both = aggregateAnalytics(samples, { repository: "a/repo", template: template.id });
    assert.equal(both.missions, 1);
    assert.equal(both.blockerRate, 0);
    assert.deepEqual(both.stageRetries, []);
    assert.deepEqual(both.repositories, ["a/repo", "b/repo"]);
    assert.deepEqual(both.templates, [template]);
    const empty = aggregateAnalytics(samples, { repository: "missing/repo" });
    assert.equal(empty.completionRate, null);
    assert.equal(empty.blockerRate, null);
    assert.equal(empty.averageStepDurationMs, null);
});

test("object steps keep parent and sub-step timing separate and compare actual to the estimate", () => {
    let state = setPlan(null, { mission: "Ship", steps: [
        { title: "Build", estimateMinutes: 1, subSteps: ["Compile", "Package"] },
    ] }, start);
    state = updateStep(state, { step: 1, status: "active" }, start);
    state = updateStep(state, { step: 1, subStep: 1, status: "active" }, start);
    state = updateStep(state, { step: 1, subStep: 1, status: "done", evidence: "Compiled" }, "2026-01-01T00:00:30Z");
    state = updateStep(state, { step: 1, subStep: 2, status: "blocked", note: "Waiting" }, finish);
    state = updateStep(state, { step: 1, subStep: 2, status: "done", evidence: "Packaged" }, finish);
    state = updateStep(state, { step: 1, status: "done", evidence: "Built" }, finish);
    const result = aggregateAnalytics([analyticsSample(state, null)]);
    assert.equal(result.averageStepDurationMs, 120_000);
    assert.equal(result.averageSubStepDurationMs, 30_000);
    assert.equal(result.averageEstimateDeltaMs, 60_000);
    assert.equal(result.overEstimate, 1);
    assert.equal(result.blockerRate, 1);
    assert.deepEqual(result.problemSteps, [{ title: "Build › Package", count: 1, blocked: 1, stalled: 0 }]);
});

test("retries count current, archived and removed stages without counting a finished run twice", () => {
    const archived = {
        id: "finished", status: "completed", stages: [{ id: "build", title: "Build", attempt: 3 }],
        removedStages: [{ id: "lint", title: "Lint", attemptHistory: [{}, {}] }],
    };
    const current = { id: "live", status: "running", stages: [{ id: "build", title: "Build", attempt: 2 }] };
    const retries = (run) => aggregateAnalytics([analyticsSample({ run, runHistory: [archived] }, null)]).stageRetries;
    assert.deepEqual(retries(current), [{ title: "Build", count: 3 }, { title: "Lint", count: 1 }]);
    assert.deepEqual(retries(archived), [{ title: "Build", count: 2 }, { title: "Lint", count: 1 }]);
});

test("split canvas assembles and renders the analytics panel with escaped labels", () => {
    const script = renderPage("test").match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.doesNotThrow(() => new Script(script));
    const dashboard = {
        sessions: [], scannedAt: start,
        analytics: aggregateAnalytics([analyticsSample(plan(), "<repo>")]),
    };
    const html = runInNewContext(`${coreScript("test")}\n${DASHBOARD_SCRIPT}\nrenderDashboard(dashboard);`, {
        dashboard, analyticsFilters: { repository: "", template: "" }, dashboardError: "", analyticsPending: false,
        pageHead: (title) => title,
    });
    assert.match(html, /Analytics/);
    assert.match(html, /&lt;repo&gt;/);
    assert.match(html, /Mission completion rate: 0% \(0\/1 missions\)/);
});

test("dashboard filters cached samples without rereading state, and Rescan refreshes metrics", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-analytics-"));
    try {
        const root = join(dir, "sessions");
        const repo = join(dir, "project");
        await mkdir(repo);
        execFileSync("git", ["init", "--quiet"], { cwd: repo });
        execFileSync("git", ["remote", "add", "origin", "git@github.com:Owner/Project.git"], { cwd: repo });
        const workspace = join(root, "session");
        const file = missionFilePath(workspace);
        await saveState(file, plan());
        await writeFile(join(workspace, "workspace.yaml"), `cwd: '${repo}'\nname: Analytics session\n`);
        const initial = await scanSessions(root, { now: 1000, currentSessionId: "session", analytics: {} });
        assert.equal(initial.analytics.completionRate, 0);
        assert.equal(initial.sessions[0].current, true);
        await saveState(file, updateStep(updateStep(plan(), { step: 1, status: "done", evidence: "Passed" }),
            { step: 2, status: "skipped" }));
        const options = { now: 2000, analytics: { repository: "owner/project", template: template.id } };
        const cached = await scanSessions(root, options);
        assert.equal(cached.analytics.missions, 1);
        assert.equal(cached.analytics.completionRate, 0);
        assert.equal(cached.sessions[0].current, false);
        const refreshed = await scanSessions(root, { ...options, force: true });
        assert.equal(refreshed.analytics.completionRate, 1);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
