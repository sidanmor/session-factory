import { normalizeStageCondition } from "./stage-conditions.mjs";
import { parallelGroupId, validateParallelGroups } from "./parallel-stages.mjs";
import { MAX_VERIFY_COMMAND_CHARS, normalizeVerifyTimeout } from "./verify.mjs";

export const STAGE_CATALOG = Object.freeze([
    {
        id: "feature-plan",
        title: "Feature plan",
        summary: "Define scope, the proposed change, and how to verify it.",
        instructions: [
            "1. Establish the requested outcome, constraints, and what is out of scope. Inspect the relevant repository code, docs, and tests to understand current behavior; distinguish verified facts from assumptions.",
            "2. Describe the proposed changes, affected components or interfaces, key risks and mitigations, and acceptance checks with observable expected results. Ask for decisions that materially affect the plan instead of guessing.",
            "3. Share the plan in chat for the next stage. On retry, revise it against the supplied review findings and explain what changed. Do not implement or deploy.",
        ].join("\n"),
        completionCriterion: "A repository-grounded plan is shared with scope, approach, risks, and observable acceptance checks. Decisions needed to proceed are resolved, and any findings that triggered a retry are addressed. Cite the plan and its key verification points.",
        requires: [],
        userInput: "What feature should I build? Describe the desired behavior, the constraints that matter, and what would demonstrate that it works.",
    },
    {
        id: "plan-review",
        title: "Plan review",
        summary: "Check that the plan is feasible, scoped, and verifiable.",
        instructions: [
            "1. Compare the latest plan with the user's requirements and the relevant repository code and constraints. Check for omissions, unnecessary scope, incorrect assumptions, unhandled failure cases, and acceptance checks that cannot prove the requested behavior.",
            "2. Report actionable findings with the affected part of the plan, supporting evidence, and what needs to change. Report a failed stage for blocking findings so Feature plan can revise it; do not rewrite or implement the plan here.",
        ].join("\n"),
        completionCriterion: "The review identifies no unresolved blocker to implementation. Record what was checked and any non-blocking risks; do not describe this as user approval.",
        requires: ["feature-plan"],
        retryTargetId: "feature-plan",
    },
    {
        id: "implementation",
        title: "Implementation and fix",
        summary: "Implement the reviewed plan or fix the cause of a failed stage.",
        instructions: [
            "1. Implement the latest reviewed plan using repository conventions. Keep the diff focused, preserve unrelated behavior and user changes, and update directly affected tests and documentation.",
            "2. On retry, inspect the supplied failure evidence and current state before editing. Reproduce or substantiate the failure, then fix its cause. If the cause was external, verify that it is resolved before proceeding; do not make an unrelated code change to satisfy a retry.",
            "3. Run focused checks that exercise the change or fix. Leave broader review, deployment, and environment validation to their respective stages.",
        ].join("\n"),
        completionCriterion: "The diff implements the reviewed scope. Applicable focused checks pass, and a retry includes evidence that the reported cause was addressed. Cite the affected files, the checks and their results, and any verification left for another stage.",
        requires: ["plan-review"],
    },
    {
        id: "implementation-review",
        title: "Implementation review",
        summary: "Review the actual diff against the plan and acceptance checks.",
        instructions: [
            "1. Review the current diff against the intended base, the reviewed plan, and the repository's conventions. Trace affected callers and tests where needed. Look for concrete correctness, security, compatibility, and regression risks, including failure paths and missing coverage.",
            "2. Report actionable findings with the file and line, triggering condition, and impact. Fail the stage for blocking findings so Implementation and fix can address them; do not fix the diff or treat documenting a blocker as resolving it.",
        ].join("\n"),
        completionCriterion: "The current diff was reviewed and no blocking findings remain. Record the reviewed revision or diff scope, what was checked, and any non-blocking findings.",
        requires: ["implementation"],
        retryTargetId: "implementation",
    },
    {
        id: "automated-checks",
        title: "Build & automated checks",
        summary: "Verify the current change with the required build, tests, and static checks.",
        instructions: [
            "1. Use repository docs and CI configuration to identify the required build, tests, and static checks. Run them against the current change, or inspect completed CI results for an exact revision that contains the entire change, including any fixes made on retry.",
            "2. Record commands or CI run links and outcomes. Explain why any check is not applicable. A queued, skipped, unavailable, or failing required check is not a pass; report the failed check or blocker with its error or log. Do not weaken checks or fix the implementation in this stage.",
        ].join("\n"),
        completionCriterion: "Every applicable required automated check passed on the change being advanced. Evidence identifies the revision or working tree checked and the actual outcomes, with reasons for any non-applicable checks.",
        requires: ["implementation-review"],
        retryTargetId: "implementation",
    },
    {
        id: "test-env-deployment",
        title: "Test env deployment",
        summary: "Roll out the checked revision to the designated test environment.",
        instructions: [
            "1. Confirm the designated test target, authorized workflow, and exact revision or artifact that passed the required checks. Verify the workflow inputs resolve to that target and version. If the target or workflow is not established, ask without preselecting an answer.",
            "2. Run the workflow and monitor it to a terminal result. If the result is uncertain, check the deployment system or target before starting another rollout. Leave functional and smoke checks to Test env validation.",
        ].join("\n"),
        completionCriterion: "The test rollout succeeded and the target reports the intended version. Record the target, deployed artifact or revision, and terminal workflow result with a run ID or equivalent evidence.",
        requires: ["automated-checks"],
        userInput: "Which test environment should receive this change, and which authorized pipeline, command, or workflow should deploy it?",
    },
    {
        id: "test-env-validation",
        title: "Test env validation",
        summary: "Check the deployed test version against acceptance and smoke checks.",
        instructions: [
            "1. Confirm the test target and running version match the deployment evidence. Run the agreed acceptance checks and relevant smoke checks against that deployed version, not just a local build.",
            "2. Capture expected and actual results. For a mismatch or failure, record the version, environment, and steps or logs needed to reproduce it. If a required check cannot run, record the blocker rather than marking it passed.",
        ].join("\n"),
        completionCriterion: "The expected version is running in the intended test environment and every required functional and smoke check passed there. Record the version, check results, and supporting evidence.",
        requires: ["test-env-deployment"],
        retryTargetId: "implementation",
    },
    {
        id: "prod-env-deployment",
        title: "Prod env deployment",
        summary: "Roll out the intended release to the designated production target.",
        instructions: [
            "1. Confirm the production target, authorized release workflow, and exact revision or artifact. Ask without preselecting an answer if the target or workflow is not established. Match the release to the completed stages in this run; do not claim checks or validation that were not selected.",
            "2. Use the release workflow's normal controls. Do not bypass required approvals or safeguards, substitute a target or version, or perform an unrequested rollback.",
            "3. Follow the rollout to a terminal result. If the outcome is uncertain, reconcile the previous attempt against the deployment system or target before re-running it. Leave functional and health checks to Prod env validation.",
        ].join("\n"),
        completionCriterion: "The production rollout succeeded and the intended version is reported on the designated target. Record the target, deployed artifact or revision, and terminal release result with a run ID or equivalent evidence.",
        requires: ["implementation"],
        retryTargetId: "implementation",
        userInput: "Which production target should receive this release, and which authorized pipeline, command, or release process should deploy it?",
    },
    {
        id: "prod-env-validation",
        title: "Prod env validation",
        summary: "Verify the production version, critical behavior, and service health.",
        instructions: [
            "1. Verify the production target and running version against the deployment evidence. Run the agreed production-safe functional checks and compare health signals with the release criteria for any required observation window. Do not invent thresholds or shorten the window.",
            "2. Prefer read-only or otherwise authorized non-disruptive checks. Do not run destructive tests, introduce unapproved data, redeploy, or roll back in this stage.",
            "3. Record the actual results, timing, and evidence for unhealthy signals, failed checks, or checks that could not be run. Report a failure if the criterion cannot be verified.",
        ].join("\n"),
        completionCriterion: "The intended version is running on the designated production target, all required production-safe checks passed, and the required health signals meet the agreed thresholds. Record the version, checks, and observation results.",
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
    const when = normalizeStageCondition(input?.when);
    if (when && stage.manualApproval) throw new Error("Manual approval gates cannot have a stage condition.");
    if (when) stage.when = when;
    const parallelGroup = parallelGroupId(input?.parallelGroup);
    if (parallelGroup) {
        stage.parallelGroup = parallelGroup;
        validateParallelGroups([stage]);
    }
    const verify = customText(input?.verify, "Verify command", MAX_VERIFY_COMMAND_CHARS, { required: false });
    if (verify) {
        stage.verify = verify;
        const timeout = normalizeVerifyTimeout(input?.verifyTimeoutSeconds);
        if (timeout) stage.verifyTimeoutSeconds = timeout;
    }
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
        return {
            ...stage, requires: stage.requires ?? [], custom: true,
            ...(raw?.owner ? { owner: String(raw.owner) } : {}),
            // The repository file a verify command came from; running it needs the user's approval.
            ...(stage.verify && typeof raw?.verifySource === "string" && raw.verifySource ? { verifySource: raw.verifySource } : {}),
        };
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
    const stages = catalog.filter((stage) => selected.has(stage.id)).map((stage) => ({ ...stage, requires: [...stage.requires] }));
    validateParallelGroups(stages);
    return stages;
}
