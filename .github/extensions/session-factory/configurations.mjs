// Reusable stage configurations. Repository configurations live in the repository's
// .github/session-factory.json so they can be committed and shared; personal ones stay
// beside the user's settings. A built-in "Default flow" is always available. Each user's
// own custom stages live in .github/session-factory/<username>/stages.json.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { settingsFilePath } from "./settings.mjs";
import { parallelGroupId, validateParallelGroups } from "./parallel-stages.mjs";
import { buildCatalogStages, getCatalogStage, isRemovedStageId, mergeCatalog, normalizeCustomStage, STAGE_CATALOG } from "./stage-catalog.mjs";
import { normalizeStageCondition } from "./stage-conditions.mjs";
import { MAX_VERIFY_COMMAND_CHARS, normalizeVerifyTimeout } from "./verify.mjs";

const MAX_CONFIGURATIONS = 50;
const MAX_STAGES = 30;
export const REPO_CONFIG_PATH = ".github/session-factory.json";
export const USER_STAGES_DIR = ".github/session-factory";
const USER_STAGES_FILE = "stages.json";
export const BUILTIN_DEFAULT_ID = "builtin-default";

export function configurationsFilePath(settingsFile = settingsFilePath()) {
    return join(dirname(settingsFile), "configurations.json");
}

function userError(message) {
    const err = new Error(message);
    err.userFacing = true;
    return err;
}

function cleanText(value, label, max) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    if (!text) throw userError(`${label} must not be empty.`);
    if (text.length > max) throw userError(`${label} must be ${max} characters or fewer.`);
    return text;
}

function cleanInstructions(value, label, max) {
    const text = String(value ?? "").replace(/\r\n?/g, "\n").trim();
    if (!text) throw userError(`${label} must not be empty.`);
    if (text.length > max) throw userError(`${label} must be ${max} characters or fewer.`);
    return text;
}

export function normalizeConfiguration(input, existing = null, catalog = STAGE_CATALOG) {
    const name = cleanText(input?.name, "Configuration name", 60);
    const known = new Set(catalog.map((stage) => stage.id));
    const inputStages = Array.isArray(input?.stages) ? input.stages.filter((stage) => !isRemovedStageId(stage?.id)) : input?.stages;
    const stageIds = Array.isArray(input?.stageIds)
        ? input.stageIds
        : (Array.isArray(inputStages) && inputStages.every((stage) => known.has(stage?.id) && stage.when === undefined
            && (stage.parallelGroup ?? undefined) === catalog.find((item) => item.id === stage.id)?.parallelGroup)
            ? inputStages.map((stage) => stage.id)
            : null);
    let stages;
    if (stageIds) {
        stages = buildCatalogStages(stageIds, catalog);
    } else {
        if (!Array.isArray(inputStages) || inputStages.length === 0 || inputStages.length > MAX_STAGES) {
            throw userError(`A configuration must have between 1 and ${MAX_STAGES} stages.`);
        }
        const ids = new Set();
        const hasParallelGroups = inputStages.some((stage) => stage?.parallelGroup);
        stages = inputStages.map((stage) => {
            const id = String(stage?.id ?? randomUUID());
            if (!/^[\w-]{1,80}$/.test(id) || ids.has(id)) throw userError("Stage IDs must be unique and contain only letters, numbers, _ or -.");
            ids.add(id);
            const verify = String(stage?.verify ?? "").replace(/\s+/g, " ").trim();
            if (verify.length > MAX_VERIFY_COMMAND_CHARS) throw userError(`Verify command must be ${MAX_VERIFY_COMMAND_CHARS} characters or fewer.`);
            let when;
            let parallelGroup;
            let verifyTimeoutSeconds = null;
            try {
                when = normalizeStageCondition(stage?.when);
                parallelGroup = parallelGroupId(stage?.parallelGroup);
                verifyTimeoutSeconds = verify ? normalizeVerifyTimeout(stage?.verifyTimeoutSeconds) : null;
            } catch (err) {
                throw userError(err.message);
            }
            return {
                id,
                title: cleanText(stage?.title, "Stage title", 120),
                instructions: cleanInstructions(stage?.instructions, "Stage instructions", 4000),
                completionCriterion: cleanInstructions(stage?.completionCriterion, "Completion criterion", 1000),
                ...(when ? { when } : {}),
                ...(parallelGroup ? { parallelGroup } : {}),
                ...(hasParallelGroups ? {
                    ...(stage.retryTargetId ? { retryTargetId: String(stage.retryTargetId) } : {}),
                    ...(Array.isArray(stage.requires) ? { requires: stage.requires.map(String) } : {}),
                    ...(stage.manualApproval ? { manualApproval: true } : {}),
                    ...(stage.userInput ? { userInput: stage.userInput } : {}),
                } : {}),
                ...(verify ? { verify } : {}),
                ...(verifyTimeoutSeconds ? { verifyTimeoutSeconds } : {}),
            };
        });
        try {
            validateParallelGroups(stages);
        } catch (err) {
            throw userError(err.message);
        }
    }
    const now = new Date().toISOString();
    return {
        id: existing?.id ?? `config-${randomUUID()}`,
        name,
        revision: (existing?.revision ?? 0) + 1,
        stages,
        stageIds: stageIds ? stages.map((stage) => stage.id) : null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
    };
}

