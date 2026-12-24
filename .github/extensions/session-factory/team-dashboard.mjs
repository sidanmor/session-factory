import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { settingsFilePath } from "./settings.mjs";
import { activeStep, progress, stalledStep } from "./store.mjs";

const FILE = "session-factory-summary.json";
const DIRECTORY = ".github/session-factory/team";
const LOGIN = /^[a-z0-9][a-z0-9-]{0,38}$/i;
const GIST = /^[a-f0-9]{5,64}$/i;
const PR = /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/pull\/[1-9]\d{0,11}$/i;
const MAX_LINKS = 10;
const MAX_SOURCES = 100;

export class TeamDashboardError extends Error {}

export function teamConfigPath() {
    return join(dirname(settingsFilePath()), "team-dashboard.json");
}

export function normalizeTeamConfig(config) {
    if (config?.type === "gist") {
        const { publishGist = null, readGists = [] } = config;
        if ((publishGist !== null && (typeof publishGist !== "string" || !GIST.test(publishGist))) ||
            !Array.isArray(readGists) || readGists.length > MAX_SOURCES ||
            readGists.some((id) => typeof id !== "string" || !GIST.test(id))) {
            throw new TeamDashboardError("Use GitHub Gist IDs (not URLs or credentials) and at most 100 read Gists.");
        }
        return {
            type: "gist",
            publishGist: publishGist?.toLowerCase() ?? null,
            readGists: [...new Set(readGists.map((id) => id.toLowerCase()))],
        };
    }
    if (config?.type === "repository") {
        const { repository, branch } = config;
        if (typeof repository !== "string" || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repository) ||
            /\/\.{1,2}$/.test(repository) ||
            typeof branch !== "string" || !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(branch) ||
            branch.startsWith("-") || branch.includes("..") || branch.endsWith(".") ||
            branch.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) {
            throw new TeamDashboardError("Specify a GitHub.com owner/repository and a valid branch name.");
        }
        return { type: "repository", repository: repository.toLowerCase(), branch };
    }
    throw new TeamDashboardError('Team dashboard configuration must use type "gist" or "repository".');
}

export async function loadTeamConfig(file = teamConfigPath()) {
    try {
        return normalizeTeamConfig(JSON.parse(await readFile(file, "utf-8")));
    } catch (err) {
        if (err?.code === "ENOENT") return null;
        if (err instanceof SyntaxError) throw new TeamDashboardError("Team dashboard configuration is not valid JSON.");
        throw err;
    }
}

export function teamDestination(config) {
    if (config?.type === "repository") return `${config.repository} @ ${config.branch}`;
    return config?.publishGist ? `Secret Gist ${config.publishGist}` : null;
}

function label(value, name, max) {
    if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
        throw new TeamDashboardError(`Enter a single-line ${name} of at most ${max} characters.`);
    }
    return value.trim();
}

function prLinks(values) {
    return [...new Set(values.filter((value) => typeof value === "string" && PR.test(value)))].slice(0, MAX_LINKS);
}

export function makeTeamSummary(state, input, now = new Date().toISOString()) {
    if (!state?.mission || state.draft) throw new TeamDashboardError("Set a mission plan before publishing.");
    const active = activeStep(state);
    const steps = state.steps.flatMap((step) => [step, ...(step.subSteps ?? [])]);
    return {
        version: 1,
        mission: label(input?.mission, "mission label", 120),
        progress: progress(state),
        activeStep: active ? {
            number: active.number,
            title: label(input?.activeStep, "active-step label", 100),
            ...(active.subSteps?.length ? { subStepProgress: progress({ steps: active.subSteps }) } : {}),
        } : null,
        blocked: Boolean(state.blocker) || steps.some((step) => step.status === "blocked"),
        stalled: Boolean(stalledStep(state)),
        prLinks: input?.includePrLinks === true
            ? prLinks(steps.flatMap((step) => (step.artifacts?.links ?? []).map(({ value }) => value)))
            : [],
        publishedAt: now,
    };
}

export function teamPublisher(send = publishTeamSummary, now = Date.now) {
    let pending = null;
    return {
        preview(config, workspace, state, input) {
            pending = null;
            const destination = teamDestination(config);
            if (!destination || !workspace) throw new TeamDashboardError("No Team publishing destination or session workspace.");
            const at = now();
            const summary = makeTeamSummary(state, input, new Date(at).toISOString());
            const id = randomUUID();
            pending = { id, workspace, expiresAt: at + 5 * 60_000, config: JSON.stringify(config), summary };
            return { id, destination, summary: structuredClone(summary) };
        },
        async confirm(config, workspace, id) {
            if (!pending || id !== pending.id || workspace !== pending.workspace ||
                now() >= pending.expiresAt || JSON.stringify(config) !== pending.config) {
                throw new TeamDashboardError("Team preview expired or the destination changed. Preview the summary again.");
            }
            const { summary } = pending;
            pending = null;
            await send(config, summary);
        },
    };
}

function readProgress(value) {
    const { done, total } = value ?? {};
    if (!Number.isSafeInteger(done) || !Number.isSafeInteger(total) || done < 0 || done > total) {
        throw new TeamDashboardError("Invalid Team summary progress.");
    }
    return { done, total };
}

