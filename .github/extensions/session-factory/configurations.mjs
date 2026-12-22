// Reusable, user-owned stage configurations stored beside mission templates.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { settingsFilePath } from "./settings.mjs";
import { buildCatalogStages, getCatalogStage, STAGE_CATALOG } from "./stage-catalog.mjs";

const MAX_CONFIGURATIONS = 50;
const MAX_STAGES = 30;

export function configurationsFilePath(settingsFile = settingsFilePath()) {
    return join(dirname(settingsFile), "configurations.json");
}

function cleanText(value, label, max) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    if (!text) throw new Error(`${label} must not be empty.`);
    if (text.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
    return text;
}

function cleanInstructions(value, label, max) {
    const text = String(value ?? "").replace(/\r\n?/g, "\n").trim();
    if (!text) throw new Error(`${label} must not be empty.`);
    if (text.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
    return text;
}

export function normalizeConfiguration(input, existing = null) {
    const name = cleanText(input?.name, "Configuration name", 60);
    const stageIds = Array.isArray(input?.stageIds)
        ? input.stageIds
        : (Array.isArray(input?.stages) && input.stages.every((stage) => getCatalogStage(stage?.id))
            ? input.stages.map((stage) => stage.id)
            : null);
    let stages;
    if (stageIds) {
        stages = buildCatalogStages(stageIds);
    } else {
        if (!Array.isArray(input?.stages) || input.stages.length === 0 || input.stages.length > MAX_STAGES) {
            throw new Error(`A configuration must have between 1 and ${MAX_STAGES} stages.`);
        }
        const ids = new Set();
        stages = input.stages.map((stage) => {
            const id = String(stage?.id ?? randomUUID());
            if (!/^[\w-]{1,80}$/.test(id) || ids.has(id)) throw new Error("Stage IDs must be unique and contain only letters, numbers, _ or -.");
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

export function listStageCatalog() {
    return STAGE_CATALOG.map((stage) => ({ ...stage, requires: [...stage.requires] }));
}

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

export async function listConfigurations(file = configurationsFilePath()) {
    return loadConfigurations(file);
}

export async function findConfiguration(id, file = configurationsFilePath()) {
    return (await loadConfigurations(file)).find((config) => config.id === id) ?? null;
}

export async function saveConfiguration(input, file = configurationsFilePath()) {
    const configurations = await loadConfigurations(file);
    const existing = input?.id ? configurations.find((config) => config.id === input.id) : null;
    if (input?.id && !existing) throw new Error("Unknown configuration.");
    const config = normalizeConfiguration(input, existing);
    const next = configurations.filter((item) => item.id !== config.id);
    next.push(config);
    if (next.length > MAX_CONFIGURATIONS) next.splice(0, next.length - MAX_CONFIGURATIONS);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2), "utf-8");
    await rename(tmp, file);
    return config;
}

export async function deleteConfiguration(id, file = configurationsFilePath()) {
    const configurations = await loadConfigurations(file);
    const next = configurations.filter((config) => config.id !== id);
    if (next.length === configurations.length) return false;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(next, null, 2), "utf-8");
    return true;
}