export function listStageCatalog(customStages = []) {
    return mergeCatalog(customStages);
}

/** The built-in flow with every catalog stage; used until a repository picks its own default. */
export function builtInDefaultConfiguration() {
    const stageIds = STAGE_CATALOG.map((stage) => stage.id);
    return {
        id: BUILTIN_DEFAULT_ID,
        name: "Default flow",
        revision: 1,
        builtIn: true,
        scope: "built-in",
        stageIds,
        stages: buildCatalogStages(stageIds),
    };
}

// ---- Personal configurations ----

export async function loadConfigurations(file = configurationsFilePath()) {
    try {
        const parsed = JSON.parse(await readFile(file, "utf-8"));
        if (!Array.isArray(parsed)) throw new Error("Configuration file must contain an array.");
        return parsed.map(withoutRemovedStages);
    } catch (err) {
        if (err?.code === "ENOENT") return [];
        throw err;
    }
}

/** Saved before a built-in stage was removed: drop it so the configuration still starts. */
function withoutRemovedStages(config) {
    if (!config || typeof config !== "object") return config;
    const next = { ...config };
    if (Array.isArray(config.stageIds)) next.stageIds = config.stageIds.filter((id) => !isRemovedStageId(id));
    if (Array.isArray(config.stages)) {
        next.stages = config.stages
            .filter((stage) => !isRemovedStageId(stage?.id))
            .map((stage) => (isRemovedStageId(stage?.retryTargetId) ? { ...stage, retryTargetId: null } : stage));
    }
    return next;
}

async function writeJson(file, value) {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
    await rename(tmp, file);
}

// ---- Repository configuration file ----

/** Nearest directory at or above `start` that contains `.git`, or null. */
export async function findRepoRoot(start) {
    if (!start) return null;
    let dir = resolve(String(start));
    for (;;) {
        try {
            await stat(join(dir, ".git"));
            return dir;
        } catch {
            const parent = dirname(dir);
            if (parent === dir) return null;
            dir = parent;
        }
    }
}

export function repoConfigFilePath(repoRoot) {
    return join(repoRoot, ...REPO_CONFIG_PATH.split("/"));
}

export function emptyRepoConfig() {
    return { version: 1, defaultConfigurationId: null, customStages: [], configurations: [] };
}

export async function loadRepoConfig(repoRoot) {
    let parsed;
    try {
        parsed = JSON.parse(await readFile(repoConfigFilePath(repoRoot), "utf-8"));
    } catch (err) {
        if (err?.code === "ENOENT") return { ...emptyRepoConfig(), exists: false };
        if (err instanceof SyntaxError) throw userError(`${REPO_CONFIG_PATH} is not valid JSON: ${err.message}`);
        throw err;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw userError(`${REPO_CONFIG_PATH} must contain a JSON object.`);
    }
    return {
        version: 1,
        defaultConfigurationId: typeof parsed.defaultConfigurationId === "string" ? parsed.defaultConfigurationId : null,
        customStages: Array.isArray(parsed.customStages) ? parsed.customStages : [],
        configurations: Array.isArray(parsed.configurations) ? parsed.configurations : [],
        exists: true,
    };
}

