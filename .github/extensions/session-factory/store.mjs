// Mission flow state: a current checklist and past missions, persisted as
// JSON in the session workspace. All mutation helpers are pure (they return a
// new state) so they can be unit-tested without the Copilot runtime.

import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getCatalogStage, isRemovedStageId } from "./stage-catalog.mjs";
import { normalizeStageCondition } from "./stage-conditions.mjs";
import {
    MAX_ACTIVITY,
    MAX_ESTIMATE_MINUTES,
    MAX_FINISHED_RUNS,
    FINISHED_RUN_STATUSES,
    MAX_PLAN_HISTORY,
    MAX_RETIRED_STEPS,
    PLAN_CHANGE_SOURCES,
    SCHEMA_VERSION,
    STATE_VERSION,
    STEP_STATUSES,
    TURN_OUTCOMES,
    SchemaError,
    isNewerFile,
    isStepEstimate,
    migrateState,
    readSchemaVersion,
    validateState,
} from "./schema.mjs";
import { SIGNAL_LABELS } from "./activity.mjs";
import { parallelBranchPrompt, parallelGroupId, PARALLEL_REPORT_PREFIX, validateParallelGroups } from "./parallel-stages.mjs";
import { describeVerification, DEFAULT_VERIFY_TIMEOUT_SECONDS, MAX_VERIFY_OUTPUT_CHARS, normalizeVerifyCommand, normalizeVerifyTimeout, VERIFY_SKIPPED } from "./verify.mjs";

export { MAX_ACTIVITY, SCHEMA_VERSION, STATE_VERSION, STEP_STATUSES, TURN_OUTCOMES };
export const STALL_TURNS = 3;
const MAX_PROMPT_CHARS = 120;
const MAX_REPLY_CHARS = 240;
const MAX_RUN_HISTORY = 50;
const ARTIFACT_LIMITS = { files: 30, commands: 10, commits: 10, links: 10 };

export function missionFilePath(workspacePath) {
    return join(workspacePath, "files", "session-factory", "mission-flow.json");
}

export function emptyState(now = new Date().toISOString()) {
    return {
        version: STATE_VERSION,
        schemaVersion: SCHEMA_VERSION,
        mission: null,
        steps: [],
        blocker: null,
        turn: { state: "idle", lastOutcome: null, planChangedThisTurn: false },
        activity: [],
        createdAt: now,
        updatedAt: now,
    };
}

// States loaded from a file written by a newer schema. They are shown but
// never written back, so a downgrade cannot destroy newer data.
const readOnlyStates = new WeakSet();
let warningHandler = null;

/** Route load warnings (migration, repair, quarantine, newer version) to a logger. */
export function setStateWarningHandler(handler) {
    warningHandler = typeof handler === "function" ? handler : null;
}

export function isReadOnlyState(state) {
    return !!state && typeof state === "object" && readOnlyStates.has(state);
}

function backupStamp(now) {
    return now.replace(/[:.]/g, "-");
}

/**
 * Load mission-flow.json with migration and validation. Returns a report:
 * { state, status, readOnly, fromVersion, migrations, repairs, warnings, backupPath }.
 * status is one of "missing", "ok", "migrated", "repaired", "quarantined", "newer".
 * Only with repair: true (the serialized read-modify-write path) are backups,
 * quarantines and upgraded files written; otherwise loading never touches disk.
 */
export async function loadStateDetailed(file, { repair = false, now = new Date().toISOString() } = {}) {
    const report = {
        state: null, status: "missing", readOnly: false, fromVersion: null,
        migrations: [], repairs: [], warnings: [], backupPath: null,
    };
    let text;
    try {
        text = await readFile(file, "utf-8");
    } catch (err) {
        if (err?.code === "ENOENT") return report;
        throw err;
    }

    const quarantine = async (reason) => {
        report.status = "quarantined";
        report.state = null;
        if (repair) {
            const target = `${file}.corrupt-${backupStamp(now)}.bak`;
            await rename(file, target);
            report.backupPath = target;
            report.warnings.push(`mission-flow.json was unreadable (${reason}); moved to ${target} and starting fresh.`);
        } else {
            report.warnings.push(`mission-flow.json is unreadable (${reason}).`);
        }
        return report;
    };

    let raw;
    try {
        raw = JSON.parse(text);
    } catch (err) {
        return quarantine(`invalid JSON: ${err.message}`);
    }
    const version = readSchemaVersion(raw);
    report.fromVersion = version;
    if (version === null) return quarantine("missing root object or invalid version");

    if (isNewerFile(raw)) {
        // Unknown newer shape: show a best-effort repaired view, never write it.
        let view;
        try {
            view = validateState(raw, now).state;
        } catch {
            view = structuredClone(raw);
        }
        view.version = raw.version;
        view.schemaVersion = version;
        readOnlyStates.add(view);
        report.state = view;
        report.status = "newer";
        report.readOnly = true;
        report.warnings.push(
            `mission-flow.json uses schema version ${version}, newer than this extension supports (${SCHEMA_VERSION}); ` +
            "it is loaded read-only. Update Session Factory to change the mission flow.",
        );
        return report;
    }

    let state;
    try {
        const migrated = migrateState(raw);
        report.migrations = migrated.applied;
        const validated = validateState(migrated.state, now);
        report.repairs = validated.repairs;
        state = validated.state;
    } catch (err) {
        if (err instanceof SchemaError) return quarantine(err.message);
        throw err;
    }

    report.state = state;
    if (report.repairs.length > 0) {
        report.status = "repaired";
        if (repair) {
            const target = `${file}.repaired-${backupStamp(now)}.bak`;
            await copyFile(file, target);
            report.backupPath = target;
            await saveState(file, state);
        }
        report.warnings.push(
            `mission-flow.json had structural problems and was repaired${report.backupPath ? ` (original kept at ${report.backupPath})` : ""}: ${report.repairs.join(" ")}`,
        );
    } else if (report.migrations.length > 0) {
        report.status = "migrated";
        if (repair) {
            const target = `${file}.schema${version}.bak`;
            await copyFile(file, target);
            report.backupPath = target;
            await saveState(file, state);
        }
    } else {
        report.status = "ok";
    }
    return report;
}

/** Load the current state, or null when there is none (or it was quarantined). */
export async function loadState(file, { repair = false, onWarning } = {}) {
    const report = await loadStateDetailed(file, { repair });
    const warn = onWarning ?? warningHandler;
    if (warn) for (const message of report.warnings) warn(message, { file, status: report.status });
    return report.state;
}

export async function saveState(file, state) {
    if (isReadOnlyState(state) || isNewerFile(state)) {
        throw new ReadOnlyStateError(readOnlyMessage(readSchemaVersion(state)));
    }
    let onDisk = null;
    try {
        onDisk = JSON.parse(await readFile(file, "utf-8"));
    } catch {
        // Missing or unreadable files may be overwritten.
    }
    if (onDisk && isNewerFile(onDisk)) throw new ReadOnlyStateError(readOnlyMessage(readSchemaVersion(onDisk)));
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), "utf-8");
    await rename(tmp, file);
}

