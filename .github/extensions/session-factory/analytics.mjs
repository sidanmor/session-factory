import { configuredRunHistory, configuredStageRetries, elapsedStepMs, STALL_TURNS } from "./store.mjs";
import { isStepEstimate } from "./schema.mjs";

function stepSample(step) {
    const durationMs = step.status === "done" ? elapsedStepMs(step.startedAt, step.finishedAt) : null;
    return {
        title: step.title,
        blocked: step.status === "blocked" || step.wasBlocked === true,
        stalled: step.wasStalled === true || (step.status === "active" && step.idleTurns >= STALL_TURNS),
        durationMs,
        estimateMs: isStepEstimate(step.estimateMinutes) ? step.estimateMinutes * 60_000 : null,
    };
}

/** Keep only the telemetry needed by the dashboard, not prompts or evidence. */
export function analyticsSample(state, repository) {
    const missions = [...(state.pastMissions ?? []), state].flatMap((mission) => {
        const steps = (mission.steps ?? []).filter((step) => typeof step?.title === "string" && step.status !== "skipped");
        if (mission.draft || !steps.length) return [];
        const subSteps = steps.flatMap((step) => (step.subSteps ?? []).filter((sub) => sub.status !== "skipped")
            .map((sub) => ({ ...stepSample(sub), title: `${step.title} › ${sub.title}` })));
        const topLevel = steps.map(stepSample);
        return [{
            template: typeof mission.template?.id === "string" && typeof mission.template?.name === "string" ? mission.template : null,
            blocked: !!mission.blocker || mission.hadBlocker === true ||
                mission.planHistory?.some((revision) => revision.blocker) ||
                (Array.isArray(mission.blockerActivity) && mission.blockerActivity.some((entry) =>
                    /^(Blocked(?: at step \d+)?:|(?:Step \d+|Sub-step \d+\.\d+) → blocked:)/.test(entry?.text))) ||
                [...topLevel, ...subSteps].some((step) => step.blocked),
            completed: steps.every((step) => step.status === "done"),
            steps: topLevel,
            subSteps,
        }];
    });
    const runs = configuredRunHistory(state);
    const uniqueRuns = state.run && !runs.some(({ id }) => id === state.run.id) ? [state.run, ...runs] : runs;
    const stages = uniqueRuns.flatMap((run) => [...run.stages, ...(run.removedStages ?? [])]
        .map((stage) => ({ id: stage.id, title: stage.title, retries: configuredStageRetries(stage) })));
    return { repository, missions, stages };
}

export function aggregateAnalytics(samples, { repository = "", template = "" } = {}) {
    const repositories = new Set();
    const templates = new Map();
    const stepTitles = new Map();
    const stageRetries = new Map();
    let missions = 0, blocked = 0, completed = 0, durationSum = 0, timedSteps = 0;
    let subDurationSum = 0, timedSubSteps = 0, estimatedSteps = 0, overEstimate = 0, estimateDeltaSum = 0;

    for (const sample of samples) {
        if (sample.repository) repositories.add(sample.repository);
        for (const mission of sample.missions) {
            if (mission.template) templates.set(mission.template.id, mission.template.name);
        }
        if (repository && sample.repository !== repository) continue;
        for (const mission of sample.missions) {
            if (template && mission.template?.id !== template) continue;
            missions++;
            if (mission.blocked) blocked++;
            if (mission.completed) completed++;
            for (const step of mission.steps) {
                if (step.durationMs !== null) {
                    timedSteps++;
                    durationSum += step.durationMs;
                    if (step.estimateMs !== null) {
                        const delta = step.durationMs - step.estimateMs;
                        estimatedSteps++;
                        estimateDeltaSum += delta;
                        if (delta > 0) overEstimate++;
                    }
                }
            }
            for (const step of mission.subSteps) {
                if (step.durationMs !== null) {
                    timedSubSteps++;
                    subDurationSum += step.durationMs;
                }
            }
            for (const step of [...mission.steps, ...mission.subSteps]) {
                if (step.blocked || step.stalled) {
                    const key = step.title.toLowerCase();
                    const row = stepTitles.get(key) ?? { title: step.title, blocked: 0, stalled: 0, count: 0 };
                    if (step.blocked) row.blocked++;
                    if (step.stalled) row.stalled++;
                    row.count++;
                    stepTitles.set(key, row);
                }
            }
        }
        // Configured runs are independent of checklist templates.
        if (template) continue;
        for (const stage of sample.stages) {
            if (!stage.retries) continue;
            const row = stageRetries.get(stage.id) ?? { title: stage.title, count: 0 };
            row.count += stage.retries;
            stageRetries.set(stage.id, row);
        }
    }

    const ranked = (rows) => [...rows.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
    return {
        repositories: [...repositories].sort((a, b) => a.localeCompare(b)),
        templates: [...templates].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
        missions, blocked, completed, timedSteps,
        averageStepDurationMs: timedSteps ? durationSum / timedSteps : null,
        timedSubSteps,
        averageSubStepDurationMs: timedSubSteps ? subDurationSum / timedSubSteps : null,
        estimatedSteps, overEstimate,
        averageEstimateDeltaMs: estimatedSteps ? estimateDeltaSum / estimatedSteps : null,
        blockerRate: missions ? blocked / missions : null,
        completionRate: missions ? completed / missions : null,
        problemSteps: ranked(stepTitles).slice(0, 10),
        stageRetries: ranked(stageRetries),
    };
}
