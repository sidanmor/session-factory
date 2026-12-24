import { isRecommendedOptionTimeout } from "./settings.mjs";

export const PLAN_REQUESTED = "exit_plan_mode.requested";
const ACTIONS = new Set(["interactive", "autopilot", "autopilot_fleet", "exit_only"]);

export function trackRecommendedOption(session, loadSettings, {
    now = Date.now, schedule = setTimeout, unschedule = clearTimeout,
} = {}) {
    const ui = session.rpc?.ui;
    if (typeof ui?.handlePendingExitPlanMode !== "function") {
        return { deadline: () => null };
    }

    let pending;
    function clear() {
        if (pending?.timer !== undefined) unschedule(pending.timer);
        pending = undefined;
    }
    const warn = (err) => session.log(`session-factory: could not select the recommended option: ${err.message}`, { level: "warning" });

    session.on(PLAN_REQUESTED, (event) => {
        if (event.agentId) return;
        const { requestId, recommendedAction, actions } = event.data ?? {};
        if (!requestId || pending?.requestId === requestId) return;
        clear();
        if (!ACTIONS.has(recommendedAction) || !Array.isArray(actions) || !actions.includes(recommendedAction)) return;
        const receivedAt = now();
        const request = { requestId };
        pending = request;

        Promise.resolve().then(loadSettings).then(({ recommendedOptionTimeoutSeconds: seconds }) => {
            if (pending !== request || !isRecommendedOptionTimeout(seconds) || seconds === 0) return;
            request.deadline = receivedAt + seconds * 1000;
            request.timer = schedule(async () => {
                if (pending !== request) return;
                request.deadline = null;
                try {
                    const result = await ui.handlePendingExitPlanMode({
                        requestId,
                        response: { approved: true, selectedAction: recommendedAction, autoApproveEdits: false },
                    });
                    if (result.success) {
                        session.log(`session-factory: automatically selected ${recommendedAction} for plan request ${requestId} after ${seconds}s.`);
                    }
                } catch (err) {
                    warn(err);
                }
            }, Math.max(0, request.deadline - now()));
        }).catch(warn);
    });
    session.on("exit_plan_mode.completed", (event) => {
        if (!event.agentId && pending?.requestId === event.data?.requestId) clear();
    });
    for (const eventType of ["abort", "session.error", "session.idle"]) {
        session.on(eventType, (event) => { if (!event.agentId) clear(); });
    }

    return { deadline: () => pending?.deadline ?? null };
}
