import { createHash } from "node:crypto";
import { isStepEstimate } from "./schema.mjs";
import { elapsedStepMs } from "./store.mjs";

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const clean = (title) => typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
const normalize = (title) => clean(title).normalize("NFKC").toLowerCase()
    .replace(/[\p{P}\s]+/gu, " ").trim();
const keyOf = (titles) => JSON.stringify(titles);
const withoutOne = (titles) => titles.map((_, i) => keyOf(titles.filter((__, j) => i !== j)));

function readStep(step) {
    const title = clean(typeof step === "string" ? step : step?.title);
    return {
        title,
        durationMs: step?.status === "done" ? elapsedStepMs(step.startedAt, step.finishedAt) : null,
        estimateMinutes: step?.status !== "skipped" && isStepEstimate(step?.estimateMinutes) ? step.estimateMinutes : null,
    };
}

function readPlan(steps) {
    return steps.map((step) => ({
        ...readStep(step),
        subSteps: Array.isArray(step?.subSteps) ? step.subSteps.map(readStep) : [],
    }));
}

function signature({ title, subSteps }) {
    const parent = normalize(title);
    const children = subSteps.map((sub) => normalize(sub.title));
    return parent && children.every(Boolean) ? keyOf([parent, ...children]) : "";
}

function median(samples) {
    if (!samples.length) return null;
    samples.sort((a, b) => a - b);
    return (samples[Math.floor((samples.length - 1) / 2)] + samples[Math.floor(samples.length / 2)]) / 2;
}

function addGroup(cluster, group) {
    const shorter = cluster.titles.length <= group.titles.length ? cluster.titles : group.titles;
    const longer = shorter === cluster.titles ? group.titles : cluster.titles;
    let i = 0;
    for (let j = 0; j < longer.length && i < shorter.length; j++) {
        if (shorter[i] !== longer[j]) continue;
        const [target, source] = shorter === cluster.titles ? [i, j] : [j, i];
        for (const steps of group.plans) {
            const step = steps[source];
            const sample = cluster.samples[target];
            if (step.durationMs !== null) sample.durations.push(step.durationMs);
            if (step.estimateMinutes !== null) sample.estimates.push(step.estimateMinutes);
            step.subSteps.forEach((sub, index) => {
                if (sub.durationMs !== null) sample.subDurations[index].push(sub.durationMs);
            });
        }
        i++;
    }
    cluster.count += group.plans.length;
}

/** Group ordered title patterns, anchored on the most frequent exact sequences. */
export function suggestTemplates(missions, templates = []) {
    const exact = new Map();
    for (const mission of missions) {
        if (mission?.draft || !Array.isArray(mission?.steps) || !mission.steps.length) continue;
        const plan = readPlan(mission.steps);
        const titles = plan.map(signature);
        if (!titles.every(Boolean)) continue;
        const key = keyOf(titles);
        const steps = plan.map(({ title, subSteps }) => ({ title, subSteps: subSteps.map((sub) => sub.title) }));
        const label = keyOf(steps);
        if (!exact.has(key)) exact.set(key, { key, titles, label, steps, plans: [] });
        const group = exact.get(key);
        if (compare(label, group.label) < 0) Object.assign(group, { label, steps });
        group.plans.push(plan);
    }

    const anchors = new Map();
    const shortened = new Map();
    for (const group of [...exact.values()].sort((a, b) =>
        b.plans.length - a.plans.length || a.titles.length - b.titles.length || compare(a.key, b.key))) {
        const variants = group.titles.length >= 4 ? withoutOne(group.titles) : [];
        const candidates = [shortened.get(group.key), ...variants.map((key) => anchors.get(key))].filter(Boolean);
        let cluster = candidates.reduce((best, next) => !best || next.rank < best.rank ? next : best, null);
        if (!cluster) {
            cluster = {
                ...group, count: 0, rank: anchors.size,
                samples: group.steps.map(({ subSteps }) => ({ durations: [], estimates: [], subDurations: subSteps.map(() => []) })),
            };
            anchors.set(group.key, cluster);
            for (const key of variants) if (!shortened.has(key)) shortened.set(key, cluster);
        }
        addGroup(cluster, group);
    }

    const existing = new Set(templates.map((template) => keyOf(readPlan(template.steps).map(signature))));
    return [...anchors.values()]
        .filter((cluster) => cluster.count >= 2 && !existing.has(cluster.key))
        .sort((a, b) => b.count - a.count || compare(a.key, b.key))
        .slice(0, 5)
        .map(({ key, count, steps, samples }) => ({
            id: createHash("sha256").update(key).digest("hex"),
            name: `${steps[0].title.slice(0, 51).trimEnd()} workflow`,
            count,
            steps: steps.map(({ title, subSteps }, i) => {
                const { durations, estimates, subDurations } = samples[i];
                return {
                    title, medianDurationMs: median(durations),
                    ...(!durations.length && estimates.length ? { medianEstimateMinutes: median(estimates) } : {}),
                    ...(subSteps.length ? { subSteps: subSteps.map((title, j) => ({
                        title, medianDurationMs: median(subDurations[j]),
                    })) } : {}),
                };
            }),
        }));
}