function readSummary(content) {
    if (typeof content !== "string" || content.length > 8192) throw new TeamDashboardError("Invalid Team summary size.");
    let input;
    try {
        input = JSON.parse(content);
    } catch {
        throw new TeamDashboardError("Team summary is not valid JSON.");
    }
    const { activeStep: step, blocked, stalled, publishedAt } = input ?? {};
    if (input?.version !== 1 || (step !== null && (!Number.isSafeInteger(step?.number) || step.number < 1)) ||
        typeof blocked !== "boolean" || typeof stalled !== "boolean" ||
        !Array.isArray(input.prLinks) || typeof publishedAt !== "string" || !Number.isFinite(Date.parse(publishedAt))) {
        throw new TeamDashboardError("Invalid Team summary format.");
    }
    return {
        mission: label(input.mission, "mission label", 120),
        progress: readProgress(input.progress),
        activeStep: step === null ? null : {
            number: step.number,
            title: label(step.title, "active-step label", 100),
            ...(step.subStepProgress !== undefined ? { subStepProgress: readProgress(step.subStepProgress) } : {}),
        },
        blocked,
        stalled,
        prLinks: prLinks(input.prLinks),
        publishedAt: new Date(publishedAt).toISOString(),
    };
}

function github(endpoint, { method = "GET", body } = {}) {
    const args = ["api", "--hostname", "github.com", "--method", method, endpoint];
    if (body !== undefined) args.push("--input", "-");
    return new Promise((resolve, reject) => {
        const child = execFile("gh", args, {
            timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
        }, (err, stdout, stderr) => {
            if (err) {
                const status = Number(stderr.match(/\(HTTP (\d{3})\)/)?.[1]) || null;
                const failure = new TeamDashboardError(status ? `GitHub returned HTTP ${status}.`
                    : "GitHub CLI request failed. Check that gh is installed and signed in to github.com, and verify the destination before retrying a publish.");
                failure.status = status;
                return reject(failure);
            }
            try {
                resolve(JSON.parse(stdout));
            } catch {
                reject(new TeamDashboardError("GitHub CLI returned an invalid response."));
            }
        });
        child.stdin.on("error", () => {}); // execFile reports a failed command even if it exits before reading stdin.
        child.stdin.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

function requireSecretGist(gist) {
    if (gist?.public !== false) throw new TeamDashboardError("Team dashboard only supports secret Gists.");
    return gist;
}

function repoPath(config, file = "") {
    return `repos/${config.repository}/contents/${DIRECTORY}${file ? `/${file}` : ""}`;
}

function atBranch(endpoint, config) {
    return `${endpoint}?ref=${encodeURIComponent(config.branch)}`;
}

export async function publishTeamSummary(config, summary, request = github) {
    if (!teamDestination(config)) throw new TeamDashboardError("No Team publishing destination is configured.");
    const content = JSON.stringify(summary, null, 2) + "\n";
    if (config.type === "gist") {
        const endpoint = `gists/${config.publishGist}`;
        requireSecretGist(await request(endpoint));
        await request(endpoint, { method: "PATCH", body: { files: { [FILE]: { content } } } });
        return;
    }
    const { login } = await request("user");
    if (typeof login !== "string" || !LOGIN.test(login)) throw new TeamDashboardError("Could not identify the GitHub CLI account.");
    const endpoint = repoPath(config, `${login.toLowerCase()}.json`);
    const existing = await request(atBranch(endpoint, config)).catch((err) => {
        if (err.status !== 404) throw err;
        return null;
    });
    if (existing && (existing.type !== "file" || !/^[a-f0-9]{40}$/i.test(existing.sha ?? ""))) {
        throw new TeamDashboardError("The Team summary path is not a regular repository file.");
    }
    await request(endpoint, {
        method: "PUT",
        body: {
            branch: config.branch,
            message: "Update Session Factory Team summary",
            content: Buffer.from(content).toString("base64"),
            ...(existing ? { sha: existing.sha } : {}),
        },
    });
}

export async function readTeamSummaries(config, request = github) {
    if (!config) return { summaries: [], warnings: [] };
    let sources;
    let read;
    if (config.type === "gist") {
        sources = config.readGists;
        read = async (id) => {
            const gist = requireSecretGist(await request(`gists/${id}`));
            const file = gist.files?.[FILE];
            if (!file || file.truncated || !LOGIN.test(gist.owner?.login ?? "")) {
                throw new TeamDashboardError("Gist has no readable Team summary or owner.");
            }
            return { ...readSummary(file.content), publisher: gist.owner.login };
        };
    } else {
        const entries = await request(atBranch(repoPath(config), config)).catch(async (err) => {
            if (err.status !== 404) throw err;
            // Distinguish an empty directory from a missing or inaccessible branch.
            await request(`repos/${config.repository}/branches/${encodeURIComponent(config.branch)}`);
            return [];
        });
        if (!Array.isArray(entries)) throw new TeamDashboardError("Team summary path is not a repository directory.");
        sources = entries.filter((entry) => entry?.type === "file" && typeof entry.name === "string" &&
            entry.name.endsWith(".json") && LOGIN.test(entry.name.slice(0, -5))).map((entry) => entry.name);
        read = async (name) => {
            const file = await request(atBranch(repoPath(config, name), config));
            if (file.type !== "file" || file.encoding !== "base64" || file.size > 8192 || typeof file.content !== "string") {
                throw new TeamDashboardError("Repository has no readable Team summary at this path.");
            }
            return { ...readSummary(Buffer.from(file.content, "base64").toString("utf-8")), publisher: name.slice(0, -5) };
        };
    }
    const warnings = sources.length > MAX_SOURCES ? [`Only the first ${MAX_SOURCES} Team summaries were read.`] : [];
    const summaries = [];
    for (let i = 0; i < Math.min(sources.length, MAX_SOURCES); i += 8) {
        const batch = sources.slice(i, Math.min(i + 8, MAX_SOURCES));
        const results = await Promise.allSettled(batch.map(read));
        results.forEach((result, index) => {
            if (result.status === "fulfilled") summaries.push(result.value);
            else warnings.push(`${batch[index]}: ${result.reason?.message ?? "Could not read summary."}`);
        });
    }
    summaries.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.publisher.localeCompare(b.publisher));
    return { summaries, warnings };
}
