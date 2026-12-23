// Reusable stage configurations. Repository configurations live in the repository's
// .github/session-factory.json so they can be committed and shared; personal ones stay
// beside the user's settings. A built-in "Default flow" is always available.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { settingsFilePath } from "./settings.mjs";
import { buildCatalogStages, mergeCatalog, normalizeCustomStage, STAGE_CATALOG } from "./stage-catalog.mjs";

const MAX_CONFIGURATIONS = 50;
const MAX_STAGES = 30;
export const REPO_CONFIG_PATH = ".github/session-factory.json";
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
    const stageIds = Array.isArray(input?.stageIds)
        ? input.stageIds
        : (Array.isArray(input?.stages) && input.stages.every((stage) => known.has(stage?.id))
            ? input.stages.map((stage) => stage.id)
            : null);
    let stages;
    if (stageIds) {
        stages = buildCatalogStages(stageIds, catalog);
    } else {
        if (!Array.isArray(input?.stages) || input.stages.length === 0 || input.stages.length > MAX_STAGES) {
            throw userError(`A configuration must have between 1 and ${MAX_STAGES} stages.`);
        }
        const ids = new Set();
        stages = input.stages.map((stage) => {
            const id = String(stage?.id ?? randomUUID());
            if (!/^[\w-]{1,80}$/.test(id) || ids.has(id)) throw userError("Stage IDs must be unique and contain only letters, numbers, _ or -.");
            ids.add(id);
            return {
                id,
                title: cleanText(stage?.title, "Stage title", 120),
                instructions: cleanInstructions(stage?.instructions, "Stage instructions", 4000),
                completionCriterion: cleanInstructions(stage?.completionCriterion, "Completion criterion", 1000),
            };
        });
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
        return parsed;
    } catch (err) {
        if (err?.code === "ENOENT") return [];
        throw err;
    }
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

function repoCatalog(repoConfig) {
    try {
        return mergeCatalog(repoConfig?.customStages ?? []);
    } catch (err) {
        throw userError(`${REPO_CONFIG_PATH}: ${err.message}`);
    }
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

// ---- Combined view used by the canvas ----

export async function listConfigurationSources({ repoRoot = null, personalFile = configurationsFilePath() } = {}) {
    const builtIn = builtInDefaultConfiguration();
    const personal = (await loadConfigurations(personalFile)).map((config) => ({ ...config, scope: "personal" }));
    if (!repoRoot) {
        return {
            repository: null,
            configurations: [builtIn, ...personal],
            defaultConfigurationId: BUILTIN_DEFAULT_ID,
            stageCatalog: mergeCatalog(),
        };
    }
    const repoConfig = await loadRepoConfig(repoRoot);
    const catalog = repoCatalog(repoConfig);
    const repoConfigurations = repoConfig.configurations.map((config) => resolveRepoConfiguration(config, catalog));
    const repoDefault = repoConfigurations.find((config) => config.id === repoConfig.defaultConfigurationId && !config.error);
    return {
        repository: {
            root: repoRoot,
            file: REPO_CONFIG_PATH,
            exists: repoConfig.exists,
            customStages: catalog.filter((stage) => stage.custom),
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
        const repoConfig = await loadRepoConfig(repoRoot);
        const catalog = repoCatalog(repoConfig);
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
    const catalog = repoRoot ? repoCatalog(await loadRepoConfig(repoRoot)) : STAGE_CATALOG;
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
    const repoConfig = await loadRepoConfig(repoRoot);
    if (id === BUILTIN_DEFAULT_ID) {
        repoConfig.defaultConfigurationId = null;
    } else {
        const target = repoConfig.configurations.find((config) => config.id === id);
        if (!target) throw userError("Only repository configurations can be the repository default.");
        const resolved = resolveRepoConfiguration(target, repoCatalog(repoConfig));
        if (resolved.error) throw userError(`${resolved.name} cannot be the default: ${resolved.error}`);
        repoConfig.defaultConfigurationId = id;
    }
    await saveRepoConfig(repoRoot, repoConfig);
    return repoConfig.defaultConfigurationId ?? BUILTIN_DEFAULT_ID;
}

export async function saveCustomStage(input, { repoRoot = null } = {}) {
    requireRepo(repoRoot);
    const repoConfig = await loadRepoConfig(repoRoot);
    const existingIndex = input?.id ? repoConfig.customStages.findIndex((stage) => stage.id === input.id) : -1;
    if (input?.id && existingIndex < 0) throw userError("Unknown custom stage.");
    let stage;
    try {
        const taken = new Set(repoConfig.customStages.map((item) => item.id));
        if (existingIndex >= 0) taken.delete(input.id);
        stage = normalizeCustomStage(input, taken);
    } catch (err) {
        throw userError(err.message);
    }
    const next = [...repoConfig.customStages];
    if (existingIndex >= 0) next[existingIndex] = stage;
    else next.push(stage);
    const candidate = { ...repoConfig, customStages: next };
    const catalog = repoCatalog(candidate);
    const broken = candidate.configurations
        .map((config) => resolveRepoConfiguration(config, catalog))
        .find((config) => config.error);
    if (broken) throw userError(`This change would break ${broken.name}: ${broken.error}`);
    await saveRepoConfig(repoRoot, candidate);
    return catalog.find((item) => item.id === stage.id);
}

export async function deleteCustomStage(id, { repoRoot = null } = {}) {
    requireRepo(repoRoot);
    const repoConfig = await loadRepoConfig(repoRoot);
    if (!repoConfig.customStages.some((stage) => stage.id === id)) return false;
    const users = stagesInUse(repoConfig, id);
    if (users.length) throw userError(`Remove this stage from ${users.map((config) => config.name).join(", ")} first.`);
    const dependents = repoConfig.customStages.filter((stage) => stage.id !== id && (stage.after === id || stage.retryTargetId === id));
    if (dependents.length) throw userError(`${dependents.map((stage) => stage.title).join(", ")} is placed after or retries this stage.`);
    repoConfig.customStages = repoConfig.customStages.filter((stage) => stage.id !== id);
    await saveRepoConfig(repoRoot, repoConfig);
    return true;
}
