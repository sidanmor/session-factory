import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_SETTINGS,
    MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS,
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

test("the separate plan approval timeout defaults to 60 seconds and persists valid edits including 0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-factory-plan-timeout-"));
    try {
        const file = settingsFilePath(dir);
        assert.equal((await loadSettings(file)).recommendedOptionTimeoutSeconds, 60);
        await saveSettings({ recommendedOptionTimeoutSeconds: 15, decisionTimeoutSeconds: 45 }, file);
        for (const invalid of ["5", -1, 2.5, MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS + 1]) {
            assert.equal((await saveSettings({ recommendedOptionTimeoutSeconds: invalid }, file)).recommendedOptionTimeoutSeconds, 15);
        }
        await saveSettings({ recommendedOptionTimeoutSeconds: 0 }, file);
        const settings = await loadSettings(file);
        assert.equal(settings.recommendedOptionTimeoutSeconds, 0);
        assert.equal(settings.decisionTimeoutSeconds, 45);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
