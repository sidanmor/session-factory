// Export a mission or the full session flow using the recorded evidence.

export const EXPORT_FORMATS = Object.freeze({
    markdown: { label: "Markdown", suffix: "flow", extension: "md" },
    mermaid: { label: "Mermaid", suffix: "flow", extension: "mmd" },
    "pr-description": { label: "PR description", suffix: "pr-description", extension: "md" },
    "status-update": { label: "Status update", suffix: "status-update", extension: "txt" },
    postmortem: { label: "Postmortem", suffix: "postmortem", extension: "md" },
});

export function normalizeExportFormat(format) {
    return typeof format === "string" && Object.hasOwn(EXPORT_FORMATS, format) ? format : "markdown";
}

export function exportFilename(scope, format, stamp) {
    const { suffix, extension } = EXPORT_FORMATS[normalizeExportFormat(format)];
    return `${scope}-${suffix}-${stamp}.${extension}`;
}

const MARK = { done: "x", skipped: "-", active: " ", blocked: " ", pending: " " };
const LABEL = { active: " _(active)_", blocked: " _(blocked)_", skipped: " _(skipped)_" };

function missionsFor(scope, summary) {
    if (scope === "session") {
        return [...(summary.pastMissions ?? []), ...(summary.currentMission ? [summary.currentMission] : [])];
    }
    return summary.currentMission ? [summary.currentMission] : [];
}

function subStepSummary(step) {
    const p = step.subStepProgress;
    return p ? ` (${p.done}/${p.total} sub-steps done)` : "";
}

function stepLine(step, number) {
    let line = `- [${MARK[step.status] ?? " "}] ${number}. ${step.title}${LABEL[step.status] ?? ""}${subStepSummary(step)}`;
    if (step.evidence) line += ` — ${step.evidence}`;
    if (step.status === "blocked" && step.note) line += ` — ${step.note}`;
    return line;
}

export function toMarkdown(scope, summary) {
    const missions = missionsFor(scope, summary);
    const lines = [scope === "session" ? "# Session flow" : "# Mission flow", ""];
    if (missions.length === 0) return `${lines[0]}\n\nNo mission yet.\n`;
    if (scope === "session") {
        lines.push(`Progress: ${summary.progress.done}/${summary.progress.total} steps done across ${missions.length} mission${missions.length === 1 ? "" : "s"}.`, "");
    }
    missions.forEach((m, i) => {
        const current = m === summary.currentMission;
        lines.push(`## ${scope === "session" ? `${i + 1}. ` : ""}${m.mission}${current && scope === "session" ? " (current)" : ""}`, "");
        lines.push(`${m.progress.done}/${m.progress.total} steps done.`, "");
        for (const step of m.steps) {
            lines.push(stepLine(step, step.number));
            (step.subSteps ?? []).forEach((sub, i) => lines.push(`  ${stepLine(sub, `${step.number}.${i + 1}`)}`));
        }
        if (m.blocker) lines.push("", `> Blocker: ${m.blocker.reason}`);
        lines.push("");
    });
    return `${lines.join("\n").trimEnd()}\n`;
}