async function saveRepoConfig(repoRoot, config) {
    const { version, defaultConfigurationId, customStages, configurations } = config;
    await writeJson(repoConfigFilePath(repoRoot), { version, defaultConfigurationId, customStages, configurations });
}

// ---- Per-user custom stages ----

/** A folder-safe username: GitHub logins are letters, digits and single hyphens. */
export function sanitizeUsername(value) {
    const name = String(value ?? "").trim().toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "").slice(0, 39);
    return name || null;
}

/** Prefer the GitHub login; fall back to the part of the git email before "@". */
export function usernameFrom({ ghLogin = "", gitEmail = "" } = {}) {
    return sanitizeUsername(ghLogin) ?? sanitizeUsername(String(gitEmail ?? "").split("@")[0]);
}

function commandOutput(command, args, cwd) {
    return new Promise((done) => {
        execFile(command, args, { cwd: cwd ?? undefined, timeout: 8000, windowsHide: true }, (err, stdout) => {
            done(err ? "" : String(stdout ?? "").trim());
        });
    });
}

const usernameCache = new Map();

/** The current user's GitHub login (via gh), else their git email prefix; null when neither is available. */
export async function resolveUsername(repoRoot) {
    const key = repoRoot ?? "";
    if (usernameCache.has(key)) return usernameCache.get(key);
    const ghLogin = await commandOutput("gh", ["api", "user", "--jq", ".login"], repoRoot);
    const name = usernameFrom({
        ghLogin,
        gitEmail: ghLogin ? "" : await commandOutput("git", ["config", "user.email"], repoRoot),
    });
    if (name) usernameCache.set(key, name);
    return name;
}

export function userStagesRelativePath(username) {
    return `${USER_STAGES_DIR}/${username}/${USER_STAGES_FILE}`;
}

export function userStagesFilePath(repoRoot, username) {
    return join(repoRoot, ...userStagesRelativePath(username).split("/"));
}

/** Every user's stages, keyed by owner (the folder name). */
export async function loadUserStages(repoRoot) {
    const dir = join(repoRoot, ...USER_STAGES_DIR.split("/"));
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return new Map();
        throw err;
    }
    const owners = entries
        .filter((entry) => entry.isDirectory() && sanitizeUsername(entry.name) === entry.name)
        .map((entry) => entry.name)
        .sort();
    const result = new Map();
    for (const owner of owners) {
        let parsed;
        try {
            parsed = JSON.parse(await readFile(userStagesFilePath(repoRoot, owner), "utf-8"));
        } catch (err) {
            if (err?.code === "ENOENT") continue;
            if (err instanceof SyntaxError) throw userError(`${userStagesRelativePath(owner)} is not valid JSON: ${err.message}`);
            throw err;
        }
        result.set(owner, Array.isArray(parsed?.stages) ? parsed.stages : []);
    }
    return result;
}

async function saveUserStages(repoRoot, owner, stages) {
    await writeJson(userStagesFilePath(repoRoot, owner), { version: 1, stages });
}

function allCustomStages(repoConfig, userStages, repoRoot = null) {
    const shared = new Set(repoConfig.customStages.map((stage) => stage.id));
    const source = (relative) => (repoRoot ? join(repoRoot, ...relative.split("/")) : relative);
    return [
        ...repoConfig.customStages.map((stage) => ({ ...stage, verifySource: source(REPO_CONFIG_PATH) })),
        // A stage in both files is a half-finished migration; the shared copy wins until it completes.
        ...[...userStages].flatMap(([owner, stages]) => stages
            .filter((stage) => !shared.has(stage.id))
            .map((stage) => ({ ...stage, owner, verifySource: source(userStagesRelativePath(owner)) }))),
    ];
}

function repoCatalog(repoConfig, userStages = new Map(), repoRoot = null) {
    try {
        return mergeCatalog(allCustomStages(repoConfig, userStages, repoRoot));
    } catch (err) {
        throw userError(`Custom stages: ${err.message}`);
    }
}

async function loadRepoState(repoRoot) {
    const repoConfig = await loadRepoConfig(repoRoot);
    const userStages = await loadUserStages(repoRoot);
    return { repoConfig, userStages, catalog: repoCatalog(repoConfig, userStages, repoRoot) };
}

