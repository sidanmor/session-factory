// Opt-in work-item sync for the current mission.
//
// A mission can be linked to one GitHub issue (through `gh api`) and,
// optionally, one Azure DevOps work item (through `az boards`). Steps can be
// linked to their own GitHub issues or ADO child items. Sync pushes the
// checklist one way (mission → issue comment or issue-body task list, step
// status → ADO state) and pulls external closure back only as non-binding
// hints: nothing here ever changes a step's status.
//
// State transitions are pure; CLI access goes through an injected `run`
// function so tests can mock `gh` and `az`.

import { exec, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { MAX_ACTIVITY, MissionFlowError, progress } from "./store.mjs";
import {
    WORK_ITEM_ADO_ORG_RE as ADO_ORG_RE, WORK_ITEM_ADO_STATE_RE as ADO_STATE_RE, WORK_ITEM_GITHUB_MODES as GITHUB_MODES,
    WORK_ITEM_REPO_RE as REPO_RE,
} from "./schema.mjs";

export const DEFAULT_MIN_INTERVAL_SECONDS = 60;
export const MIN_MANUAL_INTERVAL_SECONDS = 10;
export const MAX_HINTS = 10;
export const DEFAULT_ADO_STATES = Object.freeze({ pending: "New", active: "Active", done: "Closed" });
export const MARKER_START = "<!-- session-factory:mission-flow:start -->";
export const MARKER_END = "<!-- session-factory:mission-flow:end -->";
const CLOSED_ADO_STATES = ["closed", "done", "removed", "resolved", "completed"];

function clone(state) {
    return structuredClone(state);
}

function positiveInt(value, label) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw new MissionFlowError(`${label} must be a positive integer.`);
    return n;
}

function addActivity(state, text, now) {
    state.activity ??= [];
    state.activity.push({ at: now, kind: "sync", text });
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY);
}

