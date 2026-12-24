// Schema versioning for mission-flow.json: an ordered migration chain that
// upgrades older files on load, and structural validation that repairs what it
// can. Pure functions only; file handling (backups, quarantine) lives in store.mjs.
//
// Two fields carry versions:
// - `version` is the file-format version and stays 1. Session Factory releases up
//   to v0.8.0 accept only `version === 1` and replace anything else with a fresh
//   flow on their next write, so changing it would let an older install destroy
//   data. Bump it only for a change older readers truly cannot handle.
// - `schemaVersion` drives the migration chain and the read-only-on-newer rule.
//   Files without it are schema 0 (no `version` either) or schema 1.

import { createHash } from "node:crypto";
import { normalizeStageCondition } from "./stage-conditions.mjs";
import { parallelGroupId, validateParallelGroups } from "./parallel-stages.mjs";

export const STATE_VERSION = 1;
export const SCHEMA_VERSION = 2;
export const STEP_STATUSES = ["pending", "active", "done", "blocked", "skipped"];
export const TURN_OUTCOMES = ["completed", "interrupted", "error"];
export const TURN_STATES = ["idle", "running"];
export const MAX_ACTIVITY = 40;
export const MAX_FINISHED_RUNS = 50;
export const FINISHED_RUN_STATUSES = ["completed", "stopped"];
export const MAX_PLAN_HISTORY = 50;
export const MAX_RETIRED_STEPS = 30;
export const MAX_ESTIMATE_MINUTES = 525600;
export const PLAN_CHANGE_SOURCES = ["agent", "user", "system"];
export const MAX_VERIFY_COMMAND_CHARS = 500;
export const DEFAULT_VERIFY_TIMEOUT_SECONDS = 120;
export const MAX_VERIFY_TIMEOUT_SECONDS = 900;
export const MAX_VERIFY_OUTPUT_CHARS = 2000;
export const MAX_VERIFY_APPROVALS = 500;
/** Why a verify command was recorded without running. */
export const VERIFY_SKIPPED = Object.freeze({
    awaitingApproval: "awaiting-approval",
    noWorkingDirectory: "no-working-directory",
});
const VERIFY_SKIP_REASONS = Object.values(VERIFY_SKIPPED);

/** Thrown when a file cannot be repaired and must be quarantined. */
export class SchemaError extends Error {}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isStepEstimate(value) {
    return Number.isInteger(value) && value >= 1 && value <= MAX_ESTIMATE_MINUTES;
}

function cleanStepEstimate(step, repairs, label, isSubStep = false) {
    if (step.estimateMinutes !== undefined && (isSubStep || !isStepEstimate(step.estimateMinutes))) {
        repairs.push(`${label}.estimateMinutes was invalid; dropped.`);
        delete step.estimateMinutes;
    }
}

// ---- Verify commands and their results ----

function isVerifyCommand(value) {
    return typeof value === "string" && !!value.trim() && value.length <= MAX_VERIFY_COMMAND_CHARS && !/[\r\n]/.test(value);
}

function isVerifyTimeout(value) {
    return Number.isInteger(value) && value >= 1 && value <= MAX_VERIFY_TIMEOUT_SECONDS;
}

/** A recorded verify result: a run (exit code, output tail) or a "not run" record. */
export function isVerification(v) {
    return isObject(v) && isVerifyCommand(v.command) && typeof v.ok === "boolean"
        && (v.exitCode == null || Number.isInteger(v.exitCode))
        && (v.ok !== true || (v.exitCode === 0 && v.skipped === undefined))
        && (v.timedOut === undefined || typeof v.timedOut === "boolean")
        && (v.durationMs === undefined || (Number.isFinite(v.durationMs) && v.durationMs >= 0))
        && (v.output === undefined || (typeof v.output === "string" && v.output.length <= MAX_VERIFY_OUTPUT_CHARS))
        && (v.skipped === undefined || VERIFY_SKIP_REASONS.includes(v.skipped))
        && (v.source === undefined || (typeof v.source === "string" && !!v.source))
        && (v.cwd == null || typeof v.cwd === "string")
        && (v.at === undefined || (typeof v.at === "string" && Number.isFinite(Date.parse(v.at))));
}

/**
 * Repair `verify`, `verifyTimeoutSeconds`, `verifySource` and `verification` on a
 * step, run stage or dispatch snapshot. A malformed repository source drops the
 * command rather than the source, so a damaged file can never skip approval.
 */
