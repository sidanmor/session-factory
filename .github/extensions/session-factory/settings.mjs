// Global Session Factory settings, shared by every session for this user.
// Stored under $COPILOT_HOME/extensions/session-factory/artifacts/ so the
// choice follows the user rather than one session or repository.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VIEWS = Object.freeze(["list", "graph", "timeline"]);
export const SCOPES = Object.freeze(["mission", "session", "factory", "dashboard"]);
export const MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS = Math.floor(0x7fffffff / 1000);
export const DEFAULT_SETTINGS = Object.freeze({
    autoMissionFlow: true,
    autoAnswerRecommendedChoices: true,
    decisionTimeoutSeconds: 60,
    recommendedOptionTimeoutSeconds: 60,
    defaultView: "list",
    defaultScope: "mission",
});

export function isValidDecisionTimeoutSeconds(value) {
    return Number.isInteger(value) && value >= 1 && value <= 86400;
}

export function isRecommendedOptionTimeout(value) {
    return Number.isInteger(value) && value >= 0 && value <= MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS;
}

export function settingsFilePath(copilotHome = process.env.COPILOT_HOME || join(homedir(), ".copilot")) {
    return join(copilotHome, "extensions", "session-factory", "artifacts", "settings.json");
}

export function normalizeSettings(raw, base = DEFAULT_SETTINGS) {
    const out = { ...base };
    if (raw && typeof raw.autoMissionFlow === "boolean") out.autoMissionFlow = raw.autoMissionFlow;
    if (raw && typeof raw.autoAnswerRecommendedChoices === "boolean") {
        out.autoAnswerRecommendedChoices = raw.autoAnswerRecommendedChoices;
    }
    if (raw && isValidDecisionTimeoutSeconds(raw.decisionTimeoutSeconds)) {
        out.decisionTimeoutSeconds = raw.decisionTimeoutSeconds;
    }
    if (raw && VIEWS.includes(raw.defaultView)) out.defaultView = raw.defaultView;
    else if (raw && VIEWS.includes(raw.view)) out.defaultView = raw.view;
    if (raw && SCOPES.includes(raw.defaultScope)) out.defaultScope = raw.defaultScope;
    if (raw && isRecommendedOptionTimeout(raw.recommendedOptionTimeoutSeconds)) {
        out.recommendedOptionTimeoutSeconds = raw.recommendedOptionTimeoutSeconds;
    }
    return out;
}

export async function loadSettings(file = settingsFilePath()) {
    try {
        return normalizeSettings(JSON.parse(await readFile(file, "utf-8")));
    } catch (err) {
        if (err?.code === "ENOENT" || err instanceof SyntaxError) return { ...DEFAULT_SETTINGS };
        throw err;
    }
}

export async function saveSettings(patch, file = settingsFilePath()) {
    const next = normalizeSettings(patch, await loadSettings(file));
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2), "utf-8");
    await rename(tmp, file);
    return next;
}
