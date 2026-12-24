import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    BUILTIN_DEFAULT_ID,
    deleteConfiguration,
    deleteCustomStage,
    findConfiguration,
    findDefaultConfiguration,
    findRepoRoot,
    listConfigurationSources,
    migrateSharedStages,
    listStageCatalog,
    loadConfigurations,
    repoConfigFilePath,
    saveConfiguration,
    saveCustomStage,
    setDefaultConfiguration,
    userStagesFilePath,
    usernameFrom,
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
        }, { personalFile: file });
        assert.match(saved.id, /^config-/);
        assert.equal(saved.revision, 1);
        assert.ok(saved.stages.every((stage) => stage.id));
        const revised = await saveConfiguration({
            ...saved,
            name: "Feature workflow v2",
            stages: saved.stages.map((stage, index) => index ? stage : { ...stage, title: "Review" }),
        }, { personalFile: file });
        assert.equal(revised.id, saved.id);
        assert.equal(revised.revision, 2);
        assert.equal(revised.stages[0].id, saved.stages[0].id);
        assert.equal((await loadConfigurations(file)).length, 1);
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
        }, { personalFile: file }), /Completion criterion must not be empty/);
        await assert.rejects(saveConfiguration({
            name: "Duplicate IDs",
            stages: [
                { id: "same", title: "One", instructions: "Do one.", completionCriterion: "One is done." },
                { id: "same", title: "Two", instructions: "Do two.", completionCriterion: "Two is done." },
            ],
        }, { personalFile: file }), /Stage IDs must be unique/);
        assert.deepEqual(await loadConfigurations(file), []);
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
        }, { personalFile: file });
        assert.equal(await deleteConfiguration(saved.id, { personalFile: file }), true);
        assert.equal(await deleteConfiguration(saved.id, { personalFile: file }), false);
        assert.deepEqual(await loadConfigurations(file), []);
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
        }, { personalFile: file });
        assert.deepEqual(saved.stageIds, ["feature-plan", "plan-review", "implementation"]);
        assert.deepEqual(saved.stages.map((stage) => stage.id), saved.stageIds);
        assert.equal(saved.stages.find((stage) => stage.id === "plan-review").retryTargetId, "feature-plan");
        assert.ok(!catalog.some((stage) => stage.id === "production-approval" || stage.manualApproval));
        await assert.rejects(saveConfiguration({
            name: "Invalid workflow",
            stageIds: ["test-env-validation"],
        }, { personalFile: file }), /Test env validation requires Test env deployment/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("new runs from personal catalog selections use current built-in guidance without rewriting saved text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-factory-config-"));
    try {
        const personalFile = join(dir, "configurations.json");
        const builtIn = {
            id: "feature-plan", title: "Feature plan", instructions: "Old directions.",
            completionCriterion: "Old criterion.", userInput: "Old question?",
        };
        const custom = {
            id: "local-check", title: "Local check", instructions: "Inspect the report.",
            completionCriterion: "The report is current.",
        };
        const saved = [
            { id: "catalog", stageIds: [builtIn.id, custom.id], stages: [builtIn, custom] },
            { id: "legacy", stageIds: null, stages: [builtIn, custom] },
        ];
        await writeFile(personalFile, JSON.stringify(saved));

        const current = listStageCatalog().find((stage) => stage.id === builtIn.id);
        const config = await findConfiguration("catalog", { personalFile });
        assert.equal(config.stages[0].instructions, current.instructions);
        assert.equal(config.stages[0].completionCriterion, current.completionCriterion);
        assert.equal(config.stages[0].userInput, current.userInput);
        assert.deepEqual(config.stages[1], custom);
        assert.deepEqual((await findConfiguration("legacy", { personalFile })).stages, [builtIn, custom]);
        assert.deepEqual(await loadConfigurations(personalFile), saved);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

async function tempRepo() {
    const root = await mkdtemp(join(tmpdir(), "session-factory-repo-"));
    await mkdir(join(root, ".git"));
    return { root, personalFile: join(root, "personal", "configurations.json") };
}

test("the repository root is found from a nested working directory", async () => {
    const { root } = await tempRepo();
    try {
        await mkdir(join(root, "src", "deep"), { recursive: true });
        assert.equal(await findRepoRoot(join(root, "src", "deep")), root);
        assert.equal(await findRepoRoot(null), null);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("without a repository file the built-in Default flow is the default", async () => {
    const { root, personalFile } = await tempRepo();
    try {
        const sources = await listConfigurationSources({ repoRoot: root, personalFile });
        assert.equal(sources.repository.exists, false);
        assert.equal(sources.repository.file, ".github/session-factory.json");
        assert.equal(sources.defaultConfigurationId, BUILTIN_DEFAULT_ID);
        const fallback = await findDefaultConfiguration({ repoRoot: root, personalFile });
        assert.equal(fallback.builtIn, true);
        assert.equal(fallback.stages.length, sources.stageCatalog.length);
        await assert.rejects(saveConfiguration({ id: BUILTIN_DEFAULT_ID, name: "x", stageIds: ["feature-plan"] },
            { scope: "repository", repoRoot: root, personalFile }), /cannot be edited/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("repository configurations, shared custom stages and the default are saved in the repository file", async () => {
    const { root, personalFile } = await tempRepo();
    const options = { repoRoot: root, personalFile, scope: "repository" };
    const when = { type: "changedFiles", glob: "src/**", base: "origin/master" };
    try {
        const devDeploy = await saveCustomStage({
            title: "Dev env deployment",
            instructions: "Deploy to the dev environment.",
            completionCriterion: "The dev deployment is healthy.",
            after: "automated-checks",
            userInput: "Which dev environment?",
            when,
        }, options);
        assert.equal(devDeploy.id, "custom-dev-env-deployment");
        const devValidate = await saveCustomStage({
            title: "Dev env validation",
            instructions: "Smoke test dev.",
            completionCriterion: "Dev smoke checks pass.",
            after: devDeploy.id,
            retryTargetId: devDeploy.id,
        }, options);
        const saved = await saveConfiguration({
            name: "Repo flow",
            stageIds: ["feature-plan", "implementation", "plan-review", devValidate.id, devDeploy.id],
            makeDefault: true,
        }, options);
        assert.deepEqual(saved.stageIds, ["feature-plan", "plan-review", "implementation", devDeploy.id, devValidate.id]);

        const file = JSON.parse(await readFile(repoConfigFilePath(root), "utf-8"));
        assert.equal(file.version, 1);
        assert.equal(file.defaultConfigurationId, saved.id);
        assert.equal(file.customStages.length, 2);
        assert.deepEqual(file.customStages[0].when, when);
        assert.deepEqual(file.configurations[0].stageIds, saved.stageIds);
        assert.equal(file.configurations[0].stages, undefined);
        assert.deepEqual(await loadConfigurations(personalFile), []);

        const sources = await listConfigurationSources(options);
        assert.equal(sources.defaultConfigurationId, saved.id);
        const ids = sources.stageCatalog.map((stage) => stage.id);
        assert.equal(ids.indexOf(devDeploy.id), ids.indexOf("automated-checks") + 1);
        assert.equal(ids.indexOf(devValidate.id), ids.indexOf(devDeploy.id) + 1);
        const pinned = await findConfiguration(saved.id, options);
        const validation = pinned.stages.find((stage) => stage.id === devValidate.id);
        assert.equal(validation.retryTargetId, devDeploy.id);
        assert.equal(pinned.stages.find((stage) => stage.id === devDeploy.id).userInput, "Which dev environment?");
        assert.deepEqual(pinned.stages.find((stage) => stage.id === devDeploy.id).when, when);
        await saveCustomStage({ ...devDeploy, when: null }, options);
        assert.equal((await findConfiguration(saved.id, options)).stages.find((stage) => stage.id === devDeploy.id).when, undefined);

        await assert.rejects(deleteCustomStage(devDeploy.id, options), /Remove this stage from Repo flow/);
        await assert.rejects(saveCustomStage({ ...devDeploy, after: "nowhere" }, options), /unknown stage/);
        assert.equal(await setDefaultConfiguration(BUILTIN_DEFAULT_ID, options), BUILTIN_DEFAULT_ID);
        assert.equal(await deleteConfiguration(saved.id, options), true);
        assert.equal(await deleteCustomStage(devValidate.id, options), true);
        assert.equal(await deleteCustomStage(devDeploy.id, options), true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("a broken repository configuration is listed with its error and cannot start", async () => {
    const { root, personalFile } = await tempRepo();
    try {
        await mkdir(join(root, ".github"), { recursive: true });
        await writeFile(repoConfigFilePath(root), JSON.stringify({
            version: 1,
            defaultConfigurationId: "config-broken",
            configurations: [{ id: "config-broken", name: "Broken", stageIds: ["custom-missing"] }],
        }));
        const sources = await listConfigurationSources({ repoRoot: root, personalFile });
        const broken = sources.configurations.find((config) => config.id === "config-broken");
        assert.match(broken.error, /Unknown session stage/);
        assert.equal(sources.defaultConfigurationId, BUILTIN_DEFAULT_ID);
        await assert.rejects(findConfiguration("config-broken", { repoRoot: root, personalFile }), /cannot start/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
test("usernames prefer the GitHub login and fall back to the git email prefix", () => {
    assert.equal(usernameFrom({ ghLogin: "SidanMor", gitEmail: "other@example.com" }), "sidanmor");
    assert.equal(usernameFrom({ ghLogin: "", gitEmail: "Idan.Mor@example.com" }), "idan-mor");
    assert.equal(usernameFrom({ ghLogin: "", gitEmail: "" }), null);
});

test("each user's stages are saved in their own folder and match the built-in stage capabilities", async () => {
    const { root, personalFile } = await tempRepo();
    const mine = { repoRoot: root, personalFile, username: "sidanmor" };
    const alice = { repoRoot: root, personalFile, username: "alice" };
    try {
        const gate = await saveCustomStage({
            title: "Security sign-off",
            summary: "Wait for a security reviewer.",
            instructions: "Ask the security reviewer to approve the change.",
            completionCriterion: "The security reviewer approved the change.",
            after: "automated-checks",
            requires: ["automated-checks"],
            manualApproval: true,
        }, mine);
        assert.equal(gate.id, "custom-sidanmor-security-sign-off");
        assert.deepEqual(gate.requires, ["automated-checks"]);
        assert.equal(gate.manualApproval, true);
        assert.equal(gate.owner, "sidanmor");
        const file = JSON.parse(await readFile(userStagesFilePath(root, "sidanmor"), "utf-8"));
        assert.equal(file.version, 1);
        assert.equal(file.stages[0].summary, "Wait for a security reviewer.");
        assert.equal(file.stages[0].owner, undefined);
        await assert.rejects(readFile(repoConfigFilePath(root), "utf-8"), { code: "ENOENT" });

        const aliceStage = await saveCustomStage({
            title: "Security sign-off", instructions: "Alice's check.", completionCriterion: "Alice approved.", after: "feature-plan",
        }, alice);
        assert.equal(aliceStage.id, "custom-alice-security-sign-off");
        const shared = await saveConfiguration({ name: "Alice flow", stageIds: ["feature-plan", aliceStage.id] },
            { ...alice, scope: "repository" });

        const sources = await listConfigurationSources(mine);
        assert.equal(sources.repository.userStagesFile, ".github/session-factory/sidanmor/stages.json");
        assert.deepEqual(sources.repository.customStages.map((stage) => stage.id), [gate.id]);
        assert.ok(sources.stageCatalog.some((stage) => stage.id === aliceStage.id && stage.owner === "alice"));
        assert.equal(sources.configurations.find((config) => config.id === shared.id).error, undefined);

        await assert.rejects(saveCustomStage({ ...aliceStage, title: "Mine now" }, mine), /only edit your own stages/);
        await assert.rejects(deleteCustomStage(aliceStage.id, mine), /only delete your own stages/);
        await assert.rejects(saveCustomStage({ ...gate, requires: ["prod-env-validation"] }, mine), /can only require earlier stages/);
        assert.equal(await deleteCustomStage(gate.id, mine), true);
        assert.deepEqual(JSON.parse(await readFile(userStagesFilePath(root, "sidanmor"), "utf-8")).stages, []);
        await assert.rejects(saveCustomStage({ title: "No owner", instructions: "x", completionCriterion: "y" },
            { repoRoot: root, personalFile }), /Could not determine your username/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("migrating moves shared stages to the user's file with the same IDs and keeps configurations working", async () => {
    const { root, personalFile } = await tempRepo();
    const shared = { repoRoot: root, personalFile, scope: "repository" };
    const mine = { repoRoot: root, personalFile, username: "sidanmor" };
    try {
        const deploy = await saveCustomStage({
            title: "Dev deploy", instructions: "Deploy to dev.", completionCriterion: "Dev is up.", after: "automated-checks",
        }, shared);
        const check = await saveCustomStage({
            title: "Dev check", instructions: "Check dev.", completionCriterion: "Dev passes.",
            after: deploy.id, requires: [deploy.id], retryTargetId: deploy.id,
        }, shared);
        const flow = await saveConfiguration({
            name: "Dev flow", stageIds: ["feature-plan", "plan-review", "implementation", "implementation-review", "automated-checks", deploy.id, check.id],
            makeDefault: true,
        }, shared);
        await assert.rejects(migrateSharedStages({ repoRoot: root }), /Could not determine your username/);

        const moved = await migrateSharedStages(mine);
        assert.deepEqual(moved.map((stage) => [stage.id, stage.owner]), [[deploy.id, "sidanmor"], [check.id, "sidanmor"]]);
        const repoFile = JSON.parse(await readFile(repoConfigFilePath(root), "utf-8"));
        assert.deepEqual(repoFile.customStages, []);
        assert.equal(repoFile.defaultConfigurationId, flow.id);
        const userFile = JSON.parse(await readFile(userStagesFilePath(root, "sidanmor"), "utf-8"));
        assert.deepEqual(userFile.stages.map((stage) => stage.id), [deploy.id, check.id]);
        assert.deepEqual(userFile.stages[1].requires, [deploy.id]);

        const sources = await listConfigurationSources(mine);
        const resolved = sources.configurations.find((config) => config.id === flow.id);
        assert.equal(resolved.error, undefined);
        assert.equal(sources.defaultConfigurationId, flow.id);
        assert.ok(sources.repository.customStages.every((stage) => stage.owner === "sidanmor"));
        assert.deepEqual(await migrateSharedStages(mine), []);

        // A migration interrupted after writing the user file leaves both copies; loading still works and a rerun finishes it.
        await writeFile(repoConfigFilePath(root), JSON.stringify({ ...repoFile, customStages: userFile.stages }), "utf-8");
        assert.equal((await listConfigurationSources(mine)).configurations.find((config) => config.id === flow.id).error, undefined);
        await migrateSharedStages(mine);
        const rerun = JSON.parse(await readFile(userStagesFilePath(root, "sidanmor"), "utf-8"));
        assert.deepEqual(rerun.stages.map((stage) => stage.id), [deploy.id, check.id]);
        assert.deepEqual(JSON.parse(await readFile(repoConfigFilePath(root), "utf-8")).customStages, []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});