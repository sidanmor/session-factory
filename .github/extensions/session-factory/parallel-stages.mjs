export function parallelGroupId(value) {
    if (value == null || value === "") return undefined;
    if (typeof value !== "string" || !/^[\w-]{1,80}$/.test(value)) {
        throw new Error("Parallel group names may contain only letters, numbers, _ or - (up to 80 characters).");
    }
    return value;
}

export function validateParallelGroups(stages) {
    const seen = new Set();
    const byId = new Map(stages.map((stage) => [stage.id, stage]));
    let previous;
    for (const stage of stages) {
        const group = stage.parallelGroup;
        if (group) {
            if (group !== previous && seen.has(group)) {
                throw new Error(`Parallel group ${group} must be consecutive.`);
            }
            seen.add(group);
            if (stage.manualApproval || stage.userInput) {
                throw new Error(`${stage.title} cannot require an approval or an initial user question in a parallel group.`);
            }
            if ([...(stage.requires ?? []), stage.retryTargetId].some((id) => byId.get(id)?.parallelGroup === group)) {
                throw new Error(`${stage.title} cannot require or retry a stage in its own parallel group.`);
            }
        }
        previous = group;
    }
}

export const PARALLEL_BRANCH_PREFIX = "[Session Factory parallel branch]";
export const PARALLEL_REPORT_PREFIX = "[Session Factory parallel report]";

export function parallelLaunchPrompt(run, branches, parentSessionId, prompts, prefix, baseBranch) {
    const flow = run.stages.map((stage) => `- ${stage.title}${stage.parallelGroup ? ` (parallel: ${stage.parallelGroup})` : ""}`);
    return [
        `${prefix} Launch parallel group ${branches[0].parallelGroup}. Parent session: ${parentSessionId}.`,
        "Show the user the flow, then call create_session once per branch below. Use coordinate_with_creator: true and kickoff.mode: interactive.",
        "Use each decoded kickoff.prompt exactly as supplied. Launch all branches without waiting for any to finish; they will run concurrently in separate worktrees. Do not dispatch the same branch twice, do not do branch work in this session, and do not report results on their behalf.",
        "If the runtime cannot confirm a launch, do not retry it. Session Factory will pause for inspection.",
        ...flow,
        JSON.stringify(branches.map((stage, index) => ({
            name: stage.dispatchSnapshot.title.slice(0, 40),
            coordinate_with_creator: true,
            workspace_type: "worktree",
            base_branch: baseBranch,
            kickoff: { mode: "interactive", prompt: prompts[index] },
        })), null, 2),
    ].join("\n");
}

export function parallelBranchPrompt(attemptId, prompt) {
    return `${PARALLEL_BRANCH_PREFIX} ${attemptId}\n${prompt}`;
}

export function parallelBranchAttempt(prompt) {
    const first = typeof prompt === "string" ? prompt.split(/\r?\n/, 1)[0] : "";
    const prefix = `${PARALLEL_BRANCH_PREFIX} `;
    return first.startsWith(prefix) ? first.slice(prefix.length) : null;
}

export function parseParallelReport(content) {
    const prefix = `${PARALLEL_REPORT_PREFIX} `;
    if (typeof content !== "string" || !content.startsWith(prefix) || content.length > 4096) return null;
    let report;
    try {
        report = JSON.parse(content.slice(prefix.length));
    } catch {
        return null;
    }
    if (!report || !["completed", "failed"].includes(report.outcome)
        || typeof report.stageId !== "string" || typeof report.attemptId !== "string"
        || typeof report.evidence !== "string" || !report.evidence.trim()) return null;
    return report;
}
