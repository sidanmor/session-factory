// Mission flow state: a current checklist and past missions, persisted as
// JSON in the session workspace. All mutation helpers are pure (they return a
// new state) so they can be unit-tested without the Copilot runtime.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const STATE_VERSION = 1;
export const STEP_STATUSES = ["pending", "active", "done", "blocked"];
export const TURN_OUTCOMES = ["completed", "interrupted", "error"];
export const MAX_ACTIVITY = 40;
const MAX_PROMPT_CHARS = 120;

export function missionFilePath(workspacePath) {
    return join(workspacePath, "files", "session-factory", "mission-flow.json");
}

export function emptyState(now = new Date().toISOString()) {
    return {
        version: STATE_VERSION,
        mission: null,
        steps: [],
        blocker: null,
        turn: { state: "idle", lastOutcome: null, planChangedThisTurn: false },
        activity: [],
        createdAt: now,
        updatedAt: now,
    };
}

export async function loadState(file) {
    try {
        const parsed = JSON.parse(await readFile(file, "utf-8"));
        if (parsed?.version !== STATE_VERSION) return null;
        return parsed;
    } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
    }
}

export async function saveState(file, state) {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), "utf-8");
    await rename(tmp, file);
}

function clone(state) {
    return structuredClone(state);
}

function oneLine(text, max) {
    const flat = String(text ?? "").replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// The app appends context blocks such as <canvas-context>…</canvas-context>
// to submitted prompts; keep only what the user typed.
function promptText(text, max) {
    const typed = String(text ?? "").replace(/<([a-z][\w-]*)(\s[^>]*)?>[\s\S]*?<\/\1>/gi, " ");
    return oneLine(typed, max);
}

function addActivity(state, kind, text, now) {
    state.activity.push({ at: now, kind, text });
    if (state.activity.length > MAX_ACTIVITY) {
        state.activity.splice(0, state.activity.length - MAX_ACTIVITY);
    }
}

function touchPlan(state, text, now) {
    state.updatedAt = now;
    state.turn.planChangedThisTurn = true;
    addActivity(state, "plan", text, now);
}

function stepIndex(state, stepNumber) {
    const n = Number(stepNumber);
    if (!Number.isInteger(n) || n < 1 || n > state.steps.length) {
        throw new MissionFlowError(
            `Step ${stepNumber} does not exist; valid steps are 1..${state.steps.length}.`,
        );
    }
    return n - 1;
}

export class MissionFlowError extends Error {}

/**
 * Create or replace the plan. When revising an existing plan, steps whose
 * title matches an existing step (case-insensitive) keep their status,
 * evidence and note, so replanning never silently un-completes work.
 */
export function setPlan(prev, { mission, steps, newMission = false }, now = new Date().toISOString()) {
    const titles = (steps ?? []).map((s) => oneLine(s, 200)).filter(Boolean);
    if (!oneLine(mission, 500)) throw new MissionFlowError("mission must be a non-empty string.");
    if (titles.length === 0) throw new MissionFlowError("steps must contain at least one non-empty step.");

    const archive = newMission && prev?.steps.length > 0;
    const state = prev && !archive ? clone(prev) : emptyState(now);
    if (archive) {
        state.pastMissions = [...(prev.pastMissions ?? []), missionSnapshot(prev)];
        state.turn.state = prev.turn.state;
    }
    delete state.draft;
    const previous = new Map(state.steps.map((s) => [s.title.toLowerCase(), s]));
    const isRevision = state.steps.length > 0;
    const blockedTitle = state.blocker?.step ? state.steps[state.blocker.step - 1]?.title.toLowerCase() : null;
    state.mission = oneLine(mission, 500);
    state.steps = titles.map((title) => {
        const old = previous.get(title.toLowerCase());
        return old ? { ...old, title } : { title, status: "pending", updatedAt: now };
    });
    if (blockedTitle) {
        // A step-level blocker follows its step; it is dropped if the step was removed.
        const idx = state.steps.findIndex((s) => s.title.toLowerCase() === blockedTitle);
        state.blocker = idx >= 0 ? { ...state.blocker, step: idx + 1 } : null;
    }
    const actives = state.steps.filter((s) => s.status === "active");
    for (const s of actives.slice(1)) s.status = "pending";
    touchPlan(
        state,
        isRevision ? `Plan revised: ${state.steps.length} steps` : `Plan set: ${state.steps.length} steps`,
        now,
    );
    return state;
}

/**
 * Change one step's status. Completion requires concrete evidence: callers
 * must never mark a step done purely because a reply claims it is done.
 */
export function updateStep(prev, { step, status, evidence, note }, now = new Date().toISOString()) {
    if (!prev || prev.steps.length === 0) throw new MissionFlowError("No mission plan exists yet; set a plan first.");
    if (!STEP_STATUSES.includes(status)) {
        throw new MissionFlowError(`status must be one of ${STEP_STATUSES.join(", ")}.`);
    }
    const state = clone(prev);
    const i = stepIndex(state, step);
    const target = state.steps[i];
    const cleanEvidence = oneLine(evidence, 300);
    const cleanNote = oneLine(note, 300);

    if (status === "done" && !cleanEvidence) {
        throw new MissionFlowError(
            "Marking a step done requires `evidence` (what was verified, e.g. test output or a file check).",
        );
    }
    if (status === "blocked" && !cleanNote) {
        throw new MissionFlowError("Marking a step blocked requires a `note` explaining the blocker.");
    }

    if (status === "active") {
        for (const s of state.steps) {
            if (s !== target && s.status === "active") {
                s.status = "pending";
                s.updatedAt = now;
            }
        }
    }

    target.status = status;
    target.updatedAt = now;
    if (cleanEvidence) target.evidence = cleanEvidence;
    if (cleanNote) target.note = cleanNote;
    if (status !== "done") delete target.evidence;

    if (status === "blocked") {
        state.blocker = { step: i + 1, reason: cleanNote, since: now };
    } else if (state.blocker?.step === i + 1) {
        state.blocker = null;
    }

    touchPlan(state, `Step ${i + 1} → ${status}: ${target.title}`, now);
    return state;
}

/** Set a mission-level blocker (or clear it with an empty reason). */
export function setBlocker(prev, { reason, step }, now = new Date().toISOString()) {
    if (!prev || prev.steps.length === 0) throw new MissionFlowError("No mission plan exists yet; set a plan first.");
    const state = clone(prev);
    const cleanReason = oneLine(reason, 300);
    if (!cleanReason) {
        if (state.blocker?.step) {
            const s = state.steps[state.blocker.step - 1];
            if (s?.status === "blocked") {
                s.status = "pending";
                s.updatedAt = now;
            }
        }
        state.blocker = null;
        touchPlan(state, "Blocker cleared", now);
        return state;
    }
    let stepNumber = null;
    if (step !== undefined && step !== null) {
        stepNumber = stepIndex(state, step) + 1;
        const s = state.steps[stepNumber - 1];
        s.status = "blocked";
        s.note = cleanReason;
        s.updatedAt = now;
        delete s.evidence;
    }
    state.blocker = { step: stepNumber, reason: cleanReason, since: now };
    touchPlan(state, `Blocked${stepNumber ? ` at step ${stepNumber}` : ""}: ${cleanReason}`, now);
    return state;
}

export const MAX_DRAFT_PROMPTS = 5;

/**
 * Build a draft mission from the session's user prompts (oldest first) when no
 * mission-flow file exists yet. The extension cannot call a model on its own,
 * so the draft only names the mission from the first prompt; the agent turns
 * it into real steps via mission_flow_set_plan. Returns null without prompts.
 */
export function createDraft(prompts, now = new Date().toISOString()) {
    const clean = (prompts ?? []).map((p) => promptText(p, MAX_PROMPT_CHARS)).filter(Boolean);
    if (clean.length === 0) return null;
    const state = emptyState(now);
    state.mission = promptText(prompts.find((p) => promptText(p, 1)), 200);
    state.draft = true;
    const earlier = clean.length - MAX_DRAFT_PROMPTS;
    addActivity(
        state,
        "plan",
        `Draft created from ${clean.length} prompt${clean.length === 1 ? "" : "s"} in this session${earlier > 0 ? ` (${earlier} earlier not shown)` : ""}`,
        now,
    );
    for (const p of clean.slice(-MAX_DRAFT_PROMPTS)) addActivity(state, "prompt", p, now);
    return state;
}

/** True when automatic mode should still get the agent to build real steps. */
export function needsPlan(state) {
    return !state || !!state.draft || (state.steps?.length ?? 0) === 0;
}

/** Record that the user submitted a prompt (a short excerpt, not a transcript). */
export function recordPrompt(prev, prompt, now = new Date().toISOString()) {
    const state = clone(prev);
    state.turn = { ...state.turn, state: "running", planChangedThisTurn: false };
    addActivity(state, "prompt", promptText(prompt, MAX_PROMPT_CHARS) || "(empty prompt)", now);
    state.updatedAt = now;
    return state;
}

/**
 * Record the end of a turn. This never changes step statuses: a finished
 * reply is not evidence that the active step is complete.
 */
export function recordTurnEnd(prev, { outcome, detail }, now = new Date().toISOString()) {
    if (!TURN_OUTCOMES.includes(outcome)) throw new MissionFlowError(`Unknown turn outcome ${outcome}.`);
    const state = clone(prev);
    const active = activeStep(state);
    let text = `Turn ${outcome}`;
    if (detail) text += ` (${oneLine(detail, 80)})`;
    text += state.turn.planChangedThisTurn ? " — plan updated" : " — no plan change";
    if (active) {
        text += outcome === "completed" ? `; step ${active.number} still active` : `; step ${active.number} left incomplete`;
    }
    addActivity(state, "turn", text, now);
    state.turn = { state: "idle", lastOutcome: outcome, planChangedThisTurn: false };
    state.updatedAt = now;
    return state;
}

export function activeStep(state) {
    const i = state?.steps?.findIndex((s) => s.status === "active") ?? -1;
    return i >= 0 ? { number: i + 1, ...state.steps[i] } : null;
}

export function progress(state) {
    const total = state?.steps?.length ?? 0;
    const done = state?.steps?.filter((s) => s.status === "done").length ?? 0;
    return { done, total };
}

function missionSnapshot(state) {
    return {
        mission: state.mission,
        steps: state.steps.map((s, i) => ({ number: i + 1, ...s })),
        blocker: state.blocker,
        progress: progress(state),
        draft: !!state.draft,
    };
}

export function summarizeSession(state, prompts) {
    const pastMissions = state?.pastMissions ?? [];
    const currentMission = state?.mission ? missionSnapshot(state) : null;
    const sessionProgress = currentMission ? { ...currentMission.progress } : { done: 0, total: 0 };
    for (const { progress: archived } of pastMissions) {
        sessionProgress.done += archived.done;
        sessionProgress.total += archived.total;
    }
    return {
        pastMissions,
        currentMission,
        progress: sessionProgress,
        activeStep: activeStep(state),
        requests: prompts.map(({ at, text }) => ({ at, text: promptText(text, MAX_PROMPT_CHARS) }))
            .filter(({ text }) => text),
    };
}

/** Compact snapshot for the canvas and tool results. */
export function summarize(state) {
    if (!state || !state.mission) {
        return { exists: false };
    }
    return {
        exists: true,
        ...missionSnapshot(state),
        activeStep: activeStep(state),
        turn: state.turn,
        activity: state.activity,
        updatedAt: state.updatedAt,
    };
}

/**
 * Short context injected into each prompt. Without automatic mode it appears
 * only while a mission exists; with automatic mode it also tells the agent to
 * build and maintain the plan within the same turn.
 */
export function contextReminder(state, { auto = false } = {}) {
    if (!state?.mission) {
        if (!auto) return undefined;
        return [
            "[Session Factory mission flow] Automatic mode is on and this session has no mission plan yet.",
            "Before your final answer this turn, call mission_flow_set_plan with a one-sentence mission and 3–7 ordered steps derived from the whole conversation, then mark the step you are working on active. Follow the mission-flow skill.",
        ].join("\n");
    }
    const { done, total } = progress(state);
    const active = activeStep(state);
    const lines = [`[Session Factory mission flow] Mission${state.draft ? " (draft)" : ""}: ${state.mission}`];
    if (state.draft || total === 0) {
        lines.push(
            auto
                ? "No plan steps yet. Before your final answer this turn, call mission_flow_set_plan with a refined one-sentence mission and 3–7 ordered steps derived from the whole conversation, then mark the step you are working on active."
                : "No plan steps yet.",
        );
    } else {
        lines.push(`Progress: ${done}/${total} done. Active step: ${active ? `${active.number}. ${active.title}` : "none"}.`);
    }
    if (state.blocker) lines.push(`Blocker: ${state.blocker.reason}`);
    if (state.turn?.lastOutcome && state.turn.lastOutcome !== "completed") {
        lines.push(`Previous turn ended: ${state.turn.lastOutcome}; re-check the active step before continuing.`);
    }
    if (auto) {
        lines.push(
            "Automatic mode: keep the mission flow in sync during this turn, before your final answer. Revise the current plan for a scope change within the same goal. For a distinct goal, call mission_flow_set_plan with newMission: true to archive the previous plan. Mark the step you work on active and mark steps done only with verified evidence.",
        );
    }
    lines.push(
        "Follow the mission-flow skill: call mission_flow_get if unsure, update steps with mission_flow_update_step only after verifying the work, and never mark a step done just because a reply says so.",
    );
    return lines.join("\n");
}
