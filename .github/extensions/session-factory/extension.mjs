// Extension: session-factory
// Per-session persistent mission flow (linear checklist) with a progress canvas.
//
// Scaffolded with `extensions_manage scaffold kind=canvas`. extension.json
// declares the canvas and its actions; this entry point registers the canvas
// from that declaration (so the two cannot drift) and adds the mission-flow
// tools, hooks and event observers.
//
// Automatic mission flow (global setting, on by default, toggled from the
// canvas settings button) opens the canvas in every session, drafts a mission
// from the session's prompts when no file exists, and asks the agent through
// per-prompt context to build and maintain the plan within its turn. The
// global default view is separate from the open canvas's local view switch.
//
// extension.json intentionally omits `"initialization": "module"`: hooks and
// background event observers must not depend on request-driven activation, so
// this extension starts eagerly with the session.
//
// Module layout:
//   store.mjs        pure state transitions + JSON persistence (unit tested)
//   nesting.mjs      parent/child session links and live child summaries
//   workitems.mjs    opt-in GitHub issue / Azure DevOps work-item sync
//   settings.mjs     global user settings (automatic mission flow, default view)
//   canvas-page.mjs  HTML page rendered by the canvas (modules in canvas-page/)
//   test/            node:test suite

import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { joinSession, createCanvas } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import { MAX_ESTIMATE_MINUTES } from "./schema.mjs";
import {
    MissionFlowError,
    ReadOnlyStateError,
    carryLinks,
    childIds,
    contextReminder,
    approveConfiguredStage,
    bindParallelBranch,
    completeConfiguredStage,
    configuredReadyStages,
    configuredStagePrompt,
    configuredStageVerifySpec,
    confirmConfiguredDispatch,
    createDraft,
    editConfiguredRun,
    emptyState,
    failConfiguredStage,
    isReadOnlyState,
    loadState,
    missionFilePath,
    needsPlan,
    parallelBranches,
    pauseConfiguredRun,
    prepareConfiguredStage,
    recordChild,
    recordChildReport,
    recordPrompt,
    reportParallelBranch,
    recordConfiguredRollback,
    recordConfiguredStageVerification,
    recordReply,
    recordStepVerification,
    recordToolActivity,
    recordCompletionSignals,
    recordTurnEnd,
    recoverConfiguredRun,
    replayConfiguredRun,
    resolveConfiguredRunSuggestion,
    resumeConfiguredRun,
    requestConfiguredRunPause,
    requestConfiguredRunRestart,
    settleConfiguredRunTurn,
    saveState,
    setBlocker,
    setParent,
    setPlan,
    setStateWarningHandler,
    shouldProcessSessionIdle,
    startConfiguredRun,
    stepVerifySpec,
    stopConfiguredRun,
    summarizeConfiguredRunHistory,
    suggestConfiguredRunEdit,
    summarize,
    summarizeSession,
    updateStep,
    planHistory,
    restorePlanRevision,
    undoPlanChange,
    updateStepEstimate,
} from "./store.mjs";
import {
    MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS, SCOPES, VIEWS,
    isRecommendedOptionTimeout, isValidDecisionTimeoutSeconds, isValidWebhookUrl,
    loadSettings, publicSettings, saveSettings,
} from "./settings.mjs";
import { notifyTransitions } from "./notifications.mjs";
import { recommendedFormValues, submitRecommendedDecision } from "./decisions.mjs";
import { trackRecommendedOption } from "./recommended-option.mjs";
import {
    isSupervisorRequest, reviewSupervisorTurn, shouldReviewSupervisorTurn,
    SUPERVISOR_MODES, SUPERVISOR_PREFIX, supervisorSnapshot,
} from "./supervisor.mjs";
import { renderPage } from "./canvas-page.mjs";
import { evaluateStageCondition } from "./stage-conditions.mjs";
import { detectCompletionSignals, extractActivity, hasActivity } from "./activity.mjs";
import { createGitHubStatusCache } from "./github-status.mjs";
import { deleteUserTemplate, findTemplate, listTemplates, saveUserTemplate } from "./templates.mjs";
import { suggestTemplates } from "./template-history.mjs";
import {
    deleteConfiguration,
    deleteCustomStage,
    findConfiguration,
    findRepoRoot,
    listConfigurationSources,
    migrateSharedStages,
    resolveUsername,
    saveConfiguration,
    saveCustomStage,
    setDefaultConfiguration,
} from "./configurations.mjs";
import { exportFilename, exportFlow, normalizeExportFormat } from "./export.mjs";
import { scanMissionHistory, scanSessions, workspaceMetadata } from "./dashboard.mjs";
import { loadTeamConfig, readTeamSummaries, teamDestination, teamPublisher, TeamDashboardError } from "./team-dashboard.mjs";
import { agentSourceId, canOpenSession, parseChildSession, readChildren } from "./nesting.mjs";
import {
    applySyncResult, createCliRunner, linkWorkItem, syncWorkItems, unlinkWorkItem, workItemLines,
} from "./workitems.mjs";
import { parallelBranchAttempt, parallelLaunchPrompt, PARALLEL_REPORT_PREFIX, parseParallelReport } from "./parallel-stages.mjs";
import { approveVerifyCommand, describeVerification, isVerifyApproved, pickWorkingDirectory, runVerifyCommand, skippedVerification, VERIFY_SKIPPED } from "./verify.mjs";

const CANVAS_INSTANCE_ID = "session-factory-mission-flow";
const NUDGE_PREFIX = "[Session Factory]";
const ASK_PREFIX = "[Session Flow]";
const RUN_PREFIX = "[Session Factory run]";
const execFileAsync = promisify(execFile);
const INTERNAL_PROMPT_PREFIXES = [NUDGE_PREFIX, RUN_PREFIX, ASK_PREFIX, PARALLEL_REPORT_PREFIX];
const ASK_ACTIONS = {
    continue: (n, title) => `Continue working on step ${n}: "${title}". Keep the mission flow updated.`,
    verify: (n, title) => `Verify step ${n}: "${title}". Check the real state (files, tests, git); if it is complete, mark it done with evidence, otherwise say what is missing.`,
    explain: (n, title) => `Explain the status of step ${n}: "${title}" — what was done, what is left, and any risks. Do not change code.`,
    nested: (n, title, state) => [
        `Start step ${n}: "${title}" in a new nested session.`,
        `Mark step ${n} active, then call create_session (nested under this session, coordinating with you) with a kickoff prompt that gives the mission "${state.mission}", the full ordered step list with current statuses, and asks it to carry out step ${n}, verify the result and report back.`,
        `Plan steps: ${state.steps.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join("; ")}.`,
        `When the nested session reports back, verify its work, mark step ${n} done with evidence (or blocked with a note) and continue the flow from the next step.`,
    ].join(" "),
};

let session; // assigned once joinSession resolves
let recommendedOption;
const servers = new Map(); // canvas instanceId -> { server, url }
let lastWorkingDirectory = null; // session working directory reported by the host
let activeRunMessageId = null;
let lastRootAssistantMessageId = null;
let autopilotStopped = false;
let runDispatchPending = false;
let supervisorRequestId = null;
let supervisorConfiguredTurn = false;
let supervisorEpoch = 0;
const dispatchingAttempts = new Set();
const pendingDecisionTimeouts = new Map();
const completedDecisionRequestIds = new Set();

function cancelDecisionTimeout(requestId) {
    const pending = pendingDecisionTimeouts.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingDecisionTimeouts.delete(requestId);
}

function clearDecisionTimeouts() {
    for (const requestId of pendingDecisionTimeouts.keys()) cancelDecisionTimeout(requestId);
}

function decisionTimeoutSnapshot() {
    return Array.from(pendingDecisionTimeouts.values(), ({ question, expiresAt }) => ({
        question,
        expiresAt: new Date(expiresAt).toISOString(),
    }));
}

async function expireDecisionTimeout(requestId) {
    const pending = pendingDecisionTimeouts.get(requestId);
    if (!pending) return;
    try {
        const settings = await loadSettings();
        if (!settings.autoAnswerRecommendedChoices) return;

        if (await submitRecommendedDecision(session.rpc.ui, requestId)) {
            session.log("Session Factory automatically submitted the explicitly recommended form choices after the configured decision timeout.");
        }
    } catch (err) {
        session?.log(`session-factory: could not submit an expired recommended decision: ${err.message}`, { level: "warning" });
    } finally {
        cancelDecisionTimeout(requestId);
    }
}

async function scheduleDecisionTimeout(event) {
    if (event.agentId || !session.capabilities.ui?.elicitation) return;
    const { requestId, elicitationSource, mode, requestedSchema, message } = event.data ?? {};
    if (!requestId || completedDecisionRequestIds.has(requestId) || elicitationSource || (mode && mode !== "form")) return;
    const settings = await loadSettings();
    if (
        completedDecisionRequestIds.has(requestId)
        || !settings.autoAnswerRecommendedChoices
        || !recommendedFormValues(requestedSchema)
    ) return;

    cancelDecisionTimeout(requestId);
    const expiresAt = Date.now() + settings.decisionTimeoutSeconds * 1000;
    const timer = setTimeout(() => expireDecisionTimeout(requestId), Math.max(0, expiresAt - Date.now()));
    pendingDecisionTimeouts.set(requestId, {
        timer,
        question: typeof message === "string" ? message : "Recommended choices",
        expiresAt,
    });
}

// Each distinct load warning (migration, repair, quarantine, newer schema) is logged once.
const loggedStateWarnings = new Set();
setStateWarningHandler((message) => {
    if (loggedStateWarnings.has(message)) return;
    loggedStateWarnings.add(message);
    if (loggedStateWarnings.size > 200) loggedStateWarnings.delete(loggedStateWarnings.values().next().value);
    session?.log(`session-factory: ${message}`, { level: "warning" });
});

