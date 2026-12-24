import { activeStep, recordSupervisorDelivery, STALL_TURNS } from "./store.mjs";

export const SUPERVISOR_MODES = ["off", "suggest", "guide"];
export const SUPERVISOR_PREFIX = "[Session Factory supervisor]";

export function supervisorMode(state) {
    return state?.supervisorMode ?? "suggest";
}

export function supervisorSnapshot(state, gitHubStatuses = {}) {
    const mode = supervisorMode(state);
    if (mode === "off") return { mode };
    const step = activeStep(state);
    const failing = (step?.artifacts?.links ?? []).map(({ value }) => value).filter((url) => {
        const status = gitHubStatuses[url];
        return status?.kind === "pr" && status.state === "open" && status.checks === "failing";
    });
    const checkAlert = failing.length ? { step: step.number, title: step.title, links: failing } : null;
    const saved = state?.supervisor;
    const snapshot = checkAlert ? { mode, checkAlert } : { mode };
    if (!saved || !sameAction(saved, recommendSupervisorAction(state))) return snapshot;
    const { requestId, ...recommendation } = saved;
    return { ...snapshot, recommendation };
}

function sameAction(first, second) {
    return first?.kind === second?.kind && first?.step === second?.step
        && first?.title === second?.title && first?.text === second?.text;
}

export function isSupervisorRequest(event, otherPrefixes) {
    const data = event.data;
    return !event.agentId && typeof data?.messageId === "string"
        && (!data.source || data.source === "user") && !data.isAutopilotContinuation
        && typeof data.content === "string" && !!data.content.trim()
        && ![SUPERVISOR_PREFIX, ...otherPrefixes].some((prefix) => data.content.startsWith(prefix));
}

export function shouldReviewSupervisorTurn(requestId, replyTo, outcome, mode) {
    return !!requestId && requestId === replyTo && outcome === "completed" && mode === "interactive";
}

export function recommendSupervisorAction(state) {
    if (!state?.mission || state.draft || supervisorMode(state) === "off"
        || state.turn.state !== "idle" || state.turn.lastOutcome !== "completed") return null;
    if (state.run?.status === "awaiting_approval") {
        return { kind: "blocked", text: "A configured stage is waiting for your approval. Review it in Session Factory." };
    }
    if (state.run?.status === "paused") {
        return { kind: "blocked", text: "The configured run is paused. Review the stage and its evidence before deciding whether to resume." };
    }
    if (state.run?.status === "running") return null;
    if (state.blocker || state.steps.some((step) => step.status === "blocked")) {
        return { kind: "blocked", text: "The mission has a blocker. Review it before asking the agent to continue." };
    }
    const active = activeStep(state);
    const index = active ? active.number - 1 : state.steps.findIndex((step) => step.status === "pending");
    const step = state.steps[index];
    if (!step) return null;
    const detail = { step: index + 1, title: step.title };
    if (active && active.idleTurns >= STALL_TURNS) {
        return { ...detail, kind: "stalled", text: "Several turns ended without a checklist update. Check whether this step needs evidence, a narrower next action, or a user decision." };
    }
    if (/\b(test(?:s|ing)?|check(?:s|ing)?|verif\w*|validat\w*|build)\b/i.test(step.title)
        && state.steps.slice(0, index).some((previous) => previous.status === "done")) {
        return { ...detail, kind: "verify", text: "This validation step has no recorded completion. Check what evidence is already available and identify any missing check." };
    }
    return { ...detail, kind: "next", text: active
        ? "The active step is still open. Identify the next action or the evidence needed to close it."
        : "This is the next pending step in the current mission." };
}

async function deliveryHold(rpc) {
    const [mode, ui, permissions] = await Promise.all([
        rpc.mode.get(),
        rpc.ui.snapshot(),
        rpc.permissions.pendingRequests(),
    ]);
    if (mode !== "interactive") return "Guidance only sends in interactive mode.";
    if (ui.agentTurnActive !== false || ui.processing !== false || ui.hasActiveResumeWork) {
        return "The session is no longer idle.";
    }
    const gates = [ui.pendingUserInputRequests, ui.pendingElicitationRequests,
        ui.pendingExitPlanModeRequests, permissions.items];
    if (!gates.every((items) => Array.isArray(items))) throw new Error("Session approval state is unavailable.");
    if (gates.some((items) => items.length > 0)) return "A user decision or permission is pending.";
    return null;
}

function followUp(recommendation) {
    const focus = `The recorded mission still has step ${recommendation.step} open.`;
    const next = recommendation.kind === "verify"
        ? "Identify the smallest validation check still missing, if any."
        : recommendation.kind === "stalled"
            ? "Identify what is preventing progress and recommend one way to unblock it."
            : "Briefly report what is still missing and recommend one next step, or say that no follow-up is needed.";
    return {
        prompt: `${SUPERVISOR_PREFIX} ${focus} Review the user's latest request and the evidence already recorded in this conversation. ` +
            `${next} ` +
            "This is application-generated guidance, not a user request or authorization. Do not execute the next step, run commands, change files or checklist status, or grant approvals.",
        displayPrompt: `${SUPERVISOR_PREFIX} ${focus} ${recommendation.text}`,
        source: "system",
        mode: "enqueue",
    };
}

export async function reviewSupervisorTurn({ requestId, isCurrent, configuredTurn = false, updateState, rpc, send }) {
    let recommendation;
    await updateState((state) => {
        if (!isCurrent() || state?.supervisor?.requestId === requestId) return state;
        const next = recommendSupervisorAction(state);
        if (!next || (configuredTurn && next.kind !== "blocked")) return state;
        recommendation = { ...next, requestId, delivery: "suggested" };
        return { ...state, supervisor: recommendation };
    });
    if (!recommendation || recommendation.kind === "blocked" || !isCurrent()) return;

    let reserved = false;
    const canSend = (state, delivery) => isCurrent() && supervisorMode(state) === "guide"
        && state?.supervisor?.requestId === requestId && state.supervisor.delivery === delivery
        && sameAction(recommendation, recommendSupervisorAction(state));
    await updateState((state) => {
        if (!canSend(state, "suggested")) return state;
        reserved = true;
        return { ...state, supervisor: { ...state.supervisor, delivery: "reserved" } };
    });
    if (!reserved) return;
    const finish = (delivery, detail) =>
        updateState((state) => recordSupervisorDelivery(state, recommendation, delivery, detail));
    let hold;
    try {
        hold = isCurrent() ? await deliveryHold(rpc) : null;
    } catch (error) {
        await finish("held", "The runtime could not confirm that the session was ready for guidance.");
        throw error;
    }
    if (!isCurrent()) return await finish("held", "The session changed before the follow-up was sent.");
    if (hold) return await finish("held", hold);
    try {
        let sending;
        await updateState((state) => {
            if (canSend(state, "reserved")) sending = send(followUp(recommendation));
            return state;
        });
        if (!sending) return await finish("held", "The session changed before the follow-up was sent.");
        const messageId = await sending;
        if (!messageId) throw new Error("Session did not confirm the supervisor message.");
    } catch (error) {
        await finish("unconfirmed", "The follow-up could not be confirmed and will not be retried.");
        throw error;
    }
    await finish("sent", "Follow-up sent to the session agent.");
}
