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
        title: "Implementation",
        summary: "Build the approved change without unrelated scope.",
        instructions: "Implement the approved plan, preserving existing behavior outside the requested scope.",
        completionCriterion: "The planned change is implemented and focused checks pass.",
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
        retryTargetId: "test-env-deployment",
    },
    {
        id: "production-approval",
        title: "Production approval",
        summary: "Wait for explicit user approval before production.",
        instructions: "Wait for the user to approve the initial production deployment or a production retry.",
        completionCriterion: "The user explicitly approved this production deployment attempt.",
        requires: ["test-env-validation"],
        manualApproval: true,
    },
    {
        id: "prod-env-deployment",
        title: "Prod env deployment",
        summary: "Deploy the approved change to production.",
        instructions: "Deploy the approved change to production using its authorized deployment workflow.",
        completionCriterion: "The production deployment completes and the deployed version is identified.",
        requires: ["production-approval"],
        retryTargetId: "production-approval",
        userInput: "Which production deployment workflow should I use (pipeline, command, or release process)?",
    },
    {
        id: "prod-env-validation",
        title: "Prod env validation",
        summary: "Verify the production deployment and health checks.",
        instructions: "Validate the production deployment against the agreed acceptance and health checks.",
        completionCriterion: "Production passes the required functional and health checks.",
        requires: ["prod-env-deployment"],
        retryTargetId: "production-approval",
    },
]);

const catalogById = new Map(STAGE_CATALOG.map((stage) => [stage.id, stage]));

export function getCatalogStage(id) {
    return catalogById.get(String(id ?? "")) ?? null;
}

export function buildCatalogStages(stageIds) {
    if (!Array.isArray(stageIds) || stageIds.length === 0) {
        throw new Error("Select at least one stage.");
    }
    const selected = new Set(stageIds.map(String));
    if (selected.size !== stageIds.length) throw new Error("A stage can only be selected once.");
    const unknown = [...selected].find((id) => !catalogById.has(id));
    if (unknown) throw new Error(`Unknown session stage: ${unknown}.`);
    const missing = [];
    for (const stage of STAGE_CATALOG) {
        if (!selected.has(stage.id)) continue;
        for (const dependency of stage.requires) {
            if (!selected.has(dependency)) missing.push(`${stage.title} requires ${catalogById.get(dependency).title}.`);
        }
        if (stage.retryTargetId && !selected.has(stage.retryTargetId)) {
            missing.push(`${stage.title} needs ${catalogById.get(stage.retryTargetId).title} selected for its retry route.`);
        }
    }
    if (missing.length) throw new Error(missing.join(" "));
    return STAGE_CATALOG.filter((stage) => selected.has(stage.id)).map((stage) => ({ ...stage, requires: [...stage.requires] }));
}