// Background observers skip read-only flows quietly; the load warning already explains why.
function logStateFailure(prefix, err) {
    if (err instanceof ReadOnlyStateError) return;
    session?.log(`session-factory: ${prefix}: ${err.message}`, { level: "warning" });
}

// Serialize all read-modify-write cycles so hooks, events and tools never race.
// Only this path repairs, quarantines or upgrades the file on disk.
let queue = Promise.resolve();
let templateQueue = Promise.resolve();
function withTemplateWrite(write) {
    const run = templateQueue.then(write);
    templateQueue = run.catch(() => {});
    return run;
}

function withState(workspacePath, mutate) {
    const run = queue.then(async () => {
        const file = missionFilePath(workspacePath);
        const current = await loadState(file, { repair: true });
        if (isReadOnlyState(current)) {
            throw new ReadOnlyStateError(
                `This session's mission flow uses schema version ${current.schemaVersion}, newer than this Session Factory supports. It is read-only; update Session Factory to change it.`,
            );
        }
        const next = await mutate(current);
        if (next && next !== current) {
            await saveState(file, next);
            void notifyTransitions(current, next, {
                loadSettings,
                warn: (message) => session?.log(message, { level: "warning" }),
            });
        }
        return next ?? current;
    });
    queue = run.catch(() => {});
    return run;
}

function workspaceOrNull(s) {
    return s?.workspacePath ?? null;
}

const NO_WORKSPACE = {
    textResultForLlm:
        "Mission flow is unavailable: this session has no workspace directory (session.workspacePath is undefined), so there is nowhere to persist the plan.",
    resultType: "failure",
};

// Verify commands run where the session works. The joined session object has no
// working-directory property, so ask the runtime (metadata snapshot), then fall
// back to directories the runtime reported through hooks or the canvas host.
// Never guess: with no existing directory the command is recorded as not run.
let hookWorkingDirectory = null;
async function resolveVerifyWorkingDirectory() {
    let snapshot = null;
    try {
        snapshot = await session?.rpc?.metadata?.snapshot?.();
    } catch {
        // Older runtimes; use the reported directories instead.
    }
    return pickWorkingDirectory([
        snapshot?.executionWorkingDirectory,
        snapshot?.workingDirectory,
        hookWorkingDirectory,
        lastWorkingDirectory,
    ]);
}

// Run a verify spec, or record why it was not run (repository command awaiting
// the user's approval, or no known working directory).
// `workingDirectory` pins the directory (a parallel branch's worktree) with no fallback.
async function runVerifySpec(spec, options = {}) {
    if (spec.source && !(await isVerifyApproved(spec.command, spec.source))) {
        return skippedVerification(spec.command, VERIFY_SKIPPED.awaitingApproval, { source: spec.source });
    }
    const cwd = Object.hasOwn(options, "workingDirectory")
        ? await pickWorkingDirectory([options.workingDirectory])
        : await resolveVerifyWorkingDirectory();
    if (!cwd) return skippedVerification(spec.command, VERIFY_SKIPPED.noWorkingDirectory, { source: spec.source });
    const result = await runVerifyCommand(spec.command, { cwd, timeoutMs: spec.timeoutSeconds * 1000 });
    return spec.source ? { ...result, source: spec.source } : result;
}

const isFailedRun = (verification) => verification && !verification.ok && !verification.skipped;

// The verify settings that apply to a run stage: the dispatched snapshot while an attempt is out.
function stageVerifyTarget(stage) {
    return ["sending", "sent"].includes(stage?.dispatchState) && stage.dispatchSnapshot ? stage.dispatchSnapshot : stage;
}

// Tell the canvas which repository-sourced verify commands still need approval.
async function decorateRun(run) {
    if (!run?.stages?.length) return run;
    const stages = await Promise.all(run.stages.map(async (stage) => {
        const target = stageVerifyTarget(stage);
        if (!target?.verify || !target.verifySource) return stage;
        const approved = await isVerifyApproved(target.verify, target.verifySource).catch(() => false);
        return { ...stage, verifyApproval: approved ? "approved" : "required", verifyApprovalCommand: target.verify, verifyApprovalSource: target.verifySource };
    }));
    return { ...run, stages };
}

function verifyFailure(headline, verification) {
    return {
        textResultForLlm: [
            `${headline} ${describeVerification(verification)} (cwd: ${verification.cwd}).`,
            verification.output ? `Output tail:\n${verification.output}` : "No output.",
        ].join("\n"),
        resultType: "failure",
    };
}

function runLines(run) {
    if (!run) return [];
    const lines = [`Session Factory run: ${run.configurationName}, flow revision ${run.revision}, status ${run.status}.`];
    if (run.pauseReason) lines.push(`Pause reason: ${run.pauseReason}`);
    const stage = run.stages.find((item) => item.id === run.currentStageId);
    if (stage?.parallelGroup) {
        lines.push(`Current parallel group: ${stage.parallelGroup}.`);
        for (const branch of parallelBranches(run)) lines.push(`  ${branch.id}: ${branch.status} (${branch.dispatchState ?? "not dispatched"})`);
    } else if (stage) {
        const snapshot = stage.dispatchSnapshot ?? stage;
        lines.push(`Current configured stage ID: ${stage.id}; attempt ID: ${stage.attemptId ?? "not dispatched yet"}.`);
        lines.push(`Completion criterion: ${snapshot.completionCriterion}`);
        if (snapshot.verify) lines.push(`Verify command (run by Session Factory on completion): ${snapshot.verify}`);
    }
    return lines;
}

function asToolResult(state, headline) {
    const s = summarize(state);
    if (s.readOnly) headline += `\n(Read-only: written by a newer Session Factory schema; update the extension to change it.)`;
    if (!s.exists) return [headline, "No mission plan exists yet.", ...runLines(s.run)].join("\n");
    const lines = [
        headline,
        `Mission: ${s.mission}`,
        `Progress: ${s.progress.done}/${s.progress.total} done`,
        `Active step: ${s.activeStep ? `${s.activeStep.number}. ${s.activeStep.title}` : "none"}`,
        `Blocker: ${s.blocker ? `${s.blocker.step ? `step ${s.blocker.step}: ` : ""}${s.blocker.reason}` : "none"}`,
        "Steps:",
        ...s.steps.flatMap((st) => [
            `  ${toolStepLine(st.number, st)}${st.subStepProgress ? ` (${st.subStepProgress.done}/${st.subStepProgress.total} sub-steps done)` : ""}`,
            ...(st.subSteps ?? []).map((sub, i) => `    ${toolStepLine(`${st.number}.${i + 1}`, sub)}`),
        ]),
    ];
    if (s.turn?.lastOutcome && s.turn.lastOutcome !== "completed") {
        lines.push(`Previous turn outcome: ${s.turn.lastOutcome}`);
    }
    lines.push(...workItemLines(state));
    lines.push(...runLines(s.run));
    return lines.join("\n");
}

function toolStepLine(number, st) {
    return `${number}. [${st.status}] ${st.title}${st.verify ? ` (verify: ${st.verify})` : ""}${st.estimateMinutes === undefined ? "" : ` (estimate: ${st.estimateMinutes} min)`}${st.evidence ? ` (evidence: ${st.evidence})` : ""}${st.note ? ` (note: ${st.note})` : ""}`;
}

// Work-item sync runs outside the state queue (CLI calls can be slow); one pass at a time.
let workItemSync = null;
function runWorkItemSync(ws, { manual = false } = {}) {
    if (workItemSync) return Promise.resolve({ skipped: "A work-item sync is already running." });
    workItemSync = (async () => {
        const state = await loadState(missionFilePath(ws));
        const result = await syncWorkItems(state, { run: createCliRunner({ cwd: lastWorkingDirectory }), manual });
        if (result.skipped) return result;
        await withState(ws, (cur) => applySyncResult(cur, result));
        return result;
    })().finally(() => { workItemSync = null; });
    return workItemSync;
}

function syncSummary(result) {
    if (result.skipped) return result.skipped;
    const lines = [
        result.pushed.length ? `Pushed: ${result.pushed.join("; ")}.` : "Nothing to push; external items already match.",
        ...result.errors.map((error) => `Error: ${error}`),
        ...result.hints.map((hint) => `External hint (non-binding; do not change step status on this alone): ${hint}`),
    ];
    return lines.join("\n");
}

function toolHandler(fn) {
    return async (args) => {
        const ws = workspaceOrNull(session);
        if (!ws) return NO_WORKSPACE;
        try {
            return await fn(ws, args ?? {});
        } catch (err) {
            if (err instanceof MissionFlowError) {
                return { textResultForLlm: err.message, resultType: "failure" };
            }
            throw err;
        }
    };
}