function readOnlyMessage(version) {
    return `This session's mission flow was written by a newer Session Factory (schema version ${version}; this extension supports ${SCHEMA_VERSION}). It is read-only here; update Session Factory to change it.`;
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

export function recordSupervisorDelivery(prev, recommendation, delivery, detail, now = new Date().toISOString()) {
    if (!prev) return prev;
    const state = clone(prev);
    if (state.supervisor?.requestId === recommendation.requestId && state.supervisor.delivery === "reserved") {
        state.supervisor = { ...state.supervisor, delivery, detail };
    }
    if (delivery === "sent" || delivery === "unconfirmed") {
        addActivity(state, "supervisor", `Step ${recommendation.step}: ${detail} ${recommendation.text}`, now);
    }
    return state;
}

function touchPlan(state, text, now) {
    state.updatedAt = now;
    state.turn.planChangedThisTurn = true;
    addActivity(state, "plan", text, now);
}

// ---- Plan history ----
// Every plan-changing mutation appends a compact revision (mission, steps with
// status/evidence/note, blocker, who changed it and when) plus the diff from
// the previous revision. Undo and restore are themselves new revisions, so the
// history is append-only apart from the size bound.

export { MAX_PLAN_HISTORY, MAX_RETIRED_STEPS, PLAN_CHANGE_SOURCES };
const MAX_PRIOR_EVIDENCE = 5;

function stepSnapshot(s) {
    const snap = { title: s.title, status: s.status };
    if (s.estimateMinutes !== undefined) snap.estimateMinutes = s.estimateMinutes;
    if (s.evidence) snap.evidence = s.evidence;
    if (s.note) snap.note = s.note;
    if (Array.isArray(s.subSteps)) snap.subSteps = s.subSteps.map(stepSnapshot);
    return snap;
}

function planSnapshot(state) {
    return {
        mission: state.mission,
        steps: state.steps.map(stepSnapshot),
        blocker: state.blocker ? { step: state.blocker.step ?? null, reason: state.blocker.reason } : null,
    };
}

// Compare two step lists, recursing one level into sub-steps; sub-step entries
// are labelled "Parent › Sub-step".
function diffStepLists(prevSteps, nextSteps, diff, prefix = "") {
    const label = (title) => prefix + title;
    const prevByKey = new Map(prevSteps.map((s, i) => [s.title.toLowerCase(), { ...s, index: i }]));
    const nextKeys = new Set(nextSteps.map((s) => s.title.toLowerCase()));
    const removedAt = new Map(prevSteps.map((s, i) => [i, s]).filter(([, s]) => !nextKeys.has(s.title.toLowerCase())));
    const matched = [];
    const compare = (old, step) => {
        if (old.status !== step.status) diff.statusChanged.push({ title: label(step.title), from: old.status, to: step.status });
        if (old.estimateMinutes !== step.estimateMinutes) {
            (diff.estimateChanged ??= []).push({
                title: label(step.title), from: old.estimateMinutes ?? null, to: step.estimateMinutes ?? null,
            });
        }
        if (!prefix) diffStepLists(old.subSteps ?? [], step.subSteps ?? [], diff, `${step.title} › `);
    };
    nextSteps.forEach((step, i) => {
        const old = prevByKey.get(step.title.toLowerCase());
        if (old) {
            if (old.title !== step.title) diff.renamed.push({ from: label(old.title), to: label(step.title) });
            compare(old, step);
            matched.push(old.index);
            return;
        }
        const replaced = removedAt.get(i);
        if (replaced) {
            removedAt.delete(i);
            diff.renamed.push({ from: label(replaced.title), to: label(step.title) });
            compare(replaced, step);
            return;
        }
        diff.added.push(label(step.title));
    });
    diff.removed.push(...[...removedAt.values()].map((s) => label(s.title)));
    if (matched.some((index, i) => i > 0 && index < matched[i - 1])) diff.reordered = true;
}

/**
 * Describe how a plan changed between two snapshots: mission text, added,
 * removed and renamed steps and sub-steps (a removed and an added entry at the
 * same position count as a rename), status changes, reordering and blocker changes.
 */
export function diffPlans(before, after) {
    const diff = {
        mission: null,
        added: [],
        removed: [],
        renamed: [],
        statusChanged: [],
        reordered: false,
        blocker: null,
    };
    if ((before?.mission ?? null) !== (after?.mission ?? null)) {
        diff.mission = { from: before?.mission ?? null, to: after?.mission ?? null };
    }
    diffStepLists(before?.steps ?? [], after?.steps ?? [], diff);
    const blockerKey = (b) => (b ? `${b.step ?? ""}|${b.reason}` : "");
    if (blockerKey(before?.blocker) !== blockerKey(after?.blocker)) {
        diff.blocker = { from: before?.blocker ?? null, to: after?.blocker ?? null };
    }
    return diff;
}
export function isEmptyDiff(diff) {
    return !diff.mission && !diff.blocker && !diff.reordered && !diff.estimateChanged?.length
        && [diff.added, diff.removed, diff.renamed, diff.statusChanged].every((list) => list.length === 0);
}

function sameSnapshot(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Append a revision for `state` (already mutated). `before` is the plan the
 * change started from; when it has steps but no history yet (sessions created
 * before history existed) it is recorded first as a baseline revision.
 */
function recordRevision(state, before, { source = "agent", action, summary }, now) {
    const history = (state.planHistory ??= []);
    if (history.length === 0 && before?.steps?.length) {
        state.planRevision = 1;
        history.push({
            revision: 1,
            at: before.updatedAt ?? now,
            source: "system",
            action: "baseline",
            summary: "Plan before history tracking",
            ...planSnapshot(before),
            diff: null,
        });
    }
    const snapshot = planSnapshot(state);
    const latest = history.at(-1);
    if (latest && sameSnapshot(planSnapshot(latest), snapshot)) return;
    const revision = (state.planRevision ?? latest?.revision ?? 0) + 1;
    state.planRevision = revision;
    history.push({
        revision,
        at: now,
        source: PLAN_CHANGE_SOURCES.includes(source) ? source : "agent",
        action,
        summary,
        ...snapshot,
        diff: latest ? diffPlans(latest, snapshot) : null,
    });
    if (history.length > MAX_PLAN_HISTORY) history.splice(0, history.length - MAX_PLAN_HISTORY);
}

/** Newest-first plan history for the canvas, marking which revision is current. */
export function planHistory(state) {
    const history = state?.planHistory ?? [];
    const current = history.at(-1)?.revision ?? null;
    return {
        current,
        revisions: [...history].reverse().map((entry) => ({ ...entry, isCurrent: entry.revision === current })),
        retiredSteps: state?.retiredSteps ?? [],
    };
}

function retireStep(state, step, revision, now, parentTitle = null) {
    const keep = step.evidence || step.note || step.artifacts || step.children?.length || step.priorEvidence?.length;
    if (!keep) return;
    const list = (state.retiredSteps ??= []);
    const { subSteps, ...rest } = structuredClone(step);
    list.push({ ...rest, ...(parentTitle ? { parentTitle } : {}), retiredAt: now, retiredByRevision: revision });
    if (list.length > MAX_RETIRED_STEPS) list.splice(0, list.length - MAX_RETIRED_STEPS);
}

// Rebuild a step list from a revision snapshot, keeping each matching step's
// recorded data and retiring dropped steps that carried evidence.
function restoreSteps(state, currentSteps, snapshots, revision, now, parentTitle = null) {
    const current = new Map(currentSteps.map((s) => [s.title.toLowerCase(), s]));
    const kept = new Set();
    const steps = snapshots.map((snap) => {
        const key = snap.title.toLowerCase();
        const old = current.get(key);
        kept.add(key);
        const step = old ? { ...old } : { updatedAt: now };
        step.title = snap.title;
        if (old?.evidence && old.evidence !== snap.evidence) {
            step.priorEvidence = [
                ...(old.priorEvidence ?? []),
                { evidence: old.evidence, status: old.status, at: now, revision },
            ].slice(-MAX_PRIOR_EVIDENCE);
        }
        if (!old || old.status !== snap.status) step.updatedAt = now;
        step.status = snap.status;
        if (snap.evidence) step.evidence = snap.evidence;
        else delete step.evidence;
        if (snap.note) step.note = snap.note;
        else delete step.note;
        if (snap.status === "done" || snap.status === "skipped") step.finishedAt ??= now;
        else delete step.finishedAt;
        if (snap.status !== "active" && snap.status !== "done") delete step.signals;
        if (parentTitle === null) {
            applyEstimate(step, snap.estimateMinutes ?? null);
            step.idleTurns = 0;
            if (Array.isArray(snap.subSteps)) {
                step.subSteps = restoreSteps(state, old?.subSteps ?? [], snap.subSteps, revision, now, snap.title);
            } else {
                for (const sub of old?.subSteps ?? []) retireStep(state, sub, revision, now, snap.title);
                delete step.subSteps;
            }
        }
        return step;
    });
    for (const [key, step] of current) {
        if (kept.has(key)) continue;
        retireStep(state, step, revision, now, parentTitle);
        for (const sub of step.subSteps ?? []) retireStep(state, sub, revision, now, step.title);
    }
    return steps;
}

/**
 * Restore the plan to an earlier revision as a new revision. Steps keep their
 * recorded artifacts, nested sessions and timing; evidence that the restored
 * revision would drop is kept in `priorEvidence`, and steps that disappear are
 * kept in `retiredSteps`, so restoring never loses evidence.
 */
export function restorePlanRevision(prev, revision, now = new Date().toISOString(), meta = {}) {
    const history = prev?.planHistory ?? [];
    const target = history.find((entry) => entry.revision === Number(revision));
    if (!target) throw new MissionFlowError(`Plan revision ${revision} is not in the history.`);
    const latest = history.at(-1);
    if (target === latest) throw new MissionFlowError(`Revision ${target.revision} is already the current plan.`);
    const state = clone(prev);
    const nextRevision = (state.planRevision ?? latest.revision) + 1;
    state.mission = target.mission;
    state.steps = restoreSteps(state, state.steps, target.steps, nextRevision, now);
    const blockedStep = target.blocker?.step ? state.steps[target.blocker.step - 1] : null;
    state.blocker = target.blocker && (!target.blocker.step || blockedStep)
        ? { step: target.blocker.step ?? null, reason: target.blocker.reason, since: now }
        : null;
    const actives = state.steps.filter((s) => s.status === "active");
    for (const s of actives.slice(1)) s.status = "pending";
    if (actives[0]) startTiming(state, actives[0], now);
    const action = meta.action === "undo" ? "undo" : "restore";
    const summary = action === "undo"
        ? `Undid revision ${latest.revision} (back to revision ${target.revision})`
        : `Restored revision ${target.revision}`;
    touchPlan(state, summary, now);
    recordRevision(state, prev, { source: meta.source ?? "user", action, summary }, now);
    return state;
}

/** Undo the latest plan change by restoring the revision before it. */
export function undoPlanChange(prev, now = new Date().toISOString(), meta = {}) {
    const history = prev?.planHistory ?? [];
    if (history.length < 2) throw new MissionFlowError("There is no earlier plan revision to undo to.");
    return restorePlanRevision(prev, history.at(-2).revision, now, { ...meta, action: "undo" });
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

/** Raised when trying to change a mission flow written by a newer schema. */
export class ReadOnlyStateError extends MissionFlowError {}

export function planStep(input) {
    if (typeof input === "string") return { title: oneLine(input, 200) };
    if (!input || typeof input.title !== "string" || !oneLine(input.title, 200)) {
        throw new MissionFlowError("Each step must be a title string or an object with a non-empty title.");
    }
    const { subSteps, estimateMinutes } = input;
    if (subSteps !== undefined && (!Array.isArray(subSteps) ||
        !subSteps.every((s) => typeof s === "string" && oneLine(s, 200)))) {
        throw new MissionFlowError("subSteps must be an array of non-empty title strings; deeper nesting is not supported.");
    }
    return {
        title: oneLine(input.title, 200),
        ...(subSteps === undefined ? {} : { subSteps: subSteps.map((s) => oneLine(s, 200)) }),
        ...(estimateMinutes === undefined ? {} : { estimateMinutes }),
        ...(Object.hasOwn(input, "verify") ? { verify: verifyCommand(input.verify) } : {}),
        ...(Object.hasOwn(input, "verifyTimeoutSeconds") ? { verifyTimeoutSeconds: verifyTimeout(input.verifyTimeoutSeconds) } : {}),
    };
}

function applyEstimate(step, estimateMinutes) {
    if (estimateMinutes === null) delete step.estimateMinutes;
    else if (isStepEstimate(estimateMinutes)) {
        step.estimateMinutes = estimateMinutes;
    } else if (estimateMinutes !== undefined) {
        throw new MissionFlowError(`estimateMinutes must be an integer from 1 to ${MAX_ESTIMATE_MINUTES}, or null to clear it.`);
    }
}

function verifyCommand(value) {
    try {
        return normalizeVerifyCommand(value);
    } catch (err) {
        throw new MissionFlowError(err.message);
    }
}

function verifyTimeout(value) {
    try {
        return normalizeVerifyTimeout(value);
    } catch (err) {
        throw new MissionFlowError(err.message);
    }
}

// Set or clear a step/stage verify command; a changed command invalidates the last result.
function applyVerify(target, command) {
    if ((target.verify ?? "") === command) return;
    if (command) target.verify = command;
    else delete target.verify;
    delete target.verification;
}

function applyVerifyTimeout(target, seconds) {
    if (seconds) target.verifyTimeoutSeconds = seconds;
    else delete target.verifyTimeoutSeconds;
}

function verifySpec(holder, source = null) {
    if (!holder?.verify) return null;
    return {
        command: holder.verify,
        timeoutSeconds: holder.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS,
        source: source ?? null,
    };
}

function compactVerification(v) {
    return {
        command: String(v.command),
        exitCode: Number.isInteger(v.exitCode) ? v.exitCode : null,
        ok: v.ok === true,
        timedOut: v.timedOut === true,
        durationMs: Number(v.durationMs) || 0,
        output: String(v.output ?? "").slice(-MAX_VERIFY_OUTPUT_CHARS),
        ...(Object.values(VERIFY_SKIPPED).includes(v.skipped) ? { skipped: v.skipped } : {}),
        ...(typeof v.source === "string" && v.source ? { source: v.source } : {}),
        at: v.at,
    };
}

// A passing run, or a recorded "not run" (awaiting approval / no working
// directory), lets completion proceed; anything else rejects it.
function checkVerification(command, verification, label) {
    if (!verification || verification.command !== command) {
        throw new MissionFlowError(`${label} has a verify command (\`${command}\`); Session Factory must run it before ${label.toLowerCase()} can be completed.`);
    }
    if (verification.ok !== true && !Object.values(VERIFY_SKIPPED).includes(verification.skipped)) {
        throw new MissionFlowError(`${label} verification failed: ${describeVerification(verification)}.`);
    }
    return compactVerification(verification);
}

/**
 * Create or replace the plan. When revising an existing plan, steps whose
 * title matches an existing step (case-insensitive) keep their status,
 * evidence, note and estimate unless the estimate is explicitly changed.
 * A step may be a title string or `{ title, subSteps, estimateMinutes, verify,
 * verifyTimeoutSeconds }`; a string keeps the step's existing verify settings,
 * an object with `verify` (or `verifyTimeoutSeconds`) sets or clears them.
 */
export function setPlan(prev, { mission, steps, newMission = false }, now = new Date().toISOString(), meta = {}) {
    const planned = (steps ?? []).map(planStep).filter((s) => s.title);
    if (!oneLine(mission, 500)) throw new MissionFlowError("mission must be a non-empty string.");
    if (planned.length === 0) throw new MissionFlowError("steps must contain at least one non-empty step.");

    const archive = newMission && prev?.steps.length > 0;
    const state = prev && !archive ? clone(prev) : emptyState(now);
    if (archive) {
        const archived = exportableMissionSnapshot(prev);
        archived.steps = archived.steps.map(({ signals, ...step }) => step);
        state.pastMissions = [...(prev.pastMissions ?? []), archived];
        state.turn.state = prev.turn.state;
        if (prev.lastPrompt) state.lastPrompt = prev.lastPrompt;
        carryLinks(prev, state);
    }
    delete state.draft;
    if (meta.template) state.template = { id: meta.template.id, name: meta.template.name };
    const previous = new Map(state.steps.map((s) => [s.title.toLowerCase(), s]));
    const isRevision = state.steps.length > 0;
    const blockedTitle = state.blocker?.step ? state.steps[state.blocker.step - 1]?.title.toLowerCase() : null;
    state.mission = oneLine(mission, 500);
    state.steps = planned.map(({ title, subSteps, estimateMinutes, verify, verifyTimeoutSeconds }) => {
        const old = previous.get(title.toLowerCase());
        const next = old ? { ...old, title } : { title, status: "pending", updatedAt: now };
        applyEstimate(next, estimateMinutes);
        if (verify !== undefined) applyVerify(next, verify);
        if (verifyTimeoutSeconds !== undefined) applyVerifyTimeout(next, verifyTimeoutSeconds);
        if (subSteps?.length) {
            const previousSubSteps = [...(old?.subSteps ?? [])];
            next.subSteps = subSteps.map((subTitle) => {
                const index = previousSubSteps.findIndex((s) => s.title.toLowerCase() === subTitle.toLowerCase());
                const match = index < 0 ? null : previousSubSteps.splice(index, 1)[0];
                return match ? { ...match, title: subTitle } : { title: subTitle, status: "pending", updatedAt: now };
            });
        } else if (subSteps) {
            delete next.subSteps;
        }
        return next;
    });
    if (blockedTitle) {
        // A step-level blocker follows its step; it is dropped if the step was removed.
        const idx = state.steps.findIndex((s) => s.title.toLowerCase() === blockedTitle);
        state.blocker = idx >= 0 ? { ...state.blocker, step: idx + 1 } : null;
    }
    const actives = state.steps.filter((s) => s.status === "active");
    for (const s of actives.slice(1)) s.status = "pending";
    if (actives[0]) startTiming(state, actives[0], now);
    const summary = isRevision ? `Plan revised: ${state.steps.length} steps` : `Plan set: ${state.steps.length} steps`;
    touchPlan(state, summary, now);
    recordRevision(state, archive ? null : prev, {
        source: meta.source,
        action: meta.action ?? (archive ? "new-mission" : isRevision ? "revise-plan" : "set-plan"),
        summary: meta.summary ?? summary,
    }, now);
    return state;
}

export function updateStepEstimate(prev, { step, title, missionStartedAt, estimateMinutes }, now = new Date().toISOString()) {
    if (!prev?.steps?.length) throw new MissionFlowError("No mission plan exists yet; set a plan first.");
    const i = stepIndex(prev, step);
    if (missionStartedAt !== (prev.planCreatedAt ?? prev.createdAt) || title !== prev.steps[i].title) {
        throw new MissionFlowError("The mission or step changed; reopen the step before editing its estimate.");
    }
    if (estimateMinutes === undefined) throw new MissionFlowError("Provide estimateMinutes, or null to clear it.");
    const state = clone(prev);
    const target = state.steps[i];
    applyEstimate(target, estimateMinutes);
    if (target.estimateMinutes === prev.steps[i].estimateMinutes) return prev;
    target.updatedAt = now;
    const summary = `Step ${i + 1} estimate ${estimateMinutes === null ? "cleared" : `set to ${estimateMinutes} min`}: ${target.title}`;
    touchPlan(state, summary, now);
    recordRevision(state, prev, { source: "user", action: "update-estimate", summary }, now);
    return state;
}

const MAX_RUN_STAGES = 30;

// `keepSource` is true only when a run starts from a saved configuration: a
// `verifySource` (the repository file a command came from) is never taken from edits.
function normalizeRunStages(stages, { keepSource = false } = {}) {
    if (!Array.isArray(stages) || stages.length === 0 || stages.length > MAX_RUN_STAGES) {
        throw new MissionFlowError(`A configured flow must have between 1 and ${MAX_RUN_STAGES} stages.`);
    }
    const ids = new Set();
    const normalized = stages.filter((raw) => !isRemovedStageId(raw?.id)).map((raw) => {
        const id = String(raw?.id ?? "");
        const title = oneLine(raw?.title, 120);
        const instructions = String(raw?.instructions ?? "").trim();
        const completionCriterion = String(raw?.completionCriterion ?? "").trim();
        const catalog = getCatalogStage(id);
        let parallelGroup;
        try {
            parallelGroup = parallelGroupId(raw?.parallelGroup);
        } catch (err) {
            throw new MissionFlowError(err.message);
        }
        if (!/^[\w-]{1,80}$/.test(id) || ids.has(id)) throw new MissionFlowError("Stage IDs must be unique.");
        if (!title || !instructions || !completionCriterion) {
            throw new MissionFlowError("Every stage needs a title, instructions, and completion criterion.");
        }
        if (instructions.length > 4000 || completionCriterion.length > 1000) {
            throw new MissionFlowError("Stage instructions or completion criterion exceed the allowed length.");
        }
        ids.add(id);
        const verify = verifyCommand(raw?.verify);
        const verifyTimeoutSeconds = verify ? verifyTimeout(raw?.verifyTimeoutSeconds) : null;
        const verifySource = verify && keepSource && typeof raw?.verifySource === "string" && raw.verifySource
            ? raw.verifySource : null;
        const custom = {};
        if (!catalog) {
            if (raw?.summary) custom.summary = oneLine(raw.summary, 200);
            if (raw?.retryTargetId && !isRemovedStageId(raw.retryTargetId)) custom.retryTargetId = String(raw.retryTargetId);
            if (typeof raw?.userInput === "string" && raw.userInput.trim()) custom.userInput = raw.userInput.trim().slice(0, 500);
            if (Array.isArray(raw?.requires) && raw.requires.length) custom.requires = raw.requires.map(String);
            if (raw?.manualApproval === true) custom.manualApproval = true;
        }
        let when;
        try {
            when = normalizeStageCondition(raw?.when);
        } catch (err) {
            throw new MissionFlowError(`${title}: ${err.message}`);
        }
        if (when && (catalog?.manualApproval || custom.manualApproval)) {
            throw new MissionFlowError(`${title}: Manual approval gates cannot have a stage condition.`);
        }
        return {
            id,
            title,
            instructions,
            completionCriterion,
            ...(raw?.when !== undefined ? { when } : {}),
            ...(parallelGroup ? { parallelGroup } : {}),
            ...(catalog ? {
                catalogId: catalog.id,
                summary: catalog.summary,
                requires: [...catalog.requires],
                retryTargetId: catalog.retryTargetId ?? null,
                manualApproval: !!catalog.manualApproval,
                userInput: catalog.userInput ?? null,
            } : custom),
            ...(verify ? { verify } : {}),
            ...(verifyTimeoutSeconds ? { verifyTimeoutSeconds } : {}),
            ...(verifySource ? { verifySource } : {}),
        };
    });
    try {
        validateParallelGroups(normalized);
    } catch (err) {
        throw new MissionFlowError(err.message);
    }
    const positions = new Map(normalized.map((stage, index) => [stage.id, index]));
    for (const stage of normalized) {
        for (const dependency of stage.requires ?? []) {
            if (!positions.has(dependency)) {
                throw new MissionFlowError(`${stage.title} requires ${getCatalogStage(dependency)?.title ?? dependency}.`);
            }
            if (positions.get(dependency) >= positions.get(stage.id)) {
                throw new MissionFlowError("Selected stages must follow the catalog order and prerequisite order.");
            }
        }
        if (stage.retryTargetId && !positions.has(stage.retryTargetId)) {
            throw new MissionFlowError(`${stage.title} needs its retry stage selected.`);
        }
        if (stage.retryTargetId && positions.get(stage.retryTargetId) >= positions.get(stage.id)) {
            throw new MissionFlowError("Retry routes must point to an earlier stage.");
        }
    }
    return normalized;
}

function touchRun(state, text, now) {
    state.updatedAt = now;
    state.turn.planChangedThisTurn = true;
    addActivity(state, "run", text, now);
}

function stepForRunStage(state, stage) {
    return state.steps.find((step) => step.stageId === stage.id);
}

function stageDefinition(stage) {
    const { id, title, instructions, completionCriterion, catalogId,
        summary, requires, retryTargetId, manualApproval, when, parallelGroup,
        verify, verifyTimeoutSeconds, verifySource } = stage;
    return { id, title, instructions, completionCriterion, catalogId, summary,
        requires, retryTargetId, manualApproval, userInput: stageUserInput(stage),
        ...(when !== undefined ? { when } : {}), ...(parallelGroup ? { parallelGroup } : {}),
        ...(verify ? { verify } : {}),
        ...(verify && verifyTimeoutSeconds ? { verifyTimeoutSeconds } : {}),
        ...(verify && verifySource ? { verifySource } : {}) };
}

function terminalRun(run) {
    return FINISHED_RUN_STATUSES.includes(run?.status);
}

export function configuredRunHistory(state) {
    const history = state?.runHistory ?? [];
    // Before history existed, only the most recent run was saved.
    if (terminalRun(state?.run) && !history.some((run) => run.id === state.run.id)) {
        return [state.run, ...history].slice(0, MAX_FINISHED_RUNS);
    }
    return history;
}

export function configuredStageRetries(stage) {
    const attempts = Number.isSafeInteger(stage.attempt) ? stage.attempt : 0;
    const recordedAttempts = stage.attemptHistory?.filter(({ outcome }) => outcome !== "skipped").length ?? 0;
    return Math.max(0, attempts - 1, recordedAttempts - 1);
}

function archiveConfiguredRun(state) {
    state.runHistory = clone(configuredRunHistory(state));
    return state;
}

function currentBatch(run) {
    const stage = run?.stages.find((item) => item.id === run.currentStageId);
    if (!stage) return [];
    return stage.parallelGroup ? run.stages.filter((item) => item.parallelGroup === stage.parallelGroup) : [stage];
}

export function parallelBranches(run) {
    return currentBatch(run).filter((stage) => stage.parallelGroup);
}

function activateBatch(state, next, now, { preserveFailures = false } = {}) {
    state.run.currentStageId = next.id;
    for (const stage of currentBatch(state.run)) {
        if (["done", "skipped"].includes(stage.status) || (preserveFailures && stage.status === "blocked")) continue;
        stage.status = "active";
        stage.dispatchState = stage.manualApproval ? "approval" : "ready";
        const step = stepForRunStage(state, stage);
        if (step) {
            step.status = "active";
            step.startedAt = now;
            step.updatedAt = now;
        }
    }
}

/** Start a pinned copy of a saved configuration. The run is independent of the agent's mission checklist. */
export function startConfiguredRun(prev, configuration, options, now = new Date().toISOString()) {
    return startPinnedRun(prev, configuration, normalizeRunStages(configuration?.stages, { keepSource: true }), options, now);
}

function canReplayConfiguredRun(run) {
    return Array.isArray(run.pinnedStages) ? run.pinnedStages.length > 0 : run.revision === 1 && run.stages.length > 0;
}

export function summarizeConfiguredRunHistory(state) {
    return configuredRunHistory(state).map((run) => ({
        id: run.id,
        mission: run.mission,
        configurationName: run.configurationName,
        configurationRevision: run.configurationRevision,
        revision: run.revision,
        status: run.status,
        createdAt: run.createdAt,
        finishedAt: run.completedAt ?? run.stoppedAt,
        replayedFromRunId: run.replayedFromRunId,
        canReplay: canReplayConfiguredRun(run),
        resolution: run.resolution,
        revisions: run.history?.map(({ revision, changedAt, source }) => ({ revision, changedAt, source })),
        stages: [...run.stages, ...(run.removedStages ?? [])].map((stage) => {
            const attempts = (stage.attemptHistory ?? []).map((attempt) => {
                if (attempt.startedAt || !attempt.attemptId || attempt.attemptId !== stage.attemptId) return attempt;
                return { ...attempt, startedAt: stage.dispatchedAt, revision: stage.dispatchRevision };
            });
            const timed = attempts.filter((attempt) => attempt.startedAt && attempt.completedAt);
            return {
                id: stage.id,
                title: stage.title,
                status: stage.status,
                evidence: stage.evidence,
                when: stage.when,
                ...(stage.parallelGroup ? { parallelGroup: stage.parallelGroup } : {}),
                skipReason: stage.skipReason,
                attempts,
                retries: configuredStageRetries(stage),
                durationMs: timed.length ? timed.reduce((total, attempt) =>
                    total + Math.max(0, Date.parse(attempt.completedAt) - Date.parse(attempt.startedAt)), 0) : null,
                partialDuration: timed.length < Math.max(stage.attempt, attempts.filter(({ outcome }) => outcome !== "skipped").length),
            };
        }),
    }));
}

export function replayConfiguredRun(prev, sourceRunId, ids, now = new Date().toISOString()) {
    const source = configuredRunHistory(prev).find((run) => run.id === sourceRunId);
    if (!source) throw new MissionFlowError("Unknown finished run.");
    if (!canReplayConfiguredRun(source)) {
        throw new MissionFlowError("This older run did not retain its original stage definitions.");
    }
    const configuration = {
        id: source.configurationId,
        name: source.configurationName,
        revision: source.configurationRevision,
    };
    const stages = source.pinnedStages?.length ? source.pinnedStages : source.stages;
    return startPinnedRun(prev, configuration, stages, { ...ids, mission: source.mission, replayedFromRunId: source.id }, now);
}

function startPinnedRun(prev, configuration, stages, { mission, runId, attemptId, replayedFromRunId }, now) {
    if (prev?.run && ["running", "paused", "awaiting_approval"].includes(prev.run.status)) {
        throw new MissionFlowError("A configured run is already active.");
    }
    if (!stages.length) throw new MissionFlowError("A configured flow must contain at least one stage.");
    const missionName = oneLine(mission, 500) || oneLine(configuration?.name, 500);
    if (!missionName || !runId || !attemptId) throw new MissionFlowError("Run identity and mission are required.");
    const state = prev ? clone(prev) : emptyState(now);
    const priorRuns = configuredRunHistory(state);
    if (priorRuns.length) state.runHistory = priorRuns;
    const pinnedStages = clone(stages.map(stageDefinition));
    const first = pinnedStages[0];
    const runStages = clone(pinnedStages).map((stage, index) => ({
        ...stage,
        status: index === 0 ? "active" : "pending",
        attempt: 0,
        attemptId: null,
        dispatchState: index === 0 ? (stage.manualApproval ? "approval" : "ready") : null,
        evidence: null,
        attemptHistory: [],
        completedAt: null,
    }));
    state.run = {
        id: runId,
        configurationId: configuration.id,
        configurationName: configuration.name,
        configurationRevision: configuration.revision,
        pinnedStages,
        ...(replayedFromRunId ? { replayedFromRunId } : {}),
        mission: missionName,
        revision: 1,
        status: first.manualApproval ? "awaiting_approval" : "running",
        currentStageId: first.id,
        stages: runStages,
        retryHistory: [],
        pendingApproval: first.manualApproval ? { kind: "initial", targetStageId: first.id, requestedAt: now } : null,
        history: [],
        suggestion: null,
        createdAt: now,
        updatedAt: now,
    };
    if (stages[0].parallelGroup) activateBatch(state, runStages[0], now);
    touchRun(state, `Started configuration: ${configuration.name}`, now);
    return prepareConfiguredStage(state, attemptId, now);
}

/** Prepare and durably record a stage attempt before sending it to the agent. */
export function prepareConfiguredStage(prev, attemptId, now = new Date().toISOString(), conditionResult) {
    if (!prev?.run || prev.run.status !== "running") return prev;
    const ready = configuredReadyStages(prev.run);
    if (!ready.length) return prev;
    const resultFor = (stage) => conditionResult instanceof Map ? conditionResult.get(stage.id) : conditionResult;
    if (ready.some((stage) => stage.when && resultFor(stage) === undefined)) return prev;
    const state = clone(prev);
    let dispatchIndex = 0;
    for (const stage of configuredReadyStages(state.run)) {
        const result = stage.when && resultFor(stage);
        if (!result) {
            if (!attemptId) throw new MissionFlowError("A stage attempt ID is required.");
            stage.attempt += 1;
            stage.attemptId = dispatchIndex++ === 0 ? String(attemptId) : `${attemptId}:${dispatchIndex - 1}`;
            delete stage.childSessionId;
            stage.dispatchSnapshot = {
                title: stage.title,
                instructions: stage.instructions,
                completionCriterion: stage.completionCriterion,
                ...(stage.verify ? { verify: stage.verify } : {}),
                ...(stage.verify && stage.verifyTimeoutSeconds ? { verifyTimeoutSeconds: stage.verifyTimeoutSeconds } : {}),
                ...(stage.verify && stage.verifySource ? { verifySource: stage.verifySource } : {}),
            };
            delete stage.verification;
            stage.dispatchRevision = state.run.revision;
            stage.dispatchState = "sending";
            stage.dispatchedAt = now;
            continue;
        }
        const reason = oneLine(result, 500);
        stage.status = "skipped";
        stage.skipReason = reason;
        // Condition-skipped stages never run their verify command.
        delete stage.verification;
        stage.dispatchState = "completed";
        stage.completedAt = now;
        stage.attemptId = null;
        delete stage.childSessionId;
        stage.attemptHistory ??= [];
        stage.attemptHistory.push({
            outcome: "skipped", reason, revision: state.run.revision, completedAt: now,
            ...(stage.parallelGroup ? { parallelGroup: stage.parallelGroup } : {}),
        });
        const step = stepForRunStage(state, stage);
        if (step) {
            step.status = "skipped";
            step.note = reason;
            step.finishedAt = now;
            step.updatedAt = now;
        }
        touchRun(state, `Skipped ${stage.title}: ${reason}`, now);
    }
    if (!dispatchIndex) advanceConfiguredRun(state, ready[0], now);
    state.run.updatedAt = now;
    state.updatedAt = now;
    return terminalRun(state.run) ? archiveConfiguredRun(state) : state;
}

export function configuredReadyStages(run) {
    return currentBatch(run).filter((stage) => stage.status === "active" && stage.dispatchState === "ready");
}

/** Only older runs without a pinned question fall back to the catalog. */
export function stageUserInput(stage) {
    if (!stage) return null;
    if (Object.hasOwn(stage, "userInput")) return stage.userInput || null;
    return getCatalogStage(stage.catalogId ?? stage.id)?.userInput ?? null;
}

/** The message Session Factory sends to the agent for one stage attempt. */
export function configuredStagePrompt(run, stage, { prefix = "[Session Factory run]", mission = "", parentSessionId } = {}) {
    const snapshot = stage.dispatchSnapshot ?? stage;
    const retryTarget = run.stages.find((item) => item.id === stage.retryTargetId);
    const retry = run.retryHistory?.at(-1);
    const question = stageUserInput(stage);
    const lines = [
        `${prefix} ${run.configurationName}, flow revision ${run.revision}.`,
        ...(mission && mission !== run.configurationName ? [`Run mission: ${mission}`] : []),
        `Stage ID: ${stage.id}`,
        `Attempt ID: ${stage.attemptId}`,
        `Stage: ${snapshot.title}`,
        `Instructions:\n${snapshot.instructions}`,
        `Completion criterion: ${snapshot.completionCriterion}`,
    ];
    if (snapshot.verify) {
        lines.push(parentSessionId
            ? `Verify command: \`${snapshot.verify}\` (timeout ${snapshot.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS}s). When you report "completed", Session Factory runs it in this branch session's working directory and records a non-zero exit as a branch failure. Run it yourself first.`
            : `Verify command: \`${snapshot.verify}\` (timeout ${snapshot.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS}s). When you report completion, Session Factory runs it in the session's working directory and rejects completion on a non-zero exit. Run it yourself first.`);
        if (snapshot.verifySource) {
            lines.push(`This command comes from a repository file (${snapshot.verifySource}); Session Factory runs it only after the user approves it in Session Flow, and otherwise records it as not run.`);
        }
    }
    if (retry?.targetStageId === stage.id || (stage.parallelGroup && retry?.targetStageId
        && run.stages.find((item) => item.id === retry.targetStageId)?.parallelGroup === stage.parallelGroup)) {
        const source = run.stages.find((item) => item.id === retry.fromStageId);
        lines.push(`Failure evidence from ${source?.title ?? retry.fromStageId}: ${retry.evidence}`);
    }
    if (parentSessionId) {
        lines.push(
            "Carry out only this branch. Work independently of sibling sessions; do not start another stage.",
            `When the criterion is verified or fails, call send_session_message with session_id ${parentSessionId}.`,
            `The message must be on one line, starting with "${PARALLEL_REPORT_PREFIX} " followed by JSON:`,
            JSON.stringify({ stageId: stage.id, attemptId: stage.attemptId, outcome: "completed", evidence: "<concrete verification evidence, at most 500 characters>" }),
            `Use outcome "failed" with concrete evidence if the criterion was not met. Do not use the local configured-stage tools for this branch.`,
        );
        return parallelBranchPrompt(stage.attemptId, lines.join("\n"));
    }
    if (!run.stages.some((item) => item.attemptHistory?.some(({ outcome }) => outcome === "completed") ||
        (item.status === "done" && item.dispatchState !== "approved"))) {
        const flow = run.stages.map((item, index) => {
            const target = run.stages.find((other) => other.id === item.retryTargetId);
            const notes = [
                item.status === "skipped" ? "skipped" : item.when ? "conditional" : "",
                item.manualApproval ? "waits for user approval" : "",
                item.parallelGroup ? `parallel group: ${item.parallelGroup}` : "",
                target ? `on failure returns to ${target.title}` : "",
            ].filter(Boolean).join("; ");
            return `  ${index + 1}. ${item.title}${notes ? ` (${notes})` : ""}`;
        });
        lines.push(
            "This run is starting. Before working, show the user the whole flow in chat as a short numbered list:",
            ...flow,
        );
    }
    if (question) {
        lines.push(
            `This stage needs the following input: "${question}"`,
            "Reuse answers already established in the conversation if they still apply. Before carrying out the stage, use the ask_user tool to ask only for the details still missing.",
            "Use their answer to carry out this stage. Do not invent the answer, and do not fail the stage only because the input was missing.",
        );
    }
    lines.push(
        "If you need any other information only the user can provide, ask with the ask_user tool rather than guessing. Do not end your turn to wait for an answer.",
        "Carry out only this stage. If its completion criterion is met, call mission_flow_complete_configured_stage with the exact stageId and attemptId above and concrete evidence.",
        retryTarget
            ? `If this stage fails its criterion, call mission_flow_fail_configured_stage with the exact stageId and attemptId above and concrete evidence. Session Factory will route the retry to ${retryTarget.title}.`
            : "If this stage fails its criterion, call mission_flow_fail_configured_stage with the exact stageId and attemptId above and concrete evidence. The run will pause for review.",
        "Do not start another stage yourself; Session Factory owns the transitions.",
        "If the flow should change, call mission_flow_suggest_configured_run_edit with the full ordered stages and stable IDs. The suggestion will not take effect unless the user approves it.",
    );
    return lines.join("\n");
}

export function confirmConfiguredDispatch(prev, attemptId, now = new Date().toISOString()) {
    if (!prev?.run || prev.run.status !== "running") return prev;
    const state = clone(prev);
    const stage = state.run.stages.find((item) => item.id === state.run.currentStageId);
    if (!stage || stage.parallelGroup || stage.attemptId !== attemptId || stage.dispatchState !== "sending") return prev;
    stage.dispatchState = "sent";
    state.run.updatedAt = now;
    state.updatedAt = now;
    return state;
}

export function bindParallelBranch(prev, attemptId, childSessionId, now = new Date().toISOString()) {
    if (prev?.run?.status !== "running" || !childSessionId) return prev;
    const branches = parallelBranches(prev.run);
    const stage = branches.find((item) => item.attemptId === attemptId && item.dispatchState === "sending");
    if (!stage || branches.some((item) => item.childSessionId === childSessionId)) return prev;
    const state = clone(prev);
    Object.assign(state.run.stages.find((item) => item.id === stage.id), { dispatchState: "sent", childSessionId });
    touchRun(state, `Started parallel branch: ${stage.title}`, now);
    return state;
}

export function reportParallelBranch(prev, { stageId, attemptId, evidence, outcome, verification }, childSessionId, now = new Date().toISOString()) {
    if (prev?.run?.status !== "running" || !childSessionId) return prev;
    const stage = parallelBranches(prev.run).find((item) => item.id === stageId && item.attemptId === attemptId);
    const proof = oneLine(evidence, 500);
    if (!stage || stage.childSessionId !== childSessionId || stage.dispatchState !== "sent" || !proof) return prev;
    if (outcome === "completed") {
        const command = (stage.dispatchSnapshot ?? stage).verify;
        // A branch cannot be told its report was rejected, so a failing verify fails the branch.
        if (command && verification?.command === command && verification.ok !== true && !verification.skipped) {
            const failed = failConfiguredStage(prev, {
                stageId, attemptId, evidence: oneLine(`Verify failed: ${describeVerification(verification)}. Branch evidence: ${proof}`, 500),
            }, now, childSessionId);
            const target = failed.run?.stages.find((item) => item.id === stageId);
            if (target) target.verification = compactVerification(verification);
            return failed;
        }
        return completeConfiguredStage(prev, { stageId, attemptId, evidence: proof, verification }, now, childSessionId);
    }
    if (outcome === "failed") return failConfiguredStage(prev, { stageId, attemptId, evidence: proof }, now, childSessionId);
    return prev;
}

export function pauseConfiguredRun(prev, reason, now = new Date().toISOString()) {
    if (!prev?.run || !["running", "paused"].includes(prev.run.status)) return prev;
    const note = oneLine(reason, 300);
    if (!note) throw new MissionFlowError("A pause reason is required.");
    const state = clone(prev);
    for (const stage of currentBatch(state.run)) finishDispatchedAttempt(stage, "interrupted", note, now);
    state.run.status = "paused";
    state.run.pauseRequested = false;
    state.run.restartRequested = false;
    state.run.pauseReason = note;
    state.run.updatedAt = now;
    touchRun(state, `Run paused: ${note}`, now);
    return state;
}

export function requestConfiguredRunPause(prev, now = new Date().toISOString()) {
    if (!prev?.run || prev.run.status !== "running") throw new MissionFlowError("There is no running configured flow.");
    const stage = prev.run.stages.find((item) => item.id === prev.run.currentStageId);
    if (stage?.parallelGroup) {
        return pauseConfiguredRun(prev, "Parallel group paused by the user. Inspect unfinished child sessions before resuming.", now);
    }
    if (!stage || currentBatch(prev.run).every((item) => !["sending", "sent"].includes(item.dispatchState))) {
        return pauseConfiguredRun(prev, "Paused by the user.", now);
    }
    const state = clone(prev);
    state.run.pauseRequested = true;
    state.run.updatedAt = now;
    touchRun(state, "Pause requested after the current stage attempt", now);
    return state;
}

export function requestConfiguredRunRestart(prev, now = new Date().toISOString()) {
    const stage = prev?.run?.stages?.find((item) => item.id === prev.run.currentStageId);
    if (prev?.run?.status !== "running" || !stage || stage.parallelGroup || !["sending", "sent"].includes(stage.dispatchState)) {
        throw new MissionFlowError("Only a dispatched active stage can be restarted.");
    }
    const state = clone(prev);
    state.run.restartRequested = true;
    state.run.updatedAt = now;
    touchRun(state, `Restart requested for stage: ${stage.title}`, now);
    return state;
}

/** Fail closed after a restart if a stage may have been sent already. */
export function recoverConfiguredRun(prev, now = new Date().toISOString()) {
    if (!prev?.run || prev.run.status !== "running") return prev;
    if (!currentBatch(prev.run).some((stage) => ["sending", "sent"].includes(stage.dispatchState))) return prev;
    return pauseConfiguredRun(prev, "Session restarted while a stage attempt was in flight. Inspect the work before resuming.", now);
}

export function shouldProcessSessionIdle(run, {
    mode,
    autopilotStopped = false,
    dispatchPending = false,
    activeRunMessageId = null,
    lastRootAssistantMessageId = null,
} = {}) {
    if (mode === "autopilot" && !autopilotStopped) return false;
    if (run?.status !== "running") return true;
    if (dispatchPending) return false;
    return !activeRunMessageId || activeRunMessageId === lastRootAssistantMessageId;
}

export function settleConfiguredRunTurn(prev, outcome, now = new Date().toISOString()) {
    if (!prev?.run || prev.run.status !== "running") return prev;
    const stage = prev.run.stages.find((item) => item.id === prev.run.currentStageId);
    if (!stage) return prev;
    if (outcome !== "completed") {
        const detail = ["sending", "sent"].includes(stage.dispatchState)
            ? `Stage attempt ${outcome}; inspect before resuming.`
            : `Session ${outcome} before the next stage was dispatched.`;
        return pauseConfiguredRun(prev, detail, now);
    }
    if (prev.run.pauseRequested) {
        return pauseConfiguredRun(prev, "Paused by the user after the current stage attempt.", now);
    }
    if (stage.parallelGroup) {
        return parallelBranches(prev.run).some((branch) => branch.dispatchState === "sending")
            ? pauseConfiguredRun(prev, "The launcher did not confirm every parallel branch. Inspect child sessions before resuming.", now)
            : prev;
    }
    if (prev.run.restartRequested && ["sending", "sent"].includes(stage.dispatchState)) {
        const state = clone(prev);
        const activeStage = state.run.stages.find((item) => item.id === state.run.currentStageId);
        finishDispatchedAttempt(activeStage, "restarted", null, now);
        state.run.restartRequested = false;
        activeStage.dispatchState = "ready";
        activeStage.attemptId = null;
        activeStage.updatedAt = now;
        touchRun(state, `Restarting stage: ${activeStage.title}`, now);
        return state;
    }
    if (["sending", "sent"].includes(stage.dispatchState)) {
        return pauseConfiguredRun(prev, "The agent turn ended without a verified stage-completion report.", now);
    }
    return prev;
}

function finishDispatchedAttempt(stage, outcome, evidence, now, extra = {}) {
    if (!stage || !["sending", "sent"].includes(stage.dispatchState)) return;
    stage.attemptHistory ??= [];
    if (stage.attemptHistory.some((attempt) => attempt.attemptId === stage.attemptId)) return;
    stage.attemptHistory.push({
        attempt: stage.attempt,
        attemptId: stage.attemptId,
        revision: stage.dispatchRevision,
        startedAt: stage.dispatchedAt,
        completedAt: now,
        outcome,
        evidence,
        ...(stage.parallelGroup ? { parallelGroup: stage.parallelGroup, childSessionId: stage.childSessionId } : {}),
        ...extra,
    });
}

function finishRunAttempt(run, outcome, evidence, now) {
    for (const branch of currentBatch(run)) finishDispatchedAttempt(branch, outcome, evidence, now);
    const stage = run.stages.find((item) => item.id === run.currentStageId);
    if (stage?.dispatchState === "approval") {
        stage.attemptHistory ??= [];
        stage.attemptHistory.push({
            attempt: stage.attempt, outcome, evidence, revision: run.revision,
            startedAt: run.pendingApproval?.requestedAt, completedAt: now,
        });
    }
}

function reportStage(run, stageId, attemptId, childSessionId) {
    return currentBatch(run).find((stage) => stage.id === stageId && stage.attemptId === attemptId
        && ["sending", "sent"].includes(stage.dispatchState)
        && (stage.parallelGroup ? !!childSessionId && stage.childSessionId === childSessionId : !childSessionId));
}


function activeStageAttempt(state, { stageId, attemptId }, childSessionId) {
    if (state?.run?.status !== "running" || state.run.restartRequested) return null;
    return reportStage(state.run, stageId, attemptId, childSessionId) ?? null;
}

/**
 * Verify command, timeout and repository source pinned to the matching active
 * stage attempt, or null. Each parallel branch matches its own child session.
 */
export function configuredStageVerifySpec(state, ids, childSessionId) {
    const stage = activeStageAttempt(state, ids, childSessionId);
    if (!stage) return null;
    const snapshot = stage.dispatchSnapshot ?? stage;
    return verifySpec(snapshot, snapshot.verifySource);
}

/** Keep a failed verify result on the active stage attempt; the stage stays active. */
export function recordConfiguredStageVerification(prev, ids, verification, now = new Date().toISOString(), childSessionId) {
    const stage = activeStageAttempt(prev, ids, childSessionId);
    if (!stage || (stage.dispatchSnapshot ?? stage).verify !== verification?.command) return prev;
    const state = clone(prev);
    const target = state.run.stages.find((item) => item.id === stage.id);
    target.verification = compactVerification(verification);
    state.run.updatedAt = now;
    touchRun(state, `Stage verification failed: ${stage.title}: ${describeVerification(verification)}`, now);
    return state;
}

export function completeConfiguredStage(prev, { stageId, attemptId, evidence, verification }, now = new Date().toISOString(), childSessionId) {
    if (!prev?.run || prev.run.status !== "running") throw new MissionFlowError("There is no running configured flow.");
    if (prev.run.restartRequested) throw new MissionFlowError("This attempt is being restarted and cannot be completed.");
    const state = clone(prev);
    const stage = reportStage(state.run, stageId, attemptId, childSessionId);
    const proof = oneLine(evidence, 500);
    if (!stage) {
        throw new MissionFlowError("This completion report does not match the active stage attempt.");
    }
    if (!proof) throw new MissionFlowError("Stage completion requires concrete evidence.");
    const command = (stage.dispatchSnapshot ?? stage).verify;
    const verified = command ? checkVerification(command, verification, "This stage") : null;
    finishDispatchedAttempt(stage, "completed", proof, now, verified ? { verification: verified } : {});
    stage.status = "done";
    stage.evidence = proof;
    if (verified) stage.verification = verified;
    stage.completedAt = now;
    stage.dispatchState = "completed";
    const flowStep = stepForRunStage(state, stage);
    if (flowStep) {
        flowStep.status = "done";
        flowStep.evidence = proof;
        flowStep.finishedAt = now;
        flowStep.updatedAt = now;
    }
    advanceConfiguredRun(state, stage, now);
    touchRun(state, `Stage completed: ${stage.title}`, now);
    return terminalRun(state.run) ? archiveConfiguredRun(state) : state;
}

function advanceConfiguredRun(state, stage, now) {
    if (stage.parallelGroup) {
        const batch = parallelBranches(state.run);
        if (batch.some((item) => item.status === "active")) return state;
        const failure = batch.find((item) => item.status === "blocked");
        if (failure) {
            return routeStageFailure(state, failure, failure.lastFailure.evidence, now);
        }
    }
    const next = state.run.stages.find((item) => item.status === "pending");
    if (next) {
        activateBatch(state, next, now);
        if (next.manualApproval) {
            state.run.status = "awaiting_approval";
            const productionRetry = state.run.productionRetry;
            state.run.pendingApproval = {
                ...(productionRetry ?? { kind: "initial", sourceStageId: stage.id }),
                targetStageId: next.id,
                requestedAt: now,
            };
            delete state.run.productionRetry;
        }
    } else {
        state.run.status = "completed";
        state.run.currentStageId = null;
        state.run.completedAt = now;
        state.run.pendingApproval = null;
        delete state.run.productionRetry;
    }
    state.run.updatedAt = now;
}

export function failConfiguredStage(prev, { stageId, attemptId, evidence }, now = new Date().toISOString(), childSessionId) {
    if (!prev?.run || prev.run.status !== "running") throw new MissionFlowError("There is no running configured flow.");
    const state = clone(prev);
    const stage = reportStage(state.run, stageId, attemptId, childSessionId);
    const proof = oneLine(evidence, 500);
    if (!stage) {
        throw new MissionFlowError("This failure report does not match the active stage attempt.");
    }
    if (!proof) throw new MissionFlowError("Stage failure requires concrete evidence.");
    finishDispatchedAttempt(stage, "failed", proof, now);
    stage.lastFailure = { evidence: proof, attemptId, failedAt: now };
    stage.dispatchState = "failed";
    stage.evidence = null;
    if (stage.parallelGroup) {
        stage.status = "blocked";
        const flowStep = stepForRunStage(state, stage);
        if (flowStep) {
            flowStep.status = "blocked";
            flowStep.updatedAt = now;
        }
        state.run.updatedAt = now;
        touchRun(state, `Parallel branch failed: ${stage.title}`, now);
        advanceConfiguredRun(state, stage, now);
        return state;
    }
    return routeStageFailure(state, stage, proof, now);
}

function routeStageFailure(state, stage, proof, now) {
    const retryTarget = state.run.stages.find((item) => item.id === stage.retryTargetId);
    state.run.retryHistory ??= [];
    state.run.retryHistory.push({
        fromStageId: stage.id,
        targetStageId: retryTarget?.id ?? null,
        attemptId: stage.attemptId,
        evidence: proof,
        failedAt: stage.lastFailure.failedAt,
        ...(stage.parallelGroup ? { routedAt: now } : {}),
    });
    if (!retryTarget) {
        stage.status = "blocked";
        const flowStep = stepForRunStage(state, stage);
        if (flowStep) {
            flowStep.status = "blocked";
            flowStep.updatedAt = now;
        }
        state.run.status = "paused";
        state.run.pauseReason = `Stage failed: ${stage.title}. Inspect the failure and resume or edit the flow.`;
        state.run.updatedAt = now;
        touchRun(state, `Stage failed: ${stage.title}`, now);
        return state;
    }

    const retryIndex = state.run.stages.findIndex((item) =>
        retryTarget.parallelGroup ? item.parallelGroup === retryTarget.parallelGroup : item.id === retryTarget.id);
    for (const [index, item] of state.run.stages.entries()) {
        if (index < retryIndex) continue;
        item.status = index === retryIndex ? "active" : "pending";
        item.dispatchState = index === retryIndex
            ? (item.manualApproval ? "approval" : "ready")
            : null;
        item.attemptId = null;
        delete item.childSessionId;
        item.evidence = null;
        item.completedAt = null;
        delete item.skipReason;
        const flowStep = stepForRunStage(state, item);
        if (flowStep) {
            if (flowStep.status === "skipped") delete flowStep.note;
            flowStep.status = index === retryIndex ? "active" : "pending";
            flowStep.evidence = null;
            flowStep.startedAt = index === retryIndex ? now : null;
            flowStep.finishedAt = null;
            flowStep.updatedAt = now;
        }
    }
    state.run.currentStageId = retryTarget.id;
    if (retryTarget.parallelGroup) activateBatch(state, retryTarget, now);
    state.run.pauseReason = null;
    if (retryTarget.manualApproval) {
        state.run.status = "awaiting_approval";
        state.run.pendingApproval = {
            kind: retryTarget.catalogId === "production-approval" ? "production-retry" : "retry",
            sourceStageId: stage.id,
            targetStageId: retryTarget.id,
            evidence: proof,
            requestedAt: now,
        };
    } else {
        state.run.status = "running";
        state.run.pendingApproval = null;
        if (stage.catalogId === "prod-env-deployment" || stage.catalogId === "prod-env-validation") {
            state.run.productionRetry = { kind: "production-retry", sourceStageId: stage.id, evidence: proof };
        }
    }
    state.run.updatedAt = now;
    touchRun(state, `Retry from ${stage.title} to ${retryTarget.title}`, now);
    return state;
}

export function approveConfiguredStage(prev, attemptId, now = new Date().toISOString()) {
    if (!prev?.run || prev.run.status !== "awaiting_approval") {
        throw new MissionFlowError("There is no configured stage waiting for approval.");
    }
    const state = clone(prev);
    const stage = state.run.stages.find((item) => item.id === state.run.currentStageId);
    if (!stage?.manualApproval || stage.dispatchState !== "approval") {
        throw new MissionFlowError("The active stage is not an approval gate.");
    }
    stage.evidence = "Approved by the user in Session Flow.";
    finishRunAttempt(state.run, "approved", stage.evidence, now);
    stage.status = "done";
    stage.dispatchState = "approved";
    stage.completedAt = now;
    const flowStep = stepForRunStage(state, stage);
    if (flowStep) {
        flowStep.status = "done";
        flowStep.evidence = stage.evidence;
        flowStep.finishedAt = now;
        flowStep.updatedAt = now;
    }
    state.run.pendingApproval = null;
    state.run.status = "running";
    advanceConfiguredRun(state, stage, now);
    touchRun(state, `Approved ${state.run.status === "completed" ? "final " : ""}stage: ${stage.title}`, now);
    return terminalRun(state.run) ? archiveConfiguredRun(state) : prepareConfiguredStage(state, attemptId, now);
}

export function recordConfiguredRollback(prev, evidence, now = new Date().toISOString()) {
    const run = prev?.run;
    const retryApproval = run?.status === "awaiting_approval" && run.pendingApproval?.kind === "production-retry";
    const repairing = ["running", "paused"].includes(run?.status) && run.productionRetry;
    if (!retryApproval && !repairing) {
        throw new MissionFlowError("Rollback can only be recorded after a failed production deployment or validation.");
    }
    const proof = oneLine(evidence, 500);
    if (!proof) throw new MissionFlowError("Rollback evidence is required.");
    const state = clone(prev);
    finishRunAttempt(state.run, "rolled_back", proof, now);
    const approval = retryApproval && state.run.stages.find((item) => item.id === state.run.currentStageId);
    if (approval) {
        approval.status = "skipped";
        approval.dispatchState = "completed";
        approval.evidence = "Production retry declined after rollback.";
        approval.completedAt = now;
        const flowStep = stepForRunStage(state, approval);
        if (flowStep) {
            flowStep.status = "skipped";
            flowStep.evidence = proof;
            flowStep.finishedAt = now;
            flowStep.updatedAt = now;
        }
    }
    state.run.status = "stopped";
    state.run.currentStageId = null;
    state.run.pendingApproval = null;
    delete state.run.productionRetry;
    state.run.resolution = { outcome: "rolled_back", evidence: proof, completedAt: now };
    state.run.completedAt = now;
    state.run.updatedAt = now;
    touchRun(state, "Production rollback recorded; configured run stopped", now);
    return archiveConfiguredRun(state);
}

/** Apply user-approved edits while retaining IDs, status, and evidence. */
export function editConfiguredRun(prev, rawStages, now = new Date().toISOString(), source = "user") {
    if (!prev?.run || !["running", "paused"].includes(prev.run.status)) {
        throw new MissionFlowError("There is no editable configured run.");
    }
    const proposed = normalizeRunStages(rawStages);
    const run = prev.run;
    const done = run.stages.filter((stage) => ["done", "skipped"].includes(stage.status));
    const parallel = run.stages.some((stage) => stage.parallelGroup) || proposed.some((stage) => stage.parallelGroup);
    if (parallel && run.stages.some((stage, index) => {
        if (stage.status === "pending") return false;
        const candidate = proposed[index];
        return !candidate || candidate.id !== stage.id || candidate.parallelGroup !== stage.parallelGroup
            || (stage.parallelGroup && candidate.retryTargetId !== stage.retryTargetId);
    })) {
        throw new MissionFlowError("Started stages in a parallel flow cannot be moved, removed, regrouped, or given a different branch retry route.");
    }
    if (done.some((stage, index) => {
        if (parallel) index = run.stages.indexOf(stage);
        const candidate = proposed[index];
        return !candidate || candidate.id !== stage.id || candidate.title !== stage.title
            || candidate.instructions !== stage.instructions || candidate.completionCriterion !== stage.completionCriterion
            || (candidate.when !== undefined && JSON.stringify(candidate.when) !== JSON.stringify(stage.when ?? null))
            || (candidate.verify ?? "") !== (stage.verify ?? "")
            || (candidate.verifyTimeoutSeconds ?? null) !== (stage.verifyTimeoutSeconds ?? null);
    })) {
        throw new MissionFlowError("Completed stages (including skipped stages) cannot be changed, removed, or reordered.");
    }
    const active = run.stages.find((stage) => stage.id === run.currentStageId);
    const activeIndex = done.length;
    if (!parallel && active && proposed[activeIndex]?.id !== active.id) {
        throw new MissionFlowError("The active stage must remain immediately after completed stages.");
    }
    if (active && !proposed.some((stage) => stage.id === active.id)) {
        throw new MissionFlowError("The active stage cannot be removed.");
    }
    const removed = run.removedStages ?? [];
    const oldById = new Map(run.stages.map((stage) => [stage.id, stage]));
    const removedById = new Map(removed.map((stage) => [stage.id, stage]));
    const nextStages = proposed.map((stage) => {
        const old = oldById.get(stage.id);
        const updated = { ...old, ...stage, ...(parallel ? {
            parallelGroup: stage.parallelGroup,
            retryTargetId: stage.retryTargetId,
            requires: stage.requires,
            manualApproval: stage.manualApproval,
            userInput: stage.userInput,
        } : {}) };
        if (updated.when && updated.manualApproval) {
            throw new MissionFlowError(`${updated.title}: Manual approval gates cannot have a stage condition.`);
        }
        if (old) {
            if (!stage.verify) delete updated.verify;
            if (!stage.verifyTimeoutSeconds) delete updated.verifyTimeoutSeconds;
            // An edited command is user/agent supplied, so it no longer needs repository approval.
            if ((old.verify ?? "") !== (stage.verify ?? "")) {
                delete updated.verification;
                delete updated.verifySource;
            }
            return updated;
        }
        return {
            ...stage,
            status: "pending",
            attempt: removedById.get(stage.id)?.attempt ?? 0,
            attemptHistory: removedById.get(stage.id)?.attemptHistory ?? [],
            attemptId: null,
            dispatchState: null,
            evidence: null,
            completedAt: null,
        };
    });
    const startedGroups = new Set(run.stages.filter((stage) => stage.parallelGroup && stage.status !== "pending").map((stage) => stage.parallelGroup));
    if (nextStages.some((stage) => stage.status === "pending" && startedGroups.has(stage.parallelGroup))) {
        throw new MissionFlowError("Branches cannot be added to a started parallel group.");
    }
    if (active && !nextStages.some((stage) => stage.id === active.id)) {
        throw new MissionFlowError("The active stage cannot be removed.");
    }
    const state = clone(prev);
    if (state.run.pinnedStages === undefined && run.revision === 1) {
        state.run.pinnedStages = clone(run.stages.map(stageDefinition));
    }
    const nextIds = new Set(nextStages.map((stage) => stage.id));
    state.run.removedStages = clone([...removed, ...run.stages]
        .filter((stage) => !nextIds.has(stage.id))
        .map((stage) => ({ ...stage, status: "removed" })));
    state.run.history.push({
        revision: run.revision,
        stages: clone(run.stages.map(stageDefinition)),
        changedAt: now,
        source,
    });
    if (state.run.history.length > MAX_RUN_HISTORY) {
        state.run.history.splice(0, state.run.history.length - MAX_RUN_HISTORY);
    }
    state.run.stages = nextStages;
    state.run.revision += 1;
    state.run.suggestion = null;
    touchRun(state, `Run flow updated to revision ${state.run.revision} by ${source}`, now);
    state.run.updatedAt = now;
    return state;
}

export function suggestConfiguredRunEdit(prev, rawStages, now = new Date().toISOString()) {
    if (!prev?.run || prev.run.status !== "running") throw new MissionFlowError("There is no running configured flow.");
    const stages = normalizeRunStages(rawStages);
    const state = clone(prev);
    state.run.suggestion = { stages, proposedAt: now };
    state.run.updatedAt = now;
    touchRun(state, "Agent proposed a flow edit for review", now);
    return state;
}

export function resolveConfiguredRunSuggestion(prev, accept, now = new Date().toISOString()) {
    if (!prev?.run?.suggestion) throw new MissionFlowError("There is no proposed flow edit.");
    if (accept) return editConfiguredRun(prev, prev.run.suggestion.stages, now, "user-approved-agent-suggestion");
    const state = clone(prev);
    state.run.suggestion = null;
    touchRun(state, "Rejected the proposed flow edit", now);
    return state;
}

export function resumeConfiguredRun(prev, attemptId, now = new Date().toISOString()) {
    if (!prev?.run || prev.run.status !== "paused") throw new MissionFlowError("There is no paused configured flow.");
    if (prev.run.stages.some((stage) => stage.parallelGroup !== undefined)) normalizeRunStages(prev.run.stages);
    const state = clone(prev);
    const stage = state.run.stages.find((item) => item.id === state.run.currentStageId);
    if (!stage) throw new MissionFlowError("The paused run has no active stage.");
    state.run.status = "running";
    state.run.pauseReason = null;
    state.run.pauseRequested = false;
    if (stage.parallelGroup) {
        activateBatch(state, stage, now, {
            preserveFailures: parallelBranches(state.run).some((branch) => branch.status === "active"),
        });
    } else {
        stage.status = "active";
        stage.dispatchState = "ready";
    }
    const flowStep = stepForRunStage(state, stage);
    if (flowStep && !stage.parallelGroup) {
        flowStep.status = "active";
        flowStep.updatedAt = now;
    }
    state.run.updatedAt = now;
    touchRun(state, `Resuming at stage: ${stage.title}`, now);
    return prepareConfiguredStage(state, attemptId, now);
}

export function stopConfiguredRun(prev, now = new Date().toISOString()) {
    if (!prev?.run || !["running", "paused", "awaiting_approval"].includes(prev.run.status)) {
        throw new MissionFlowError("There is no active configured flow to stop.");
    }
    const state = clone(prev);
    finishRunAttempt(state.run, "stopped", null, now);
    state.run.status = "stopped";
    state.run.pendingApproval = null;
    delete state.run.productionRetry;
    state.run.currentStageId = null;
    state.run.stoppedAt = now;
    state.run.updatedAt = now;
    touchRun(state, "Configured flow stopped", now);
    return archiveConfiguredRun(state);
}

/**
 * Change one step's status. Completion requires concrete evidence: callers
 * must never mark a step done purely because a reply claims it is done.
 * `verify` sets ("" clears) the step's verify command. A step with a verify
 * command can only be marked done with a passing `verification` for that
 * exact command, produced by the extension's runner.
 */
export function updateStep(prev, { step, subStep, status, evidence, note, verify, verifyTimeoutSeconds, verification }, now = new Date().toISOString(), meta = {}) {
    if (!prev || prev.steps.length === 0) throw new MissionFlowError("No mission plan exists yet; set a plan first.");
    if (!STEP_STATUSES.includes(status)) {
        throw new MissionFlowError(`status must be one of ${STEP_STATUSES.join(", ")}.`);
    }
    const state = clone(prev);
    const i = stepIndex(state, step);
    const parent = state.steps[i];
    const isSubStep = subStep !== undefined;
    const target = !isSubStep ? parent
        : Number.isInteger(subStep) && subStep > 0 ? parent.subSteps?.[subStep - 1] : undefined;
    if (!target) {
        throw new MissionFlowError(`Sub-step ${step}.${subStep} does not exist; step ${step} has ${parent.subSteps?.length ?? 0} sub-steps.`);
    }
    if (isSubStep && (verify !== undefined || verifyTimeoutSeconds !== undefined)) {
        throw new MissionFlowError("verify and verifyTimeoutSeconds belong to a step, not a sub-step; omit subStep to change them.");
    }
    let cleanEvidence = oneLine(evidence, 300);
    const cleanNote = oneLine(note, 300);

    if (verify !== undefined) applyVerify(target, verifyCommand(verify));
    if (verifyTimeoutSeconds !== undefined) applyVerifyTimeout(target, verifyTimeout(verifyTimeoutSeconds));
    if (status === "done" && !isSubStep && target.verify) {
        target.verification = checkVerification(target.verify, verification, `Step ${i + 1}`);
        // Only a command that actually passed can stand in for agent evidence.
        if (!cleanEvidence && target.verification.ok) cleanEvidence = oneLine(`${describeVerification(target.verification)}.`, 300);
    }
    if (status === "done" && !cleanEvidence) {
        throw new MissionFlowError(
            "Marking a step done requires `evidence` (what was verified, e.g. test output or a file check).",
        );
    }
    if (status === "blocked" && !cleanNote) {
        throw new MissionFlowError("Marking a step blocked requires a `note` explaining the blocker.");
    }

    if (status === "active" && !isSubStep) {
        for (const s of state.steps) {
            if (s !== target && s.status === "active") {
                s.status = "pending";
                s.updatedAt = now;
                delete s.signals;
            }
        }
    }

    if (target.status === "active" && target.idleTurns >= STALL_TURNS) target.wasStalled = true;
    if (target.status === "blocked" || status === "blocked") target.wasBlocked = true;
    if (target.wasBlocked) state.hadBlocker = true;
    target.status = status;
    target.updatedAt = now;
    if (isSubStep) {
        if (status === "active") target.startedAt ??= now;
        parent.idleTurns = 0;
    } else {
        target.idleTurns = 0;
        if (status !== "active" && status !== "done") delete target.signals;
        if (status === "active") startTiming(state, target, now);
    }
    if (status === "done" || status === "skipped") target.finishedAt = now;
    else delete target.finishedAt;
    if (cleanEvidence) target.evidence = cleanEvidence;
    if (cleanNote) target.note = cleanNote;
    if (status !== "done") delete target.evidence;

    if (!isSubStep) {
        if (status === "blocked") {
            state.blocker = { step: i + 1, reason: cleanNote, since: now };
        } else if (state.blocker?.step === i + 1) {
            state.blocker = null;
        }
    }

    const verifyNote = status === "done" && !isSubStep && target.verification
        ? (target.verification.ok ? " (verified)" : " (verify not run)") : "";
    const changeText = `${isSubStep ? `Sub-step ${i + 1}.${subStep}` : `Step ${i + 1}`} → ${status}${verifyNote}: ${target.title}${status === "blocked" ? ` — ${cleanNote}` : ""}`;
    touchPlan(state, changeText, now);
    recordRevision(state, prev, { source: meta.source, action: "update-step", summary: changeText }, now);
    return state;
}

/**
 * Verify command and timeout that would apply to `step` after this update, or
 * null. Sub-step updates never run the parent step's command.
 */
export function stepVerifySpec(state, { step, subStep, verify, verifyTimeoutSeconds }) {
    if (!state?.steps?.length || subStep !== undefined) return null;
    const i = stepIndex(state, step);
    const current = state.steps[i];
    return verifySpec({
        verify: verify !== undefined ? verifyCommand(verify) : current.verify,
        verifyTimeoutSeconds: verifyTimeoutSeconds !== undefined ? verifyTimeout(verifyTimeoutSeconds) : current.verifyTimeoutSeconds,
    });
}

/** Keep a failed verify result on a step without changing its status. */
export function recordStepVerification(prev, { step, subStep, verify, verifyTimeoutSeconds }, verification, now = new Date().toISOString()) {
    if (!prev?.steps?.length || subStep !== undefined) return prev;
    const state = clone(prev);
    const i = stepIndex(state, step);
    const target = state.steps[i];
    if (verify !== undefined) applyVerify(target, verifyCommand(verify));
    if (verifyTimeoutSeconds !== undefined) applyVerifyTimeout(target, verifyTimeout(verifyTimeoutSeconds));
    if (target.verify !== verification?.command) return prev;
    target.verification = compactVerification(verification);
    target.updatedAt = now;
    state.updatedAt = now;
    addActivity(state, "verify", `Step ${i + 1} verification failed: ${describeVerification(verification)}`, now);
    return state;
}

function startTiming(state, step, now) {
    step.startedAt ??= now;
    if (!step.prompt && state.lastPrompt) step.prompt = state.lastPrompt;
}

/** Attach the latest root-agent reply excerpt to the active step. */
export function recordReply(prev, text, now = new Date().toISOString()) {
    const i = prev?.steps?.findIndex((s) => s.status === "active") ?? -1;
    const excerpt = oneLine(text, MAX_REPLY_CHARS);
    if (i < 0 || !excerpt) return prev;
    const state = clone(prev);
    state.steps[i].reply = { at: now, text: excerpt };
    return state;
}

/**
 * Attach files, commands, commits and links produced while a step is active.
 * Returns `prev` unchanged when there is no active step or nothing new.
 */
export function recordToolActivity(prev, activity, now = new Date().toISOString()) {
    const i = prev?.steps?.findIndex((s) => s.status === "active") ?? -1;
    if (i < 0) return prev;
    const state = clone(prev);
    const artifacts = (state.steps[i].artifacts ??= {});
    let changed = false;
    for (const [kind, limit] of Object.entries(ARTIFACT_LIMITS)) {
        for (const raw of activity?.[kind] ?? []) {
            const value = oneLine(raw, kind === "commands" ? 160 : 300);
            if (!value) continue;
            const list = (artifacts[kind] ??= []);
            const existing = list.findIndex((entry) => entry.value === value);
            if (existing >= 0 && kind !== "commands") continue;
            if (existing >= 0) list.splice(existing, 1);
            list.push({ at: now, value });
            if (list.length > limit) list.splice(0, list.length - limit);
            changed = true;
        }
    }
    return changed ? state : prev;
}

const MAX_SIGNALS = 8;

/**
 * Record completion signals (see activity.detectCompletionSignals) on the
 * active step. A failed check removes earlier positive signals of its kind.
 * Never changes step status: signals only suggest that the user verify.
 */
export function recordCompletionSignals(prev, signals, now = new Date().toISOString()) {
    const i = prev?.steps?.findIndex((s) => s.status === "active") ?? -1;
    if (i < 0 || !signals?.length) return prev;
    const state = clone(prev);
    const step = state.steps[i];
    let list = [...(step.signals ?? [])];
    for (const { kind, ok, detail } of signals) {
        if (!kind) continue;
        list = list.filter((entry) => entry.kind !== kind);
        if (ok) list.push({ at: now, kind, detail: oneLine(detail, 200) });
    }
    if (list.length > MAX_SIGNALS) list = list.slice(-MAX_SIGNALS);
    const before = JSON.stringify(step.signals ?? []);
    if (JSON.stringify(list) === before) return prev;
    if (list.length) step.signals = list;
    else delete step.signals;
    return state;
}

/**
 * A non-binding "looks done" suggestion for the active step when it has
 * recorded completion signals. Null otherwise.
 */
export function completionSuggestion(state) {
    const active = activeStep(state);
    if (!active?.signals?.length || state.blocker) return null;
    return {
        step: active.number,
        title: active.title,
        signals: active.signals.map(({ kind, detail, at }) => ({ kind, detail, at })),
        since: active.signals.at(-1).at,
    };
}

// ---- Nested sessions ----
// A parent records each child it creates on the step that was active (or in
// the session-level `children` strip when no step was active). A child records
// its `parent` from the kickoff message source. Both links are session-level
// facts, so they survive drafts and new missions.

const MAX_CHILDREN = 20;

/** Every child session id recorded on the current mission or session. */
export function childIds(state) {
    const ids = [
        ...(state?.steps ?? []).flatMap((s) => (s.children ?? []).map((c) => c.id)),
        ...(state?.children ?? []).map((c) => c.id),
            ...[state?.run, ...(state?.runHistory ?? [])].flatMap((run) =>
                [...(run?.stages ?? []), ...(run?.removedStages ?? [])].flatMap((stage) =>
                    [stage.childSessionId, ...(stage.attemptHistory ?? []).map((attempt) => attempt.childSessionId)]).filter(Boolean)),
    ];
    return [...new Set(ids)];
}

function findChild(state, id) {
    for (const s of state?.steps ?? []) {
        const c = s.children?.find((x) => x.id === id);
        if (c) return c;
    }
    return state?.children?.find((x) => x.id === id) ?? null;
}

/**
 * Link a child session to the active step, or to the session-level strip when
 * no step is active. Returns `prev` unchanged for an already-known child.
 */
export function recordChild(prev, { id, name, tool }, now = new Date().toISOString()) {
    if (!prev?.mission || !id || findChild(prev, id)) return prev;
    const state = clone(prev);
    const i = state.steps.findIndex((s) => s.status === "active");
    const list = i >= 0 ? (state.steps[i].children ??= []) : (state.children ??= []);
    const entry = { id, createdAt: now };
    if (name) entry.name = oneLine(name, 120);
    if (tool) entry.tool = tool;
    list.push(entry);
    if (list.length > MAX_CHILDREN) list.splice(0, list.length - MAX_CHILDREN);
    addActivity(state, "nested", `${i >= 0 ? `Step ${i + 1}` : "Session"} started nested session ${entry.name ?? id}`, now);
    state.updatedAt = now;
    return state;
}

/** Note that a known child reported back. Unknown senders are ignored. */
export function recordChildReport(prev, id, now = new Date().toISOString()) {
    if (!findChild(prev, id)) return prev;
    const state = clone(prev);
    const child = findChild(state, id);
    child.lastReportAt = now;
    child.reports = (child.reports ?? 0) + 1;
    addActivity(state, "nested", `${child.name ?? id} reported back`, now);
    state.updatedAt = now;
    return state;
}

/** Record which session created this one. Never overwrites an existing parent. */
export function setParent(prev, { sessionId }, now = new Date().toISOString()) {
    if (!sessionId || prev?.parent) return prev;
    const state = prev ? clone(prev) : emptyState(now);
    state.parent = { sessionId, linkedAt: now };
    return state;
}

/** Preserve session-level data when creating a new mission. */
export function carryLinks(from, next) {
    if (!next || !from) return next;
    if (from.parent && !next.parent) next.parent = from.parent;
    if (from.children?.length && !next.children?.length) next.children = structuredClone(from.children);
    if (from.supervisorMode && !next.supervisorMode) next.supervisorMode = from.supervisorMode;
    // The Session Factory run outlives individual missions.
    if (from.run && !next.run) next.run = structuredClone(from.run);
    if (from.runHistory && !next.runHistory) next.runHistory = structuredClone(from.runHistory);
    return next;
}

/** The active step once it has gone STALL_TURNS turns without a plan update. */
export function stalledStep(state) {
    const active = activeStep(state);
    return active && (active.idleTurns ?? 0) >= STALL_TURNS ? active : null;
}

/** Set a mission-level blocker (or clear it with an empty reason). */
export function setBlocker(prev, { reason, step }, now = new Date().toISOString(), meta = {}) {
    if (!prev || prev.steps.length === 0) throw new MissionFlowError("No mission plan exists yet; set a plan first.");
    const state = clone(prev);
    const cleanReason = oneLine(reason, 300);
    if (state.blocker || cleanReason) state.hadBlocker = true;
    if (!cleanReason) {
        if (state.blocker?.step) {
            const s = state.steps[state.blocker.step - 1];
            if (s?.status === "blocked") {
                s.wasBlocked = true;
                s.status = "pending";
                s.updatedAt = now;
            }
        }
        state.blocker = null;
        touchPlan(state, "Blocker cleared", now);
        recordRevision(state, prev, { source: meta.source, action: "clear-blocker", summary: "Blocker cleared" }, now);
        return state;
    }
    let stepNumber = null;
    if (step !== undefined && step !== null) {
        stepNumber = stepIndex(state, step) + 1;
        const s = state.steps[stepNumber - 1];
        if (s.status === "active" && s.idleTurns >= STALL_TURNS) s.wasStalled = true;
        s.wasBlocked = true;
        s.status = "blocked";
        s.note = cleanReason;
        s.updatedAt = now;
        delete s.evidence;
    }
    state.blocker = { step: stepNumber, reason: cleanReason, since: now };
    const summary = `Blocked${stepNumber ? ` at step ${stepNumber}` : ""}: ${cleanReason}`;
    touchPlan(state, summary, now);
    recordRevision(state, prev, { source: meta.source, action: "set-blocker", summary }, now);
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
    delete state.supervisor;
    state.turn = { ...state.turn, state: "running", planChangedThisTurn: false };
    const text = promptText(prompt, MAX_PROMPT_CHARS) || "(empty prompt)";
    state.lastPrompt = { at: now, text };
    addActivity(state, "prompt", text, now);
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
    if (active && outcome === "completed") {
        const step = state.steps[active.number - 1];
        step.idleTurns = state.turn.planChangedThisTurn ? 0 : (step.idleTurns ?? 0) + 1;
        if (step.idleTurns >= STALL_TURNS) step.wasStalled = true;
    }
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
    const total = state?.steps?.filter((s) => s.status !== "skipped").length ?? 0;
    const done = state?.steps?.filter((s) => s.status === "done").length ?? 0;
    return { done, total };
}

function missionSnapshot(state) {
    return {
        mission: state.mission,
        steps: state.steps.map((s, i) => ({
            number: i + 1,
            ...s,
            ...(s.subSteps?.length ? { subStepProgress: progress({ steps: s.subSteps }) } : {}),
        })),
        blocker: state.blocker,
        ...(state.hadBlocker ? { hadBlocker: true } : {}),
        ...(state.template ? { template: state.template } : {}),
        progress: progress(state),
        draft: !!state.draft,
        startedAt: state.planCreatedAt ?? state.createdAt,
        updatedAt: state.updatedAt,
        ...(state.retiredSteps?.length ? { retiredSteps: state.retiredSteps } : {}),
    };
}

export function elapsedStepMs(start, end) {
    if (!start || end == null) return null;
    const ms = new Date(end).getTime() - Date.parse(start);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export function stepSlipMs(step, now) {
    if (!step.estimateMinutes || step.status === "skipped") return 0;
    const end = step.finishedAt ?? (["active", "blocked"].includes(step.status) ? now : null);
    const elapsed = elapsedStepMs(step.startedAt, end);
    return elapsed === null ? 0 : Math.max(0, elapsed - step.estimateMinutes * 60000);
}

export function projectedFinish(mission, now) {
    const remaining = mission?.steps?.filter((step) => step && !["done", "skipped"].includes(step.status));
    if (!remaining?.length) return null;
    let finish = now;
    for (const step of remaining) {
        const budget = step.estimateMinutes ? step.estimateMinutes * 60000 : mission.historicalAverageMs;
        if (budget == null) return null;
        const elapsed = ["active", "blocked"].includes(step.status) ? elapsedStepMs(step.startedAt, now) ?? 0 : 0;
        finish += Math.max(0, budget - elapsed);
    }
    return finish;
}

function historicalAverageMs(state) {
    let total = 0;
    let count = 0;
    for (const mission of [...(state.pastMissions ?? []), state]) {
        for (const step of mission.steps) {
            if (step?.status !== "done" || !step.finishedAt) continue;
            const ms = elapsedStepMs(step.startedAt, step.finishedAt);
            if (ms > 0) {
                total += ms;
                count++;
            }
        }
    }
    return count ? total / count : null;
}

export function summarizeSession(state, prompts, { includeExportDetails = false } = {}) {
    const pastMissions = state?.pastMissions ?? [];
    const currentMission = state?.mission ? {
        ...(includeExportDetails ? exportableMissionSnapshot(state) : missionSnapshot(state)),
        historicalAverageMs: historicalAverageMs(state),
    } : null;
    const runs = includeExportDetails
        ? [...(state?.run ? [state.run] : []), ...configuredRunHistory(state).filter((run) => run.id !== state.run?.id)]
        : [];
    const sessionProgress = currentMission ? { ...currentMission.progress } : { done: 0, total: 0 };
    for (const { progress: archived } of pastMissions) {
        sessionProgress.done += archived.done;
        sessionProgress.total += archived.total;
    }
    return {
        pastMissions,
        ...(isReadOnlyState(state) ? { readOnly: true } : {}),
        currentMission,
        ...(runs.length ? { configuredRuns: runs.map(exportableRun) } : {}),
        progress: sessionProgress,
        activeStep: activeStep(state),
        stalledStep: stalledStep(state),
        requests: prompts.map(({ at, text }) => ({ at, text: promptText(text, MAX_PROMPT_CHARS) }))
            .filter(({ text }) => text),
    };
}

function exportableMissionSnapshot(state) {
    const snapshot = missionSnapshot(state);
    const blockerActivity = state.activity?.filter(({ kind, text }) =>
        kind === "plan" && /^(Blocked(?: at step \d+)?:|Blocker cleared$|(?:Step \d+|Sub-step \d+\.\d+) → blocked:)/.test(text));
    if (blockerActivity?.length) snapshot.blockerActivity = blockerActivity;
    if (state.planHistory?.length) {
        snapshot.planRevisions = state.planHistory.map(({ revision, at, summary }) => ({ revision, at, summary }));
    }
    return snapshot;
}

function exportableRun({ mission, configurationName, createdAt, updatedAt, completedAt, status, stages, removedStages, history, retryHistory, resolution }) {
    const allStages = [...stages, ...(removedStages ?? [])];
    return {
        mission, configurationName, createdAt, updatedAt, completedAt, status, retryHistory, resolution,
        stageTitles: Object.fromEntries([...(history ?? []).flatMap((revision) => revision.stages ?? []), ...allStages]
            .map(({ id, title }) => [id, title])),
        stages: allStages.map(({ id, title, attemptHistory }) => ({ id, title, attemptHistory })),
    };
}

/** Compact snapshot for the canvas and tool results. */
export function summarize(state) {
    const readOnly = isReadOnlyState(state);
    if (!state || !state.mission) {
        return { exists: false, run: state?.run ?? null, ...(readOnly ? { readOnly } : {}) };
    }
    return {
        exists: true,
        ...(readOnly ? { readOnly, schemaVersion: state.schemaVersion } : {}),
        ...missionSnapshot(state),
        historicalAverageMs: historicalAverageMs(state),
        activeStep: activeStep(state),
        stalledStep: stalledStep(state),
        completionSuggestion: completionSuggestion(state),
        turn: state.turn,
        activity: state.activity,
        children: state.children ?? [],
        parent: state.parent ?? null,
        run: state.run ?? null,
        planRevision: state.planHistory?.at(-1)?.revision ?? null,
        planHistoryCount: state.planHistory?.length ?? 0,
        workItems: state.workItems ?? null,
    };
}

function runReminder(state) {
    const run = state?.run;
    if (!run || !["running", "paused", "awaiting_approval"].includes(run.status)) return [];
    const stage = run.stages.find((item) => item.id === run.currentStageId);
    const approval = stage?.catalogId === "production-approval" ? "production approval" : `approval (${stage?.title ?? "gate"})`;
    return [
        `[Session Factory configured run] ${run.configurationName} — revision ${run.revision}.`,
        `Run status: ${run.status}${run.pauseReason ? ` (${run.pauseReason})` : ""}.`,
        stage?.parallelGroup ? `Current parallel group: ${stage.parallelGroup}.`
            : stage ? `Current stage: ${stage.title}.` : "There is no active stage.",
        run.status === "awaiting_approval"
            ? `A manual ${approval} is pending. Do not deploy or advance; wait for the user to approve, record a completed rollback, or stop the run in Session Flow.`
            : stage?.parallelGroup
                ? "Session Factory dispatches and verifies reports from coordinated child sessions. Do not perform branch work or report its results from the parent session."
                : "Session Factory owns the stage order. Do not advance stages yourself. Complete the current stage only with mission_flow_complete_configured_stage using the supplied stage ID, attempt ID, and verified evidence. Suggestions must use mission_flow_suggest_configured_run_edit and await user approval. The mission checklist is separate: keep using it for your own work inside the current stage.",
    ];
}

/**
 * Short context injected into each prompt. Without automatic mode it appears
 * only while a mission or Session Factory run exists; with automatic mode it
 * also tells the agent to build and maintain the plan within the same turn.
 */
export function contextReminder(state, { auto = false } = {}) {
    const lines = [...runReminder(state), ...missionReminder(state, { auto })];
    return lines.length ? lines.join("\n") : undefined;
}

function missionReminder(state, { auto }) {
    if (!state?.mission) {
        if (!auto) return [];
        return [
            "[Session Factory mission flow] Automatic mode is on and this session has no mission plan yet.",
            "Before your final answer this turn, call mission_flow_set_plan with a one-sentence mission and 3–7 ordered steps derived from the whole conversation, then mark the step you are working on active. Follow the mission-flow skill.",
        ];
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
    const stalled = stalledStep(state);
    if (stalled) {
        lines.push(
            `Stalled: step ${stalled.number} has been active for ${stalled.idleTurns} turns without a plan update. Finish it, mark it blocked with a note, or revise the plan.`,
        );
    }
    const suggestion = completionSuggestion(state);
    if (suggestion) {
        const seen = suggestion.signals.map((s) => SIGNAL_LABELS[s.kind] ?? s.kind).join(", ");
        lines.push(
            `Completion signals for step ${suggestion.step} (${seen}) suggest it may be done. This is a hint, not proof: verify the real state before marking it done with evidence.`,
        );
    }
    if (state.turn?.lastOutcome && state.turn.lastOutcome !== "completed") {
        lines.push(`Previous turn ended: ${state.turn.lastOutcome}; re-check the active step before continuing.`);
    }
    for (const hint of (state.workItems?.hints ?? []).slice(-3)) {
        lines.push(`External work-item hint (non-binding; verify before changing any step): ${hint.text}`);
    }
    if (auto) {
        lines.push(
            "Automatic mode: keep the mission flow in sync during this turn, before your final answer. Revise the current plan for a scope change within the same goal. For a distinct goal, call mission_flow_set_plan with newMission: true to archive the previous plan. Mark the step you work on active and mark steps done only with verified evidence.",
        );
    }
    lines.push(
        "Follow the mission-flow skill: call mission_flow_get if unsure, update steps with mission_flow_update_step only after verifying the work, and never mark a step done just because a reply says so.",
    );
    return lines;
}
