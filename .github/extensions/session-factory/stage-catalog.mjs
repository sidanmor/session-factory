export const STAGE_CATALOG = Object.freeze([
    {
        id: "feature-plan",
        title: "Feature plan",
        summary: "Scope, approach, risks, and acceptance checks.",
        instructions: "Define the requested behavior, constraints, implementation approach, and acceptance checks.",
        completionCriterion: "The plan covers the requested scope, key risks, and verifiable acceptance checks.",
        requires: [],
        userInput: "What feature should I build? Describe the desired behavior, any constraints, and how you will judge that it is done.",
    },
    {
        id: "plan-review",
        title: "Plan review",
        summary: "Check the plan for gaps and unresolved risks.",
        instructions: "Review the feature plan for missing requirements, unnecessary scope, and unresolved risks.",
        completionCriterion: "The plan is approved or revised to address the review findings.",
        requires: ["feature-plan"],
        retryTargetId: "feature-plan",
    },
    {
        id: "implementation",
        title: "Implementation and fix",
        summary: "Build the approved change or fix the failure that sent it back.",
        instructions: "Implement the approved plan. On a retry, diagnose and fix the reported failure. Preserve existing behavior outside the requested scope, and leave deployment and environment validation to their own stages.",
        completionCriterion: "The planned change is implemented, any failure that triggered the retry has a fix with supporting evidence, and focused checks pass.",
        requires: ["plan-review"],
    },
    {
        id: "implementation-review",
        title: "Implementation review",
        summary: "Review the diff for correctness and regressions.",
        instructions: "Review the implementation and changed files for correctness, regressions, and maintainability.",
        completionCriterion: "Review findings are addressed or explicitly documented for the user.",
        requires: ["implementation"],
        retryTargetId: "implementation",
    },
    {
        id: "automated-checks",
        title: "Build & automated checks",
        summary: "Run the relevant build, test, and static checks.",
        instructions: "Run the relevant build, tests, and static checks for the implementation.",
        completionCriterion: "The required automated checks pass, or failures are diagnosed and fixed.",
        requires: ["implementation-review"],
        retryTargetId: "implementation",
    },
    {
        id: "test-env-deployment",
        title: "Test env deployment",
        summary: "Deploy the reviewed change to the test environment.",
        instructions: "Deploy the reviewed change to the configured test environment using its authorized deployment workflow.",
        completionCriterion: "The test deployment completes and the deployed version is identified.",
        requires: ["automated-checks"],
        userInput: "Which test environment should I deploy to, and how (pipeline, command, or workflow)?",
    },
    {
        id: "test-env-validation",
        title: "Test env validation",
        summary: "Validate the deployed behavior and smoke checks.",
        instructions: "Validate the deployed change in the test environment against the agreed acceptance checks.",
        completionCriterion: "The deployed test environment passes the required functional and smoke checks.",
        requires: ["test-env-deployment"],
        retryTargetId: "implementation",
    },
    {
        id: "prod-env-deployment",
        title: "Prod env deployment",
        summary: "Deploy the change to production.",
        instructions: "Deploy the change to production using its authorized deployment workflow.",
        completionCriterion: "The production deployment completes and the deployed version is identified.",
        requires: ["implementation"],
        retryTargetId: "implementation",
        userInput: "Which production deployment workflow should I use (pipeline, command, or release process)?",
    },
    {
        id: "prod-env-validation",
        title: "Prod env validation",
        summary: "Verify the production deployment and health checks.",
        instructions: "Validate the production deployment against the agreed acceptance and health checks.",
        completionCriterion: "Production passes the required functional and health checks.",
        requires: ["prod-env-deployment"],
        retryTargetId: "implementation",
    },
]);

const catalogById = new Map(STAGE_CATALOG.map((stage) => [stage.id, stage]));

export function getCatalogStage(id) {
    return catalogById.get(String(id ?? "")) ?? null;
}

/** Built-in stages that no longer exist. Saved configurations and stages that mention them skip them. */
export const REMOVED_STAGE_IDS = Object.freeze(new Set(["production-approval"]));
// Stages placed after a removed stage move to the stage it followed.
const REMOVED_STAGE_ANCHORS = Object.freeze({ "production-approval": "test-env-validation" });

export function isRemovedStageId(id) {
    return REMOVED_STAGE_IDS.has(String(id ?? ""));
}

export const MAX_CUSTOM_STAGES = 20;