const tools = [
    {
        name: "mission_flow_get",
        description:
            "Read this session's Session Factory mission flow: mission, ordered steps with status, active step, blocker and progress. Call at the start of a turn when working on a planned mission.",
        parameters: { type: "object", properties: {} },
        skipPermission: true,
        handler: toolHandler(async (ws) => asToolResult(await loadState(missionFilePath(ws)), "Current mission flow:")),
    },
    {
        name: "mission_flow_set_plan",
        description:
            "Create or revise the current mission as an ordered checklist with optional one-level sub-steps. Revisions keep status and evidence for matching titles. For a distinct goal, set newMission to true to archive the previous plan in Full Session.",
        parameters: {
            type: "object",
            properties: {
                mission: { type: "string", description: "One-sentence mission for this session." },
                newMission: { type: "boolean", description: "True for a distinct goal; omit for a revision of the current mission." },
                steps: {
                    type: "array",
                    items: {
                        anyOf: [
                            { type: "string" },
                            {
                                type: "object",
                                properties: {
                                    title: { type: "string" },
                                    subSteps: { type: "array", items: { type: "string" } },
                                    estimateMinutes: {
                                        anyOf: [{ type: "integer", minimum: 1, maximum: MAX_ESTIMATE_MINUTES }, { type: "null" }],
                                        description: "Optional estimate in minutes. Omit to retain it on revision; null clears it.",
                                    },
                                    verify: { type: "string", description: "Optional shell command Session Factory runs (in the session's working directory) when this step itself is marked done (not its sub-steps); a non-zero exit rejects done. Empty string clears it." },
                                    verifyTimeoutSeconds: { type: "integer", minimum: 1, maximum: 900, description: "Optional verify timeout in seconds (default 120, max 900)." },
                                },
                                required: ["title"],
                                additionalProperties: false,
                            },
                        ],
                    },
                    description: "Ordered step titles or objects with title, optional subSteps, estimateMinutes, verify and verifyTimeoutSeconds. Omit subSteps to keep a matching step's checklist; pass [] to clear it. A plain string keeps an existing step's verify settings.",
                },
            },
            required: ["mission", "steps"],
        },
        handler: toolHandler(async (ws, args) => {
            const next = await withState(ws, (cur) => setPlan(cur, args));
            return asToolResult(next, "Mission plan saved.");
        }),
    },
    {
        name: "mission_flow_update_step",
        description:
            "Set the status of a step or one of its sub-steps. Only one parent step is active at a time; sub-step updates do not change parent status or the mission blocker. `done` REQUIRES verified `evidence`; `blocked` requires a `note`. If the step has a verify command, Session Factory runs it when the step itself (not a sub-step) is marked done and rejects done on a non-zero exit (evidence then defaults to the verify result). If no working directory can be determined, or a command needs approval, it is recorded as not run and done needs your own evidence.",
        parameters: {
            type: "object",
            properties: {
                step: { type: "integer", minimum: 1, description: "1-based step number." },
                subStep: { type: "integer", minimum: 1, description: "Optional 1-based sub-step number within the parent step." },
                status: { type: "string", enum: ["pending", "active", "done", "blocked", "skipped"] },
                evidence: { type: "string", description: "Required for done unless a verify command passes: concrete verification performed." },
                note: { type: "string", description: "Short note; required for blocked (the blocker reason)." },
                verify: { type: "string", description: "Optional: set this step's verify command (empty string clears it). It runs in the session's working directory with a timeout whenever the step is marked done." },
                verifyTimeoutSeconds: { type: "integer", minimum: 1, maximum: 900, description: "Optional verify timeout in seconds (default 120, max 900)." },
            },
            required: ["step", "status"],
        },
        handler: toolHandler(async (ws, args) => {
            let verification;
            if (args.status === "done") {
                const spec = stepVerifySpec(await loadState(missionFilePath(ws)), args);
                if (spec) {
                    verification = await runVerifySpec(spec);
                    if (isFailedRun(verification)) {
                        await withState(ws, (cur) => recordStepVerification(cur, args, verification));
                        return verifyFailure(`Step ${args.step} was not marked done.`, verification);
                    }
                }
            }
            const next = await withState(ws, (cur) => updateStep(cur, { ...args, verification }));
            const label = args.subStep === undefined ? `Step ${args.step}` : `Sub-step ${args.step}.${args.subStep}`;
            return asToolResult(next, `${label} updated.${verification ? ` ${describeVerification(verification)}.` : ""}`);
        }),
    },
    {
        name: "mission_flow_set_blocker",
        description:
            "Record a blocker that stops progress (optionally tied to a step, which becomes blocked), or clear it by passing an empty reason.",
        parameters: {
            type: "object",
            properties: {
                reason: { type: "string", description: "What is blocking progress; empty string clears the blocker." },
                step: { type: "integer", minimum: 1, description: "Optional 1-based step the blocker applies to." },
            },
            required: ["reason"],
        },
        handler: toolHandler(async (ws, args) => {
            const next = await withState(ws, (cur) => setBlocker(cur, args));
            return asToolResult(next, args.reason ? "Blocker recorded." : "Blocker cleared.");
        }),
    },
    {
        name: "mission_flow_complete_configured_stage",
        description:
            "Report completion of the active Session Factory configured stage. Call only after verifying the stage's completion criterion; include concrete evidence and the exact stage and attempt IDs supplied in the stage instructions. If the stage has a verify command, Session Factory runs it first and rejects completion on a non-zero exit. A repository-sourced command the user has not approved yet, or one with no known working directory, is recorded as not run and does not block completion.",
        parameters: {
            type: "object",
            properties: {
                stageId: { type: "string", description: "Exact stable ID of the active stage." },
                attemptId: { type: "string", description: "Exact ID of this stage attempt." },
                evidence: { type: "string", description: "Concrete verification evidence for the completion criterion." },
            },
            required: ["stageId", "attemptId", "evidence"],
        },
        handler: toolHandler(async (ws, args) => {
            let verification;
            const spec = configuredStageVerifySpec(await loadState(missionFilePath(ws)), args);
            if (spec) {
                verification = await runVerifySpec(spec);
                if (isFailedRun(verification)) {
                    await withState(ws, (cur) => recordConfiguredStageVerification(cur, args, verification));
                    return verifyFailure("The stage was not completed. Fix the cause and report completion again, or call mission_flow_fail_configured_stage.", verification);
                }
            }
            const next = await withState(ws, (cur) => completeConfiguredStage(cur, { ...args, verification }));
            return asToolResult(next, `Configured stage completion recorded.${verification ? ` ${describeVerification(verification)}.` : ""}`);
        }),
    },
    {
        name: "mission_flow_fail_configured_stage",
        description:
            "Report a configured stage failure after checking its criterion. Include concrete evidence and the exact stage and attempt IDs. Session Factory follows the configured retry route or pauses for the user.",
        parameters: {
            type: "object",
            properties: {
                stageId: { type: "string", description: "Exact stable ID of the active stage." },
                attemptId: { type: "string", description: "Exact ID of this stage attempt." },
                evidence: { type: "string", description: "Concrete evidence describing why the stage failed." },
            },
            required: ["stageId", "attemptId", "evidence"],
        },
        handler: toolHandler(async (ws, args) => {
            const next = await withState(ws, (cur) => failConfiguredStage(cur, args));
            const target = next.run?.currentStageId
                ? next.run.stages.find((stage) => stage.id === next.run.currentStageId)
                : null;
            return asToolResult(next, target?.manualApproval
                ? `Stage failure recorded. The run is waiting for approval at ${target.title}.`
                : target
                    ? `Stage failure recorded. Retry is routed to ${target.title}.`
                    : "Stage failure recorded. The run is paused for review.");
        }),
    },
    {
        name: "mission_flow_suggest_configured_run_edit",
        description:
            "Propose a change to the current configured flow. This never changes the run; the user must approve or reject the proposal in Session Flow.",
        parameters: {
            type: "object",
            properties: {
                stages: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: {
                            id: { type: "string" },
                            title: { type: "string" },
                            instructions: { type: "string" },
                            completionCriterion: { type: "string" },
                            when: {
                                description: "Optional dispatch condition. Omit to keep the existing condition; null removes it.",
                                type: ["object", "null"],
                                properties: {
                                    type: { type: "string", enum: ["changedFiles", "branch", "env", "file"] },
                                    base: { type: "string" },
                                    glob: { type: "string" },
                                    name: { type: "string" },
                                    path: { type: "string" },
                                },
                                required: ["type"],
                            },
                            parallelGroup: { type: "string" },
                            requires: { type: "array", items: { type: "string" } },
                            retryTargetId: { type: "string" },
                            manualApproval: { type: "boolean" },
                            userInput: { type: "string" },
                            verify: { type: "string", description: "Optional shell command Session Factory runs when the stage is reported complete." },
                            verifyTimeoutSeconds: { type: "integer", minimum: 1, maximum: 900, description: "Optional verify timeout in seconds (default 120)." },
                        },
                        required: ["id", "title", "instructions", "completionCriterion"],
                    },
                },
            },
            required: ["stages"],
        },
        handler: toolHandler(async (ws, args) => {
            const next = await withState(ws, (cur) => suggestConfiguredRunEdit(cur, args.stages));
            return asToolResult(next, "Flow edit proposed; it is not active until the user approves it.");
        }),
    },
    {
        name: "mission_flow_link_work_item",
        description:
            "Opt this mission into work-item sync, only when the user explicitly asks. Link the mission (no `step`) to a GitHub issue (provider github: `url` or `repo` + `number`; `mode` comment posts one updatable checklist comment, checklist maintains a task list in the issue body) or an Azure DevOps work item (provider ado: `url` or `id` + optional `org`; optional `states` maps pending/active/done to state names). With `step`, link that step to its own GitHub issue or ADO child item (the mission must be linked first). Set `unlink` to remove a link. A new mission starts unlinked.",
        parameters: {
            type: "object",
            properties: {
                provider: { type: "string", enum: ["github", "ado"] },
                url: { type: "string", description: "GitHub issue URL or ADO work item URL." },
                repo: { type: "string", description: "GitHub owner/name; for step links defaults to the mission's repo." },
                number: { type: "integer", minimum: 1, description: "GitHub issue number." },
                id: { type: "integer", minimum: 1, description: "ADO work item ID." },
                org: { type: "string", description: "ADO organization URL, e.g. https://dev.azure.com/contoso. Defaults to the az devops default." },
                mode: { type: "string", enum: ["comment", "checklist"], description: "GitHub mission link only. Default comment." },
                states: {
                    type: "object",
                    description: "ADO mission link only. State names for pending/active/done (default New/Active/Closed).",
                    properties: { pending: { type: "string" }, active: { type: "string" }, done: { type: "string" } },
                },
                minIntervalSeconds: { type: "integer", minimum: 10, description: "Minimum seconds between automatic syncs (default 60)." },
                step: { type: "integer", minimum: 1, description: "Optional 1-based step to link instead of the mission." },
                unlink: { type: "boolean", description: "Remove the link (for provider, or both when provider is omitted)." },
            },
        },
        handler: toolHandler(async (ws, args) => {
            const next = await withState(ws, (cur) => (args.unlink ? unlinkWorkItem(cur, args) : linkWorkItem(cur, args)));
            const headline = args.unlink
                ? "Work item unlinked."
                : "Work item linked. Session Factory syncs at turn end (rate-limited); call mission_flow_sync_work_items to sync now.";
            return asToolResult(next, headline);
        }),
    },
    {
        name: "mission_flow_sync_work_items",
        description:
            "Sync this mission's linked work items now: push the step checklist to the GitHub issue and step status to ADO states, and pull external closure back as non-binding hints. Never changes step status. Rate-limited.",
        parameters: { type: "object", properties: {} },
        handler: toolHandler(async (ws) => syncSummary(await runWorkItemSync(ws, { manual: true }))),
    },
];

