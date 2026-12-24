// Export a mission or the full session flow as Markdown or a Mermaid diagram.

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

export function exportFlow({ scope = "mission", format = "markdown" }, summary) {
    if (format === "mermaid") return toMermaid(scope, summary);
    return toMarkdown(scope, summary);
}
