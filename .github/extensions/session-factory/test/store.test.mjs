import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    MAX_ACTIVITY,
    MAX_DRAFT_PROMPTS,
    MissionFlowError,
    STALL_TURNS,
    approveConfiguredStage,
    completeConfiguredStage,
    configuredStagePrompt,
    configuredRunHistory,
    carryLinks,
    childIds,
    confirmConfiguredDispatch,
    contextReminder,
    createDraft,
    editConfiguredRun,
    failConfiguredStage,
    prepareConfiguredStage,
    recordChild,
    recordChildReport,
    recordReply,
    recordConfiguredRollback,
    recordToolActivity,
    loadState,
    missionFilePath,
    needsPlan,
    recordPrompt,
    recordTurnEnd,
    recoverConfiguredRun,
    replayConfiguredRun,
    resolveConfiguredRunSuggestion,
    resumeConfiguredRun,
    requestConfiguredRunPause,
    requestConfiguredRunRestart,
    settleConfiguredRunTurn,
    shouldProcessSessionIdle,
    stageUserInput,
    saveState,
    setBlocker,
    setParent,
    setPlan,
    startConfiguredRun,
    stopConfiguredRun,
    suggestConfiguredRunEdit,
    summarize,
    summarizeConfiguredRunHistory,
    summarizeSession,
    updateStep,
} from "../store.mjs";
import { DEFAULT_SETTINGS, loadSettings, normalizeSettings, saveSettings, settingsFilePath } from "../settings.mjs";
import { buildCatalogStages, mergeCatalog, STAGE_CATALOG } from "../stage-catalog.mjs";

const plan = () => setPlan(null, { mission: "Ship feature", steps: ["Design", "Build", "Test"] });

test("sub-step updates roll up without changing the parent status, blocker, or mission counts", () => {
    const planned = setPlan(null, {
        mission: "Ship feature", steps: ["Design", { title: "Build", subSteps: ["Compile", "Package"] }],
    });
    let state = updateStep(planned, { step: 1, status: "active" });
    state = updateStep(state, { step: 2, subStep: 1, status: "active" }, "2026-01-01T00:00:00Z");
    assert.equal(summarize(state).activeStep.title, "Design");
    assert.equal(state.steps[1].subSteps[0].startedAt, "2026-01-01T00:00:00Z");
    assert.throws(() => updateStep(state, { step: 2, subStep: 1, status: "done" }), /requires `evidence`/);
    assert.throws(() => updateStep(state, { step: 2, subStep: 2, status: "blocked" }), /requires a `note`/);
    assert.throws(() => updateStep(state, { step: 2, subStep: 3, status: "pending" }), /Sub-step 2\.3 does not exist/);
    assert.throws(() => updateStep(state, { step: 1, subStep: 0, status: "pending" }), /Sub-step 1\.0 does not exist/);
    state = updateStep(state, { step: 2, subStep: 2, status: "blocked", note: "Waiting for package" });
    assert.equal(state.blocker, null);
    assert.equal(state.steps[1].subSteps[1].note, "Waiting for package");
    state = setBlocker(state, { step: 2, reason: "Parent blocker" });
    state = updateStep(state, { step: 2, subStep: 1, status: "done", evidence: "Build passed" });
    state = updateStep(state, { step: 2, subStep: 2, status: "skipped" });
    const snapshot = summarize(state);
    assert.deepEqual(snapshot.steps[1].subStepProgress, { done: 1, total: 1 });
    assert.equal(snapshot.steps[1].status, "blocked");
    assert.equal(snapshot.blocker.reason, "Parent blocker");
    assert.deepEqual(snapshot.progress, { done: 0, total: 2 });
});