// User prompts already in this session, oldest first. Excludes hidden skill
// injections, inter-agent prompts, autopilot continuations and our own nudges.
async function readUserRequests(s) {
    const events = await s.getEvents();
    return events
        .filter((e) => e.type === "user.message" && !e.agentId)
        .filter((e) => (!e.data?.source || e.data.source === "user") && !e.data?.isAutopilotContinuation)
        .map((e) => ({ at: e.timestamp, text: String(e.data?.content ?? "") }))
        .filter(({ text }) => text.trim() && ![...INTERNAL_PROMPT_PREFIXES, SUPERVISOR_PREFIX].some((prefix) => text.startsWith(prefix)));
}

let requestsCache;
function sessionRequests(s) {
    requestsCache ??= readUserRequests(s).catch((err) => {
        requestsCache = undefined;
        throw err;
    });
    return requestsCache;
}

async function historyPrompts(s) {
    try {
        return (await readUserRequests(s)).map(({ text }) => text);
    } catch (err) {
        await s.log(`session-factory: could not read session history: ${err.message}`, { level: "warning" });
        return [];
    }
}

// In automatic mode, a session without a mission-flow file gets a draft built
// from its existing prompts (plus the prompt being submitted, when given).
async function ensureDraft(s, currentPrompt) {
    const ws = workspaceOrNull(s);
    if (!ws) return null;
    return withState(ws, async (cur) => {
        if (cur?.mission) return currentPrompt ? recordPrompt(cur, currentPrompt) : cur;
        const prompts = await historyPrompts(s);
        if (currentPrompt) {
            if (prompts.at(-1)?.trim() === currentPrompt.trim()) prompts.pop();
            prompts.push(currentPrompt);
        }
        const draft = createDraft(prompts);
        if (draft && currentPrompt) draft.turn = { ...draft.turn, state: "running", planChangedThisTurn: false };
        return draft ? carryLinks(cur, draft) : cur;
    });
}

// Activity tracking writes without automatic mode only when a mission already
// exists, so sessions that never use the mission flow get no state file.
async function trackPrompt(prompt) {
    const ws = workspaceOrNull(session);
    const text = String(prompt ?? "");
    if (!ws || [NUDGE_PREFIX, RUN_PREFIX, SUPERVISOR_PREFIX].some((prefix) => text.startsWith(prefix))) return undefined;
    const { autoMissionFlow: auto } = await loadSettings();
    let next;
    try {
        next = auto
            ? await ensureDraft(session, prompt)
            : await withState(ws, (cur) => (cur?.mission ? recordPrompt(cur, prompt) : cur));
    } catch (err) {
        if (!(err instanceof ReadOnlyStateError)) throw err;
        next = await loadState(missionFilePath(ws));
    }
    supervisorConfiguredTurn ||= ["running", "paused", "awaiting_approval"].includes(next?.run?.status);
    return contextReminder(next, { auto });
}

// Automatic mode only: if a turn ends while the plan is still a draft, ask the
// agent once per session to build the steps. The runtime caps repeated blocks
// and `stopHookActive` prevents chaining.
async function nudgeIfNoPlan(input) {
    const ws = workspaceOrNull(session);
    if (!ws || input?.stopHookActive) return undefined;
    const { autoMissionFlow } = await loadSettings();
    if (!autoMissionFlow) return undefined;
    let nudge = false;
    try {
        await withState(ws, (cur) => {
            if (!cur?.mission || !needsPlan(cur) || cur.planNudged) return cur;
            nudge = true;
            return { ...cur, planNudged: true };
        });
    } catch (err) {
        if (err instanceof ReadOnlyStateError) return undefined;
        throw err;
    }
    if (!nudge) return undefined;
    return {
        decision: "block",
        reason: `${NUDGE_PREFIX} Automatic mission flow: this session has no plan steps yet. Call mission_flow_set_plan now with a one-sentence mission and 3–7 ordered steps derived from the conversation, mark the current step active (and verified steps done with evidence), then stop. Do not repeat your previous answer.`,
    };
}

async function autoOpenCanvas(s) {
    try {
        const { openCanvases } = await s.rpc.canvas.listOpen();
        if (openCanvases.some((c) => c.canvasId === declaration.id)) return;
        await s.rpc.canvas.open({ canvasId: declaration.id, instanceId: CANVAS_INSTANCE_ID });
    } catch (err) {
        await s.log(`session-factory: could not open the Session Flow canvas: ${err.message}`, { level: "warning" });
    }
}

function stagePromptFor(state, stage, parentSessionId) {
    return configuredStagePrompt(state.run, stage, { prefix: RUN_PREFIX, mission: state.run.mission ?? "", parentSessionId });
}

async function dispatchConfiguredStage(s, attemptId = randomUUID(), { preparedRunId } = {}) {
    const ws = workspaceOrNull(s);
    if (!ws || dispatchingAttempts.has(attemptId)) return;
    dispatchingAttempts.add(attemptId);
    runDispatchPending = true;
    let prepared;
    let skipped;
    let runId = preparedRunId;
    try {
        do {
            skipped = false;
            prepared = await withState(ws, async (cur) => {
                const run = cur?.run;
                if (run?.status !== "running" || (runId && run.id !== runId)) return cur;
                const ready = configuredReadyStages(run);
                if (!ready.length) return cur;
                runId = run.id;
                const results = new Map();
                for (const stage of ready.filter((item) => item.when)) {
                    try {
                        const repoRoot = stage.when.type === "env" ? null
                            : await findRepoRoot(lastWorkingDirectory ?? s.workingDirectory ?? process.cwd());
                        results.set(stage.id, await evaluateStageCondition(stage.when, { repoRoot }));
                    } catch (err) {
                        const reason = `Could not evaluate condition for ${stage.title}: ${err.message}`;
                        return pauseConfiguredRun(cur, reason);
                    }
                }
                skipped = ready.every((stage) => stage.when && results.get(stage.id));
                return prepareConfiguredStage(cur, attemptId, undefined, results);
            });
            preparedRunId = undefined;
        } while (skipped && prepared.run.status === "running");
        const run = prepared?.run;
        const stage = run?.stages?.find((item) => item.attemptId === attemptId);
        if (!run || run.status !== "running" || !stage || stage.dispatchState !== "sending") return;
        const target = session && session.sessionId === s.sessionId ? session : s;
        const branches = stage.parallelGroup ? parallelBranches(run).filter((branch) => branch.dispatchState === "sending") : [];
        const branchPrompts = branches.map((branch) => stagePromptFor(prepared, branch, target.sessionId));
        let baseBranch;
        if (branches.length) {
            const cwd = target.workingDirectory ?? lastWorkingDirectory;
            if (!cwd) throw new Error("Parallel groups need a repository working directory.");
            const { stdout } = await execFileAsync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, windowsHide: true });
            baseBranch = stdout.trim();
            if (!baseBranch) throw new Error("Parallel groups need a checked-out branch.");
            launchPrompts.clear();
            branches.forEach((branch, index) => launchPrompts.set(branch.attemptId, { prompt: branchPrompts[index], baseBranch }));
        }
        const prompt = branches.length
            ? parallelLaunchPrompt(run, branches, target.sessionId, branchPrompts, RUN_PREFIX, baseBranch)
            : stagePromptFor(prepared, stage);
        activeRunMessageId = null;
        activeRunMessageId = await target.send({ prompt });
        runDispatchPending = false;
        if (!branches.length) await withState(ws, (cur) => confirmConfiguredDispatch(cur, attemptId));
    } catch (err) {
        runDispatchPending = false;
        activeRunMessageId = null;
        await withState(ws, (cur) => cur?.run?.stages.some((stage) => stage.attemptId === attemptId && stage.dispatchState === "sending")
            ? pauseConfiguredRun(cur, `Could not dispatch stage: ${err.message}`) : cur)
            .catch((saveErr) => s.log(`session-factory: failed to pause configured run after dispatch error: ${saveErr.message}`, { level: "warning" }));
        await s.log(`session-factory: configured stage dispatch failed: ${err.message}`, { level: "warning" });
    } finally {
        runDispatchPending = false;
        dispatchingAttempts.delete(attemptId);
    }
}

async function dispatchReady(s, state) {
    const run = state?.run;
    if (run?.status !== "running") return;
    if (configuredReadyStages(run).length) {
        await dispatchConfiguredStage(s);
    }
}

async function handleConfiguredTurnEnd(s, outcome, wasDispatched) {
    const ws = workspaceOrNull(s);
    if (!ws) return;
    const state = await withState(ws, (cur) =>
        parallelBranches(cur?.run).length && !wasDispatched ? cur : settleConfiguredRunTurn(cur, outcome));
    await dispatchReady(s, state);
}

