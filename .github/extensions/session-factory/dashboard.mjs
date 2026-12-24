// Cross-session dashboard: scan the session-state root for sessions that have a
// mission-flow file and summarize each one. Reads only; never writes.

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { loadState, missionFilePath, progress, activeStep, stalledStep, childIds } from "./store.mjs";

const CONCURRENCY = 64;
const CACHE_MS = 15_000;
let cache = null;

async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (next < items.length) {
                const i = next++;
                out[i] = await fn(items[i]);
            }
        }),
    );
    return out;
}

export async function sessionName(dir) {
    try {
        const yaml = await readFile(join(dir, "workspace.yaml"), "utf-8");
        const match = yaml.match(/^name:\s*(.+)$/m);
        return match ? match[1].trim().replace(/^["']|["']$/g, "") : null;
    } catch {
        return null;
    }
}

async function readSessionStates(root, project) {
    let entries;
    try {
        entries = await readdir(root, { withFileTypes: true });
    } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
    }
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => join(root, e.name));
    const found = await mapLimit(dirs, CONCURRENCY, async (dir) => {
        const file = missionFilePath(dir);
        try {
            await stat(file);
        } catch {
            return null;
        }
        const state = await loadState(file, { onWarning: () => {} }).catch(() => null);
        if (!state?.mission) return null;
        const id = dir.split(/[\\/]/).pop();
        return project(state, id, dir);
    });
    return found.filter(Boolean);
}

export async function scanMissionHistory(root, { currentSessionId } = {}) {
    const timing = ({ title, status, startedAt, finishedAt }) => ({ title, status, startedAt, finishedAt });
    const sessions = await readSessionStates(root, (state, id) => [
        ...(Array.isArray(state.pastMissions) ? state.pastMissions : []),
        ...(id === currentSessionId ? [] : [state]),
    ].filter((mission) => !mission?.draft && Array.isArray(mission?.steps))
        .map(({ steps }) => ({ steps: steps.map((step) => ({
            ...timing(step), estimateMinutes: step.estimateMinutes, subSteps: step.subSteps?.map(timing),
        })) })));
    return sessions?.flat() ?? [];
}

export async function scanSessions(root, { currentSessionId, force = false, now = Date.now() } = {}) {
    if (!force && cache && cache.root === root && now - cache.at < CACHE_MS) return cache.result;
    const found = await readSessionStates(root, async (state, id, dir) => {
        const active = activeStep(state);
        const stalled = stalledStep(state);
        return {
            id,
            name: (await sessionName(dir)) ?? null,
            current: id === currentSessionId,
            mission: state.mission,
            draft: !!state.draft,
            progress: progress(state),
            pastMissions: state.pastMissions?.length ?? 0,
            activeStep: active ? { number: active.number, title: active.title } : null,
            blocker: state.blocker ? { reason: state.blocker.reason } : null,
            stalled: stalled ? { number: stalled.number, idleTurns: stalled.idleTurns } : null,
            turn: state.turn?.state ?? "idle",
            parent: state.parent?.sessionId ?? null,
            children: childIds(state),
            updatedAt: state.updatedAt,
        };
    });
    if (!found) return { sessions: [], scannedAt: new Date(now).toISOString() };
    const sessions = found.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const result = { sessions, scannedAt: new Date(now).toISOString() };
    cache = { root, at: now, result };
    return result;
}
