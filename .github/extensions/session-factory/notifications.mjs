import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stalledStep } from "./store.mjs";

const runCommand = promisify(execFile);
const TITLE = "Session Factory";
const DELIVERY_TIMEOUT = 5000;
const MESSAGES = Object.freeze({
    stalled: "A mission step has stalled. Open Session Flow for details.",
    blocker: "A mission blocker was set. Open Session Flow for details.",
    approval: "A configured run is waiting for approval. Open Session Flow to review it.",
    failure: "A configured run stage failed. Open Session Flow for details.",
});

// Compare saved transitions, not current status alone. Ongoing conditions do not
// replay on subsequent writes or reload; a new stall, blocker or attempt can alert again.
export function notificationEvents(previous, next) {
    const events = [];
    const stalled = stalledStep(next);
    const priorStall = stalledStep(previous);
    if (stalled && (stalled.title.toLowerCase() !== priorStall?.title.toLowerCase() || stalled.startedAt !== priorStall?.startedAt)) {
        events.push("stalled");
    }
    const blockedTitle = (state) => state?.steps?.[state.blocker?.step - 1]?.title.toLowerCase();
    if (next.blocker && (next.blocker.reason !== previous?.blocker?.reason || blockedTitle(next) !== blockedTitle(previous))) {
        events.push("blocker");
    }
    const run = next.run;
    const priorRun = previous?.run?.id === run?.id ? previous?.run : null;
    if (run?.status === "awaiting_approval" && (
        priorRun?.status !== "awaiting_approval" || run.currentStageId !== priorRun.currentStageId
    )) {
        events.push("approval");
    }
    if ((run?.retryHistory?.length ?? 0) > (priorRun?.retryHistory?.length ?? 0)) {
        events.push("failure");
    }
    return events;
}

const WINDOWS_TOAST = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null
[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null
[Windows.UI.Notifications.ToastTemplateType, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
$text.Item(0).InnerText = 'Session Factory'
$text.Item(1).InnerText = $env:SESSION_FACTORY_TOAST
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
`.trim();

export function desktopNotifier({ platform = process.platform, exec = runCommand } = {}) {
    return ({ text }) => {
        const options = { timeout: DELIVERY_TIMEOUT, windowsHide: true };
        switch (platform) {
            case "win32":
                return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TOAST], {
                    ...options, env: { ...process.env, SESSION_FACTORY_TOAST: text },
                });
            case "darwin":
                return exec("osascript", ["-e", "on run argv", "-e",
                    "display notification (item 1 of argv) with title (item 2 of argv)", "-e", "end run", text, TITLE], options);
            case "linux":
                return exec("notify-send", ["--", TITLE, text], options);
            default:
                throw new Error("Unsupported desktop notification platform");
        }
    };
}

export function webhookNotifier(url, fetchImpl = globalThis.fetch) {
    return async ({ text }) => {
        const response = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(DELIVERY_TIMEOUT),
            body: JSON.stringify({
                type: "message",
                attachments: [{
                    contentType: "application/vnd.microsoft.card.adaptive",
                    content: {
                        type: "AdaptiveCard", version: "1.2",
                        body: [
                            { type: "TextBlock", text: TITLE, weight: "Bolder" },
                            { type: "TextBlock", text, wrap: true },
                        ],
                    },
                }],
            }),
        });
        const status = response.status;
        if (response.body) await response.body.cancel();
        if (!response.ok) throw new Error(`Webhook returned HTTP ${status}`);
    };
}

export async function notifyTransitions(previous, next, {
    loadSettings,
    desktop = desktopNotifier(),
    webhook = webhookNotifier,
    warn = () => {},
}) {
    try {
        const events = notificationEvents(previous, next);
        if (!events.length) return;
        const settings = await loadSettings();
        const channels = [];
        if (settings.notifyDesktop) channels.push(["desktop", () => desktop]);
        if (settings.notifyWebhook && settings.webhookUrl) {
            channels.push(["webhook", () => webhook(settings.webhookUrl)]);
        }
        await Promise.all(events.flatMap((event) => channels.map(async ([name, create]) => {
            try {
                await create()({ event, text: MESSAGES[event] });
            } catch {
                // Errors from transports may contain credentials (including the webhook URL).
                await warn(`session-factory: ${name} notification delivery failed (${event}).`);
            }
        })));
    } catch {
        // Logging is itself best-effort; never leak a rejected notification promise.
        try {
            await warn("session-factory: could not dispatch notifications.");
        } catch {
            // Nothing else can report this without affecting the session.
        }
    }
}
