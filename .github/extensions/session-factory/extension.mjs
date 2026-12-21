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
//   settings.mjs     global user settings (automatic mission flow, default view)
//   canvas-page.mjs  HTML page rendered by the canvas
//   test/            node:test suite

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { joinSession, createCanvas } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import {
    MissionFlowError,
    contextReminder,
    createDraft,
    loadState,
    missionFilePath,
    needsPlan,
    recordPrompt,
    recordTurnEnd,
    saveState,
    setBlocker,
    setPlan,
    summarize,
    summarizeSession,
    updateStep,
} from "./store.mjs";
import { SCOPES, VIEWS, loadSettings, saveSettings } from "./settings.mjs";
import { renderPage } from "./canvas-page.mjs";

const CANVAS_INSTANCE_ID = "session-factory-mission-flow";
const NUDGE_PREFIX = "[Session Factory]";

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
            "Create or revise the current mission as one linear checklist. Revising keeps status and evidence for unchanged step titles. For a distinct goal, set newMission to true to archive the previous plan in Full Session.",
        parameters: {
            type: "object",
            properties: {
                mission: { type: "string", description: "One-sentence mission for this session." },
                newMission: { type: "boolean", description: "True for a distinct goal; omit for a revision of the current mission." },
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

// User prompts already in this session, oldest first. Excludes hidden skill
// injections, inter-agent prompts, autopilot continuations and our own nudges.
async function readUserRequests(s) {
    const events = await s.getEvents();
    return events
        .filter((e) => e.type === "user.message" && !e.agentId)
        .filter((e) => (!e.data?.source || e.data.source === "user") && !e.data?.isAutopilotContinuation)
        .map((e) => ({ at: e.timestamp, text: String(e.data?.content ?? "") }))
        .filter(({ text }) => text.trim() && !text.startsWith(NUDGE_PREFIX));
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
        return draft ?? cur;
    });
}

// Activity tracking writes without automatic mode only when a mission already
// exists, so sessions that never use the mission flow get no state file.
async function trackPrompt(prompt) {
    const ws = workspaceOrNull(session);
    if (!ws || String(prompt ?? "").startsWith(NUDGE_PREFIX)) return undefined;
    const { autoMissionFlow: auto } = await loadSettings();
    const next = auto
        ? await ensureDraft(session, prompt)
        : await withState(ws, (cur) => (cur?.mission ? recordPrompt(cur, prompt) : cur));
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
    await withState(ws, (cur) => {
        if (!cur?.mission || !needsPlan(cur) || cur.planNudged) return cur;
        nudge = true;
        return { ...cur, planNudged: true };
    });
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

async function startAutomatic(s) {
    const { autoMissionFlow } = await loadSettings();
    if (!autoMissionFlow) return;
    await ensureDraft(s).catch((err) =>
        s.log(`session-factory: could not create the mission draft: ${err.message}`, { level: "warning" }),
    );
    await autoOpenCanvas(s);
}

let pendingOutcome = null;
function trackTurnEnd(outcome, detail) {
    const ws = workspaceOrNull(session);
    if (!ws) return;
    withState(ws, (cur) =>
        cur?.mission && cur.turn?.state === "running" ? recordTurnEnd(cur, { outcome, detail }) : cur,
    ).catch((err) => session?.log(`session-factory: failed to record turn end: ${err.message}`, { level: "warning" }));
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

async function startServer(getSession) {
    // Writes need this per-server token, which only the served page knows.
    const token = randomBytes(16).toString("hex");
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
            if (req.url === "/session-flow" && req.method === "GET") {
                if (req.headers["x-session-factory-token"] !== token) {
                    sendJson(403, { error: "forbidden" });
                    return;
                }
                const state = ws ? await loadState(missionFilePath(ws)) : null;
                sendJson(200, {
                    ...summarizeSession(state, live ? await sessionRequests(live) : []),
                    settings: await loadSettings(),
                });
                return;
            }
            if (req.url?.startsWith("/state")) {
                const state = ws ? await loadState(missionFilePath(ws)) : null;
                sendJson(200, { ...summarize(state), settings: await loadSettings() });
                return;
            }
            if (req.url?.startsWith("/settings")) {
                if (req.method !== "POST") {
                    sendJson(200, await loadSettings());
                    return;
                }
                if (req.headers["x-session-factory-token"] !== token) {
                    sendJson(403, { error: "forbidden" });
                    return;
                }
                const body = await readJsonBody(req);
                const patch = {};
                if ("autoMissionFlow" in body) {
                    if (typeof body.autoMissionFlow !== "boolean") {
                        sendJson(400, { error: "autoMissionFlow must be a boolean" });
                        return;
                    }
                    patch.autoMissionFlow = body.autoMissionFlow;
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
                if (Object.keys(patch).length === 0) {
                    sendJson(400, { error: "no supported setting in request" });
                    return;
                }
                const next = await saveSettings(patch);
                if (patch.autoMissionFlow && live) {
                    ensureDraft(live).catch((err) =>
                        live.log(`session-factory: could not create the mission draft: ${err.message}`, { level: "warning" }),
                    );
                }
                sendJson(200, next);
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
            onUserPromptSubmitted: async (input) => {
                const reminder = await trackPrompt(input.prompt);
                return reminder ? { additionalContext: reminder } : undefined;
            },
            onAgentStop: async (input) => nudgeIfNoPlan(input),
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
                    entry = await startServer(() => (workspaceOrNull(live) ? live : session));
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
session.on("user.message", () => { requestsCache = undefined; });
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

// Automatic mode: draft a mission from existing prompts and show the canvas
// in every session, new or resumed. Not awaited so startup is never delayed.
startAutomatic(session).catch(() => {});