async function startAutomatic(s) {
    const ws = workspaceOrNull(s);
    if (ws) {
        const recovered = await withState(ws, (cur) => recoverConfiguredRun(cur)).catch(async (err) => {
            await s.log(`session-factory: could not recover configured run: ${err.message}`, { level: "warning" });
            return null;
        });
        await dispatchReady(s, recovered);
    }
    const { autoMissionFlow } = await loadSettings();
    if (!autoMissionFlow) return;
    await ensureDraft(s).catch((err) =>
        s.log(`session-factory: could not create the mission draft: ${err.message}`, { level: "warning" }),
    );
    await autoOpenCanvas(s);
}

let pendingOutcome = null;
async function trackTurnEnd(outcome, detail) {
    const ws = workspaceOrNull(session);
    if (!ws) return;
    await withState(ws, (cur) =>
        cur?.mission && cur.turn?.state === "running" ? recordTurnEnd(cur, { outcome, detail }) : cur,
    );
}

// True when `event` is this session's first conversational message, i.e. the
// kickoff another session sent when it created this one.
async function isKickoff(event) {
    const events = await session.getEvents();
    const at = Date.parse(event.timestamp);
    return !events.some((e) => e.type === "user.message" && !e.agentId && e.id !== event.id &&
        e.data?.source !== "memory" && Date.parse(e.timestamp) < at);
}

// A message from another session's agent is either a known child reporting
// back, or the kickoff from the session that created this one.
async function linkFromMessage(from, event) {
    const ws = workspaceOrNull(session);
    if (!ws) return;
    const { autoMissionFlow } = await loadSettings();
    const kickoff = await isKickoff(event).catch(() => false);
    await withState(ws, (cur) => {
        if (childIds(cur).includes(from)) return recordChildReport(cur, from);
        if (!kickoff || (!cur?.mission && !autoMissionFlow)) return cur;
        return setParent(cur, { sessionId: from });
    });
}

// A child can report before the create_session result reaches the extension.
// Buffer only candidate reports for a currently sending attempt, then check the
// runtime sender against the actual tool-returned child ID before applying one.
const earlyBranchReports = new Map();
const launchPrompts = new Map();

async function guardParallelLaunch(input) {
    if (input.toolName !== "create_session") return;
    const args = input.toolArgs;
    const attemptId = parallelBranchAttempt(args?.kickoff?.prompt);
    if (!attemptId) return;
    const ws = workspaceOrNull(session);
    const state = ws ? await loadState(missionFilePath(ws)) : null;
    const branch = parallelBranches(state?.run).find((stage) =>
        stage.attemptId === attemptId && stage.dispatchState === "sending");
    const launch = launchPrompts.get(attemptId);
    if (state?.run?.status !== "running" || !branch
        || args.kickoff.mode !== "interactive" || args.coordinate_with_creator !== true || args.detached
        || (args.session_kind && args.session_kind !== "project") || args.workspace_type !== "worktree"
        || (args.execution_location && args.execution_location !== "local") || args.project_id || args.remote_host_id
        || !launch || args.base_branch !== launch.baseBranch || args.kickoff.prompt !== launch.prompt) {
        return { permissionDecision: "deny", permissionDecisionReason: "This parallel branch launch is stale, duplicated, or does not match its prepared attempt." };
    }
    launchPrompts.delete(attemptId);
}

// A parallel branch's verify command runs in that branch session's own working
// directory, read from its workspace.yaml; the parent's directory is never used.
async function branchWorkingDirectory(ws, childSessionId) {
    if (!SESSION_ID_RE.test(String(childSessionId ?? ""))) return null;
    return (await workspaceMetadata(join(dirname(ws), childSessionId))).cwd;
}

async function branchVerification(ws, report, from) {
    if (report.outcome !== "completed") return undefined;
    const spec = configuredStageVerifySpec(await loadState(missionFilePath(ws)), report, from);
    if (!spec) return undefined;
    return runVerifySpec(spec, { workingDirectory: await branchWorkingDirectory(ws, from) });
}

// A report that no longer matches (or raced a verify-command change) is ignored.
function applyParallelReport(cur, report, from, verification) {
    try {
        return reportParallelBranch(cur, { ...report, verification }, from);
    } catch (err) {
        if (err instanceof MissionFlowError) return cur;
        throw err;
    }
}

async function receiveParallelReport(from, content) {
    const report = parseParallelReport(content);
    const ws = workspaceOrNull(session);
    if (!report || !ws) return;
    const verification = await branchVerification(ws, report, from);
    let accepted = false;
    const state = await withState(ws, (cur) => {
        const next = applyParallelReport(cur, report, from, verification);
        accepted = next !== cur;
        const branch = parallelBranches(cur?.run).find((stage) => stage.id === report.stageId && stage.attemptId === report.attemptId);
        if (cur?.run?.status === "running" && branch?.dispatchState === "sending") {
            if (earlyBranchReports.size >= 60) earlyBranchReports.delete(earlyBranchReports.keys().next().value);
            earlyBranchReports.set(`${report.attemptId}/${from}`, report);
        }
        return next;
    });
    if (accepted && !activeRunMessageId && !runDispatchPending) await dispatchReady(session, state);
}

async function recordParallelLaunch(attemptId, child) {
    const ws = workspaceOrNull(session);
    if (!ws) return;
    let early = null;
    let state = await withState(ws, (cur) => {
        const next = bindParallelBranch(cur, attemptId, child.id);
        if (next === cur) return cur;
        const key = `${attemptId}/${child.id}`;
        early = earlyBranchReports.get(key) ?? null;
        earlyBranchReports.delete(key);
        return next;
    });
    if (early) {
        // Verify now that the branch is bound to its child session.
        const verification = await branchVerification(ws, early, child.id);
        state = await withState(ws, (cur) => applyParallelReport(cur, early, child.id, verification));
    }
    if (!activeRunMessageId && !runDispatchPending) await dispatchReady(session, state);
}

// Children for the canvas: the ones this session recorded, plus sessions that
// name this one as their parent but were never recorded here (`unlinked`).
async function nestedSummary(ws, state, currentId) {
    const root = dirname(ws);
    const recorded = childIds(state);
    let unlinked = [];
    if (currentId) {
        const { sessions } = await scanSessions(root, { currentSessionId: currentId }).catch(() => ({ sessions: [] }));
        unlinked = sessions.filter((x) => x.parent === currentId && !recorded.includes(x.id)).map((x) => x.id);
    }
    const ids = [...recorded, ...unlinked];
    return { nested: ids.length ? await readChildren(root, ids) : {}, unlinkedChildren: unlinked };
}

// The app's deep link for a session; the id is the session-state folder name.
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionAppUrl = (id) => `ghapp://sessions/${id}`;

// The canvas iframe can't open custom URL schemes, so open the deep link from
// the extension. On Windows, launch the app's registered ghapp:// handler
// directly (looked up once) to skip the Explorer/shell hop; fall back to the shell.
let ghappHandler; // Promise<string | null>
function windowsGhappHandler() {
    ghappHandler ??= new Promise((resolve) => {
        execFile("reg", ["query", "HKCU\\Software\\Classes\\ghapp\\shell\\open\\command", "/ve"], { windowsHide: true }, (err, stdout) => {
            const exe = !err && String(stdout).match(/"([^"]+\.exe)"/i)?.[1];
            resolve(exe || null);
        });
    });
    return ghappHandler;
}
async function openSessionInApp(id) {
    const target = sessionAppUrl(id);
    let cmd, args;
    if (process.platform === "win32") {
        const exe = await windowsGhappHandler();
        [cmd, args] = exe ? [exe, [target]] : ["explorer.exe", [target]];
    } else {
        [cmd, args] = process.platform === "darwin" ? ["open", [target]] : ["xdg-open", [target]];
    }
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
        child.once("error", reject);
        child.once("spawn", () => { child.unref(); resolve(); });
    });
}

function readJsonBody(req, limit = 4096) {
    return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", (chunk) => {
            body += chunk;
            if (body.length > limit) {
                reject(new Error("Request body too large"));
                req.destroy();
            }
        });
        req.on("end", () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch (err) {
                reject(err);
            }
        });
        req.on("error", reject);
    });
}

