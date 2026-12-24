// Mission templates: built-in step lists plus user templates saved under
// $COPILOT_HOME/extensions/session-factory/artifacts/templates.json.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { settingsFilePath } from "./settings.mjs";
import { planStep } from "./store.mjs";

export const BUILT_IN_TEMPLATES = Object.freeze([
    {
        id: "bug-fix",
        name: "Bug fix",
        steps: ["Reproduce the bug", "Find the root cause", "Fix the code", "Add a regression test", "Verify and push"],
    },
    {
        id: "feature-pr",
        name: "Feature + PR",
        steps: ["Plan the change", "Implement the feature", "Add tests", "Update docs", "Open the pull request"],
    },
    {
        id: "investigation",
        name: "Investigation",
        steps: ["Define the question", "Gather evidence", "Analyze findings", "Report the conclusion"],
    },
    {
        id: "refactor",
        name: "Refactor",
        steps: ["Map current behavior", "Add safety tests", "Refactor in small steps", "Verify no behavior change"],
    },
]);

const MAX_USER_TEMPLATES = 30;

export function templatesFilePath(settingsFile = settingsFilePath()) {
    return join(dirname(settingsFile), "templates.json");
}

export async function loadUserTemplates(file = templatesFilePath()) {
    try {
        const parsed = JSON.parse(await readFile(file, "utf-8"));
        return Array.isArray(parsed) ? parsed.filter((t) => t?.id && t?.name && Array.isArray(t.steps)) : [];
    } catch (err) {
        if (err?.code === "ENOENT" || err instanceof SyntaxError) return [];
        throw err;
    }
}

export async function listTemplates(file = templatesFilePath()) {
    const user = await loadUserTemplates(file);
    return [...BUILT_IN_TEMPLATES.map((t) => ({ ...t, builtIn: true })), ...user.map((t) => ({ ...t, builtIn: false }))];
}

export async function findTemplate(id, file = templatesFilePath()) {
    return (await listTemplates(file)).find((t) => t.id === id) ?? null;
}

/** Save (or replace by name) a user template without progress or evidence. */
export async function saveUserTemplate({ name, steps, preserveExisting = false }, file = templatesFilePath()) {
    let cleanName = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const cleanSteps = (steps ?? []).map(planStep).filter((s) => s.title).map((s) => s.subSteps?.length ? s : s.title);
    if (!cleanName) throw new Error("A template needs a name.");
    if (cleanSteps.length === 0) throw new Error("A template needs at least one step.");
    const idFor = (label) => `user-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "template"}`;
    const user = await loadUserTemplates(file);
    let id = idFor(cleanName);
    if (preserveExisting) {
        const base = cleanName;
        for (let n = 2; user.some((t) => t.id === id); n++) {
            const suffix = ` (${n})`;
            cleanName = base.slice(0, 60 - suffix.length).trimEnd() + suffix;
            id = idFor(cleanName);
        }
    }
    const kept = [...user.filter((t) => t.id !== id), { id, name: cleanName, steps: cleanSteps }].slice(-MAX_USER_TEMPLATES);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(kept, null, 2), "utf-8");
    await rename(tmp, file);
    return { id, name: cleanName, steps: cleanSteps, builtIn: false };
}

export async function deleteUserTemplate(id, file = templatesFilePath()) {
    const user = await loadUserTemplates(file);
    const kept = user.filter((t) => t.id !== id);
    if (kept.length === user.length) return false;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(kept, null, 2), "utf-8");
    return true;
}
