// Cross-session dashboard: scan the session-state root for sessions that have a
// mission-flow file and summarize each one. Reads only; never writes.

import { readdir, readFile, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { loadState, missionFilePath, progress, activeStep, stalledStep, childIds } from "./store.mjs";
import { findRepoRoot } from "./configurations.mjs";
import { aggregateAnalytics, analyticsSample } from "./analytics.mjs";

const CONCURRENCY = 64;
const CACHE_MS = 15_000;
let cache = null;
const exec = promisify(execFile);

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

export async function workspaceMetadata(dir) {
    try {
        const yaml = await readFile(join(dir, "workspace.yaml"), "utf-8");
        const field = (key) => yaml.match(new RegExp(`^${key}:[ \\t]*(.+)$`, "m"))?.[1]
            .trim().replace(/^["']|["']$/g, "") || null;
        return { name: field("name"), cwd: field("cwd") };
    } catch {
        return { name: null, cwd: null };
    }
}

export async function sessionName(dir) {
    return (await workspaceMetadata(dir)).name;
}

async function repositoryName(repoRoot) {
    try {
        const { stdout } = await exec("git", ["config", "--local", "--no-includes", "--get", "remote.origin.url"],
            { cwd: repoRoot, timeout: 2000, windowsHide: true });
        const remote = stdout.trim();
        if (/^[a-z]:/i.test(remote)) return null;
        const scp = remote.match(/^(?:[^@/:]+@)?([\w.-]+):([^/\\].+)$/);
        const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
        if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null;
        const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
        if (!path.includes("/")) return null;
        return url.hostname === "github.com" ? path.toLowerCase() : `${url.host}/${path}`;
    } catch {
        // Older workspaces may have no checkout or no usable origin.
        return null;
    }
}

async function readSessionStates(root, project, { includeRuns = false } = {}) {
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
        if (!state?.mission && !(includeRuns && (state?.run || state?.runHistory?.length))) return null;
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

async function collectSessions(root, now) {
    const found = await readSessionStates(root, async (state, id, dir) => {
        const { name, cwd } = await workspaceMetadata(dir);
        const sample = analyticsSample(state, null);
        if (!state.mission) return { sample, cwd };
        const active = activeStep(state);
        const stalled = stalledStep(state);
        return { sample, cwd, session: {
            id,
            name,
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
        } };
    }, { includeRuns: true }) ?? [];
    const sessions = found.flatMap(({ session }) => session ? [session] : [])
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { sessions, rows: found, scannedAt: new Date(now).toISOString() };
}

async function resolveSamples(rows) {
    const roots = new Map();
    const repositories = new Map();
    return mapLimit(rows, CONCURRENCY, async ({ cwd, sample }) => {
        if (!cwd || !isAbsolute(cwd)) return sample;
        if (!roots.has(cwd)) roots.set(cwd, findRepoRoot(cwd));
        const root = await roots.get(cwd);
        if (!root) return sample;
        if (!repositories.has(root)) repositories.set(root, repositoryName(root));
        return { ...sample, repository: await repositories.get(root) };
    });
}

export async function scanSessions(root, { currentSessionId, force = false, now = Date.now(), analytics } = {}) {
    if (force || !cache || cache.root !== root || now - cache.at >= CACHE_MS) {
        const pending = collectSessions(root, now).catch((err) => {
            if (cache?.pending === pending) cache = null;
            throw err;
        });
        cache = { root, at: now, pending };
    }
    const scan = cache;
    const { sessions, rows, scannedAt } = await scan.pending;
    if (analytics) scan.samples ??= resolveSamples(rows);
    return {
        sessions: sessions.map((session) => ({ ...session, current: session.id === currentSessionId })),
        scannedAt,
        ...(analytics ? { analytics: aggregateAnalytics(await scan.samples, analytics) } : {}),
    };
}