function cleanVerifyFields(holder, repairs, label, { allowed = true, allowSource = false } = {}) {
    const keys = ["verify", "verifyTimeoutSeconds", "verifySource", "verification"];
    if (!keys.some((key) => holder[key] !== undefined)) return;
    const drop = (...names) => names.forEach((key) => delete holder[key]);
    if (!allowed) {
        repairs.push(`${label} verify fields dropped: only steps and stages can carry verify commands.`);
        drop(...keys);
        return;
    }
    if (holder.verify !== undefined && !isVerifyCommand(holder.verify)) {
        repairs.push(`${label}.verify was invalid; dropped with its timeout and source.`);
        drop("verify", "verifyTimeoutSeconds", "verifySource");
    }
    if (holder.verifySource !== undefined) {
        if (!allowSource) {
            repairs.push(`${label}.verifySource is only valid on configured stages; dropped.`);
            drop("verifySource");
        } else if (typeof holder.verifySource !== "string" || !holder.verifySource || holder.verify === undefined) {
            repairs.push(`${label}.verifySource was invalid; its verify command was dropped so it cannot skip approval.`);
            drop("verify", "verifyTimeoutSeconds", "verifySource");
        }
    }
    if (holder.verifyTimeoutSeconds !== undefined && (holder.verify === undefined || !isVerifyTimeout(holder.verifyTimeoutSeconds))) {
        repairs.push(`${label}.verifyTimeoutSeconds was invalid; dropped (the ${DEFAULT_VERIFY_TIMEOUT_SECONDS}s default applies).`);
        drop("verifyTimeoutSeconds");
    }
    if (holder.verification !== undefined && !isVerification(holder.verification)) {
        repairs.push(`${label}.verification was malformed; dropped.`);
        drop("verification");
    }
}

function hasValidVerifyDefinition(stage) {
    return (stage.verify === undefined && stage.verifyTimeoutSeconds === undefined && stage.verifySource === undefined)
        || (isVerifyCommand(stage.verify)
            && (stage.verifyTimeoutSeconds === undefined || isVerifyTimeout(stage.verifyTimeoutSeconds))
            && (stage.verifySource === undefined || (typeof stage.verifySource === "string" && !!stage.verifySource)));
}

/** Approval key: the exact command and the absolute file it came from. */
export function verifyApprovalKey(command, source) {
    return createHash("sha256").update(`${source}\n${command}`).digest("hex");
}

/**
 * Validate the verify-approvals file. Keeps entries whose key matches their exact
 * command and source (so an edited command is never treated as approved),
 * de-duplicates by key, and caps the list.
 */
export function validateVerifyApprovals(raw) {
    const repairs = [];
    if (!isObject(raw) || !Array.isArray(raw.approvals)) {
        if (raw !== undefined) repairs.push("verify approvals were malformed; none are trusted.");
        return { approvals: [], repairs };
    }
    const byKey = new Map();
    for (const [i, entry] of raw.approvals.entries()) {
        if (!isObject(entry) || !isVerifyCommand(entry.command) || typeof entry.source !== "string" || !entry.source
            || entry.key !== verifyApprovalKey(entry.command, entry.source)
            || (entry.approvedAt !== undefined && !(typeof entry.approvedAt === "string" && Number.isFinite(Date.parse(entry.approvedAt))))) {
            repairs.push(`approvals[${i}] dropped: malformed or its key does not match its command and source.`);
            continue;
        }
        byKey.delete(entry.key);
        byKey.set(entry.key, { key: entry.key, command: entry.command, source: entry.source,
            ...(entry.approvedAt ? { approvedAt: entry.approvedAt } : {}) });
    }
    const approvals = [...byKey.values()].slice(-MAX_VERIFY_APPROVALS);
    if (approvals.length < byKey.size) repairs.push(`approvals capped at ${MAX_VERIFY_APPROVALS}.`);
    return { approvals, repairs };
}

function defaultTurn() {
    return { state: "idle", lastOutcome: null, planChangedThisTurn: false };
}

function snapshotProgress(steps) {
    const list = Array.isArray(steps) ? steps.filter(isObject) : [];
    return {
        done: list.filter((s) => s.status === "done").length,
        total: list.filter((s) => s.status !== "skipped").length,
    };
}

/**
 * Ordered schema migrations. Each upgrades a state from `from` to `to`
 * (= from + 1) and must tolerate any shape that schema could have had on disk.
 */