async function startServer(getSession, getWorkingDirectory = () => null) {
    // Writes need this per-server token, which only the served page knows.
    const token = randomBytes(16).toString("hex");
    const gitHubStatuses = createGitHubStatusCache();
    const publisher = teamPublisher();
    const getRepoRoot = () => findRepoRoot(getWorkingDirectory());
    const server = createServer(async (req, res) => {
        const sendJson = (status, value) => {
            res.statusCode = status;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(value));
        };
        try {
            const live = getSession();
            const ws = workspaceOrNull(live);
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const authorized = req.headers["x-session-factory-token"] === token;
            const protectedRoutes = ["/session-flow", "/step-estimate", "/ask", "/templates", "/configurations", "/run", "/export", "/dashboard", "/open-session", "/supervisor", "/plan-history", "/team"];
            if (protectedRoutes.includes(url.pathname) && !authorized) {
                sendJson(403, { error: "forbidden" });
                return;
            }
            const sessionSummary = async (options) =>
                summarizeSession(ws ? await loadState(missionFilePath(ws)) : null, live ? await sessionRequests(live) : [], options);
            const userError = (err) => {
                if (err instanceof MissionFlowError || err?.userFacing) {
                    sendJson(400, { error: err.message });
                    return true;
                }
                return false;
            };
            if (url.pathname === "/session-flow" && req.method === "GET") {
                const summary = await sessionSummary();
                const steps = [...(summary.currentMission?.steps ?? []), ...summary.pastMissions.flatMap((mission) => mission.steps)];
                sendJson(200, { ...summary, gitHubStatuses: gitHubStatuses(steps), settings: publicSettings(await loadSettings()) });
                return;
            }
            if (url.pathname === "/step-estimate" && req.method === "POST") {
                if (!ws) return sendJson(400, { error: "This session has no workspace." });
                const body = await readJsonBody(req);
                try {
                    await withState(ws, (cur) => updateStepEstimate(cur, body ?? {}));
                    return sendJson(200, { saved: true });
                } catch (err) {
                    if (!userError(err)) throw err;
                    return;
                }
            }
            if (url.pathname === "/supervisor" && req.method === "POST") {
                if (!ws) return sendJson(400, { error: "This session has no workspace." });
                const { mode } = await readJsonBody(req);
                if (!SUPERVISOR_MODES.includes(mode)) return sendJson(400, { error: "Unknown supervisor mode." });
                supervisorEpoch++;
                const state = await withState(ws, (cur) => ({ ...(cur ?? emptyState()), supervisorMode: mode }));
                return sendJson(200, supervisorSnapshot(state));
            }
            if (url.pathname === "/ask" && req.method === "POST") {
                const body = await readJsonBody(req);
                const build = Object.hasOwn(ASK_ACTIONS, body.action) ? ASK_ACTIONS[body.action] : null;
                if (!build || !live || !ws) return sendJson(400, { error: "Unsupported ask request." });
                const state = await loadState(missionFilePath(ws));
                const step = state?.steps?.[Number(body.step) - 1];
                if (!step) return sendJson(400, { error: `Step ${body.step} does not exist.` });
                // Send through the joined session: the canvas host's session handle
                // accepts send() but never delivers the prompt to the chat.
                const target = session && session.sessionId === live.sessionId ? session : live;
                supervisorEpoch++;
                await target.send({ prompt: `${ASK_PREFIX} ${build(Number(body.step), step.title, state)}` });
                sendJson(200, { sent: true });
                return;
            }
            if (url.pathname === "/templates") {
                const suggestionsFor = async (templates) => ws
                    ? suggestTemplates(await scanMissionHistory(dirname(ws), { currentSessionId: basename(ws) }), templates)
                    : [];
                if (req.method === "GET") {
                    const templates = await listTemplates();
                    return sendJson(200, { templates, suggestions: await suggestionsFor(templates) });
                }
                if (req.method !== "POST") return sendJson(405, { error: "Method not allowed." });
                const body = await readJsonBody(req);
                if (body.action === "delete") {
                    const deleted = await withTemplateWrite(() => deleteUserTemplate(String(body.id ?? "")));
                    return sendJson(200, { deleted });
                }
                if (body.action === "save-suggestion") {
                    const template = await withTemplateWrite(async () => {
                        const suggestions = await suggestionsFor(await listTemplates());
                        const suggestion = suggestions.find((item) => item.id === body.id);
                        if (!suggestion) return null;
                        return saveUserTemplate({
                            name: suggestion.name,
                            steps: suggestion.steps.map((step) => step.subSteps?.length
                                ? { title: step.title, subSteps: step.subSteps.map((sub) => sub.title) } : step.title),
                            preserveExisting: true,
                        });
                    });
                    if (!template) return sendJson(409, { error: "This suggestion is no longer available. Reopen Templates to refresh." });
                    return sendJson(200, { template });
                }
                if (body.action === "save") {
                    const state = ws ? await loadState(missionFilePath(ws)) : null;
                    if (!state?.steps?.length) return sendJson(400, { error: "There is no plan to save as a template." });
                    try {
                        const steps = state.steps.map((s) => s.subSteps?.length
                            ? { title: s.title, subSteps: s.subSteps.map((sub) => sub.title) } : s.title);
                        const saved = await withTemplateWrite(() => saveUserTemplate({ name: body.name, steps }));
                        return sendJson(200, { template: saved });
                    } catch (err) {
                        return sendJson(400, { error: err.message });
                    }
                }
                if (body.action === "apply") {
                    if (!ws) return sendJson(400, { error: "This session has no workspace." });
                    const template = await findTemplate(String(body.id ?? ""));
                    if (!template) return sendJson(400, { error: "Unknown template." });
                    try {
                        const next = await withState(ws, (cur) => {
                            const mission = String(body.mission ?? "").trim()
                                || (cur?.draft && cur.mission) || template.name;
                            return setPlan(cur, { mission, steps: template.steps, newMission: (cur?.steps?.length ?? 0) > 0 },
                                undefined, { source: "user", action: "template", template, summary: `Applied template: ${template.name}` });
                        });
                        return sendJson(200, summarize(next));
                    } catch (err) {
                        if (!userError(err)) throw err;
                        return;
                    }
                }
                return sendJson(400, { error: "Unsupported template action." });
            }
            if (url.pathname === "/plan-history") {
                if (req.method === "GET") {
                    return sendJson(200, planHistory(ws ? await loadState(missionFilePath(ws)) : null));
                }
                if (req.method !== "POST") return sendJson(405, { error: "Method not allowed." });
                if (!ws) return sendJson(400, { error: "This session has no workspace." });
                const body = await readJsonBody(req);
                const meta = { source: "user" };
                try {
                    let next;
                    if (body.action === "undo") {
                        next = await withState(ws, (cur) => undoPlanChange(cur, undefined, meta));
                    } else if (body.action === "restore") {
                        next = await withState(ws, (cur) => restorePlanRevision(cur, body.revision, undefined, meta));
                    } else {
                        return sendJson(400, { error: "Unsupported plan history action." });
                    }
                    return sendJson(200, { ...summarize(next), history: planHistory(next) });
                } catch (err) {
                    if (userError(err)) return;
                    throw err;
                }
            }
            if (url.pathname === "/configurations") {
                const repoRoot = await getRepoRoot();
                const options = { repoRoot, username: repoRoot ? await resolveUsername(repoRoot) : null };
                try {
                    if (req.method === "GET") return sendJson(200, await listConfigurationSources(options));
                    if (req.method !== "POST") return sendJson(405, { error: "Method not allowed." });
                    const body = await readJsonBody(req, 180000);
                    const scope = body.scope === "repository" ? "repository" : "personal";
                    if (body.action === "save") {
                        return sendJson(200, { configuration: await saveConfiguration(body.configuration, { ...options, scope }) });
                    }
                    if (body.action === "delete") {
                        return sendJson(200, { deleted: await deleteConfiguration(String(body.id ?? ""), { ...options, scope }) });
                    }
                    if (body.action === "set-default") {
                        return sendJson(200, { defaultConfigurationId: await setDefaultConfiguration(String(body.id ?? ""), options) });
                    }
                    if (body.action === "save-stage") {
                        const stageScope = body.stageScope === "repository" ? "repository" : "user";
                        return sendJson(200, { stage: await saveCustomStage(body.stage, { ...options, scope: stageScope }) });
                    }
                    if (body.action === "migrate-stages") return sendJson(200, { moved: await migrateSharedStages(options) });
                    if (body.action === "delete-stage") {
                        return sendJson(200, { deleted: await deleteCustomStage(String(body.id ?? ""), options) });
                    }
                } catch (err) {
                    return sendJson(400, { error: err.message });
                }
                return sendJson(400, { error: "Unsupported configuration action." });
            }
            if (url.pathname === "/run") {
                const current = ws ? await loadState(missionFilePath(ws)) : null;
                if (req.method === "GET") {
                    if (url.searchParams.has("history")) {
                        return sendJson(200, {
                            runs: summarizeConfiguredRunHistory(current),
                            active: ["running", "paused", "awaiting_approval"].includes(current?.run?.status),
                            readOnly: isReadOnlyState(current),
                        });
                    }
                    return sendJson(200, { run: await decorateRun(current?.run ?? null) });
                }
                if (req.method !== "POST") return sendJson(405, { error: "Method not allowed." });
                if (!ws || !live) return sendJson(400, { error: "This session has no workspace." });
                const body = await readJsonBody(req, 180000);
                let next;
                let dispatchAttemptId;
                try {
                    if (body.action === "start") {
                        const configuration = await findConfiguration(String(body.configurationId ?? ""), { repoRoot: await getRepoRoot() });
                        if (!configuration) return sendJson(400, { error: "Unknown configuration." });
                        dispatchAttemptId = randomUUID();
                        next = await withState(ws, (cur) => startConfiguredRun(cur, configuration, {
                            mission: body.mission,
                            runId: randomUUID(),
                            attemptId: dispatchAttemptId,
                        }));
                    } else if (body.action === "replay") {
                        dispatchAttemptId = randomUUID();
                        next = await withState(ws, (cur) => replayConfiguredRun(cur, String(body.runId ?? ""), {
                            runId: randomUUID(),
                            attemptId: dispatchAttemptId,
                        }));
                    } else if (body.action === "edit") {
                        next = await withState(ws, (cur) => editConfiguredRun(cur, body.stages));
                    } else if (body.action === "accept-suggestion" || body.action === "reject-suggestion") {
                        next = await withState(ws, (cur) =>
                            resolveConfiguredRunSuggestion(cur, body.action === "accept-suggestion"));
                    } else if (body.action === "pause") {
                        next = await withState(ws, (cur) => requestConfiguredRunPause(cur));
                    } else if (body.action === "resume") {
                        dispatchAttemptId = randomUUID();
                        next = await withState(ws, (cur) => resumeConfiguredRun(cur, dispatchAttemptId));
                    } else if (body.action === "approve") {
                        dispatchAttemptId = randomUUID();
                        next = await withState(ws, (cur) => approveConfiguredStage(cur, dispatchAttemptId));
                    } else if (body.action === "rollback") {
                        next = await withState(ws, (cur) => recordConfiguredRollback(cur, body.evidence));
                    } else if (body.action === "restart") {
                        next = await withState(ws, (cur) => requestConfiguredRunRestart(cur));
                    } else if (body.action === "stop") {
                        next = await withState(ws, (cur) => stopConfiguredRun(cur));
                    } else if (body.action === "approve-verify") {
                        // One-time approval of a repository-sourced verify command, keyed by command + source file.
                        const stage = current?.run?.stages?.find((item) => item.id === String(body.stageId ?? ""));
                        const target = stageVerifyTarget(stage);
                        if (!target?.verify || !target.verifySource) return sendJson(400, { error: "This stage has no repository verify command to approve." });
                        await approveVerifyCommand(target.verify, target.verifySource);
                        next = current;
                    } else if (body.action === "save-as-configuration") {
                        const run = current?.run;
                        if (!run) return sendJson(400, { error: "There is no configured run to save." });
                        const configuration = await saveConfiguration({
                            name: body.name,
                            stages: run.stages.map(({ id, title, instructions, completionCriterion, when, parallelGroup,
                                retryTargetId, requires, manualApproval, userInput, verify, verifyTimeoutSeconds }) => ({
                                id, title, instructions, completionCriterion, when, parallelGroup, retryTargetId, requires, manualApproval, userInput,
                                ...(verify ? { verify } : {}), ...(verifyTimeoutSeconds ? { verifyTimeoutSeconds } : {}),
                            })),
                        }, { repoRoot: await getRepoRoot() });
                        return sendJson(200, { configuration });
                    } else {
                        return sendJson(400, { error: "Unsupported run action." });
                    }
                } catch (err) {
                    if (userError(err)) return;
                    throw err;
                }
                if (dispatchAttemptId) await dispatchConfiguredStage(live, dispatchAttemptId, { preparedRunId: next.run.id });
                const latest = dispatchAttemptId ? await loadState(missionFilePath(ws)) : next;
                const result = summarize(latest);
                return sendJson(200, { ...result, run: await decorateRun(result.run) });
            }
            if (url.pathname === "/export") {
                const body = req.method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams);
                const scope = body.scope === "session" ? "session" : "mission";
                const format = normalizeExportFormat(body.format);
                const text = exportFlow({ scope, format }, await sessionSummary({ includeExportDetails: true }));
                if (req.method !== "POST") return sendJson(200, { scope, format, text });
                if (!ws) return sendJson(400, { error: "This session has no workspace." });
                const stamp = new Date().toISOString().replace(/[:.]/g, "-");
                const file = join(ws, "files", "session-factory", "exports", exportFilename(scope, format, stamp));
                await mkdir(dirname(file), { recursive: true });
                await writeFile(file, text, "utf-8");
                sendJson(200, { scope, format, text, file });
                return;
            }
            if (url.pathname === "/open-session" && req.method === "POST") {
                const { id } = await readJsonBody(req);
                if (!SESSION_ID_RE.test(String(id ?? "")) || !ws) return sendJson(400, { error: "Invalid session id." });
                if (!(await canOpenSession(ws, id))) return sendJson(404, { error: "Unknown session." });
                await openSessionInApp(id);
                sendJson(200, { opened: true, url: sessionAppUrl(id) });
                return;
            }
            if (url.pathname === "/dashboard" && req.method === "GET") {
                if (!ws) return sendJson(200, { sessions: [], scannedAt: new Date().toISOString() });
                sendJson(200, await scanSessions(dirname(ws), {
                    currentSessionId: live?.sessionId,
                    force: url.searchParams.get("force") === "1",
                    analytics: {
                        repository: url.searchParams.get("repository"),
                        template: url.searchParams.get("template"),
                    },
                }));
                return;
            }
            if (url.pathname === "/team") {
                try {
                    const config = await loadTeamConfig();
                    const destination = teamDestination(config);
                    if (req.method === "GET") {
                        return sendJson(200, { configured: !!config, destination, ...(await readTeamSummaries(config)) });
                    }
                    if (req.method !== "POST") return sendJson(405, { error: "Method not allowed." });
                    const body = await readJsonBody(req);
                    if (body?.action === "preview") {
                        const state = ws ? await loadState(missionFilePath(ws)) : null;
                        return sendJson(200, publisher.preview(config, ws, state, body));
                    }
                    if (body?.action === "publish") {
                        await publisher.confirm(config, ws, body.id);
                        return sendJson(200, { published: true });
                    }
                    return sendJson(400, { error: "Unknown Team action." });
                } catch (err) {
                    if (err instanceof TeamDashboardError) return sendJson(400, { error: err.message });
                    throw err;
                }
            }
            if (url.pathname === "/state") {
                const state = ws ? await loadState(missionFilePath(ws)) : null;
                // Child summaries come from other sessions, so like /dashboard they need the token.
                const nested = ws && state?.mission && authorized ? await nestedSummary(ws, state, live?.sessionId) : {};
                const settings = await loadSettings();
                const steps = state?.steps ?? [];
                const statuses = ws && authorized ? gitHubStatuses([
                    ...steps.filter((step) => step.status === "active"),
                    ...steps.filter((step) => step.status !== "active"),
                ]) : {};
                const summary = summarize(state);
                sendJson(200, {
                    ...summary,
                    ...(authorized && summary.run ? { run: await decorateRun(summary.run) } : {}),
                    ...nested,
                    ...(ws && authorized ? { gitHubStatuses: statuses, supervisor: supervisorSnapshot(state, statuses) } : {}),
                    decisionTimeouts: settings.autoAnswerRecommendedChoices ? decisionTimeoutSnapshot() : [],
                    settings: publicSettings(settings),
                    recommendedOptionDeadline: authorized ? recommendedOption?.deadline() ?? null : null,
                });
                return;
            }
            if (url.pathname === "/settings") {
                if (req.method !== "POST") {
                    sendJson(200, publicSettings(await loadSettings()));
                    return;
                }
                if (req.headers["x-session-factory-token"] !== token) {
                    sendJson(403, { error: "forbidden" });
                    return;
                }
                const body = await readJsonBody(req);
                const patch = {};
                for (const key of ["notifyDesktop", "notifyWebhook"]) {
                    if (!(key in body)) continue;
                    if (typeof body[key] !== "boolean") {
                        sendJson(400, { error: `${key} must be a boolean` });
                        return;
                    }
                    patch[key] = body[key];
                }
                if ("webhookUrl" in body) {
                    if (!isValidWebhookUrl(body.webhookUrl)) {
                        sendJson(400, { error: "Enter a valid HTTPS webhook URL without user info or a fragment." });
                        return;
                    }
                    patch.webhookUrl = body.webhookUrl;
                }
                if ("autoMissionFlow" in body) {
                    if (typeof body.autoMissionFlow !== "boolean") {
                        sendJson(400, { error: "autoMissionFlow must be a boolean" });
                        return;
                    }
                    patch.autoMissionFlow = body.autoMissionFlow;
                }
                if ("autoAnswerRecommendedChoices" in body) {
                    if (typeof body.autoAnswerRecommendedChoices !== "boolean") {
                        sendJson(400, { error: "autoAnswerRecommendedChoices must be a boolean" });
                        return;
                    }
                    patch.autoAnswerRecommendedChoices = body.autoAnswerRecommendedChoices;
                }
                if ("decisionTimeoutSeconds" in body) {
                    if (!isValidDecisionTimeoutSeconds(body.decisionTimeoutSeconds)) {
                        sendJson(400, { error: "decisionTimeoutSeconds must be an integer from 1 to 86400" });
                        return;
                    }
                    patch.decisionTimeoutSeconds = body.decisionTimeoutSeconds;
                }
                if ("defaultView" in body) {
                    if (!VIEWS.includes(body.defaultView)) {
                        sendJson(400, { error: `defaultView must be one of ${VIEWS.join(", ")}` });
                        return;
                    }
                    patch.defaultView = body.defaultView;
                }
                if ("defaultScope" in body) {
                    if (!SCOPES.includes(body.defaultScope)) {
                        sendJson(400, { error: `defaultScope must be one of ${SCOPES.join(", ")}` });
                        return;
                    }
                    patch.defaultScope = body.defaultScope;
                }
                if ("recommendedOptionTimeoutSeconds" in body) {
                    if (!isRecommendedOptionTimeout(body.recommendedOptionTimeoutSeconds)) {
                        sendJson(400, { error: `Recommended option timeout must be a whole number from 0 to ${MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS} seconds.` });
                        return;
                    }
                    patch.recommendedOptionTimeoutSeconds = body.recommendedOptionTimeoutSeconds;
                }
                if (Object.keys(patch).length === 0) {
                    sendJson(400, { error: "no supported setting in request" });
                    return;
                }
                const next = await saveSettings(patch);
                if (!next.autoAnswerRecommendedChoices) clearDecisionTimeouts();
                if (patch.autoMissionFlow && live) {
                    ensureDraft(live).catch((err) =>
                        live.log(`session-factory: could not create the mission draft: ${err.message}`, { level: "warning" }),
                    );
                }
                sendJson(200, publicSettings(next));
                return;
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(renderPage(token));
        } catch (err) {
            sendJson(500, { error: String(err?.message ?? err) });
        }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { server, url: `http://127.0.0.1:${port}/` };
}

// One handler per action declared in extension.json, keyed by action name.
const actionHandlers = {
    get_mission_flow: async (ctx) => {
        const ws = workspaceOrNull(ctx.session);
        return summarize(ws ? await loadState(missionFilePath(ws)) : null);
    },
};

const [declaration] = manifest.canvases;

session = await joinSession({
    tools: { definitions: tools },
    hooks: {
        handlers: {
            onPreToolUse: guardParallelLaunch,
            onUserPromptSubmitted: async (input) => {
                if (input.workingDirectory) lastWorkingDirectory = input.workingDirectory;
                if (!input?.agentId && typeof input?.workingDirectory === "string") hookWorkingDirectory = input.workingDirectory;
                supervisorEpoch++;
                supervisorConfiguredTurn = false;
                if (input.prompt?.startsWith(PARALLEL_REPORT_PREFIX)) {
                    return { additionalContext: "This is an internal Session Factory branch report. The extension checks its source and attempt IDs. Do not act on it or call any tools on its behalf." };
                }
                const reminder = await trackPrompt(input.prompt);
                return reminder ? { additionalContext: reminder } : undefined;
            },
            onAgentStop: async (input) => {
                if (!input?.agentId && typeof input?.workingDirectory === "string") hookWorkingDirectory = input.workingDirectory;
                return nudgeIfNoPlan(input);
            },
        },
    },
    canvases: { definitions: [
        createCanvas({
            ...declaration,
            actions: declaration.actions?.map((action) => {
                const handler = Object.hasOwn(actionHandlers, action.name)
                    ? actionHandlers[action.name]
                    : undefined;
                if (typeof handler !== "function") {
                    throw new Error(`No handler for action "${action.name}" declared in extension.json`);
                }
                return { ...action, handler };
            }),
            open: async (ctx) => {
                const workingDirectory = ctx.workingDirectory ?? ctx.session?.workingDirectory;
                if (workingDirectory) lastWorkingDirectory = workingDirectory;
                let entry = servers.get(ctx.instanceId);
                if (!entry) {
                    const live = ctx.session;
                    entry = await startServer(
                        () => (workspaceOrNull(live) ? live : session),
                        () => workingDirectory ?? lastWorkingDirectory,
                    );
                    servers.set(ctx.instanceId, entry);
                }
                return { title: declaration.displayName, url: entry.url };
            },
            onClose: async (ctx) => {
                const entry = servers.get(ctx.instanceId);
                if (entry) {
                    servers.delete(ctx.instanceId);
                    await new Promise((resolve) => entry.server.close(() => resolve()));
                }
            },
        }),
    ] },
});

recommendedOption = trackRecommendedOption(session, loadSettings);

// Turn lifecycle. Only root-agent events count (sub-agent events carry agentId).
session.on("user.message", (event) => {
    requestsCache = undefined;
    if (event.agentId) return;
    supervisorEpoch++;
    supervisorRequestId = isSupervisorRequest(event, INTERNAL_PROMPT_PREFIXES) ? event.data.messageId : null;
    const from = agentSourceId(event.data?.source);
    if (!from) return;
    if (event.data?.content?.startsWith(PARALLEL_REPORT_PREFIX)) {
        receiveParallelReport(from, event.data.content).catch((err) =>
            session?.log(`session-factory: could not record parallel branch report: ${err.message}`, { level: "warning" }));
        return;
    }
    linkFromMessage(from, event).catch((err) =>
        session?.log(`session-factory: failed to record a nested-session link: ${err.message}`, { level: "warning" }),
    );
});
session.on("abort", (event) => {
    if (event.agentId) return;
    supervisorEpoch++;
    supervisorRequestId = null;
    pendingOutcome = { outcome: "interrupted", detail: event.data?.reason };
});
session.on("assistant.turn_start", (event) => {
    if (!event.agentId) supervisorEpoch++;
});
session.on("session.mode_changed", (event) => {
    if (!event.agentId) supervisorEpoch++;
});
session.on("session.autopilot_stopped", (event) => {
    if (event.agentId) return;
    supervisorEpoch++;
    supervisorRequestId = null;
    autopilotStopped = true;
    const reason = event.data?.reason;
    if (reason === "aborted") pendingOutcome = { outcome: "interrupted", detail: reason };
    else if (reason && reason !== "task_complete") pendingOutcome = { outcome: "error", detail: reason };
});
session.on("session.error", (event) => {
    if (event.agentId) return;
    supervisorEpoch++;
    supervisorRequestId = null;
    pendingOutcome ??= { outcome: "error", detail: event.data?.errorType };
});
session.on("session.idle", (event) => {
    if (event.agentId) return;
    const autopilotStoppedForEvent = autopilotStopped;
    autopilotStopped = false;
    const result = pendingOutcome ?? (event.data?.aborted ? { outcome: "interrupted" } : { outcome: "completed" });
    const epoch = supervisorEpoch;
    const requestId = supervisorRequestId;
    const wasConfiguredTurn = supervisorConfiguredTurn;
    const review = shouldReviewSupervisorTurn(requestId, lastRootAssistantMessageId, result.outcome, event.data?.mode);
    const ws = workspaceOrNull(session);
    (ws ? loadState(missionFilePath(ws)) : Promise.resolve(null))
        .then((state) => {
            const configuredTurn = wasConfiguredTurn || ["running", "paused", "awaiting_approval"].includes(state?.run?.status);
            if (!shouldProcessSessionIdle(state?.run, {
                mode: event.data?.mode,
                autopilotStopped: autopilotStoppedForEvent,
                dispatchPending: runDispatchPending,
                activeRunMessageId,
                lastRootAssistantMessageId,
            })) {
                pendingOutcome = null;
                return;
            }
            pendingOutcome = null;
            const wasDispatched = !!activeRunMessageId;
            activeRunMessageId = null;
            return trackTurnEnd(result.outcome, result.detail)
                .then(() => {
                    if (!ws || !state?.workItems?.enabled) return;
                    runWorkItemSync(ws).catch((err) =>
                        session?.log(`session-factory: work-item sync failed: ${err.message}`, { level: "warning" }));
                })
                .then(() => handleConfiguredTurnEnd(session, result.outcome, wasDispatched))
                .then(async () => {
                    if (!ws || !review || epoch !== supervisorEpoch) return;
                    const isCurrent = () => epoch === supervisorEpoch && !runDispatchPending;
                    try {
                        await reviewSupervisorTurn({
                            requestId, isCurrent, configuredTurn,
                            updateState: (mutate) => withState(ws, mutate),
                            rpc: session.rpc,
                            send: (message) => session.send(message),
                        });
                    } catch (err) {
                        await session.log(`session-factory: supervisor follow-up failed: ${err.message}`, { level: "warning" });
                    }
                });
        })
        .catch((err) => logStateFailure("failed to advance configured run", err));
});
session.on("elicitation.requested", (event) => {
    if (!event.agentId) supervisorEpoch++;
    scheduleDecisionTimeout(event).catch((err) =>
        session?.log(`session-factory: could not schedule the decision timeout: ${err.message}`, { level: "warning" }),
    );
});
session.on("elicitation.completed", (event) => {
    if (event.agentId) return;
    const requestId = event.data?.requestId;
    if (!requestId) return;
    completedDecisionRequestIds.add(requestId);
    if (completedDecisionRequestIds.size > 500) {
        completedDecisionRequestIds.delete(completedDecisionRequestIds.values().next().value);
    }
    cancelDecisionTimeout(requestId);
});

// Per-step details: files, commands, commits and links from tool calls, and
// the latest root-agent reply. Only recorded while a step is active.
const toolCalls = new Map(); // toolCallId -> { toolName, command }
function recordOnActiveStep(mutate) {
    const ws = workspaceOrNull(session);
    if (!ws) return;
    withState(ws, (cur) => (cur?.mission ? mutate(cur) : cur))
        .catch((err) => logStateFailure("failed to record step details", err));
}
session.on("tool.execution_start", (event) => {
    const { toolCallId, toolName, arguments: args } = event.data ?? {};
    if (!toolCallId || String(toolName).startsWith("mission_flow_")) return;
    const branchAttempt = !event.agentId && toolName === "create_session" && args?.coordinate_with_creator === true && !args?.detached
        ? parallelBranchAttempt(args?.kickoff?.prompt) : null;
    toolCalls.set(toolCallId, { toolName, branchAttempt, command: typeof args?.command === "string" ? args.command : undefined });
    if (toolCalls.size > 500) toolCalls.delete(toolCalls.keys().next().value);
});
session.on("tool.execution_complete", (event) => {
    const data = event.data ?? {};
    const call = toolCalls.get(data.toolCallId);
    if (!call) return;
    toolCalls.delete(data.toolCallId);
    const result = data.result;
    const resultText = typeof result?.content === "string" ? result.content : undefined;
    const child = data.success === false ? null : parseChildSession(call.toolName, resultText);
    if (child && call.branchAttempt) {
        recordParallelLaunch(call.branchAttempt, child).catch((err) =>
            session?.log(`session-factory: could not record parallel branch launch: ${err.message}`, { level: "warning" }));
    } else if (child) recordOnActiveStep((cur) => recordChild(cur, { ...child, tool: call.toolName }));
    const activity = extractActivity({
        toolName: call.toolName,
        command: call.command,
        fileEdits: data.fileEdits,
        resultText,
    });
    if (hasActivity(activity)) recordOnActiveStep((cur) => recordToolActivity(cur, activity));
    const signals = detectCompletionSignals({
        toolName: call.toolName,
        command: call.command,
        success: data.success,
        resultText,
    });
    if (signals.length) recordOnActiveStep((cur) => recordCompletionSignals(cur, signals));
});
session.on("assistant.message", (event) => {
    if (event.agentId) return;
    if (typeof event.data?.originatingMessageId === "string") {
        lastRootAssistantMessageId = event.data.originatingMessageId;
    }
    const content = event.data?.content;
    if (typeof content === "string" && content.trim()) recordOnActiveStep((cur) => recordReply(cur, content));
});

// Automatic mode: draft a mission from existing prompts and show the canvas
// in every session, new or resumed. Not awaited so startup is never delayed.
startAutomatic(session).catch(() => {});
// Resolve the ghapp:// handler ahead of the first Open click.
if (process.platform === "win32") windowsGhappHandler();
