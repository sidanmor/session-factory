import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_SETTINGS,
    isValidDecisionTimeoutSeconds,
    loadSettings,
    normalizeSettings,
    saveSettings,
    settingsFilePath,
} from "../settings.mjs";

test("decision timeout defaults to one minute and is normalized as a positive whole number", () => {
    assert.equal(DEFAULT_SETTINGS.decisionTimeoutSeconds, 60);
    assert.equal(DEFAULT_SETTINGS.autoAnswerRecommendedChoices, true);
    assert.equal(normalizeSettings({ decisionTimeoutSeconds: 30 }).decisionTimeoutSeconds, 30);
    assert.equal(normalizeSettings({ decisionTimeoutSeconds: 0 }).decisionTimeoutSeconds, 60);
    assert.equal(normalizeSettings({ decisionTimeoutSeconds: 1.5 }).decisionTimeoutSeconds, 60);
    assert.equal(isValidDecisionTimeoutSeconds(86400), true);
    assert.equal(isValidDecisionTimeoutSeconds(86401), false);
});

test("auto-answer and timeout preferences persist in global settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-factory-settings-"));
    try {
        const file = settingsFilePath(dir);
        const saved = await saveSettings({
            autoAnswerRecommendedChoices: false,
            decisionTimeoutSeconds: 45,
        }, file);
        assert.equal(saved.autoAnswerRecommendedChoices, false);
        assert.equal(saved.decisionTimeoutSeconds, 45);
        assert.deepEqual(await loadSettings(file), saved);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