export const MIGRATIONS = [
    {
        from: 0,
        to: 1,
        description: "Stamp unversioned legacy files with version 1.",
        up: (state) => ({ ...state, version: 1 }),
    },
    {
        from: 1,
        to: 2,
        description:
            "Fill fields added after v1 shipped: pastMissions, activity, turn, blocker, timestamps, " +
            "archived mission progress and configured-run history arrays.",
        up: (state) => {
            const next = { ...state };
            next.mission ??= null;
            next.steps ??= [];
            next.blocker ??= null;
            next.activity ??= [];
            next.pastMissions ??= [];
            next.turn = { ...defaultTurn(), ...(isObject(next.turn) ? next.turn : {}) };
            next.createdAt ??= next.updatedAt ?? null;
            next.updatedAt ??= next.createdAt ?? null;
            if (Array.isArray(next.pastMissions)) {
                next.pastMissions = next.pastMissions.map((m) => (isObject(m) && !isObject(m.progress)
                    ? { ...m, progress: snapshotProgress(m.steps) }
                    : m));
            }
            if (isObject(next.run)) {
                const run = { ...next.run };
                run.retryHistory ??= [];
                run.history ??= [];
                if (Array.isArray(run.stages)) {
                    run.stages = run.stages.map((stage) => (isObject(stage) ? { attemptHistory: [], ...stage } : stage));
                }
                next.run = run;
            }
            return next;
        },
    },
];

function asInteger(value) {
    const v = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    return Number.isInteger(v) && v >= 0 ? v : null;
}

/**
 * The file's schema version: `schemaVersion` when present, otherwise derived
 * from `version` (missing = 0). Returns null when the root or either field is
 * unusable (corrupt).
 */
export function readSchemaVersion(raw) {
    if (!isObject(raw)) return null;
    if (raw.schemaVersion !== undefined) {
        const schema = asInteger(raw.schemaVersion);
        return schema !== null && schema >= 1 ? schema : null;
    }
    if (raw.version === undefined) return 0;
    return asInteger(raw.version);
}

/** True when a file was written by a newer schema or file format than this code knows. */
export function isNewerFile(raw) {
    const schema = readSchemaVersion(raw);
    if (schema !== null && schema > SCHEMA_VERSION) return true;
    const format = asInteger(raw?.version);
    return raw?.schemaVersion !== undefined && format !== null && format > STATE_VERSION;
}

/**
 * Run the migration chain from the file's schema version up to `target`.
 * Returns { state, from, applied } where applied lists "a->b" steps. The result
 * always carries `version: STATE_VERSION` and `schemaVersion: target`.
 */
export function migrateState(raw, { migrations = MIGRATIONS, target = SCHEMA_VERSION } = {}) {
    const from = readSchemaVersion(raw);
    if (from === null) throw new SchemaError("mission-flow.json has no usable root object or version.");
    if (from > target) throw new SchemaError(`Cannot migrate down from schema ${from} to ${target}.`);
    let state = structuredClone(raw);
    const applied = [];
    for (let v = from; v < target; v++) {
        const step = migrations.find((m) => m.from === v);
        if (!step || step.to !== v + 1) throw new SchemaError(`No migration from schema ${v} to ${v + 1}.`);
        state = step.up(state);
        if (!isObject(state)) throw new SchemaError(`Migration ${v}->${v + 1} did not return an object.`);
        applied.push(`${v}->${step.to}`);
    }
    state.version = STATE_VERSION;
    state.schemaVersion = target;
    return { state, from, applied };
}

function cleanSubSteps(step, repairs, label, snapshot = false) {
    if (step.subSteps !== undefined) {
        if (Array.isArray(step.subSteps)) {
            step.subSteps = cleanSteps(step.subSteps, repairs, `${label}.subSteps`, true);
        } else {
            repairs.push(`${label}.subSteps was not an array; dropped.`);
            delete step.subSteps;
        }
    }
    if (snapshot && (step.subSteps?.length || step.subStepProgress !== undefined)) {
        const progress = step.subSteps?.length ? snapshotProgress(step.subSteps) : null;
        if (progress && progress.done === step.subStepProgress?.done && progress.total === step.subStepProgress?.total) return;
        if (progress) step.subStepProgress = progress;
        else delete step.subStepProgress;
        repairs.push(`${label}.subStepProgress recomputed.`);
    }
}

function cleanSteps(steps, repairs, label, isSubStep = false) {
    if (!Array.isArray(steps)) {
        throw new SchemaError(`${label} is not an array.`);
    }
    const kept = [];
    for (const [i, s] of steps.entries()) {
        if (!isObject(s) || typeof s.title !== "string" || !s.title.trim()) {
            repairs.push(`${label}[${i}] dropped: missing a title.`);
            continue;
        }
        const step = { ...s };
        cleanStepEstimate(step, repairs, `${label}[${i}]`, isSubStep);
        cleanVerifyFields(step, repairs, `${label}[${i}]`, { allowed: !isSubStep });
        if (!STEP_STATUSES.includes(step.status)) {
            repairs.push(`${label}[${i}] status ${JSON.stringify(step.status)} reset to "pending".`);
            step.status = "pending";
        }
        if (step.signals !== undefined) {
            const valid = Array.isArray(step.signals)
                ? step.signals.filter((x) => isObject(x) && typeof x.kind === "string" && x.kind && typeof x.at === "string")
                : [];
            if (!Array.isArray(step.signals) || valid.length !== step.signals.length) {
                repairs.push(`${label}[${i}] malformed completion signals dropped.`);
            }
            if (valid.length) step.signals = valid;
            else delete step.signals;
        }
        if (!isSubStep) {
            cleanSubSteps(step, repairs, `${label}[${i}]`);
        } else if (step.subSteps !== undefined || step.subStepProgress !== undefined) {
            repairs.push(`${label}[${i}] nested sub-steps dropped.`);
            delete step.subSteps;
            delete step.subStepProgress;
        }
        kept.push(step);
    }
    return kept;
}