function mermaidText(text) {
    return String(text).replace(/["<>]/g, "'").replace(/\s+/g, " ").slice(0, 80);
}

export function toMermaid(scope, summary) {
    const missions = missionsFor(scope, summary);
    const lines = ["flowchart TD"];
    if (missions.length === 0) {
        lines.push('    empty["No mission yet"]');
        return `${lines.join("\n")}\n`;
    }
    const classes = { done: [], active: [], blocked: [], skipped: [] };
    let previous = null;
    missions.forEach((m, mi) => {
        const head = `m${mi}`;
        lines.push(`    ${head}{{"${mermaidText(m.mission)}"}}`);
        if (previous) lines.push(`    ${previous} --> ${head}`);
        previous = head;
        for (const step of m.steps) {
            const id = `m${mi}s${step.number}`;
            lines.push(`    ${id}["${step.number}. ${mermaidText(step.title)}${subStepSummary(step)}"]`);
            lines.push(`    ${previous} --> ${id}`);
            classes[step.status]?.push(id);
            (step.subSteps ?? []).forEach((sub, i) => {
                const subId = `${id}c${i + 1}`;
                lines.push(`    ${subId}["${step.number}.${i + 1}. ${mermaidText(sub.title)} (${sub.status})"]`);
                lines.push(`    ${id} -.-> ${subId}`);
                classes[sub.status]?.push(subId);
            });
            previous = id;
        }
    });
    lines.push(
        "    classDef done fill:#dafbe1,stroke:#1a7f37",
        "    classDef active fill:#ddf4ff,stroke:#0969da",
        "    classDef blocked fill:#ffebe9,stroke:#cf222e",
        "    classDef skipped fill:#f6f8fa,stroke:#8c959f,stroke-dasharray:4",
    );
    for (const [cls, ids] of Object.entries(classes)) if (ids.length) lines.push(`    class ${ids.join(",")} ${cls}`);
    return `${lines.join("\n")}\n`;
}

function section(lines, heading, items, empty) {
    lines.push(`## ${heading}`, "", ...(items.length ? items.map((item) => `- ${item}`) : [empty]), "");
}

function report(lines) {
    return `${lines.join("\n").trimEnd()}\n`;
}

function latestRunSnapshots(missions) {
    return new Map(missions.flatMap(({ configuredRun }) =>
        configuredRun ? [[configuredRun.id, configuredRun]] : []));
}

// Shell artifacts store command text, not results. Classify common invocations
// without copying their arguments (which may include private values).
const TEST_COMMAND = /(?:^|&&|;)\s*(?:node\s+--test\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck)\b|(?:dotnet|go|cargo)\s+test\b|(?:pytest|vitest|jest|ctest)\b|python(?:3)?\s+-m\s+(?:pytest|unittest)\b)/i;
const TEST_TITLE = /\b(?:tests?|testing|validation|validat(?:e|ing)|verif(?:y|ication)|checks?|lint|typecheck)\b/i;
const TEST_EVIDENCE = /\b(?:tests?|test suites?|lint|type-?check(?:ing)?)\b/i;

function toPrDescription(scope, summary) {
    const missions = missionsFor(scope, summary);
    const steps = missions.flatMap((m) => m.steps.map((step) => ({ mission: m.mission, step })));
    const artifacts = (kind) => [...new Set(steps.flatMap(({ step }) =>
        (step.artifacts?.[kind] ?? []).map(({ value }) => value)))];
    const label = (mission, title) => missions.length > 1 ? `${mission}: ${title}` : title;
    const tests = steps.flatMap(({ mission, step }) => {
        const hasTestCommand = step.artifacts?.commands?.some(({ value }) => TEST_COMMAND.test(value));
        const name = label(mission, step.title);
        if (step.evidence && (TEST_TITLE.test(step.title) || TEST_EVIDENCE.test(step.evidence))) {
            return [`${name} — ${step.evidence}`];
        }
        return hasTestCommand ? [`${name} — check command recorded; no result recorded.`] : [];
    });
    const runs = latestRunSnapshots(missions);
    for (const m of missions) {
        if (m.configuredRun && runs.get(m.configuredRun.id) !== m.configuredRun) continue;
        for (const stage of m.configuredRun?.stages ?? []) {
            if (!TEST_TITLE.test(stage.title)) continue;
            for (const attempt of stage.attemptHistory ?? []) {
                if (["completed", "failed"].includes(attempt.outcome) && attempt.evidence) {
                    tests.push(`${label(m.mission, stage.title)} (attempt ${attempt.attempt}, ${attempt.outcome}) — ${attempt.evidence}`);
                }
            }
        }
    }
    const lines = ["# PR description", ""];
    section(lines, "Summary", missions.map((m) => `${m.mission} (${m.progress.done}/${m.progress.total} steps done)`), "No mission yet.");
    lines.push("## Steps and evidence", "");
    if (!steps.length) lines.push("No steps recorded.", "");
    for (const m of missions) {
        if (!m.steps.length) continue;
        if (missions.length > 1) lines.push(`### ${m.mission}`, "");
        lines.push(...m.steps.map(stepLine), "");
    }
    section(lines, "Files changed", artifacts("files"), "No file changes recorded.");
    section(lines, "Commits", artifacts("commits"), "No commits recorded.");
    section(lines, "Test evidence", [...new Set(tests)], "No test evidence recorded.");
    return report(lines);
}

function shortLine(value) {
    const line = String(value).replace(/\s+/g, " ").trim();
    return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

function toStatusUpdate(scope, summary) {
    const missions = missionsFor(scope, summary);
    if (!missions.length) return "Status update: No mission yet.\n";
    const focus = missions.at(-1);
    const { done, total } = scope === "session" ? summary.progress : focus.progress;
    const lines = [`Status update: ${shortLine(focus.mission)}`,
        `Progress: ${done}/${total} steps done${scope === "session" ? ` across ${missions.length} mission${missions.length === 1 ? "" : "s"}` : ""}.`];
    const latest = focus.steps.filter((step) => step.status === "done").reduce((last, step) =>
        !last || (step.finishedAt ?? "") >= (last.finishedAt ?? "") ? step : last, null);
    const active = focus.steps.find((step) => step.status === "active");
    const next = focus.steps.find((step) => step.status === "pending");
    const blockedStep = focus.steps.find((step) => step.status === "blocked");
    const blocker = focus.blocker?.reason ?? blockedStep?.note ?? blockedStep?.title;
    if (latest) lines.push(`Done: ${shortLine(latest.title)}`);
    if (active) lines.push(`In progress: ${shortLine(active.title)}`);
    else if (next && !blocker) lines.push(`Next: ${shortLine(next.title)}`);
    if (blocker) lines.push(`Blocked: ${shortLine(blocker)}`);
    return report(lines);
}

function toPostmortem(scope, summary) {
    const missions = missionsFor(scope, summary);
    if (summary.standaloneRun) {
        missions.push({ mission: summary.standaloneRun.mission, steps: [], configuredRun: summary.standaloneRun });
    }
    const runs = latestRunSnapshots(missions);
    const timeline = [], blockers = [], retries = [], rollbacks = [];
    for (const m of missions) {
        const prefix = missions.length > 1 ? `${m.mission}: ` : "";
        const event = (at, text) => { if (at) timeline.push({ at, text: prefix + text }); };
        event(m.startedAt, `Mission started: ${m.mission}`);
        for (const step of m.steps) {
            event(step.startedAt, `Step started: ${step.title}`);
            if (step.status === "done" || step.status === "skipped") {
                event(step.finishedAt, `Step ${step.status}: ${step.title}`);
            }
            if (step.status === "blocked" && step.number !== m.blocker?.step) {
                blockers.push(`${prefix}${step.title}${step.note ? ` — ${step.note}` : ""}`);
            }
        }
        for (const { at, text } of m.blockerActivity ?? []) event(at, text);
        if (m.blocker) {
            blockers.push(`${prefix}${m.blocker.reason}`);
            if (!m.blockerActivity?.some(({ at }) => at === m.blocker.since)) {
                event(m.blocker.since, `Blocked: ${m.blocker.reason}`);
            }
        }
        const run = m.configuredRun;
        if (!run || runs.get(run.id) !== run) continue;
        const title = (id) => run.stages.find((stage) => stage.id === id)?.title ?? id;
        event(run.createdAt, "Configured run started");
        for (const stage of run.stages) {
            for (const attempt of stage.attemptHistory ?? []) {
                event(attempt.completedAt, `${stage.title} (attempt ${attempt.attempt}): ${attempt.outcome}`);
            }
        }
        for (const retry of run.retryHistory ?? []) {
            const source = title(retry.fromStageId);
            if (retry.targetStageId) {
                const route = `${source} → ${title(retry.targetStageId)}`;
                retries.push(`${prefix}${retry.failedAt} — ${route} — ${retry.evidence}`);
                event(retry.failedAt, `Retry routed: ${route}`);
            } else {
                blockers.push(`${prefix}${source} failed without a retry route — ${retry.evidence}`);
            }
        }
        if (run.resolution?.outcome === "rolled_back") {
            rollbacks.push(`${prefix}${run.resolution.completedAt} — ${run.resolution.evidence}`);
            event(run.resolution.completedAt, "Rollback recorded");
        } else {
            event(run.completedAt, `Configured run ${run.status}`);
        }
    }
    const lines = ["# Postmortem", ""];
    section(lines, "Summary", missions.map((m) => m.mission), "No mission yet.");
    section(lines, "Timeline", timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
        .map(({ at, text }) => `${at} — ${text}`), "No timeline events recorded.");
    section(lines, "Blockers", blockers, "No unresolved mission blockers or unhandled stage failures recorded.");
    section(lines, "Retries", retries, "No retry routes recorded.");
    section(lines, "Rollback", rollbacks, "No rollback recorded.");
    return report(lines);
}

export function exportFlow({ scope = "mission", format = "markdown" }, summary) {
    switch (format) {
        case "mermaid": return toMermaid(scope, summary);
        case "pr-description": return toPrDescription(scope, summary);
        case "status-update": return toStatusUpdate(scope, summary);
        case "postmortem": return toPostmortem(scope, summary);
        default: return toMarkdown(scope, summary);
    }
}