/** A repository entry stores only stage IDs; stages resolve from the repository catalog. */
function resolveRepoConfiguration(raw, catalog) {
    const base = {
        id: String(raw?.id ?? ""),
        name: String(raw?.name ?? "Unnamed configuration"),
        revision: Number(raw?.revision) || 1,
        scope: "repository",
        stageIds: Array.isArray(raw?.stageIds) ? raw.stageIds.map(String) : [],
        createdAt: raw?.createdAt ?? null,
        updatedAt: raw?.updatedAt ?? null,
    };
    try {
        return { ...base, stages: buildCatalogStages(base.stageIds, catalog) };
    } catch (err) {
        return { ...base, stages: [], error: err.message };
    }
}

function stagesInUse(repoConfig, stageId) {
    return repoConfig.configurations.filter((config) => Array.isArray(config.stageIds) && config.stageIds.includes(stageId));
}

function resolvePersonalConfiguration(config) {
    const personal = { ...config, scope: "personal" };
    if (!Array.isArray(config?.stageIds) || !Array.isArray(config.stages)) return personal;
    const selected = new Set(config.stageIds);
    personal.stages = config.stages.map((stage) => {
        const current = selected.has(stage.id) && getCatalogStage(stage.id);
        if (!current) return stage;
        const { summary, instructions, completionCriterion, userInput } = current;
        return { ...stage, summary, instructions, completionCriterion, userInput };
    });
    return personal;
}

// ---- Combined view used by the canvas ----

export async function listConfigurationSources({ repoRoot = null, personalFile = configurationsFilePath(), username = null } = {}) {
    const builtIn = builtInDefaultConfiguration();
    const personal = (await loadConfigurations(personalFile)).map(resolvePersonalConfiguration);
    if (!repoRoot) {
        return {
            repository: null,
            configurations: [builtIn, ...personal],
            defaultConfigurationId: BUILTIN_DEFAULT_ID,
            stageCatalog: mergeCatalog(),
        };
    }
    const { repoConfig, catalog } = await loadRepoState(repoRoot);
    const repoConfigurations = repoConfig.configurations.map((config) => resolveRepoConfiguration(config, catalog));
    const repoDefault = repoConfigurations.find((config) => config.id === repoConfig.defaultConfigurationId && !config.error);
    return {
        repository: {
            root: repoRoot,
            file: REPO_CONFIG_PATH,
            exists: repoConfig.exists,
            username,
            userStagesFile: username ? userStagesRelativePath(username) : null,
            // Teammates' stages stay in stageCatalog so shared configurations resolve, but are not listed here.
            customStages: catalog.filter((stage) => stage.custom && (!stage.owner || stage.owner === username)),
        },
        configurations: [builtIn, ...repoConfigurations, ...personal],
        defaultConfigurationId: repoDefault?.id ?? BUILTIN_DEFAULT_ID,
        stageCatalog: catalog,
    };
}

export async function findConfiguration(id, options = {}) {
    const { configurations } = await listConfigurationSources(options);
    const found = configurations.find((config) => config.id === id) ?? null;
    if (found?.error) throw userError(`${found.name} cannot start: ${found.error}`);
    return found;
}

export async function findDefaultConfiguration(options = {}) {
    const { configurations, defaultConfigurationId } = await listConfigurationSources(options);
    return configurations.find((config) => config.id === defaultConfigurationId) ?? builtInDefaultConfiguration();
}

function requireRepo(repoRoot) {
    if (!repoRoot) throw userError("This session is not in a git repository, so there is no repository configuration file.");
}

