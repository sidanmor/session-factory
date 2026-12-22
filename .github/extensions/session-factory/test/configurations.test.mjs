import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    deleteConfiguration,
    listConfigurations,
    listStageCatalog,
    saveConfiguration,
} from "../configurations.mjs";

test("configurations persist validated stages and retain stable IDs across revisions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-factory-config-"));
    const file = join(dir, "configurations.json");
    try {
        const saved = await saveConfiguration({
            name: "Feature workflow",
            stages: [
                { title: "Investigate", instructions: "Inspect behavior.", completionCriterion: "Relevant behavior is documented." },
                { title: "Verify", instructions: "Run tests.", completionCriterion: "The test command passes." },
            ],
        }, file);
        assert.match(saved.id, /^config-/);
        assert.equal(saved.revision, 1);
        assert.ok(saved.stages.every((stage) => stage.id));
        const revised = await saveConfiguration({
            ...saved,
            name: "Feature workflow v2",
            stages: saved.stages.map((stage, index) => index ? stage : { ...stage, title: "Review" }),
        }, file);
        assert.equal(revised.id, saved.id);
        assert.equal(revised.revision, 2);
        assert.equal(revised.stages[0].id, saved.stages[0].id);
        assert.equal((await listConfigurations(file)).length, 1);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("configuration validation rejects missing criteria and duplicate stage IDs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-factory-config-"));
    const file = join(dir, "configurations.json");
    try {
        await assert.rejects(saveConfiguration({
            name: "Incomplete",
            stages: [{ id: "one", title: "Stage", instructions: "Do work.", completionCriterion: "" }],
        }, file), /Completion criterion must not be empty/);
        await assert.rejects(saveConfiguration({
            name: "Duplicate IDs",
            stages: [
                { id: "same", title: "One", instructions: "Do one.", completionCriterion: "One is done." },
                { id: "same", title: "Two", instructions: "Do two.", completionCriterion: "Two is done." },
            ],
        }, file), /Stage IDs must be unique/);
        assert.deepEqual(await listConfigurations(file), []);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("configuration deletion reports whether an item existed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-factory-config-"));
    const file = join(dir, "configurations.json");
    try {
        const saved = await saveConfiguration({
            name: "Small flow",
            stages: [{ title: "Do it", instructions: "Do it.", completionCriterion: "It is verified." }],
        }, file);
        assert.equal(await deleteConfiguration(saved.id, file), true);
        assert.equal(await deleteConfiguration(saved.id, file), false);
        assert.deepEqual(await listConfigurations(file), []);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("catalog configurations save selected stages in order and reject missing prerequisites", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-factory-config-"));
    const file = join(dir, "configurations.json");
    try {
        const catalog = listStageCatalog();
        const saved = await saveConfiguration({
            name: "Release workflow",
            stageIds: ["implementation", "feature-plan", "plan-review"],
        }, file);
        assert.deepEqual(saved.stageIds, ["feature-plan", "plan-review", "implementation"]);
        assert.deepEqual(saved.stages.map((stage) => stage.id), saved.stageIds);
        assert.equal(saved.stages.find((stage) => stage.id === "plan-review").retryTargetId, "feature-plan");
        assert.ok(catalog.some((stage) => stage.id === "production-approval" && stage.manualApproval));
        await assert.rejects(saveConfiguration({
            name: "Invalid workflow",
            stageIds: ["test-env-validation"],
        }, file), /Test env validation requires Test env deployment/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