function hasRunId(value) {
    return isObject(value) && typeof value.id === "string" && !!value.id;
}

function isPinnedStage(stage) {
    return hasRunId(stage) && [stage.title, stage.instructions, stage.completionCriterion]
        .every((value) => typeof value === "string" && value.trim())
        && (stage.requires === undefined || (Array.isArray(stage.requires) && stage.requires.every((id) => typeof id === "string")))
        && (stage.manualApproval === undefined || typeof stage.manualApproval === "boolean")
        && (stage.retryTargetId == null || typeof stage.retryTargetId === "string")
        && (stage.userInput == null || typeof stage.userInput === "string")
        && hasValidVerifyDefinition(stage)
        && hasValidPinnedCondition(stage);
}

function hasValidPinnedCondition(stage) {
    try {
        return !normalizeStageCondition(stage.when) || !stage.manualApproval;
    } catch {
        return false;
    }
}

function hasValidPinnedStages(stages) {
    if (!Array.isArray(stages) || !stages.every(isPinnedStage)) return false;
    const seen = new Set();
    for (const stage of stages) {
        if (seen.has(stage.id) || stage.requires?.some((id) => !seen.has(id))
            || (stage.retryTargetId && !seen.has(stage.retryTargetId))) return false;
        seen.add(stage.id);
    }
    return hasValidParallelGroups(stages);
}

function hasValidParallelGroups(stages) {
    try {
        for (const stage of stages) {
            if (stage.parallelGroup !== undefined && !parallelGroupId(stage.parallelGroup)) return false;
        }
        validateParallelGroups(stages);
        return true;
    } catch {
        return false;
    }
}

const BRANCH_ATTEMPT_ID = /^[\w-]{1,80}(?::[1-9]\d?)?$/;
const CHILD_SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function validBranchAttempt(attempt) {
    if (attempt.parallelGroup === undefined && attempt.childSessionId === undefined) return true;
    try {
        if (!parallelGroupId(attempt.parallelGroup)) return false;
    } catch {
        return false;
    }
    if (attempt.outcome === "skipped") return attempt.attemptId == null && attempt.childSessionId == null;
    return typeof attempt.attemptId === "string" && BRANCH_ATTEMPT_ID.test(attempt.attemptId)
        && Number.isSafeInteger(attempt.attempt) && attempt.attempt > 0
        && (attempt.childSessionId === undefined || (typeof attempt.childSessionId === "string" && CHILD_SESSION_ID.test(attempt.childSessionId)))
        && (!["completed", "failed"].includes(attempt.outcome)
            || (attempt.childSessionId !== undefined && typeof attempt.evidence === "string" && !!attempt.evidence.trim()));
}

function cleanRunStages(stages, repairs, label) {
    const kept = stages.filter(hasRunId);
    if (kept.length !== stages.length) repairs.push(`${label} contained malformed stages; dropped those stages.`);
    return kept.map((stage) => {
        const attempts = Array.isArray(stage.attemptHistory) ? stage.attemptHistory.filter((attempt) =>
            isObject(attempt) && typeof attempt.outcome === "string"
            && validBranchAttempt(attempt)
            && (attempt.outcome !== "skipped" || (typeof attempt.reason === "string" && !!attempt.reason.trim()))
            && (attempt.startedAt === undefined || Number.isFinite(Date.parse(attempt.startedAt)))
            && (attempt.completedAt === undefined || Number.isFinite(Date.parse(attempt.completedAt)))
            && (attempt.revision === undefined || (Number.isInteger(attempt.revision) && attempt.revision > 0))) : [];
        if (stage.attemptHistory !== undefined && (!Array.isArray(stage.attemptHistory) || attempts.length !== stage.attemptHistory.length)) {
            repairs.push(`${label}.${stage.id}.attemptHistory contained malformed data; dropped invalid entries.`);
        }
        const cleaned = { ...stage, attemptHistory: attempts.map((attempt) => {
            if (attempt.verification === undefined || isVerification(attempt.verification)) return attempt;
            repairs.push(`${label}.${stage.id}.attemptHistory verification was malformed; dropped.`);
            const { verification, ...rest } = attempt;
            return rest;
        }) };
        cleanVerifyFields(cleaned, repairs, `${label}.${stage.id}`, { allowSource: true });
        if (isObject(cleaned.dispatchSnapshot)) {
            cleaned.dispatchSnapshot = { ...cleaned.dispatchSnapshot };
            cleanVerifyFields(cleaned.dispatchSnapshot, repairs, `${label}.${stage.id}.dispatchSnapshot`, { allowSource: true });
            if (cleaned.dispatchSnapshot.verification !== undefined) delete cleaned.dispatchSnapshot.verification;
        }
        return cleaned;
    });
}

