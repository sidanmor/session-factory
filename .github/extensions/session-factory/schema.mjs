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

export const STATE_VERSION = 1;
export const SCHEMA_VERSION = 2;
export const STEP_STATUSES = ["pending", "active", "done", "blocked", "skipped"];
export const TURN_OUTCOMES = ["completed", "interrupted", "error"];
export const TURN_STATES = ["idle", "running"];
export const MAX_ACTIVITY = 40;

/** Thrown when a file cannot be repaired and must be quarantined. */
export class SchemaError extends Error {}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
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

function cleanSteps(steps, repairs, label) {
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
        kept.push(step);
    }
    return kept;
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
            kept.push({ ...m, progress });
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
        if (!isObject(state.run) || !Array.isArray(state.run.stages)) {
            repairs.push("configured run was malformed; dropped.");
            delete state.run;
        } else {
            const run = { ...state.run };
            for (const key of ["retryHistory", "history"]) {
                if (!Array.isArray(run[key])) {
                    repairs.push(`run.${key} was not an array; reset to [].`);
                    run[key] = [];
                }
            }
            const stages = run.stages.filter((s) => isObject(s) && typeof s.id === "string");
            if (stages.length !== run.stages.length) repairs.push("malformed configured-run stages dropped.");
            run.stages = stages.map((s) => (Array.isArray(s.attemptHistory) ? s : { ...s, attemptHistory: [] }));
            state.run = run;
        }
    }

    for (const key of ["createdAt", "updatedAt"]) {
        if (typeof state[key] !== "string") {
            repairs.push(`${key} was missing; set to now.`);
            state[key] = now;
        }
    }

    return { state, repairs };
}