export async function saveConfiguration(input, { scope = "personal", repoRoot = null, personalFile = configurationsFilePath() } = {}) {
    if (input?.id === BUILTIN_DEFAULT_ID) throw userError("The built-in Default flow cannot be edited. Save a copy instead.");
    if (scope === "repository") {
        requireRepo(repoRoot);
        const { repoConfig, catalog } = await loadRepoState(repoRoot);
        const existing = input?.id ? repoConfig.configurations.find((config) => config.id === input.id) : null;
        if (input?.id && !existing) throw userError("Unknown repository configuration.");
        if (!Array.isArray(input?.stageIds)) throw userError("Repository configurations are built from selected stages.");
        const normalized = normalizeConfiguration(input, existing, catalog);
        const entry = {
            id: normalized.id,
            name: normalized.name,
            revision: normalized.revision,
            stageIds: normalized.stageIds,
            createdAt: normalized.createdAt,
            updatedAt: normalized.updatedAt,
        };
        const next = repoConfig.configurations.filter((config) => config.id !== entry.id);
        if (existing) next.splice(repoConfig.configurations.indexOf(existing), 0, entry);
        else next.push(entry);
        if (next.length > MAX_CONFIGURATIONS) throw userError(`A repository can hold at most ${MAX_CONFIGURATIONS} configurations.`);
        repoConfig.configurations = next;
        if (input?.makeDefault) repoConfig.defaultConfigurationId = entry.id;
        await saveRepoConfig(repoRoot, repoConfig);
        return resolveRepoConfiguration(entry, catalog);
    }
    const configurations = await loadConfigurations(personalFile);
    const existing = input?.id ? configurations.find((config) => config.id === input.id) : null;
    if (input?.id && !existing) throw userError("Unknown configuration.");
    const catalog = repoRoot ? (await loadRepoState(repoRoot)).catalog : STAGE_CATALOG;
    const config = normalizeConfiguration(input, existing, catalog);
    const next = configurations.filter((item) => item.id !== config.id);
    next.push(config);
    if (next.length > MAX_CONFIGURATIONS) next.splice(0, next.length - MAX_CONFIGURATIONS);
    await writeJson(personalFile, next);
    return { ...config, scope: "personal" };
}

export async function deleteConfiguration(id, { scope = "personal", repoRoot = null, personalFile = configurationsFilePath() } = {}) {
    if (id === BUILTIN_DEFAULT_ID) throw userError("The built-in Default flow cannot be deleted.");
    if (scope === "repository") {
        requireRepo(repoRoot);
        const repoConfig = await loadRepoConfig(repoRoot);
        const next = repoConfig.configurations.filter((config) => config.id !== id);
        if (next.length === repoConfig.configurations.length) return false;
        repoConfig.configurations = next;
        if (repoConfig.defaultConfigurationId === id) repoConfig.defaultConfigurationId = null;
        await saveRepoConfig(repoRoot, repoConfig);
        return true;
    }
    const configurations = await loadConfigurations(personalFile);
    const next = configurations.filter((config) => config.id !== id);
    if (next.length === configurations.length) return false;
    await writeJson(personalFile, next);
    return true;
}

/** Make a repository configuration (or the built-in flow) the repository's default. */
export async function setDefaultConfiguration(id, { repoRoot = null } = {}) {
    requireRepo(repoRoot);
    const { repoConfig, catalog } = await loadRepoState(repoRoot);
    if (id === BUILTIN_DEFAULT_ID) {
        repoConfig.defaultConfigurationId = null;
    } else {
        const target = repoConfig.configurations.find((config) => config.id === id);
        if (!target) throw userError("Only repository configurations can be the repository default.");
        const resolved = resolveRepoConfiguration(target, catalog);
        if (resolved.error) throw userError(`${resolved.name} cannot be the default: ${resolved.error}`);
        repoConfig.defaultConfigurationId = id;
    }
    await saveRepoConfig(repoRoot, repoConfig);
    return repoConfig.defaultConfigurationId ?? BUILTIN_DEFAULT_ID;
}

function missingUsername() {
    return userError("Could not determine your username for .github/session-factory/<username>/. Sign in with `gh auth login`, or set `git config user.email`.");
}

/**
 * Add or edit a custom stage. New stages go to the current user's
 * .github/session-factory/<username>/stages.json unless `scope` is "repository"
 * (the shared .github/session-factory.json). Edits stay where the stage lives;
 * other users' stages are read-only.
 */