function cleanRun(run, repairs, label) {
    if (!isObject(run) || !Array.isArray(run.stages)) {
        repairs.push(`${label} was malformed; dropped.`);
        return null;
    }
    for (const key of ["retryHistory", "history"]) {
        if (!Array.isArray(run[key])) {
            repairs.push(`${label}.${key} was not an array; reset to [].`);
            run[key] = [];
        }
    }
    run.stages = cleanRunStages(run.stages, repairs, `${label}.stages`);
    const attemptIds = new Set();
    const childIds = new Set();
    const malformedGroups = !hasValidParallelGroups(run.stages);
    let malformedDispatch = false;
    for (const stage of run.stages) {
        if (!stage.parallelGroup && stage.childSessionId === undefined) continue;
        const inFlight = ["sending", "sent"].includes(stage.dispatchState);
        if ((inFlight && (typeof stage.attemptId !== "string" || !BRANCH_ATTEMPT_ID.test(stage.attemptId)
            || attemptIds.has(stage.attemptId) || !Number.isSafeInteger(stage.attempt) || stage.attempt < 1))
            || (stage.childSessionId !== undefined && (!stage.parallelGroup || typeof stage.childSessionId !== "string"
                || !CHILD_SESSION_ID.test(stage.childSessionId) || childIds.has(stage.childSessionId)))
            || (stage.dispatchState === "sent" && stage.childSessionId === undefined)) {
            malformedDispatch = true;
            delete stage.childSessionId;
        }
        if (inFlight) attemptIds.add(stage.attemptId);
        if (stage.childSessionId !== undefined) childIds.add(stage.childSessionId);
    }
    if (malformedGroups || malformedDispatch) {
        repairs.push(`${label} contained invalid parallel groups or branch bindings.`);
        if (run.status === "running") {
            run.status = "paused";
            run.pauseReason = "Invalid parallel group or branch attempt data; inspect the flow before resuming.";
        }
    }
    if (run.removedStages !== undefined) {
        if (Array.isArray(run.removedStages)) {
            run.removedStages = cleanRunStages(run.removedStages, repairs, `${label}.removedStages`);
        } else {
            repairs.push(`${label}.removedStages was not an array; dropped.`);
            delete run.removedStages;
        }
    }
    if ((run.pinnedStages !== undefined && !hasValidPinnedStages(run.pinnedStages))
        || (run.pinnedStages === undefined && malformedGroups)) {
        // Never replay a partial snapshot or silently substitute another definition.
        repairs.push(`${label}.pinnedStages was malformed; replay disabled.`);
        run.pinnedStages = [];
    }
    if (run.replayedFromRunId !== undefined && !(typeof run.replayedFromRunId === "string" && run.replayedFromRunId)) {
        repairs.push(`${label}.replayedFromRunId was malformed; dropped.`);
        delete run.replayedFromRunId;
    }
    return run;
}

/**
 * Validate a state already at the current version. Repairs fixable problems
 * and returns { state, repairs }. Throws SchemaError when the file is beyond
 * repair (e.g. the root is not an object or the step list is not an array).
 */