function customText(value, label, max, { required = true, multiline = false } = {}) {
    let text = String(value ?? "");
    text = multiline ? text.replace(/\r\n?/g, "\n").trim() : text.replace(/\s+/g, " ").trim();
    if (!text && required) throw new Error(`${label} must not be empty.`);
    if (text.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
    return text;
}

function slug(text) {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "stage";
}

export const MAX_STAGE_REQUIREMENTS = 10;

/**
 * Validate one repository-defined stage. `takenIds` keeps generated IDs unique; `idPrefix`
 * namespaces generated IDs (for example by owner) so different users' stages never collide.
 */
export function normalizeCustomStage(input, takenIds = new Set(), { idPrefix = "custom" } = {}) {
    const title = customText(input?.title, "Stage title", 120);
    let id = String(input?.id ?? "").trim();
    if (!id) {
        const base = `${idPrefix}-${slug(title)}`;
        id = base;
        for (let n = 2; takenIds.has(id) || catalogById.has(id); n += 1) id = `${base}-${n}`;
    }
    if (!/^[\w-]{1,80}$/.test(id)) throw new Error("Stage IDs may contain only letters, numbers, _ or -.");
    if (catalogById.has(id) || isRemovedStageId(id)) throw new Error(`${id} is a built-in stage ID.`);
    const instructions = customText(input?.instructions, "Stage instructions", 4000, { multiline: true });
    const stage = {
        id,
        title,
        summary: customText(input?.summary, "Stage summary", 200, { required: false }) || instructions.split("\n")[0].slice(0, 200),
        instructions,
        completionCriterion: customText(input?.completionCriterion, "Completion criterion", 1000, { multiline: true }),
        after: input?.after ? (REMOVED_STAGE_ANCHORS[String(input.after)] ?? String(input.after)) : null,
    };
    const retryTargetId = input?.retryTargetId && !isRemovedStageId(input.retryTargetId) ? String(input.retryTargetId) : "";
    if (retryTargetId) stage.retryTargetId = retryTargetId;
    const userInput = customText(input?.userInput, "User input question", 500, { required: false, multiline: true });
    if (userInput) stage.userInput = userInput;
    const requires = Array.isArray(input?.requires)
        ? [...new Set(input.requires.map(String).filter((item) => item && !isRemovedStageId(item)))]
        : [];
    if (requires.length > MAX_STAGE_REQUIREMENTS) throw new Error(`A stage can require at most ${MAX_STAGE_REQUIREMENTS} stages.`);
    if (requires.includes(id)) throw new Error(`${title} cannot require itself.`);
    if (requires.length) stage.requires = requires;
    if (input?.manualApproval === true) stage.manualApproval = true;
    return stage;
}

/**
 * The built-in catalog plus repository custom stages, each placed right after its `after` stage
 * (or first when `after` is empty). Retry routes must point to an earlier stage.
 */
export function mergeCatalog(customStages = []) {
    if (!Array.isArray(customStages) || customStages.length === 0) {
        return STAGE_CATALOG.map((stage) => ({ ...stage, requires: [...stage.requires] }));
    }
    if (customStages.length > MAX_CUSTOM_STAGES) throw new Error(`A repository can define at most ${MAX_CUSTOM_STAGES} custom stages.`);
    const taken = new Set();
    const custom = customStages.map((raw) => {
        const stage = normalizeCustomStage(raw, taken);
        if (taken.has(stage.id)) throw new Error(`Duplicate custom stage ID: ${stage.id}.`);
        taken.add(stage.id);
        return { ...stage, requires: stage.requires ?? [], custom: true, ...(raw?.owner ? { owner: String(raw.owner) } : {}) };
    });
    const knownIds = new Set([...catalogById.keys(), ...taken]);
    const byAnchor = new Map();
    for (const stage of custom) {
        const anchor = stage.after && knownIds.has(stage.after) && stage.after !== stage.id ? stage.after : null;
        if (stage.after && !anchor) throw new Error(`${stage.title} is placed after an unknown stage: ${stage.after}.`);
        if (!byAnchor.has(anchor)) byAnchor.set(anchor, []);
        byAnchor.get(anchor).push(stage);
    }
    const merged = [];
    const placed = new Set();
    const emit = (stage) => {
        if (placed.has(stage.id)) return;
        placed.add(stage.id);
        merged.push(stage.custom ? stage : { ...stage, requires: [...stage.requires] });
        for (const child of byAnchor.get(stage.id) ?? []) emit(child);
    };
    for (const stage of byAnchor.get(null) ?? []) emit(stage);
    for (const stage of STAGE_CATALOG) emit(stage);
    const unplaced = custom.find((stage) => !placed.has(stage.id));
    if (unplaced) throw new Error(`${unplaced.title} has a circular placement.`);
    const positions = new Map(merged.map((stage, index) => [stage.id, index]));
    for (const stage of custom) {
        for (const dependency of stage.requires) {
            if (!positions.has(dependency) || positions.get(dependency) >= positions.get(stage.id)) {
                throw new Error(`${stage.title} can only require earlier stages.`);
            }
        }
        if (!stage.retryTargetId) continue;
        if (!positions.has(stage.retryTargetId) || positions.get(stage.retryTargetId) >= positions.get(stage.id)) {
            throw new Error(`${stage.title} must retry an earlier stage.`);
        }
    }
    return merged;
}

export function buildCatalogStages(rawStageIds, catalog = STAGE_CATALOG) {
    const stageIds = Array.isArray(rawStageIds) ? rawStageIds.filter((id) => !isRemovedStageId(id)) : rawStageIds;
    if (!Array.isArray(stageIds) || stageIds.length === 0) {
        throw new Error("Select at least one stage.");
    }
    const byId = new Map(catalog.map((stage) => [stage.id, stage]));
    const selected = new Set(stageIds.map(String));
    if (selected.size !== stageIds.length) throw new Error("A stage can only be selected once.");
    const unknown = [...selected].find((id) => !byId.has(id));
    if (unknown) throw new Error(`Unknown session stage: ${unknown}.`);
    const missing = [];
    for (const stage of catalog) {
        if (!selected.has(stage.id)) continue;
        for (const dependency of stage.requires) {
            if (!selected.has(dependency)) missing.push(`${stage.title} requires ${byId.get(dependency)?.title ?? dependency}.`);
        }
        if (stage.retryTargetId && !selected.has(stage.retryTargetId)) {
            missing.push(`${stage.title} needs ${byId.get(stage.retryTargetId)?.title ?? stage.retryTargetId} selected for its retry route.`);
        }
    }
    if (missing.length) throw new Error(missing.join(" "));
    return catalog.filter((stage) => selected.has(stage.id)).map((stage) => ({ ...stage, requires: [...stage.requires] }));
}
