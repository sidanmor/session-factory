// Extension: session-factory
// Per-session persistent mission flow (linear checklist) with a read-only progress canvas.
//
// Scaffolded with `extensions_manage scaffold kind=canvas`. extension.json
// declares the canvas and its actions; this entry point registers the canvas
// from that declaration (so the two cannot drift) and adds the mission-flow
// tools, hooks and event observers.
//
// extension.json intentionally omits `"initialization": "module"`: hooks and
// background event observers must not depend on request-driven activation, so
// this extension starts eagerly with the session.
//
// Module layout:
//   store.mjs        pure state transitions + JSON persistence (unit tested)
//   canvas-page.mjs  read-only HTML page rendered by the canvas
//   test/            node:test suite for store.mjs

import { createServer } from "node:http";
import { joinSession, createCanvas } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import {
    MissionFlowError,
    contextReminder,
    loadState,
    missionFilePath,
    recordPrompt,
    recordTurnEnd,
    saveState,
    setBlocker,
    setPlan,
    summarize,
    updateStep,
} from "./store.mjs";
import { renderPage } from "./canvas-page.mjs";

let session; // assigned once joinSession resolves
const servers = new Map(); // canvas instanceId -> { server, url }

// Serialize all read-modify-write cycles so hooks, events and tools never race.
let queue = Promise.resolve();
function withState(workspacePath, mutate) {
    const run = queue.then(async () => {
        const file = missionFilePath(workspacePath);
        const current = await loadState(file);
        const next = await mutate(current);
        if (next && next !== current) await saveState(file, next);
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

function asToolResult(state, headline) {
    const s = summarize(state);
    if (!s.exists) return `${headline}\nNo mission plan exists yet.`;
    const lines = [
        headline,
        `Mission: ${s.mission}`,
        `Progress: ${s.progress.done}/${s.progress.total} done`,
        `Active step: ${s.activeStep ? `${s.activeStep.number}. ${s.activeStep.title}` : "none"}`,
        `Blocker: ${s.blocker ? `${s.blocker.step ? `step ${s.blocker.step}: ` : ""}${s.blocker.reason}` : "none"}`,
        "Steps:",
        ...s.steps.map((st) => `  ${st.number}. [${st.status}] ${st.title}${st.evidence ? ` (evidence: ${st.evidence})` : ""}${st.note ? ` (note: ${st.note})` : ""}`),
    ];
    if (s.turn?.lastOutcome && s.turn.lastOutcome !== "completed") {
        lines.push(`Previous turn outcome: ${s.turn.lastOutcome}`);
    }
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
            "Create or revise this session's mission flow as one linear, ordered checklist. Revising keeps the status/evidence of steps whose titles are unchanged. Use when the user states a multi-step goal or the plan materially changes.",
        parameters: {
            type: "object",
            properties: {
                mission: { type: "string", description: "One-sentence mission for this session." },
                steps: {
                    type: "array",
                    items: { type: "string" },
                    description: "Ordered step titles (short, outcome-oriented). No branching or sub-steps.",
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
            "Set one step's status (pending | active | done | blocked). Only one step is active at a time. `done` REQUIRES `evidence` describing what you verified (tests run, file inspected, command output); never mark done just because a reply or summary claims it. `blocked` requires a `note`.",
        parameters: {
            type: "object",
            properties: {
                step: { type: "integer", minimum: 1, description: "1-based step number." },
                status: { type: "string", enum: ["pending", "active", "done", "blocked"] },
                evidence: { type: "string", description: "Required for done: concrete verification performed." },
                note: { type: "string", description: "Short note; required for blocked (the blocker reason)." },
            },
            required: ["step", "status"],
        },
        handler: toolHandler(async (ws, args) => {
            const next = await withState(ws, (cur) => updateStep(cur, args));
            return asToolResult(next, `Step ${args.step} updated.`);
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
];

// Activity tracking only writes when a mission already exists, so sessions
// that never use the mission flow get no state file.
async function trackPrompt(prompt) {
    const ws = workspaceOrNull(session);
    if (!ws) return undefined;
    const next = await withState(ws, (cur) => (cur?.mission ? recordPrompt(cur, prompt) : cur));
    return contextReminder(next);
}

let pendingOutcome = null;
function trackTurnEnd(outcome, detail) {
    const ws = workspaceOrNull(session);
    if (!ws) return;
    withState(ws, (cur) =>
        cur?.mission && cur.turn?.state === "running" ? recordTurnEnd(cur, { outcome, detail }) : cur,
    ).catch((err) => session?.log(`session-factory: failed to record turn end: ${err.message}`, { level: "warning" }));
}

async function startServer(getWorkspace) {
    const server = createServer(async (req, res) => {
        try {
            if (req.url?.startsWith("/state")) {
                const ws = getWorkspace();
                const state = ws ? await loadState(missionFilePath(ws)) : null;
                res.setHeader("Content-Type", "application/json; charset=utf-8");
                res.setHeader("Cache-Control", "no-store");
                res.end(JSON.stringify(summarize(state)));
                return;
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(renderPage());
        } catch (err) {
            res.statusCode = 500;
            res.end(String(err?.message ?? err));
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
            onUserPromptSubmitted: async (input) => {
                const reminder = await trackPrompt(input.prompt);
                return reminder ? { additionalContext: reminder } : undefined;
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
                let entry = servers.get(ctx.instanceId);
                if (!entry) {
                    const live = ctx.session;
                    entry = await startServer(() => workspaceOrNull(live) ?? workspaceOrNull(session));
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

// Turn lifecycle. Only root-agent events count (sub-agent events carry agentId).
session.on("abort", (event) => {
    if (event.agentId) return;
    pendingOutcome = { outcome: "interrupted", detail: event.data?.reason };
});
session.on("session.error", (event) => {
    if (event.agentId) return;
    pendingOutcome ??= { outcome: "error", detail: event.data?.errorType };
});
session.on("session.idle", (event) => {
    if (event.agentId) return;
    const result = pendingOutcome ?? (event.data?.aborted ? { outcome: "interrupted" } : { outcome: "completed" });
    pendingOutcome = null;
    trackTurnEnd(result.outcome, result.detail);
});