export function validateState(input, now = new Date().toISOString()) {
    if (!isObject(input)) throw new SchemaError("Root is not a JSON object.");
    const state = structuredClone(input);
    const repairs = [];

    if (state.mission === undefined) {
        state.mission = null;
    } else if (state.mission !== null && typeof state.mission !== "string") {
        repairs.push("mission was not a string; cleared.");
        state.mission = null;
    }

    if (state.steps === undefined) {
        repairs.push("steps was missing; set to [].");
        state.steps = [];
    }
    state.steps = cleanSteps(state.steps, repairs, "steps");
    const actives = state.steps.filter((s) => s.status === "active");
    if (actives.length > 1) {
        repairs.push(`${actives.length} steps were active; kept only the first.`);
        for (const s of actives.slice(1)) s.status = "pending";
    }

    if (state.blocker !== null && state.blocker !== undefined) {
        if (!isObject(state.blocker) || typeof state.blocker.reason !== "string" || !state.blocker.reason.trim()) {
            repairs.push("blocker was malformed; cleared.");
            state.blocker = null;
        } else if (state.blocker.step != null
            && !(Number.isInteger(state.blocker.step) && state.blocker.step >= 1 && state.blocker.step <= state.steps.length)) {
            repairs.push(`blocker step ${JSON.stringify(state.blocker.step)} is out of range; kept as a mission-level blocker.`);
            state.blocker = { ...state.blocker, step: null };
        }
    } else {
        state.blocker = null;
    }

    if (!isObject(state.turn)) {
        repairs.push("turn was malformed; reset to idle.");
        state.turn = defaultTurn();
    } else {
        const turn = { ...state.turn };
        if (!TURN_STATES.includes(turn.state)) {
            repairs.push(`turn.state ${JSON.stringify(turn.state)} reset to "idle".`);
            turn.state = "idle";
        }
        if (turn.lastOutcome !== null && !TURN_OUTCOMES.includes(turn.lastOutcome)) {
            repairs.push(`turn.lastOutcome ${JSON.stringify(turn.lastOutcome)} cleared.`);
            turn.lastOutcome = null;
        }
        if (typeof turn.planChangedThisTurn !== "boolean") {
            turn.planChangedThisTurn = !!turn.planChangedThisTurn;
        }
        state.turn = turn;
    }

    if (!Array.isArray(state.activity)) {
        repairs.push("activity was not an array; reset to [].");
        state.activity = [];
    } else {
        const valid = state.activity.filter((a) => isObject(a) && typeof a.text === "string");
        if (valid.length !== state.activity.length) {
            repairs.push(`${state.activity.length - valid.length} malformed activity entries dropped.`);
        }
        state.activity = valid.slice(-MAX_ACTIVITY);
    }

    if (state.pastMissions === undefined) {
        state.pastMissions = [];
    } else if (!Array.isArray(state.pastMissions)) {
        repairs.push("pastMissions was not an array; reset to [].");
        state.pastMissions = [];
    } else {
        const kept = [];
        for (const [i, m] of state.pastMissions.entries()) {
            if (!isObject(m) || !Array.isArray(m.steps)) {
                repairs.push(`pastMissions[${i}] dropped: malformed.`);
                continue;
            }
            const progress = isObject(m.progress) && Number.isFinite(m.progress.done) && Number.isFinite(m.progress.total)
                ? m.progress
                : snapshotProgress(m.steps);
            if (progress !== m.progress) repairs.push(`pastMissions[${i}] progress recomputed.`);
            const steps = m.steps.map((step, j) => {
                if (!isObject(step)) return step;
                cleanStepEstimate(step, repairs, `pastMissions[${i}].steps[${j}]`);
                cleanSubSteps(step, repairs, `pastMissions[${i}].steps[${j}]`, true);
                return step;
            });
            kept.push({ ...m, steps, progress });
        }
        state.pastMissions = kept;
    }

    if (state.children !== undefined) {
        if (!Array.isArray(state.children)) {
            repairs.push("children was not an array; dropped.");
            delete state.children;
        } else {
            const valid = state.children.filter((c) => isObject(c) && typeof c.id === "string" && c.id);
            if (valid.length !== state.children.length) repairs.push("malformed child links dropped.");
            state.children = valid;
        }
    }

    if (state.parent !== undefined && state.parent !== null
        && !(isObject(state.parent) && typeof state.parent.sessionId === "string")) {
        repairs.push("parent link was malformed; dropped.");
        delete state.parent;
    }

    if (state.run !== undefined && state.run !== null) {
        const run = cleanRun(state.run, repairs, "configured run");
        if (run) state.run = run;
        else delete state.run;
    }
    if (state.runHistory !== undefined) {
        if (!Array.isArray(state.runHistory)) {
            repairs.push("runHistory was not an array; dropped.");
            delete state.runHistory;
        } else {
            const ids = new Set();
            const kept = [];
            for (const [index, entry] of state.runHistory.entries()) {
                const label = `runHistory[${index}]`;
                if (!hasRunId(entry) || !FINISHED_RUN_STATUSES.includes(entry.status) || ids.has(entry.id)) {
                    repairs.push(`${label} was not a unique finished run; dropped.`);
                    continue;
                }
                const run = cleanRun(entry, repairs, label);
                if (!run) continue;
                ids.add(run.id);
                kept.push(run);
            }
            if (kept.length > MAX_FINISHED_RUNS) repairs.push("runHistory exceeded the retention limit; oldest entries dropped.");
            state.runHistory = kept.slice(0, MAX_FINISHED_RUNS);
        }
    }

    cleanWorkItems(state, repairs);

    for (const key of ["createdAt", "updatedAt"]) {
        if (typeof state[key] !== "string") {
            repairs.push(`${key} was missing; set to now.`);
            state[key] = now;
        }
    }

    cleanPlanHistory(state, repairs);
    state.steps.forEach((step, i) => cleanPriorEvidence(step, repairs, `steps[${i}]`));

    return { state, repairs };
}