test("revisions preserve matching sub-steps only within their parent and archive the old checklist", async () => {
    const mission = "Ship feature";
    let state = setPlan(plan(), { mission, steps: [{ title: "Build", subSteps: ["Compile", "Package"] }, "Test"] });
    state = updateStep(state, { step: 1, subStep: 1, status: "done", evidence: "Build passed" });
    state = updateStep(state, { step: 1, status: "active" });
    state = setPlan(state, { mission, steps: [
        { title: "Test", subSteps: ["Compile"] }, { title: "BUILD", subSteps: ["Upload", "compile"] },
    ] });
    assert.deepEqual(state.steps.map((s) => s.subSteps.map(({ status }) => status)), [
        ["pending"], ["pending", "done"],
    ]);
    assert.equal(summarize(state).activeStep.number, 2);
    assert.equal(state.steps[1].subSteps[1].evidence, "Build passed");
    state = setPlan(state, { mission, steps: ["Build", { title: "Test", subSteps: [] }] });
    assert.equal(state.steps[0].subSteps.length, 2);
    assert.equal(state.steps[1].subSteps, undefined);
    assert.throws(() => setPlan(state, { mission, steps: [
        { title: "Build", subSteps: [{ title: "Compile", subSteps: ["Deeper"] }] },
    ] }), /deeper nesting is not supported/);

    const next = setPlan(state, { mission: "New goal", steps: [{ title: "Build", subSteps: ["Compile"] }], newMission: true });
    const dir = await mkdtemp(join(tmpdir(), "sf-sub-steps-"));
    try {
        const file = missionFilePath(dir);
        await saveState(file, next);
        const flow = summarizeSession(await loadState(file), []);
        assert.equal(flow.currentMission.steps[0].subSteps[0].status, "pending");
        assert.equal(flow.pastMissions[0].steps[0].subSteps[1].evidence, "Build passed");
        assert.deepEqual(flow.pastMissions[0].steps[0].subStepProgress, { done: 1, total: 2 });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("distinct missions archive the prior checklist without sharing step state", async () => {
    let first = updateStep(plan(), { step: 1, status: "done", evidence: "Approved design" });
    first = setBlocker(first, { step: 2, reason: "Waiting for access" });
    const revision = setPlan(first, { mission: "Ship revised feature", steps: ["Design", "Build"] });
    assert.equal(summarizeSession(revision, []).pastMissions.length, 0);
    const second = setPlan(revision, { mission: "Ship another feature", steps: ["Design"], newMission: true });
    assert.equal(summarize(second).steps[0].status, "pending");
    assert.equal(summarize(second).blocker, null);
    const third = setPlan(second, { mission: "Ship third feature", steps: ["Release"], newMission: true });
    const dir = await mkdtemp(join(tmpdir(), "sf-history-"));
    try {
        const file = missionFilePath(dir);
        await saveState(file, third);
        const flow = summarizeSession(await loadState(file), []);
        assert.deepEqual(flow.pastMissions.map((m) => m.mission), ["Ship revised feature", "Ship another feature"]);
        assert.deepEqual(flow.pastMissions[0].progress, { done: 1, total: 2 });
        assert.equal(flow.pastMissions[0].steps[0].evidence, "Approved design");
        assert.equal(flow.pastMissions[0].blocker.reason, "Waiting for access");
        assert.equal(flow.currentMission.mission, "Ship third feature");
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("full session progress counts all saved steps but only the current active step", () => {
    let first = updateStep(plan(), { step: 1, status: "done", evidence: "Approved design" });
    first = updateStep(first, { step: 2, status: "active" });
    const second = setPlan(first, { mission: "Next goal", steps: ["Deploy", "Monitor"], newMission: true });
    const withDone = updateStep(second, { step: 1, status: "done", evidence: "Deployment confirmed" });
    const requests = [{ text: "A request without a plan" }];
    const flow = summarizeSession(withDone, requests);
    assert.deepEqual(flow.progress, { done: 2, total: 5 });
    assert.deepEqual(flow.currentMission.progress, { done: 1, total: 2 });
    assert.equal(flow.activeStep, null);
    const active = summarizeSession(updateStep(withDone, { step: 2, status: "active" }), requests);
    assert.equal(active.activeStep.title, "Monitor");
    assert.deepEqual(summarizeSession(null, requests).progress, { done: 0, total: 0 });
});

test("an existing session shows historical requests without inventing prior plans", () => {
    const requests = [
        { at: "2025-01-01T10:00:00Z", text: "First request <canvas-context>private context</canvas-context>" },
        { at: "2025-01-01T10:01:00Z", text: "<canvas-context>context only</canvas-context>" },
        { at: "2025-01-01T10:02:00Z", text: "Second request" },
    ];
    const flow = summarizeSession(plan(), requests);
    assert.deepEqual(flow.requests, [
        { at: requests[0].at, text: "First request" },
        requests[2],
    ]);
    assert.deepEqual(flow.pastMissions, []);
    assert.equal(flow.currentMission.mission, "Ship feature");
    assert.equal(summarizeSession(null, requests).requests.length, 2);
    const fromDraft = setPlan(createDraft(["Draft request"]), {
        mission: "First planned mission", steps: ["Build"], newMission: true,
    });
    assert.deepEqual(summarizeSession(fromDraft, []).pastMissions, []);
});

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

test("prompt activity drops app-appended context blocks", () => {
    const s = recordPrompt(plan(), 'Rename it\n<canvas-context>\n- name="x" url="http://127.0.0.1:1/"\n</canvas-context>');
    assert.equal(s.activity.at(-1).text, "Rename it");
    assert.equal(createDraft(["Build it <canvas-context a=\"1\">junk</canvas-context>"]).mission, "Build it");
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

test("createDraft names the mission from the first prompt and keeps recent prompts only", () => {
    assert.equal(createDraft([]), null);
    assert.equal(createDraft(["  ", ""]), null);
    const prompts = ["", "Build the billing export", ...Array.from({ length: 8 }, (_, i) => `follow-up ${i}`)];
    const s = createDraft(prompts);
    const summary = summarize(s);
    assert.equal(summary.exists, true);
    assert.equal(summary.draft, true);
    assert.equal(summary.mission, "Build the billing export");
    assert.deepEqual(summary.progress, { done: 0, total: 0 });
    const promptEntries = s.activity.filter((a) => a.kind === "prompt").map((a) => a.text);
    assert.equal(promptEntries.length, MAX_DRAFT_PROMPTS);
    assert.equal(promptEntries.at(-1), "follow-up 7");
    assert.match(s.activity[0].text, /9 prompts .*4 earlier not shown/);
});

test("setPlan turns a draft into a real plan", () => {
    const draft = createDraft(["Build the billing export"]);
    assert.equal(needsPlan(draft), true);
    const s = setPlan(draft, { mission: "Ship billing export", steps: ["Design", "Build"] });
    assert.equal(summarize(s).draft, false);
    assert.equal(needsPlan(s), false);
    assert.equal(needsPlan(null), true);
});

test("automatic mode reminders ask for a plan or for in-turn updates", () => {
    assert.equal(contextReminder(null, { auto: false }), undefined);
    assert.match(contextReminder(null, { auto: true }), /no mission plan yet[\s\S]*mission_flow_set_plan/);
    const draft = createDraft(["Build the billing export"]);
    assert.match(contextReminder(draft, { auto: true }), /\(draft\)[\s\S]*No plan steps yet\. Before your final answer/);
    assert.doesNotMatch(contextReminder(draft), /Before your final answer/);
    assert.match(contextReminder(plan(), { auto: true }), /Progress: 0\/3[\s\S]*Automatic mode: keep the mission flow in sync/);
    assert.doesNotMatch(contextReminder(plan()), /Automatic mode/);
});

test("settings default to automatic mission flow and recommended decisions, and persist changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-settings-"));
    try {
        const file = settingsFilePath(dir);
        assert.ok(file.startsWith(join(dir, "extensions", "session-factory", "artifacts")));
        const defaults = {
            autoMissionFlow: true,
            autoAnswerRecommendedChoices: true,
            decisionTimeoutSeconds: 60,
            recommendedOptionTimeoutSeconds: 60,
            defaultView: "list",
            defaultScope: "mission",
            notifyDesktop: false,
            notifyWebhook: false,
            webhookUrl: "",
        };
        assert.deepEqual(DEFAULT_SETTINGS, defaults);
        assert.deepEqual(await loadSettings(file), defaults);
        assert.deepEqual(await saveSettings({ autoMissionFlow: false }, file), { ...defaults, autoMissionFlow: false });
        assert.deepEqual(await loadSettings(file), { ...defaults, autoMissionFlow: false });
        assert.deepEqual(await saveSettings({ autoMissionFlow: "yes" }, file), { ...defaults, autoMissionFlow: false });
        assert.deepEqual(await saveSettings({ defaultView: "graph" }, file), { ...defaults, autoMissionFlow: false, defaultView: "graph" });
        assert.deepEqual(await saveSettings({ defaultView: "tree" }, file), { ...defaults, autoMissionFlow: false, defaultView: "graph" });
        assert.deepEqual(await saveSettings({ defaultScope: "session" }, file), { ...defaults, autoMissionFlow: false, defaultView: "graph", defaultScope: "session" });
        assert.deepEqual(await saveSettings({ defaultScope: "invalid" }, file), { ...defaults, autoMissionFlow: false, defaultView: "graph", defaultScope: "session" });
        assert.deepEqual(normalizeSettings({ autoMissionFlow: false, view: "graph" }), {
            ...defaults,
            autoMissionFlow: false,
            defaultView: "graph",
        });
        assert.deepEqual(normalizeSettings({ defaultView: "list", view: "graph" }), defaults);
        await mkdir(join(dir, "extensions", "session-factory", "artifacts"), { recursive: true });
        await writeFile(file, JSON.stringify({ autoMissionFlow: false, view: "graph" }));
        assert.deepEqual(await loadSettings(file), {
            ...defaults,
            autoMissionFlow: false,
            defaultView: "graph",
        });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("steps record timing, the triggering prompt, replies and tool artifacts", () => {
    let s = recordPrompt(plan(), "Build the thing", "2026-01-01T00:00:00Z");
    s = updateStep(s, { step: 2, status: "active" }, "2026-01-01T00:01:00Z");
    assert.equal(s.steps[1].startedAt, "2026-01-01T00:01:00Z");
    assert.equal(s.steps[1].prompt.text, "Build the thing");
    s = recordReply(s, "Implemented   the\nbuilder");
    assert.equal(s.steps[1].reply.text, "Implemented the builder");
    s = recordToolActivity(s, { files: ["a.js", "a.js", "b.js"], commits: ["abc1234"] });
    assert.deepEqual(s.steps[1].artifacts.files.map((f) => f.value), ["a.js", "b.js"]);
    assert.equal(recordToolActivity(s, { files: ["a.js"] }), s, "no change returns prev");
    s = updateStep(s, { step: 2, status: "done", evidence: "tests pass" }, "2026-01-01T00:05:00Z");
    assert.equal(s.steps[1].finishedAt, "2026-01-01T00:05:00Z");
    s = updateStep(s, { step: 2, status: "active" }, "2026-01-01T00:06:00Z");
    assert.equal(s.steps[1].startedAt, "2026-01-01T00:01:00Z");
    assert.equal(s.steps[1].finishedAt, undefined);
});

test("skipped steps are excluded from the progress total", () => {
    const s = updateStep(plan(), { step: 3, status: "skipped" });
    assert.deepEqual(summarize(s).progress, { done: 0, total: 2 });
});

test("manual step details offer Ask Copilot actions, including a nested session, but no step editor", async () => {
    const { renderPage } = await import("../canvas-page.mjs");
    const html = renderPage("test-token");
    assert.doesNotMatch(html, /Edit step|ed-status|ed-rename|ed-add|ed-remove|\.\/edit/);
    assert.match(html, /Continue this step/);
    assert.match(html, /data-ask="nested"[^>]*>Start in nested session</);
});
test("All Sessions and Team are standalone toolbar buttons between Timeline and Templates", async () => {
    const { renderPage } = await import("../canvas-page.mjs");
    const html = renderPage("test-token");
    const scopeSegment = html.match(/<div class="seg" role="group" aria-label="Flow scope">([\s\S]*?)<\/div>/)?.[1];
    assert.ok(scopeSegment);
    assert.match(scopeSegment, /data-scope="mission"/);
    assert.match(scopeSegment, /data-scope="session"/);
    assert.doesNotMatch(scopeSegment, /data-scope="dashboard"/);
    assert.match(html, /<button[^>]*id="view-timeline"[^>]*>Timeline<\/button>\s*<\/div>\s*<button[^>]*data-scope="dashboard"[^>]*>All Sessions<\/button>\s*<button[^>]*data-scope="team"[^>]*>Team<\/button>\s*<div class="tb-actions">\s*<button[^>]*id="templates-btn"/);
});
test("configuration and live-run controls are present and the canvas script parses", async () => {
    const { renderPage } = await import("../canvas-page.mjs");
    const html = renderPage("test-token");
    assert.match(html, /id="auto-answer"/);
    assert.match(html, /id="decision-timeout" min="1" max="86400"/);
    assert.match(html, /id="decision-timeouts" role="status"/);
    assert.match(html, /Auto-answer recommended choices/);
    assert.match(html, /id="configurations-btn"/);
    assert.match(html, /<button[^>]*data-scope="factory"[^>]*>Session Factory<\/button>/);
    assert.match(html, /<option value="factory">Session Factory<\/option>/);
    assert.match(html, /function renderFactory/);
    assert.match(html, /data-goto-scope="factory"/);
    assert.match(html, /data-stage-check/);
    assert.match(html, /data-start-default/);
    assert.match(html, /data-config-default/);
    assert.match(html, /id="config-scope"/);
    assert.match(html, /function openCustomStages/);
    assert.match(html, /Flow preview/);
    assert.match(html, /retry-paths/);
    assert.match(html, /data-run-action="restart"/);
    assert.match(html, /data-run-action="accept-suggestion"/);
    assert.match(html, /data-run-action="approve"/);
    assert.match(html, /data-run-action="rollback"/);
    assert.match(html, /Apply flow revision/);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script));
});
test("an active step stalls after turns without plan updates", () => {
    let s = updateStep(plan(), { step: 1, status: "active" });
    s = recordTurnEnd(s, { outcome: "completed" });
    for (let i = 0; i < STALL_TURNS; i++) {
        s = recordTurnEnd(recordPrompt(s, "continue"), { outcome: "completed" });
    }
    assert.equal(summarize(s).stalledStep.number, 1);
    assert.match(contextReminder(s), /Stalled: step 1/);
    s = updateStep(s, { step: 1, status: "active" });
    assert.equal(summarize(s).stalledStep, null);
});
test("tool output yields commands, commits and GitHub links; files come from edits", async () => {
    const { extractActivity } = await import("../activity.mjs");
    const a = extractActivity({
        toolName: "powershell",
        command: "git commit -m x",
        fileEdits: [{ kind: "edit", path: "C:\\repo\\a.js" }],
        resultText: "[feature/x 1a2b3c4] Add x\nhttps://github.com/o/r/pull/12 https://github.com/o/r/pull/12",
    });
    assert.deepEqual(a, {
        files: ["C:\\repo\\a.js"],
        commands: ["git commit -m x"],
        commits: ["1a2b3c4"],
        links: ["https://github.com/o/r/pull/12"],
    });
    assert.deepEqual(extractActivity({ toolName: "view", command: "ignored" }).commands, []);
});

test("export renders markdown checklists and mermaid flows for both scopes", async () => {
    const { exportFlow } = await import("../export.mjs");
    let s = updateStep(plan(), { step: 1, status: "done", evidence: "ok" });
    s = setPlan(s, { mission: "Second", steps: ["Only"], newMission: true });
    const summary = summarizeSession(s, []);
    const md = exportFlow({ scope: "session", format: "markdown" }, summary);
    assert.match(md, /## 1\. Ship feature/);
    assert.match(md, /- \[x\] 1\. Design — ok/);
    assert.match(md, /## 2\. Second \(current\)/);
    assert.doesNotMatch(exportFlow({ scope: "mission" }, summary), /Ship feature/);
    const mmd = exportFlow({ scope: "session", format: "mermaid" }, summary);
    assert.match(mmd, /^flowchart TD/);
    assert.match(mmd, /class m0s1 done/);
});

test("templates list built-ins and save user templates by name", async () => {
    const { listTemplates, saveUserTemplate, deleteUserTemplate } = await import("../templates.mjs");
    const dir = await mkdtemp(join(tmpdir(), "sf-tpl-"));
    const file = join(dir, "templates.json");
    try {
        assert.ok((await listTemplates(file)).some((t) => t.id === "bug-fix" && t.builtIn));
        const saved = await saveUserTemplate({ name: "My Flow", steps: ["A", " ", "B"] }, file);
        assert.deepEqual(saved.steps, ["A", "B"]);
        await saveUserTemplate({ name: "My Flow", steps: [{ title: "C", subSteps: [" D "] }] }, file);
        const mine = (await listTemplates(file)).filter((t) => !t.builtIn);
        assert.deepEqual(mine.map((t) => t.steps), [[{ title: "C", subSteps: ["D"] }]]);
        assert.equal(setPlan(null, { mission: "From template", steps: mine[0].steps }).steps[0].subSteps[0].status, "pending");
        assert.equal(await deleteUserTemplate(saved.id, file), true);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("dashboard scan finds sessions with mission files, newest first", async () => {
    const { scanSessions } = await import("../dashboard.mjs");
    const root = await mkdtemp(join(tmpdir(), "sf-dash-"));
    try {
        await mkdir(join(root, "empty"));
        await saveState(missionFilePath(join(root, "old")), { ...plan(), updatedAt: "2026-01-01T00:00:00Z" });
        await saveState(missionFilePath(join(root, "new")), { ...plan(), updatedAt: "2026-02-01T00:00:00Z" });
        await writeFile(join(root, "new", "workspace.yaml"), "id: new\nname: Newest session\n");
        const { sessions } = await scanSessions(root, { currentSessionId: "new", force: true });
        assert.deepEqual(sessions.map((s) => s.id), ["new", "old"]);
        assert.equal(sessions[0].name, "Newest session");
        assert.equal(sessions[0].current, true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

const CHILD = "5bb909e7-f83f-4a45-975f-4e9491407886";
const PARENT = "097b1ce7-eea9-4a7c-95e2-5c8c989bb310";

test("nested sessions attach to the active step, or to the session strip without one", () => {
    let s = recordChild(plan(), { id: "aaaaaaaa-0000-0000-0000-000000000001", name: "Loose" });
    assert.deepEqual(s.children.map((c) => c.name), ["Loose"]);
    s = updateStep(s, { step: 2, status: "active" });
    s = recordChild(s, { id: CHILD, name: "Child", tool: "create_session" });
    assert.equal(s.steps[1].children[0].id, CHILD);
    assert.equal(recordChild(s, { id: CHILD, name: "Again" }), s, "known child is not recorded twice");
    assert.deepEqual(childIds(s), [CHILD, "aaaaaaaa-0000-0000-0000-000000000001"]);
    s = setPlan(s, { mission: "Ship feature", steps: ["Design", "Build", "Test", "Release"] });
    assert.equal(s.steps[1].children[0].id, CHILD, "revising the plan keeps a step's children");
    assert.equal(recordChild(null, { id: CHILD }), null, "no mission, nothing recorded");
});

test("reports back update only known children", () => {
    let s = recordChild(updateStep(plan(), { step: 1, status: "active" }), { id: CHILD, name: "Child" });
    s = recordChildReport(s, CHILD, "2026-12-22T12:14:07Z");
    s = recordChildReport(s, CHILD, "2026-12-22T12:15:37Z");
    assert.equal(s.steps[0].children[0].reports, 2);
    assert.equal(s.steps[0].children[0].lastReportAt, "2026-12-22T12:15:37Z");
    assert.equal(recordChildReport(s, PARENT), s);
});

test("the parent link is set once and survives drafts and new missions", () => {
    let s = setParent(null, { sessionId: PARENT });
    assert.equal(s.parent.sessionId, PARENT);
    assert.equal(setParent(s, { sessionId: CHILD }), s, "never overwritten");
    s = carryLinks(s, createDraft(["Do the nested step"]));
    assert.equal(s.parent.sessionId, PARENT);
    s = recordChild(setPlan(s, { mission: "M", steps: ["A"] }), { id: CHILD });
    s = setPlan(updateStep(s, { step: 1, status: "done", evidence: "ok" }), { mission: "Next", steps: ["B"], newMission: true });
    assert.equal(s.parent.sessionId, PARENT);
    assert.deepEqual(s.children.map((c) => c.id), [CHILD], "session-level children move to the new mission");
    assert.equal(summarize(s).parent.sessionId, PARENT);
});

test("child sessions are detected from tool results and message sources", async () => {
    const { parseChildSession, agentSourceId } = await import("../nesting.mjs");
    const text = `Created session "Extension vs plugin rationale" (id: ${CHILD}) in project "session-factory".`;
    assert.deepEqual(parseChildSession("create_session", text), { id: CHILD, name: "Extension vs plugin rationale" });
    assert.equal(parseChildSession("powershell", text), null);
    assert.equal(parseChildSession("create_session", "Failed to create session"), null);
    assert.equal(agentSourceId(`agent-${CHILD}`), CHILD);
    assert.equal(agentSourceId(`agent-workspace-${CHILD}`), null);
    assert.equal(agentSourceId(""), null);
});

test("child summaries come from the child's own folder; missing ones are unavailable", async () => {
    const { readChildren } = await import("../nesting.mjs");
    const root = await mkdtemp(join(tmpdir(), "sf-nest-"));
    try {
        let child = updateStep(plan(), { step: 1, status: "active" });
        child = { ...recordPrompt(child, "go"), parent: { sessionId: PARENT } };
        await saveState(missionFilePath(join(root, CHILD)), child);
        await writeFile(join(root, CHILD, "workspace.yaml"), "id: x\nname: Child session\n");
        const missing = "bbbbbbbb-0000-0000-0000-000000000002";
        const out = await readChildren(root, [CHILD, missing], { force: true });
        assert.equal(out[CHILD].name, "Child session");
        assert.equal(out[CHILD].status, "running");
        assert.deepEqual(out[CHILD].progress, { done: 0, total: 3 });
        assert.equal(out[CHILD].steps.length, 3);
        assert.deepEqual({ available: out[missing].available, status: out[missing].status }, { available: false, status: "unavailable" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("dashboard scan reports parent and child links for nesting", async () => {
    const { scanSessions } = await import("../dashboard.mjs");
    const root = await mkdtemp(join(tmpdir(), "sf-dash-nest-"));
    try {
        const parent = recordChild(updateStep(plan(), { step: 1, status: "active" }), { id: CHILD });
        await saveState(missionFilePath(join(root, PARENT)), parent);
        await saveState(missionFilePath(join(root, CHILD)), { ...plan(), parent: { sessionId: PARENT } });
        const { sessions } = await scanSessions(root, { force: true });
        const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
        assert.deepEqual(byId[PARENT].children, [CHILD]);
        assert.equal(byId[CHILD].parent, PARENT);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Open is allowed for recorded children and sessions with a flow, nothing else", async () => {
    const { canOpenSession } = await import("../nesting.mjs");
    const root = await mkdtemp(join(tmpdir(), "sf-open-"));
    try {
        const recorded = "dddddddd-0000-0000-0000-000000000004";
        const ws = join(root, PARENT);
        await saveState(missionFilePath(ws), recordChild(plan(), { id: recorded }));
        await saveState(missionFilePath(join(root, CHILD)), plan());
        assert.equal(await canOpenSession(ws, recorded), true, "recorded child without a flow file");
        assert.equal(await canOpenSession(ws, CHILD.toUpperCase()), true, "sibling with a flow file");
        assert.equal(await canOpenSession(ws, "eeeeeeee-0000-0000-0000-000000000005"), false);
        assert.equal(await canOpenSession(ws, "../etc"), false);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

const config = {
    id: "config-feature",
    name: "Feature workflow",
    revision: 3,
    stages: [
        { id: "investigate", title: "Investigate", instructions: "Inspect the existing behavior.", completionCriterion: "Record the relevant files and behavior." },
        { id: "implement", title: "Implement", instructions: "Make the requested change.", completionCriterion: "Change is implemented and focused tests pass." },
        { id: "verify", title: "Verify", instructions: "Run the focused checks.", completionCriterion: "Report the exact successful command and result." },
    ],
};

function catalogRunAt(targetStageId) {
    const state = startConfiguredRun(null, {
        id: "catalog-config",
        name: "Release workflow",
        revision: 1,
        stages: buildCatalogStages(STAGE_CATALOG.map((stage) => stage.id)),
    }, { mission: "Release feature", runId: "catalog-run", attemptId: "catalog-start" });
    return advanceCatalogRunTo(state, targetStageId);
}

function advanceCatalogRunTo(state, targetStageId) {
    while (state.run.currentStageId !== targetStageId) {
        let stage = state.run.stages.find((item) => item.id === state.run.currentStageId);
        if (state.run.status === "awaiting_approval") {
            state = approveConfiguredStage(state, `approval-${stage.attemptHistory.length + 1}`);
            continue;
        }
        if (stage.dispatchState === "ready") {
            state = prepareConfiguredStage(state, `${stage.id}-${stage.attempt + 1}`);
            stage = state.run.stages.find((item) => item.id === state.run.currentStageId);
        }
        if (stage.dispatchState === "sending") {
            state = confirmConfiguredDispatch(state, stage.attemptId);
            stage = state.run.stages.find((item) => item.id === state.run.currentStageId);
        }
        state = completeConfiguredStage(state, {
            stageId: stage.id,
            attemptId: stage.attemptId,
            evidence: `Verified ${stage.title}.`,
        });
    }
    return state;
}

test("configured run pins stages and advances only on a matching evidence report", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-1", attemptId: "attempt-1" });
    assert.equal(state.run.configurationRevision, 3);
    assert.equal(state.run.revision, 1);
    assert.equal(state.run.stages[0].dispatchState, "sending");
    assert.equal(state.run.mission, "Ship feature");
    assert.equal(state.steps.length, 0);
    state = confirmConfiguredDispatch(state, "attempt-1");
    assert.equal(state.run.stages[0].dispatchState, "sent");
    assert.equal(state.run.stages[0].dispatchRevision, 1);
    assert.throws(() => completeConfiguredStage(state, {
        stageId: "investigate", attemptId: "stale-attempt", evidence: "Verified files",
    }), MissionFlowError);
    state = completeConfiguredStage(state, {
        stageId: "investigate", attemptId: "attempt-1", evidence: "Inspected src/feature.mjs and confirmed behavior.",
    });
    assert.equal(state.run.stages[0].status, "done");
    assert.equal(state.run.stages[0].evidence, "Inspected src/feature.mjs and confirmed behavior.");
    assert.equal(state.run.currentStageId, "implement");
    assert.equal(state.run.stages[1].dispatchState, "ready");
    assert.equal(state.run.status, "running");
});

    test("finished runs survive disk reload, a later run, and a new mission", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "sf-run-history-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const file = missionFilePath(dir);
        const single = { ...config, stages: config.stages.slice(0, 1) };
        let state = startConfiguredRun(plan(), single, { runId: "first", attemptId: "a" });
        assert.deepEqual(configuredRunHistory(state), []);
        state = completeConfiguredStage(state, { stageId: "investigate", attemptId: "a", evidence: "Verified files" });
        assert.equal(configuredRunHistory(state)[0].status, "completed");
        state = startConfiguredRun(state, single, { runId: "second", attemptId: "b" });
        state = stopConfiguredRun(state);
        state = setPlan(state, { mission: "Next mission", steps: ["Plan"], newMission: true });
        await saveState(file, state);
        const runs = configuredRunHistory(await loadState(file));
        assert.deepEqual(runs.map(({ id, status }) => [id, status]), [["second", "stopped"], ["first", "completed"]]);
        assert.equal(runs[1].stages[0].attemptHistory[0].evidence, "Verified files");
        assert.equal(runs[0].stages[0].attemptHistory[0].outcome, "stopped");
    });

    test("comparison totals attempt duration and retains retries, revisions and removed-stage evidence", () => {
        const at = (second) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
        const [investigate, implement, verify] = config.stages;
        const stages = [investigate, { ...implement, retryTargetId: investigate.id }, verify];
        let state = startConfiguredRun(null, { ...config, stages }, { runId: "first", attemptId: "a" }, at(0));
        state = completeConfiguredStage(state, { stageId: investigate.id, attemptId: "a", evidence: "Checked" }, at(2));
        state = prepareConfiguredStage(state, "b", at(3));
        state = failConfiguredStage(state, { stageId: implement.id, attemptId: "b", evidence: "Failed checks" }, at(6));
        state = editConfiguredRun(state, [investigate, verify], at(7));
        state = prepareConfiguredStage(state, "c", at(10));
        state = completeConfiguredStage(state, { stageId: investigate.id, attemptId: "c", evidence: "Fixed" }, at(14));
        state = stopConfiguredRun(state, at(15));
        const [run] = summarizeConfiguredRunHistory(state);
        const [first, pending, removed] = run.stages;
        assert.deepEqual([first.durationMs, first.retries, first.status], [6000, 1, "done"]);
        assert.deepEqual(first.attempts.map(({ revision, evidence }) => [revision, evidence]), [[1, "Checked"], [2, "Fixed"]]);
        assert.equal(pending.durationMs, null);
        assert.deepEqual([removed.id, removed.status, removed.durationMs, removed.attempts[0].evidence],
            [implement.id, "removed", 3000, "Failed checks"]);
        assert.equal(run.revisions[0].revision, 1);
    });

    test("replay starts fresh from launch definitions, including custom approval and retry routing", () => {
        const [investigate, implement] = config.stages;
        const gate = { ...investigate, manualApproval: true, userInput: "Which release?" };
        const stages = [gate, { ...implement, requires: [gate.id], retryTargetId: gate.id }];
        let state = startConfiguredRun(null, { ...config, stages }, { mission: "Release", runId: "first", attemptId: "a" });
        state = approveConfiguredStage(state, "b");
        state = editConfiguredRun(state, [gate, { ...stages[1], instructions: "Live edit" }]);
        state = stopConfiguredRun(state);
        const replayed = replayConfiguredRun(state, "first", { runId: "second", attemptId: "c" });
        assert.equal(replayed.run.replayedFromRunId, "first");
        assert.deepEqual([replayed.run.configurationRevision, replayed.run.revision, replayed.run.mission], [3, 1, "Release"]);
        assert.equal(replayed.run.status, "awaiting_approval");
        assert.equal(replayed.run.stages[0].attemptHistory.length, 0);
        assert.equal(stageUserInput(replayed.run.stages[0]), "Which release?");
        assert.equal(replayed.run.stages[1].instructions, implement.instructions);
        assert.equal(replayed.run.stages[1].retryTargetId, gate.id);
        assert.throws(() => replayConfiguredRun(replayed, "first", { runId: "third", attemptId: "d" }), /already active/);
        assert.throws(() => replayConfiguredRun(state, "missing", { runId: "third", attemptId: "d" }), /Unknown finished run/);
        const legacy = structuredClone(state);
        delete legacy.runHistory;
        delete legacy.run.pinnedStages;
        assert.equal(summarizeConfiguredRunHistory(legacy)[0].canReplay, false);
        assert.throws(() => replayConfiguredRun(legacy, "first", { runId: "third", attemptId: "d" }), /original stage definitions/);
        legacy.run.revision = 1;
        assert.equal(replayConfiguredRun(legacy, "first", { runId: "third", attemptId: "d" }).run.replayedFromRunId, "first");
    });

    test("final approval and production rollback both enter history", () => {
        const approval = startConfiguredRun(null, {
            ...config, stages: [{ ...config.stages[0], manualApproval: true }],
        }, { runId: "approval", attemptId: "unused" });
        const approved = approveConfiguredStage(approval, "unused");
        assert.equal(configuredRunHistory(approved)[0].stages[0].attemptHistory[0].outcome, "approved");

        let state = catalogRunAt("prod-env-deployment");
        state = prepareConfiguredStage(state, "prod");
        state = failConfiguredStage(state, { stageId: "prod-env-deployment", attemptId: "prod", evidence: "Deploy failed" });
        state = recordConfiguredRollback(state, "Verified rollback");
        const [run] = summarizeConfiguredRunHistory(state);
        assert.equal(run.status, "stopped");
        assert.equal(run.resolution.evidence, "Verified rollback");
    });

    test("history keeps the 50 newest finished runs", () => {
        const single = { ...config, stages: config.stages.slice(0, 1) };
        let state;
        for (let i = 0; i < 51; i++) {
            state = stopConfiguredRun(startConfiguredRun(state, single, { runId: `run-${i}`, attemptId: `attempt-${i}` }));
        }
        assert.deepEqual(configuredRunHistory(state).map((run) => run.id),
            Array.from({ length: 50 }, (_, i) => `run-${50 - i}`));
    });
test("false conditions skip without dispatch, advance to a runnable stage, and finish when none remain", () => {
    const when = { type: "env", name: "RUN_CHECKS" };
    const [first, second] = config.stages;
    const final = { ...first, id: "final-check", when };
    let state = startConfiguredRun(null, { ...config, stages: [{ ...first, when }, second, final] },
        { runId: "conditional", attemptId: "start" });
    assert.equal(state.run.stages[0].dispatchState, "ready");
    assert.deepEqual(state.run.stages[0].when, when);
    assert.equal(prepareConfiguredStage(state, "unchecked"), state);

    const reason = "Environment variable RUN_CHECKS is not set.";
    state = prepareConfiguredStage(state, "never-sent", undefined, reason);
    assert.equal(state.run.stages[0].status, "skipped");
    assert.equal(state.run.stages[0].attempt, 0);
    assert.equal(state.run.stages[0].attemptId, null);
    assert.equal(state.run.stages[0].skipReason, reason);
    assert.equal(state.run.currentStageId, second.id);
    assert.throws(() => editConfiguredRun(state, [second, final]), /including skipped stages/);
    assert.throws(() => completeConfiguredStage(state, { stageId: first.id, attemptId: "never-sent", evidence: "Passed" }),
        /does not match/);

    state = prepareConfiguredStage(state, "run");
    assert.match(configuredStagePrompt(state.run, state.run.stages[1]), /Investigate \(skipped\)/i);
    state = completeConfiguredStage(state, { stageId: second.id, attemptId: "run", evidence: "Implemented and verified." });
    state = prepareConfiguredStage(state, "also-never-sent", undefined, reason);
    assert.equal(state.run.status, "completed");
    assert.equal(state.run.currentStageId, null);
    assert.deepEqual(state.run.stages.map((stage) => stage.status), ["skipped", "done", "skipped"]);
});

test("a retry reevaluates a previously skipped stage and preserves the skip record", () => {
    const when = { type: "file", path: "dev.yml" };
    const [first, second] = config.stages;
    let state = startConfiguredRun(null, { ...config, stages: [{ ...first, when }, { ...second, retryTargetId: first.id }] },
        { runId: "retry", attemptId: "start" });
    state = prepareConfiguredStage(state, "skip", undefined, "Repository file dev.yml does not exist.");
    state = prepareConfiguredStage(state, "run");
    state = failConfiguredStage(state, { stageId: second.id, attemptId: "run", evidence: "Dev config needed." });
    assert.equal(state.run.currentStageId, first.id);
    assert.equal(state.run.stages[0].skipReason, undefined);
    assert.equal(prepareConfiguredStage(state, "unchecked"), state);
    state = prepareConfiguredStage(state, "retry-attempt", undefined, null);
    const stage = state.run.stages[0];
    assert.equal(stage.dispatchState, "sending");
    assert.equal(stage.attempt, 1);
    assert.equal(stage.attemptHistory[0].outcome, "skipped");
    assert.match(stage.attemptHistory[0].reason, /dev.yml/);
});

test("skipping a stage does not bypass a following manual gate", () => {
    const [first, second] = config.stages;
    const when = { type: "env", name: "RUN_CHECKS" };
    const gate = { ...second, manualApproval: true };
    const ids = { runId: "gate-run", attemptId: "start" };
    assert.throws(() => startConfiguredRun(null, { ...config, stages: [{ ...gate, when }] }, ids), /approval gates cannot/);
    let state = startConfiguredRun(null, { ...config, stages: [{ ...first, when }, gate] }, ids);
    state = prepareConfiguredStage(state, "skip", undefined, "Environment variable RUN_CHECKS is not set.");
    assert.equal(state.run.status, "awaiting_approval");
    assert.equal(state.run.currentStageId, gate.id);
    assert.equal(approveConfiguredStage(state, "approved").run.status, "completed");
});

test("catalog selection enforces prerequisites and preserves catalog retry routes", () => {
    assert.throws(() => buildCatalogStages(["test-env-validation"]), /requires Test env deployment/);
    const stages = buildCatalogStages(["implementation", "feature-plan", "plan-review"]);
    assert.deepEqual(stages.map((stage) => stage.id), ["feature-plan", "plan-review", "implementation"]);
    assert.equal(stages.find((stage) => stage.id === "plan-review").retryTargetId, "feature-plan");
    assert.deepEqual(STAGE_CATALOG.find((stage) => stage.id === "prod-env-deployment").requires, ["implementation"]);
});

test("stage prompts show the flow at the start and ask the user for stage input", () => {
    let state = catalogRunAt("feature-plan");
    let stage = state.run.stages.find((item) => item.id === "feature-plan");
    let prompt = configuredStagePrompt(state.run, stage, { mission: "Release feature" });
    assert.match(prompt, /show the user the whole flow/);
    assert.match(prompt, /1\. Feature plan/);
    assert.match(prompt, /2\. Plan review \(on failure returns to Feature plan\)/);
    assert.match(prompt, /3\. Implementation and fix/);
    assert.match(prompt, /7\. Test env validation \(on failure returns to Implementation and fix\)/);
    assert.match(prompt, /8\. Prod env deployment \(on failure returns to Implementation and fix\)/);
    assert.match(prompt, /9\. Prod env validation \(on failure returns to Implementation and fix\)/);
    assert.doesNotMatch(prompt, /Production approval|waits for user approval/);
    assert.match(prompt, /This stage needs the following input: "What feature should I build\?/);
    assert.match(prompt, /use the ask_user tool to ask only for the details still missing/);
    assert.match(prompt, /Run mission: Release feature/);

    state = catalogRunAt("plan-review");
    stage = state.run.stages.find((item) => item.id === "plan-review");
    prompt = configuredStagePrompt(state.run, stage);
    assert.doesNotMatch(prompt, /show the user the whole flow/);
    assert.doesNotMatch(prompt, /This stage needs the following input/);

    const legacy = { ...state.run.stages.find((item) => item.id === "feature-plan") };
    delete legacy.userInput;
    assert.match(stageUserInput(legacy), /What feature should I build/);
});

test("configured prompts carry the full built-in instructions and criterion for every dispatched stage", () => {
    for (const { id, instructions, completionCriterion, userInput } of STAGE_CATALOG) {
        const state = prepareConfiguredStage(catalogRunAt(id), `${id}-attempt`);
        const stage = state.run.stages.find((item) => item.id === id);
        const prompt = configuredStagePrompt(state.run, stage);
        assert.ok(prompt.includes(`Instructions:\n${instructions}\nCompletion criterion: ${completionCriterion}`), id);
        assert.equal(prompt.includes("This stage needs the following input:"), Boolean(userInput), id);
        if (userInput) assert.ok(prompt.includes(`"${userInput}"`), id);
    }
});

test("repository custom stages keep their retry route and question in a pinned run", () => {
    const catalog = mergeCatalog([
        { id: "custom-dev-deploy", title: "Dev deploy", instructions: "Deploy to dev.", completionCriterion: "Dev is up.", userInput: "Which dev env?" },
        { id: "custom-dev-check", title: "Dev check", instructions: "Check dev.", completionCriterion: "Dev passes.",
            after: "custom-dev-deploy", retryTargetId: "custom-dev-deploy" },
    ]);
    const stages = buildCatalogStages(["custom-dev-check", "custom-dev-deploy"], catalog);
    let state = startConfiguredRun(null, { id: "repo", name: "Repo", revision: 1, stages },
        { mission: "Dev rollout", runId: "run-dev", attemptId: "dev-1" });
    assert.equal(stageUserInput(state.run.stages[0]), "Which dev env?");
    state = confirmConfiguredDispatch(state, "dev-1");
    state = completeConfiguredStage(state, { stageId: "custom-dev-deploy", attemptId: "dev-1", evidence: "Deployed build 42 to dev." });
    state = prepareConfiguredStage(state, "dev-2");
    state = confirmConfiguredDispatch(state, "dev-2");
    state = failConfiguredStage(state, { stageId: "custom-dev-check", attemptId: "dev-2", evidence: "Health check returned 500." });
    assert.equal(state.run.currentStageId, "custom-dev-deploy");
    assert.throws(() => mergeCatalog([{ title: "Bad", instructions: "x", completionCriterion: "y", retryTargetId: "prod-env-validation" }]),
        /must retry an earlier stage/);
});

test("a custom approval gate with prerequisites waits for the user", () => {
    const gate = {
        id: "custom-me-security-sign-off", title: "Security sign-off", summary: "Wait for security.",
        instructions: "Ask security to approve.", completionCriterion: "Security approved.",
        after: "feature-plan", requires: ["feature-plan"], manualApproval: true,
    };
    const catalog = mergeCatalog([gate]);
    assert.throws(() => buildCatalogStages([gate.id], catalog), /requires Feature plan/);
    assert.throws(() => mergeCatalog([{ ...gate, requires: ["plan-review"] }]), /can only require earlier stages/);
    let state = startConfiguredRun(null, {
        id: "gate", name: "Gate flow", revision: 1, stages: buildCatalogStages(["feature-plan", gate.id], catalog),
    }, { mission: "Gate", runId: "run-gate", attemptId: "gate-1" });
    assert.deepEqual(state.run.stages[1].requires, ["feature-plan"]);
    assert.equal(state.run.stages[1].summary, "Wait for security.");
    state = confirmConfiguredDispatch(state, "gate-1");
    state = completeConfiguredStage(state, { stageId: "feature-plan", attemptId: "gate-1", evidence: "Plan written." });
    assert.equal(state.run.status, "awaiting_approval");
    assert.equal(state.run.currentStageId, gate.id);
    assert.match(contextReminder(state), /manual approval \(Security sign-off\) is pending/);
    state = approveConfiguredStage(state, "gate-2");
    assert.equal(state.run.status, "completed");
});

for (const [stageId, targetStageId] of [
    ["plan-review", "feature-plan"],
    ["implementation-review", "implementation"],
    ["automated-checks", "implementation"],
    ["test-env-validation", "implementation"],
    ["prod-env-deployment", "implementation"],
    ["prod-env-validation", "implementation"],
]) {
    test(`${stageId} failure returns to ${targetStageId} with evidence`, () => {
        let state = prepareConfiguredStage(catalogRunAt(stageId), "failed-attempt");
        const failedStage = state.run.stages.find((stage) => stage.id === stageId);
        const evidence = "Observed a failure against the acceptance criteria.";
        state = confirmConfiguredDispatch(state, failedStage.attemptId);
        state = failConfiguredStage(state, { stageId, attemptId: failedStage.attemptId, evidence });
        const target = state.run.stages.find((stage) => stage.id === targetStageId);
        assert.equal(state.run.status, "running");
        assert.equal(state.run.currentStageId, targetStageId);
        assert.equal(target.dispatchState, "ready");
        assert.equal(target.attemptHistory[0].outcome, "completed");
        assert.equal(state.run.stages.find((stage) => stage.id === stageId).attemptHistory[0].outcome, "failed");
        assert.deepEqual(state.run.retryHistory[0], {
            fromStageId: stageId,
            targetStageId,
            attemptId: failedStage.attemptId,
            evidence,
            failedAt: state.run.retryHistory[0].failedAt,
        });
        state = prepareConfiguredStage(state, "retry-attempt");
        const retry = state.run.stages.find((stage) => stage.id === targetStageId);
        assert.ok(configuredStagePrompt(state.run, retry).includes(`Failure evidence from ${failedStage.title}: ${evidence}`));
    });
}

test("production can be selected without the test env stages and never waits for approval", () => {
    assert.throws(() => buildCatalogStages(["prod-env-deployment"]), /requires Implementation and fix/);
    const stages = buildCatalogStages(["feature-plan", "plan-review", "implementation", "prod-env-deployment", "prod-env-validation"]);
    assert.ok(stages.every((stage) => !stage.manualApproval));
    let state = startConfiguredRun(null, { id: "lean", name: "Lean release", revision: 1, stages },
        { mission: "Ship", runId: "lean-run", attemptId: "lean-1" });
    state = advanceCatalogRunTo(state, "prod-env-validation");
    assert.equal(state.run.status, "running");
    assert.equal(state.run.pendingApproval, null);
    assert.ok(state.run.stages.find((stage) => stage.id === "prod-env-deployment").evidence);
    assert.throws(() => startConfiguredRun(state, { id: "other", name: "Other", revision: 1, stages },
        { mission: "Other", runId: "other-run", attemptId: "other-1" }), /already active/);
});

test("a production failure goes back to Implementation and fix, then redeploys without approval", () => {
    let state = prepareConfiguredStage(catalogRunAt("prod-env-validation"), "prod-validation-attempt");
    state = failConfiguredStage(state, {
        stageId: "prod-env-validation",
        attemptId: "prod-validation-attempt",
        evidence: "Production health check failed.",
    });
    assert.equal(state.run.currentStageId, "implementation");
    assert.equal(state.run.stages.find((stage) => stage.id === "prod-env-deployment").status, "pending");
    state = prepareConfiguredStage(advanceCatalogRunTo(state, "prod-env-deployment"), "prod-redeploy");
    const deployment = state.run.stages.find((stage) => stage.id === "prod-env-deployment");
    assert.equal(state.run.status, "running");
    assert.equal(state.run.pendingApproval, null);
    assert.equal(deployment.attempt, 2);
    assert.equal(state.run.stages.find((stage) => stage.id === "test-env-validation").attemptHistory.length, 2);
});

test("a completed rollback can be recorded while a production failure is being fixed", () => {
    let state = prepareConfiguredStage(catalogRunAt("prod-env-deployment"), "prod-deploy");
    assert.throws(() => recordConfiguredRollback(state, "Not a retry"), /only be recorded after a failed production/);
    state = failConfiguredStage(state, {
        stageId: "prod-env-deployment",
        attemptId: state.run.stages.find((stage) => stage.id === "prod-env-deployment").attemptId,
        evidence: "Production rollout failed.",
    });
    assert.throws(() => recordConfiguredRollback(state, ""), /Rollback evidence is required/);
    const evidence = "Rolled back to release 42 and verified health.";
    const stopped = recordConfiguredRollback(state, evidence);
    assert.equal(stopped.run.status, "stopped");
    assert.equal(stopped.run.currentStageId, null);
    assert.deepEqual(stopped.run.resolution, { outcome: "rolled_back", evidence, completedAt: stopped.run.resolution.completedAt });
});

test("saved flows that still list Production approval start without it", () => {
    assert.ok(!STAGE_CATALOG.some((stage) => stage.id === "production-approval"));
    const ids = ["feature-plan", "plan-review", "implementation", "production-approval", "prod-env-deployment"];
    assert.deepEqual(buildCatalogStages(ids).map((stage) => stage.id), ["feature-plan", "plan-review", "implementation", "prod-env-deployment"]);
    const pinned = [
        ...buildCatalogStages(["feature-plan", "plan-review", "implementation"]),
        { id: "production-approval", title: "Production approval", instructions: "Wait.", completionCriterion: "Approved." },
        { id: "custom-smoke", title: "Smoke", instructions: "Smoke.", completionCriterion: "Smoke passes.", retryTargetId: "production-approval" },
    ];
    const state = startConfiguredRun(null, { id: "old", name: "Old", revision: 1, stages: pinned },
        { mission: "Old", runId: "old-run", attemptId: "old-1" });
    assert.deepEqual(state.run.stages.map((stage) => stage.id), ["feature-plan", "plan-review", "implementation", "custom-smoke"]);
    assert.equal(state.run.stages[3].retryTargetId, undefined);
    const merged = mergeCatalog([{ id: "custom-gate", title: "Gate", instructions: "x", completionCriterion: "y",
        after: "production-approval", requires: ["production-approval"], retryTargetId: "production-approval" }]);
    const gate = merged.find((stage) => stage.id === "custom-gate");
    assert.equal(merged[merged.indexOf(gate) - 1].id, "test-env-validation");
    assert.deepEqual(gate.requires, []);
    assert.equal(gate.retryTargetId, undefined);
});
test("live run edits preserve stable IDs and completed stage evidence", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-2", attemptId: "attempt-1" });
    state = confirmConfiguredDispatch(state, "attempt-1");
    state = completeConfiguredStage(state, {
        stageId: "investigate", attemptId: "attempt-1", evidence: "Inspected existing behavior.",
    });
    state = prepareConfiguredStage(state, "attempt-2");
    state = confirmConfiguredDispatch(state, "attempt-2");
    const stages = [
        config.stages[0],
        { ...config.stages[1], title: "Build feature", instructions: "Implement the requested change carefully." },
        { ...config.stages[2], title: "Validate", instructions: "Run tests, then inspect the final diff." },
        { id: "document", title: "Document", instructions: "Update the relevant documentation.", completionCriterion: "Documentation reflects the behavior." },
    ];
    const edited = editConfiguredRun(state, stages);
    assert.equal(edited.run.revision, 2);
    assert.equal(edited.run.history[0].revision, 1);
    assert.equal(edited.run.currentStageId, "implement");
    assert.equal(edited.run.stages[1].title, "Build feature");
    assert.equal(edited.run.stages[1].dispatchSnapshot.title, "Implement");
    assert.ok(configuredStagePrompt(edited.run, edited.run.stages[1]).includes(`Instructions:\n${config.stages[1].instructions}`));
    assert.equal(edited.run.stages[0].status, "done");
    assert.equal(edited.run.stages[0].evidence, "Inspected existing behavior.");
    assert.equal(edited.run.stages[1].status, "active");
    assert.equal(edited.run.stages[3].status, "pending");
    assert.throws(() => editConfiguredRun(edited, [
        { ...stages[0], title: "Changed completed stage" }, ...stages.slice(1),
    ]), MissionFlowError);
    assert.throws(() => editConfiguredRun(edited, stages.slice(1)), MissionFlowError);
});

test("agent flow suggestions remain inert until user approval", () => {
    const state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-3", attemptId: "attempt-1" });
    const proposal = config.stages.map((stage) => ({ ...stage }));
    proposal.push({
        id: "document", title: "Document", instructions: "Update docs.",
        completionCriterion: "Relevant docs are updated.",
    });
    const suggested = suggestConfiguredRunEdit(state, proposal);
    assert.equal(suggested.run.revision, 1);
    assert.equal(suggested.run.stages.length, 3);
    assert.equal(suggested.run.suggestion.stages.length, 4);
    const rejected = resolveConfiguredRunSuggestion(suggested, false);
    assert.equal(rejected.run.suggestion, null);
    assert.equal(rejected.run.stages.length, 3);
    const accepted = resolveConfiguredRunSuggestion(suggested, true);
    assert.equal(accepted.run.revision, 2);
    assert.equal(accepted.run.stages.length, 4);
});

test("uncertain dispatch pauses after recovery and explicit resume creates a new attempt", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-4", attemptId: "attempt-1" });
    state = recoverConfiguredRun(state);
    assert.equal(state.run.status, "paused");
    assert.match(state.run.pauseReason, /inspect the work/i);
    state = resumeConfiguredRun(state, "attempt-2");
    assert.equal(state.run.status, "running");
    assert.equal(state.run.stages[0].attempt, 2);
    assert.equal(state.run.stages[0].attemptId, "attempt-2");
    assert.equal(state.run.stages[0].dispatchState, "sending");
    assert.throws(() => completeConfiguredStage(state, {
        stageId: "investigate", attemptId: "attempt-1", evidence: "Old attempt reported complete.",
    }), MissionFlowError);
    state = stopConfiguredRun(state);
    assert.equal(state.run.status, "stopped");
});

test("pause takes effect after the active attempt instead of invalidating it", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-pause", attemptId: "attempt-1" });
    state = confirmConfiguredDispatch(state, "attempt-1");
    state = requestConfiguredRunPause(state);
    assert.equal(state.run.status, "running");
    assert.equal(state.run.pauseRequested, true);
    state = completeConfiguredStage(state, {
        stageId: "investigate", attemptId: "attempt-1", evidence: "Inspected existing behavior.",
    });
    assert.equal(state.run.currentStageId, "implement");
    state = settleConfiguredRunTurn(state, "completed");
    assert.equal(state.run.status, "paused");
    assert.equal(state.run.stages[1].dispatchState, "ready");
});

test("a stage turn ending without its completion tool pauses instead of advancing", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-unreported", attemptId: "attempt-1" });
    state = confirmConfiguredDispatch(state, "attempt-1");
    state = settleConfiguredRunTurn(state, "completed");
    assert.equal(state.run.status, "paused");
    assert.match(state.run.pauseReason, /without a verified stage-completion report/i);
    assert.equal(state.run.currentStageId, "investigate");
});

test("Autopilot continuation boundaries and unrelated queued turns do not settle configured runs", () => {
    let state = startConfiguredRun(null, config, {
        mission: "Ship feature",
        runId: "run-idle-boundary",
        attemptId: "attempt-1",
    });
    state = confirmConfiguredDispatch(state, "attempt-1");
    const run = state.run;
    assert.equal(shouldProcessSessionIdle(run, { mode: "autopilot" }), false);
    assert.equal(shouldProcessSessionIdle(run, {
        mode: "autopilot",
        autopilotStopped: true,
        activeRunMessageId: "configured-message",
        lastRootAssistantMessageId: "configured-message",
    }), true);
    assert.equal(shouldProcessSessionIdle(run, {
        activeRunMessageId: "configured-message",
        lastRootAssistantMessageId: "unrelated-message",
    }), false);
    assert.equal(shouldProcessSessionIdle(run, { dispatchPending: true }), false);
    assert.equal(shouldProcessSessionIdle(null, { mode: "interactive" }), true);
});

test("an interrupted turn pauses before dispatching the next stage", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-interrupted", attemptId: "attempt-1" });
    state = confirmConfiguredDispatch(state, "attempt-1");
    state = completeConfiguredStage(state, {
        stageId: "investigate", attemptId: "attempt-1", evidence: "Inspected the existing behavior.",
    });
    state = settleConfiguredRunTurn(state, "interrupted");
    assert.equal(state.run.status, "paused");
    assert.equal(state.run.currentStageId, "implement");
    assert.equal(state.run.stages[1].dispatchState, "ready");
});

test("restart invalidates the old attempt and redispatches only at the turn boundary", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-restart", attemptId: "attempt-1" });
    state = confirmConfiguredDispatch(state, "attempt-1");
    state = requestConfiguredRunRestart(state);
    assert.equal(state.run.restartRequested, true);
    assert.throws(() => completeConfiguredStage(state, {
        stageId: "investigate", attemptId: "attempt-1", evidence: "Old attempt.",
    }), MissionFlowError);
    state = settleConfiguredRunTurn(state, "completed");
    assert.equal(state.run.currentStageId, "investigate");
    assert.equal(state.run.stages[0].dispatchState, "ready");
    assert.equal(state.run.stages[0].attemptId, null);
    state = prepareConfiguredStage(state, "attempt-2");
    assert.equal(state.run.stages[0].attempt, 2);
    assert.equal(state.run.stages[0].attemptId, "attempt-2");
});

test("the agent's mission checklist is independent of the Session Factory run", () => {
    let state = startConfiguredRun(null, config, { mission: "Ship feature", runId: "run-5", attemptId: "attempt-1" });
    state = setPlan(state, { mission: "Investigate the feature", steps: ["Read code", "Write notes"] });
    state = updateStep(state, { step: 1, status: "active" });
    assert.deepEqual(state.steps.map((step) => step.title), ["Read code", "Write notes"]);
    assert.equal(state.run.currentStageId, "investigate");
    assert.equal(state.run.stages.length, 3);

    state = setPlan(state, { mission: "Implement the feature", steps: ["Edit"], newMission: true });
    assert.equal(state.pastMissions.length, 1);
    assert.equal(state.run.id, "run-5");
    assert.equal(summarize(state).run.id, "run-5");
    assert.equal(carryLinks(state, createDraft(["hello"])).run.id, "run-5");

    const reminder = contextReminder(state);
    assert.match(reminder, /\[Session Factory configured run\] Feature workflow/);
    assert.match(reminder, /\[Session Factory mission flow\] Mission: Implement the feature/);
    assert.equal(summarize(startConfiguredRun(null, config, { mission: "x", runId: "r", attemptId: "a" })).run.id, "r");
});
