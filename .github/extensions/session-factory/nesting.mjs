// Nested sessions: detect parent/child links from runtime events and read each
// child's live mission flow from its session-state folder. Reads only.

import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { activeStep, childIds, loadState, missionFilePath, progress } from "./store.mjs";
import { sessionName } from "./dashboard.mjs";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const RESULT_ID_RE = new RegExp(`\\(id: (${UUID})\\)`, "i");
const RESULT_NAME_RE = /session "([^"\n]+)"/i;
const SOURCE_RE = new RegExp(`^agent-(${UUID})$`, "i");
export const CHILD_TOOLS = new Set(["create_session", "open_pr_session", "open_issue_session", "fork_session"]);
const CACHE_MS = 3_000;

/** `{ id, name? }` for a successful session-creating tool result, else null. */
export function parseChildSession(toolName, resultText) {
    if (!CHILD_TOOLS.has(toolName)) return null;
    const text = String(resultText ?? "");
    const id = text.match(RESULT_ID_RE)?.[1]?.toLowerCase();
    if (!id) return null;
    const name = text.match(RESULT_NAME_RE)?.[1];
    return name ? { id, name } : { id };
}

/**
 * The sending session id for a message another session's agent delivered
 * (`agent-<id>`); null for user prompts and app notifications such as
 * `agent-workspace-<id>`.
 */
export function agentSourceId(source) {
    return String(source ?? "").match(SOURCE_RE)?.[1]?.toLowerCase() ?? null;
}

/** blocked > running > done > idle, or unavailable without a flow file. */
export function childStatus(state) {
    if (!state) return "unavailable";
    if (state.blocker) return "blocked";
    if (state.turn?.state === "running") return "running";
    const { done, total } = progress(state);
    if (total > 0 && done === total) return "done";
    return "idle";
}

async function readChild(root, id) {
    const dir = join(root, id);
    const state = await loadState(missionFilePath(dir), { onWarning: () => {} }).catch(() => null);
    const name = await sessionName(dir);
    if (!state?.mission) return { id, name, available: false, status: "unavailable" };
    const active = activeStep(state);
    return {
        id,
        name,
        available: true,
        status: childStatus(state),
        mission: state.mission,
        draft: !!state.draft,
        progress: progress(state),
        activeStep: active ? { number: active.number, title: active.title } : null,
        blocker: state.blocker ? { reason: state.blocker.reason } : null,
        steps: (state.steps ?? []).map((s) => ({ title: s.title, status: s.status })),
        nested: (state.steps ?? []).reduce((n, s) => n + (s.children?.length ?? 0), 0) + (state.children?.length ?? 0),
        updatedAt: state.updatedAt,
    };
}

let cache = null;
/**
 * Whether the canvas may open session `id`: a child this session recorded, or
 * any session with a mission-flow file (the ones All Sessions lists).
 */
export async function canOpenSession(ws, id) {
    const target = String(id ?? "").toLowerCase();
    if (!new RegExp(`^${UUID}$`, "i").test(target)) return false;
    const own = await loadState(missionFilePath(ws)).catch(() => null);
    if (childIds(own).includes(target)) return true;
    try {
        await stat(missionFilePath(join(dirname(ws), target)));
        return true;
    } catch {
        return false;
    }
}

/** Live summaries keyed by child id, read from sibling session folders. */
export async function readChildren(root, ids, { now = Date.now(), force = false } = {}) {
    const key = `${root}|${ids.join(",")}`;
    if (!force && cache?.key === key && now - cache.at < CACHE_MS) return cache.result;
    const entries = await Promise.all(ids.map((id) => readChild(root, id)));
    const result = Object.fromEntries(entries.map((e) => [e.id, e]));
    cache = { key, at: now, result };
    return result;
}