function cleanPriorEvidence(step, repairs, label) {
    if (step.priorEvidence !== undefined) {
        const valid = Array.isArray(step.priorEvidence)
            ? step.priorEvidence.filter((e) => isObject(e) && typeof e.evidence === "string" && e.evidence)
            : [];
        if (!Array.isArray(step.priorEvidence) || valid.length !== step.priorEvidence.length) {
            repairs.push(`${label}.priorEvidence contained malformed entries; dropped them.`);
        }
        if (valid.length) step.priorEvidence = valid;
        else delete step.priorEvidence;
    }
    step.subSteps?.forEach((sub, j) => cleanPriorEvidence(sub, repairs, `${label}.subSteps[${j}]`));
}

// Plan revisions: keep well-formed entries in strictly increasing revision
// order (bounded), keep planRevision in step with the latest one, and keep
// retired steps that still have a title.
function cleanPlanHistory(state, repairs) {
    if (state.planHistory !== undefined) {
        if (!Array.isArray(state.planHistory)) {
            repairs.push("planHistory was not an array; dropped.");
            delete state.planHistory;
        } else {
            const kept = [];
            for (const [i, entry] of state.planHistory.entries()) {
                const label = `planHistory[${i}]`;
                const previous = kept.at(-1)?.revision ?? 0;
                if (!isObject(entry) || !Number.isInteger(entry.revision) || entry.revision <= previous
                    || typeof entry.at !== "string" || !Array.isArray(entry.steps)
                    || (entry.mission !== null && typeof entry.mission !== "string")) {
                    repairs.push(`${label} was malformed or out of order; dropped.`);
                    continue;
                }
                const revision = { ...entry, steps: cleanSteps(entry.steps, repairs, `${label}.steps`) };
                if (!PLAN_CHANGE_SOURCES.includes(revision.source)) {
                    repairs.push(`${label}.source ${JSON.stringify(revision.source)} reset to "system".`);
                    revision.source = "system";
                }
                if (revision.blocker != null && !(isObject(revision.blocker) && typeof revision.blocker.reason === "string")) {
                    repairs.push(`${label}.blocker was malformed; cleared.`);
                    revision.blocker = null;
                }
                if (revision.diff != null && !isObject(revision.diff)) {
                    repairs.push(`${label}.diff was malformed; cleared.`);
                    revision.diff = null;
                } else if (revision.diff?.estimateChanged !== undefined) {
                    const changes = revision.diff.estimateChanged;
                    const valid = Array.isArray(changes) ? changes.filter((change) =>
                        isObject(change) && typeof change.title === "string"
                        && (change.from === null || isStepEstimate(change.from))
                        && (change.to === null || isStepEstimate(change.to))) : [];
                    if (!Array.isArray(changes) || valid.length !== changes.length) {
                        repairs.push(`${label}.diff.estimateChanged contained invalid estimates; dropped.`);
                    }
                    if (valid.length) revision.diff.estimateChanged = valid;
                    else delete revision.diff.estimateChanged;
                }
                kept.push(revision);
            }
            if (kept.length > MAX_PLAN_HISTORY) repairs.push("planHistory exceeded the retention limit; oldest revisions dropped.");
            state.planHistory = kept.slice(-MAX_PLAN_HISTORY);
        }
    }
    const latest = state.planHistory?.at(-1)?.revision;
    if (latest === undefined) {
        if (state.planRevision !== undefined) {
            repairs.push("planRevision had no history; dropped.");
            delete state.planRevision;
        }
    } else if (state.planRevision !== latest) {
        if (state.planRevision !== undefined) repairs.push(`planRevision reset to ${latest}.`);
        state.planRevision = latest;
    }
    if (state.retiredSteps !== undefined) {
        const valid = Array.isArray(state.retiredSteps)
            ? state.retiredSteps.filter((s) => isObject(s) && typeof s.title === "string" && s.title.trim())
            : [];
        if (!Array.isArray(state.retiredSteps) || valid.length !== state.retiredSteps.length) {
            repairs.push("retiredSteps contained malformed entries; dropped them.");
        }
        if (valid.length) state.retiredSteps = valid.slice(-MAX_RETIRED_STEPS);
        else delete state.retiredSteps;
    }
}