export async function saveCustomStage(input, { repoRoot = null, username = null, scope = "user" } = {}) {
    requireRepo(repoRoot);
    const { repoConfig, userStages } = await loadRepoState(repoRoot);
    const id = input?.id ? String(input.id) : "";
    const shared = [...repoConfig.customStages];
    const mine = username ? [...(userStages.get(username) ?? [])] : [];
    const sharedIndex = id ? shared.findIndex((stage) => stage.id === id) : -1;
    const mineIndex = id ? mine.findIndex((stage) => stage.id === id) : -1;
    if (id && sharedIndex < 0 && mineIndex < 0) {
        const owned = allCustomStages(repoConfig, userStages).some((stage) => stage.id === id);
        throw userError(owned ? "You can only edit your own stages or shared repository stages." : "Unknown custom stage.");
    }
    const target = id ? (mineIndex >= 0 ? "user" : "repository") : (scope === "repository" ? "repository" : "user");
    if (target === "user" && !username) throw missingUsername();
    let stage;
    try {
        const taken = new Set(allCustomStages(repoConfig, userStages).map((item) => item.id));
        if (id) taken.delete(id);
        stage = normalizeCustomStage(input, taken, { idPrefix: target === "user" ? `custom-${username}` : "custom" });
    } catch (err) {
        throw userError(err.message);
    }
    const list = target === "user" ? mine : shared;
    const index = target === "user" ? mineIndex : sharedIndex;
    if (index >= 0) list[index] = stage;
    else list.push(stage);
    const candidate = target === "repository" ? { ...repoConfig, customStages: list } : repoConfig;
    const candidateUsers = target === "user" ? new Map(userStages).set(username, list) : userStages;
    const catalog = repoCatalog(candidate, candidateUsers);
    const broken = candidate.configurations
        .map((config) => resolveRepoConfiguration(config, catalog))
        .find((config) => config.error);
    if (broken) throw userError(`This change would break ${broken.name}: ${broken.error}`);
    if (target === "user") await saveUserStages(repoRoot, username, list);
    else await saveRepoConfig(repoRoot, candidate);
    return catalog.find((item) => item.id === stage.id);
}

/**
 * Move every shared stage from .github/session-factory.json into the current user's stages.json.
 * IDs are kept, so configurations, other stages, and pinned runs that refer to them keep resolving.
 * Returns the moved stages; the shared configurations and default stay in the shared file.
 */
export async function migrateSharedStages({ repoRoot = null, username = null } = {}) {
    requireRepo(repoRoot);
    if (!username) throw missingUsername();
    const { repoConfig, userStages } = await loadRepoState(repoRoot);
    const moved = repoConfig.customStages;
    if (!moved.length) return [];
    const movedIds = new Set(moved.map((stage) => stage.id));
    const mine = [...(userStages.get(username) ?? []).filter((stage) => !movedIds.has(stage.id)), ...moved];
    const candidate = { ...repoConfig, customStages: [] };
    const catalog = repoCatalog(candidate, new Map(userStages).set(username, mine));
    const broken = candidate.configurations
        .map((config) => resolveRepoConfiguration(config, catalog))
        .find((config) => config.error);
    if (broken) throw userError(`Moving the shared stages would break ${broken.name}: ${broken.error}`);
    // Write the user file first so an interrupted migration duplicates rather than loses stages.
    await saveUserStages(repoRoot, username, mine);
    await saveRepoConfig(repoRoot, candidate);
    return moved.map((stage) => catalog.find((item) => item.id === stage.id));
}

export async function deleteCustomStage(id, { repoRoot = null, username = null } = {}) {
    requireRepo(repoRoot);
    const { repoConfig, userStages } = await loadRepoState(repoRoot);
    const mine = username ? userStages.get(username) ?? [] : [];
    const inShared = repoConfig.customStages.some((stage) => stage.id === id);
    const inMine = mine.some((stage) => stage.id === id);
    if (!inShared && !inMine) {
        if (allCustomStages(repoConfig, userStages).some((stage) => stage.id === id)) {
            throw userError("You can only delete your own stages or shared repository stages.");
        }
        return false;
    }
    const users = stagesInUse(repoConfig, id);
    if (users.length) throw userError(`Remove this stage from ${users.map((config) => config.name).join(", ")} first.`);
    const dependents = allCustomStages(repoConfig, userStages).filter((stage) => stage.id !== id
        && (stage.after === id || stage.retryTargetId === id || (Array.isArray(stage.requires) && stage.requires.includes(id))));
    if (dependents.length) throw userError(`${dependents.map((stage) => stage.title).join(", ")} is placed after, requires, or retries this stage.`);
    if (inMine) {
        await saveUserStages(repoRoot, username, mine.filter((stage) => stage.id !== id));
    } else {
        repoConfig.customStages = repoConfig.customStages.filter((stage) => stage.id !== id);
        await saveRepoConfig(repoRoot, repoConfig);
    }
    return true;
}