/** Parse a GitHub issue reference from `url` or `repo` + `number`. */
export function parseGithubTarget({ url, repo, number } = {}, fallbackRepo) {
    if (url) {
        const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?(?:[#?].*)?$/.exec(String(url).trim());
        if (!match) throw new MissionFlowError("url must be a GitHub issue URL like https://github.com/owner/repo/issues/12.");
        return { repo: match[1], number: Number(match[2]) };
    }
    const target = repo ?? fallbackRepo;
    if (!target || !REPO_RE.test(String(target))) {
        throw new MissionFlowError("A GitHub link needs `repo` as owner/name (or an issue `url`).");
    }
    return { repo: String(target), number: positiveInt(number, "number") };
}

/** Parse an Azure DevOps work item from `url` or `id` (+ optional `org`). */
export function parseAdoTarget({ url, id, org } = {}, fallbackOrg) {
    if (url) {
        const match = /^(https:\/\/dev\.azure\.com\/[\w.-]+|https:\/\/[\w-]+\.visualstudio\.com)\/.+\/_workitems\/edit\/(\d+)\/?(?:[#?].*)?$/
            .exec(String(url).trim());
        if (!match) throw new MissionFlowError("url must be an Azure DevOps work item URL ending in /_workitems/edit/<id>.");
        return { id: Number(match[2]), org: match[1] };
    }
    const organization = org ?? fallbackOrg;
    if (organization && !ADO_ORG_RE.test(String(organization))) {
        throw new MissionFlowError("org must be an organization URL like https://dev.azure.com/contoso.");
    }
    return { id: positiveInt(id, "id"), ...(organization ? { org: String(organization).replace(/\/$/, "") } : {}) };
}

function adoStates(raw) {
    const states = { ...DEFAULT_ADO_STATES };
    for (const key of Object.keys(DEFAULT_ADO_STATES)) {
        if (raw?.[key] === undefined) continue;
        if (!ADO_STATE_RE.test(String(raw[key]))) throw new MissionFlowError(`states.${key} is not a valid work item state name.`);
        states[key] = String(raw[key]);
    }
    return states;
}

/**
 * Link the mission (or one step) to a work item. Linking the mission is the
 * per-mission opt-in; step links require it. A new mission starts unlinked.
 */
export function linkWorkItem(prev, args, now = new Date().toISOString()) {
    if (!prev?.mission || prev.draft || !prev.steps?.length) {
        throw new MissionFlowError("Set a mission plan before linking work items.");
    }
    const provider = args?.provider;
    if (provider !== "github" && provider !== "ado") throw new MissionFlowError("provider must be github or ado.");
    const state = clone(prev);
    if (args.step !== undefined && args.step !== null) {
        const wi = state.workItems;
        if (!wi?.enabled) throw new MissionFlowError("Link the mission to a work item first; step links need that opt-in.");
        const n = positiveInt(args.step, "step");
        const step = state.steps[n - 1];
        if (!step) throw new MissionFlowError(`Step ${n} does not exist; valid steps are 1..${state.steps.length}.`);
        const link = step.workItem ?? {};
        if (provider === "github") link.github = parseGithubTarget(args, wi.github?.repo);
        else link.ado = parseAdoTarget(args, wi.ado?.org);
        step.workItem = link;
        addActivity(state, `Step ${n} linked to ${describe(provider, link[provider])}`, now);
        state.updatedAt = now;
        return state;
    }
    const wi = state.workItems ?? { enabled: true, hints: [] };
    wi.enabled = true;
    if (args.minIntervalSeconds !== undefined) {
        const seconds = Number(args.minIntervalSeconds);
        if (!Number.isInteger(seconds) || seconds < MIN_MANUAL_INTERVAL_SECONDS || seconds > 86400) {
            throw new MissionFlowError(`minIntervalSeconds must be an integer from ${MIN_MANUAL_INTERVAL_SECONDS} to 86400.`);
        }
        wi.minIntervalSeconds = seconds;
    }
    wi.minIntervalSeconds ??= DEFAULT_MIN_INTERVAL_SECONDS;
    if (provider === "github") {
        const target = parseGithubTarget(args);
        const mode = args.mode ?? "comment";
        if (!GITHUB_MODES.includes(mode)) throw new MissionFlowError(`mode must be one of ${GITHUB_MODES.join(", ")}.`);
        const same = wi.github?.repo === target.repo && wi.github?.number === target.number && wi.github?.mode === mode;
        wi.github = same ? wi.github : { ...target, mode };
    } else {
        const target = parseAdoTarget(args);
        const same = wi.ado?.id === target.id && wi.ado?.org === target.org;
        wi.ado = { ...(same ? wi.ado : {}), ...target, states: adoStates(args.states ?? (same ? wi.ado.states : undefined)) };
    }
    state.workItems = wi;
    addActivity(state, `Mission linked to ${describe(provider, wi[provider])} (sync opted in)`, now);
    state.updatedAt = now;
    return state;
}

/** Remove a mission or step link. Removing the last mission link turns sync off. */
export function unlinkWorkItem(prev, { provider, step } = {}, now = new Date().toISOString()) {
    if (!prev?.workItems) throw new MissionFlowError("This mission has no linked work items.");
    const providers = provider ? [provider] : ["github", "ado"];
    const state = clone(prev);
    if (step !== undefined && step !== null) {
        const target = state.steps[positiveInt(step, "step") - 1];
        if (!target?.workItem) throw new MissionFlowError(`Step ${step} has no linked work item.`);
        for (const p of providers) delete target.workItem[p];
        if (!target.workItem.github && !target.workItem.ado) delete target.workItem;
        addActivity(state, `Step ${step} work item unlinked`, now);
    } else {
        for (const p of providers) delete state.workItems[p];
        if (!state.workItems.github && !state.workItems.ado) {
            delete state.workItems;
            for (const s of state.steps) delete s.workItem;
        }
        addActivity(state, "Mission work item unlinked", now);
    }
    state.updatedAt = now;
    return state;
}

function describe(provider, target) {
    if (!target) return provider;
    return provider === "github" ? `GitHub ${target.repo}#${target.number}` : `ADO ${target.id}`;
}

function missionComplete(state) {
    const { done, total } = progress(state);
    return total > 0 && done === total;
}

function safeText(text) {
    return String(text ?? "").replace(/\s+/g, " ").replace(/<!--|-->/g, "").trim();
}

/**
 * Every task-list item in render order: each step, then its sub-steps as
 * nested items. `key` identifies an item across syncs by its title path.
 */
export function checklistItems(state) {
    return state.steps.flatMap((step) => {
        const key = step.title.toLowerCase();
        return [
            { key, depth: 0, item: step, title: step.title },
            ...(step.subSteps ?? []).map((sub) => ({
                key: `${key}\u0000${sub.title.toLowerCase()}`, depth: 1, item: sub, title: sub.title, parent: step.title,
            })),
        ];
    });
}

function itemLine({ depth, item }, checked, repo) {
    const title = safeText(item.title);
    const refs = [];
    if (item.workItem?.github) {
        const g = item.workItem.github;
        refs.push(g.repo === repo ? `#${g.number}` : `${g.repo}#${g.number}`);
    }
    if (item.workItem?.ado) refs.push(`AB#${item.workItem.ado.id}`);
    const suffix = item.status === "active" ? " _(in progress)_"
        : item.status === "blocked" ? ` _(blocked${item.note ? `: ${safeText(item.note)}` : ""})_`
            : item.status === "skipped" ? " _(skipped)_" : "";
    const label = item.status === "skipped" ? `~~${title}~~` : title;
    return `${"  ".repeat(depth)}- [${checked ? "x" : " "}] ${label}${suffix}${refs.length ? ` (${refs.join(", ")})` : ""}`;
}

/**
 * The managed checklist block. `keepChecked` holds item keys (see
 * checklistItems) whose box a person ticked on GitHub; sync preserves those
 * ticks instead of reverting them.
 */
export function renderChecklist(state, keepChecked = new Set()) {
    const { done, total } = progress(state);
    const repo = state.workItems?.github?.repo;
    const lines = [MARKER_START, `**Session Factory mission flow** — ${done}/${total} steps done`, "", `> ${safeText(state.mission)}`, ""];
    for (const entry of checklistItems(state)) {
        lines.push(itemLine(entry, entry.item.status === "done" || keepChecked.has(entry.key), repo));
    }
    if (state.blocker) lines.push("", `**Blocked:** ${safeText(state.blocker.reason)}`);
    lines.push("", "_Mirrored from the Copilot session's mission flow by Session Factory. Not authoritative._", MARKER_END);
    return lines.join("\n");
}

/** Replace the managed block in an issue body, or append it. */
export function replaceManagedBlock(body, block) {
    const text = String(body ?? "");
    const start = text.indexOf(MARKER_START);
    const end = text.indexOf(MARKER_END, start);
    if (start >= 0 && end > start) return text.slice(0, start) + block + text.slice(end + MARKER_END.length);
    return text.trim() ? `${text.replace(/\s+$/, "")}\n\n${block}` : block;
}

/** Checkbox states of the managed block's task list, in order. */
export function parseManagedChecks(body) {
    const text = String(body ?? "");
    const start = text.indexOf(MARKER_START);
    const end = text.indexOf(MARKER_END, start);
    if (start < 0 || end < 0) return [];
    return text.slice(start, end).split(/\r?\n/)
        .map((line) => /^\s*[-*] \[( |x|X)\] /.exec(line))
        .filter(Boolean)
        .map((match) => match[1] !== " ");
}

export function missionAdoTarget(state, states = DEFAULT_ADO_STATES) {
    if (missionComplete(state)) return states.done;
    if (state.steps.some((s) => ["active", "done", "blocked"].includes(s.status))) return states.active;
    return states.pending;
}

export function stepAdoTarget(step, states = DEFAULT_ADO_STATES) {
    if (step.status === "done") return states.done;
    if (step.status === "active" || step.status === "blocked") return states.active;
    if (step.status === "pending") return states.pending;
    return null;
}

function isAdoClosed(name, states) {
    const lower = String(name ?? "").toLowerCase();
    return CLOSED_ADO_STATES.includes(lower) || lower === String(states.done).toLowerCase();
}

/** Seconds until the next sync is allowed (0 when due). */
export function secondsUntilSync(state, { manual = false, now = Date.now() } = {}) {
    const wi = state?.workItems;
    if (!wi?.lastAttemptAt) return 0;
    const interval = manual ? MIN_MANUAL_INTERVAL_SECONDS : (wi.minIntervalSeconds ?? DEFAULT_MIN_INTERVAL_SECONDS);
    const elapsed = (now - Date.parse(wi.lastAttemptAt)) / 1000;
    return Math.max(0, Math.ceil(interval - elapsed));
}

function hash(text) {
    return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function errorText(res) {
    return safeText(res?.stderr || res?.stdout || "unknown error").slice(0, 200);
}

/**
 * Run one sync pass: pull external state, then push changes. Returns a result
 * for applySyncResult, or `{ skipped }` when sync is off or rate-limited.
 * Never throws for CLI failures; missing CLIs are reported as errors.
 */
export async function syncWorkItems(state, { run, manual = false, now = new Date() } = {}) {
    const wi = state?.workItems;
    if (!wi?.enabled || (!wi.github && !wi.ado)) return { skipped: "Work-item sync is not enabled for this mission." };
    if (!state.steps?.length) return { skipped: "The mission has no steps to sync." };
    const wait = secondsUntilSync(state, { manual, now: now.getTime() });
    if (wait > 0) return { skipped: `Rate-limited: next work-item sync allowed in ${wait}s.` };

    const result = { at: now.toISOString(), pushed: [], hints: [], errors: [], github: null, ado: null, steps: {} };
    const missing = new Set();
    const cli = async (cmd, args, label, input) => {
        if (missing.has(cmd)) return null;
        let res;
        try {
            res = await run(cmd, args, input === undefined ? {} : { input });
        } catch (err) {
            res = { ok: false, stderr: err?.message };
        }
        if (res?.missing) {
            missing.add(cmd);
            result.errors.push(cmd === "gh"
                ? "GitHub CLI (gh) not found; install it and run `gh auth login`, or unlink the GitHub item."
                : "Azure CLI (az) not found; install it with the azure-devops extension, or unlink the ADO item.");
            return null;
        }
        if (!res?.ok) {
            result.errors.push(`${label} failed: ${errorText(res)}`);
            return null;
        }
        try {
            return res.stdout?.trim() ? JSON.parse(res.stdout) : {};
        } catch {
            result.errors.push(`${label} returned invalid JSON.`);
            return null;
        }
    };
    const complete = missionComplete(state);

    if (wi.github) result.github = await syncGithub(state, wi.github, { cli, result, complete });
    if (wi.ado) {
        result.ado = await syncAdoItem(wi.ado, missionAdoTarget(state, wi.ado.states), {
            cli, result, label: "mission", open: !complete, closedHint: `ADO work item ${wi.ado.id} is closed; the mission still has open steps.`,
        });
    }
    for (const [index, step] of state.steps.entries()) {
        const link = step.workItem;
        if (!link) continue;
        const key = step.title.toLowerCase();
        const open = step.status !== "done" && step.status !== "skipped";
        if (link.github) {
            const { repo, number } = link.github;
            const issue = await cli("gh", ["api", `repos/${repo}/issues/${number}`], `Reading ${repo}#${number}`);
            if (issue?.state === "closed" && open) {
                result.hints.push(`Step ${index + 1} ("${step.title}"): GitHub issue ${repo}#${number} is closed. Verify the step before marking it done.`);
            }
        }
        if (link.ado) {
            const states = wi.ado?.states ?? DEFAULT_ADO_STATES;
            const ado = await syncAdoItem(link.ado, stepAdoTarget(step, states), {
                cli, result, label: `step ${index + 1}`, open, states,
                closedHint: `Step ${index + 1} ("${step.title}"): ADO work item ${link.ado.id} is closed. Verify the step before marking it done.`,
            });
            if (ado) result.steps[key] = { ado };
        }
    }
    return result;
}

async function syncGithub(state, github, { cli, result, complete }) {
    const { repo, number, mode } = github;
    const issue = await cli("gh", ["api", `repos/${repo}/issues/${number}`], `Reading ${repo}#${number}`);
    if (!issue) return null;
    const out = { repo, number, url: issue.html_url ?? null, state: issue.state ?? null };
    if (issue.state === "closed" && !complete) {
        result.hints.push(`GitHub issue ${repo}#${number} was closed${issue.state_reason ? ` (${issue.state_reason})` : ""} while the mission still has open steps. Verify with the user before closing out steps.`);
    }

    const keep = new Set();
    const lastChecks = github.lastChecks ?? [];
    const items = checklistItems(state);
    if (mode === "checklist") {
        // Checkboxes map to the previously pushed items by position (steps and nested sub-steps alike).
        parseManagedChecks(issue.body).forEach((checked, i) => {
            const prior = lastChecks[i];
            if (!checked || !prior || (prior.checked && !prior.external)) return;
            const priorKey = prior.sub === undefined ? prior.title.toLowerCase() : `${prior.title.toLowerCase()}\u0000${prior.sub.toLowerCase()}`;
            const entry = items.find((x) => x.key === priorKey);
            if (!entry || entry.item.status === "done") return;
            keep.add(entry.key);
            const label = entry.parent ? `Sub-step "${entry.title}" of "${entry.parent}"` : `Step "${entry.title}"`;
            result.hints.push(`${label} was ticked on GitHub issue ${repo}#${number}. Verify it before marking it done.`);
        });
    }
    const block = renderChecklist(state, keep);
    out.lastChecks = items.map((entry) => ({
        title: entry.parent ?? entry.title,
        ...(entry.parent ? { sub: entry.title } : {}),
        checked: entry.item.status === "done" || keep.has(entry.key),
        ...(keep.has(entry.key) ? { external: true } : {}),
    }));
    const digest = hash(`${mode}\n${block}`);
    if (digest === github.lastPushedHash && (mode !== "comment" || github.commentId)) return out;

    if (mode === "checklist") {
        const body = replaceManagedBlock(issue.body, block);
        if (body !== issue.body) {
            const ok = await cli("gh", ["api", "--method", "PATCH", `repos/${repo}/issues/${number}`, "--input", "-"],
                `Updating ${repo}#${number}`, JSON.stringify({ body }));
            if (!ok) return { ...out, lastChecks: github.lastChecks };
            result.pushed.push(`Updated the checklist in ${repo}#${number}`);
        }
    } else {
        const payload = JSON.stringify({ body: block });
        const post = () => cli("gh", ["api", "--method", "POST", `repos/${repo}/issues/${number}/comments`, "--input", "-"],
            `Commenting on ${repo}#${number}`, payload);
        let comment = github.commentId
            ? await cli("gh", ["api", "--method", "PATCH", `repos/${repo}/issues/comments/${github.commentId}`, "--input", "-"],
                `Updating the comment on ${repo}#${number}`, payload)
            : await post();
        // Recreate the comment only when it was deleted; other failures must not duplicate it.
        if (!comment && github.commentId && /not found|\b404\b/i.test(result.errors.at(-1) ?? "")) {
            result.errors.pop();
            comment = await post();
        }
        if (!comment?.id) return { ...out, lastChecks: github.lastChecks };
        out.commentId = comment.id;
        result.pushed.push(`${comment.id === github.commentId ? "Updated" : "Posted"} the checklist comment on ${repo}#${number}`);
    }
    out.lastPushedHash = digest;
    return out;
}

async function syncAdoItem(item, target, { cli, result, label, open, closedHint, states = item.states ?? DEFAULT_ADO_STATES }) {
    const orgArgs = item.org ? ["--org", item.org] : [];
    const shown = await cli("az", ["boards", "work-item", "show", "--id", String(item.id), "--output", "json", ...orgArgs],
        `Reading ADO ${item.id}`);
    if (!shown) return null;
    const current = shown.fields?.["System.State"] ?? null;
    const out = { id: item.id, state: current, lastPushedState: item.lastPushedState ?? null };
    const closed = current && isAdoClosed(current, states);
    if (closed && open) result.hints.push(closedHint);
    // Push only when the derived state changed since the last push, and never
    // reopen an item someone closed outside the session.
    if (!target || target === item.lastPushedState) return out;
    if (current === target) return { ...out, lastPushedState: target };
    if (closed && target !== states.done) return out;
    const updated = await cli("az", ["boards", "work-item", "update", "--id", String(item.id), "--state", target, "--output", "json", ...orgArgs],
        `Setting ADO ${item.id} to ${target}`);
    if (!updated) return out;
    result.pushed.push(`Set ADO ${item.id} (${label}) to ${target}`);
    return { ...out, state: updated.fields?.["System.State"] ?? target, lastPushedState: target };
}

/** Merge a sync result into the current state (links may have changed meanwhile). */
export function applySyncResult(prev, result, now = result?.at ?? new Date().toISOString()) {
    if (!prev?.workItems || !result || result.skipped) return prev;
    const state = clone(prev);
    const wi = state.workItems;
    wi.lastAttemptAt = result.at;
    if (!result.errors.length) wi.lastSyncAt = result.at;
    wi.lastError = result.errors.length ? result.errors.join(" ") : null;
    if (wi.github && result.github?.repo === wi.github.repo && result.github.number === wi.github.number) {
        wi.github = { ...wi.github, ...result.github };
    }
    if (wi.ado && result.ado?.id === wi.ado.id) wi.ado = { ...wi.ado, ...result.ado };
    for (const step of state.steps) {
        const ado = result.steps[step.title.toLowerCase()]?.ado;
        if (ado && step.workItem?.ado?.id === ado.id) step.workItem.ado = { ...step.workItem.ado, ...ado };
    }
    // Pulled hints describe current external state; keep old ones only if part of the pull failed.
    const hints = result.errors.length ? [...(wi.hints ?? []).map((h) => h.text), ...result.hints] : result.hints;
    wi.hints = [...new Set(hints)].slice(-MAX_HINTS).map((text) => ({ at: result.at, text }));
    const parts = [...result.pushed];
    if (result.hints.length) parts.push(`${result.hints.length} external hint${result.hints.length === 1 ? "" : "s"}`);
    if (result.errors.length) parts.push(`error: ${result.errors[0]}`);
    if (parts.length) addActivity(state, `Work-item sync: ${parts.join("; ")}`, now);
    return state;
}

/** Lines describing the links, last sync and hints, for tool results. */
export function workItemLines(state) {
    const wi = state?.workItems;
    if (!wi) return [];
    const links = [
        wi.github ? `GitHub ${wi.github.repo}#${wi.github.number} (${wi.github.mode})` : null,
        wi.ado ? `ADO ${wi.ado.id}` : null,
    ].filter(Boolean);
    const lines = [`Work items: ${links.join(", ")}; last sync ${wi.lastSyncAt ?? "never"}.`];
    for (const [i, step] of (state.steps ?? []).entries()) {
        if (!step.workItem) continue;
        const refs = [step.workItem.github && describe("github", step.workItem.github), step.workItem.ado && describe("ado", step.workItem.ado)];
        lines.push(`  Step ${i + 1} → ${refs.filter(Boolean).join(", ")}`);
    }
    if (wi.lastError) lines.push(`Last sync error: ${wi.lastError}`);
    for (const hint of wi.hints ?? []) lines.push(`External hint (non-binding): ${hint.text}`);
    return lines;
}

function quoteWindowsArg(arg) {
    return `"${String(arg).replace(/"/g, '""')}"`;
}

/**
 * Default CLI runner. Resolves (never rejects) with { ok, stdout, stderr, missing }.
 * `az` is a .cmd script on Windows, so it runs through the shell; every value
 * passed to it is validated (numeric IDs, org URLs, state names) before this point.
 */
export function createCliRunner({ cwd, timeoutMs = 30_000 } = {}) {
    return (cmd, args, { input } = {}) => new Promise((resolve) => {
        const viaShell = process.platform === "win32" && cmd === "az";
        let child;
        const options = { cwd: cwd ?? undefined, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
        const done = (err, stdout, stderr) => {
            const notFound = err?.code === "ENOENT"
                || (viaShell && /is not recognized as an internal or external command/i.test(String(stderr)));
            resolve({ ok: !err, missing: !!notFound, stdout: String(stdout ?? ""), stderr: String(stderr || err?.message || "") });
        };
        try {
            child = viaShell
                ? exec([cmd, ...args.map(quoteWindowsArg)].join(" "), options, done)
                : execFile(cmd, args, options, done);
        } catch (err) {
            resolve({ ok: false, missing: err?.code === "ENOENT", stdout: "", stderr: String(err?.message ?? err) });
            return;
        }
        child.stdin?.on("error", () => {});
        child.stdin?.end(input);
    });
}