// ---- Work-item sync links (workitems.mjs) ----
// Link targets end up as `gh`/`az` arguments, so anything that does not match
// these shapes is dropped instead of being passed to a CLI.

export const WORK_ITEM_REPO_RE = /^[\w.-]+\/[\w.-]+$/;
export const WORK_ITEM_ADO_ORG_RE = /^https:\/\/(dev\.azure\.com\/[\w.-]+|[\w-]+\.visualstudio\.com)\/?$/;
export const WORK_ITEM_ADO_STATE_RE = /^[A-Za-z][\w .-]{0,40}$/;
export const WORK_ITEM_GITHUB_MODES = ["comment", "checklist"];
const MAX_WORK_ITEM_HINTS = 10;

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

function validGithubLink(link) {
    return isObject(link) && typeof link.repo === "string" && WORK_ITEM_REPO_RE.test(link.repo) && isPositiveInteger(link.number);
}

function validAdoLink(link) {
    return isObject(link) && isPositiveInteger(link.id)
        && (link.org === undefined || (typeof link.org === "string" && WORK_ITEM_ADO_ORG_RE.test(link.org)));
}

function cleanStepWorkItem(step, repairs, label) {
    if (step.workItem === undefined) return;
    const link = isObject(step.workItem) ? { ...step.workItem } : {};
    if (link.github !== undefined && !validGithubLink(link.github)) delete link.github;
    if (link.ado !== undefined && !validAdoLink(link.ado)) delete link.ado;
    const changed = !isObject(step.workItem) || Object.keys(link).length !== Object.keys(step.workItem).length;
    if (changed) repairs.push(`${label}.workItem had malformed links; dropped them.`);
    if (link.github || link.ado) step.workItem = link;
    else delete step.workItem;
}

function cleanWorkItems(state, repairs) {
    state.steps.forEach((step, i) => {
        cleanStepWorkItem(step, repairs, `steps[${i}]`);
        // Sub-steps are mirrored as nested task-list items but cannot carry their own links.
        step.subSteps?.forEach((sub, j) => {
            if (sub.workItem === undefined) return;
            repairs.push(`steps[${i}].subSteps[${j}].workItem dropped: sub-steps cannot be linked.`);
            delete sub.workItem;
        });
    });
    if (state.workItems === undefined) return;
    const wi = state.workItems;
    if (!isObject(wi)) {
        repairs.push("workItems was malformed; sync turned off.");
        delete state.workItems;
        state.steps.forEach((step) => delete step.workItem);
        return;
    }
    const next = { ...wi, enabled: wi.enabled !== false };
    if (next.github !== undefined && !(validGithubLink(next.github) && WORK_ITEM_GITHUB_MODES.includes(next.github.mode))) {
        repairs.push("workItems.github was malformed; dropped.");
        delete next.github;
    }
    if (next.github?.lastChecks !== undefined && !(Array.isArray(next.github.lastChecks)
        && next.github.lastChecks.every((c) => isObject(c) && typeof c.title === "string" && typeof c.checked === "boolean"
            && (c.sub === undefined || typeof c.sub === "string")))) {
        repairs.push("workItems.github.lastChecks was malformed; dropped.");
        next.github = { ...next.github };
        delete next.github.lastChecks;
    }
    if (next.ado !== undefined) {
        const states = next.ado?.states;
        if (!validAdoLink(next.ado) || !isObject(states)
            || !["pending", "active", "done"].every((key) => typeof states[key] === "string" && WORK_ITEM_ADO_STATE_RE.test(states[key]))) {
            repairs.push("workItems.ado was malformed; dropped.");
            delete next.ado;
        }
    }
    if (!next.github && !next.ado) {
        repairs.push("workItems has no valid link; sync turned off.");
        delete state.workItems;
        state.steps.forEach((step) => delete step.workItem);
        return;
    }
    if (next.minIntervalSeconds !== undefined && !(Number.isInteger(next.minIntervalSeconds) && next.minIntervalSeconds >= 10)) {
        repairs.push("workItems.minIntervalSeconds was invalid; reset to the default.");
        delete next.minIntervalSeconds;
    }
    if (next.hints !== undefined) {
        const valid = Array.isArray(next.hints) ? next.hints.filter((h) => isObject(h) && typeof h.text === "string" && h.text) : [];
        if (!Array.isArray(next.hints) || valid.length !== next.hints.length) repairs.push("malformed work-item hints dropped.");
        next.hints = valid.slice(-MAX_WORK_ITEM_HINTS);
    }
    for (const key of ["lastAttemptAt", "lastSyncAt"]) {
        if (next[key] !== undefined && typeof next[key] !== "string") {
            repairs.push(`workItems.${key} was invalid; cleared.`);
            delete next[key];
        }
    }
    state.workItems = next;
}
