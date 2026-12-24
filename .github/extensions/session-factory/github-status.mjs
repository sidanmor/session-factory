import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const LINK = /^https:\/\/github\.com\/[a-z\d][a-z\d-]*\/[\w.-]+\/(pull|issues)\/[1-9]\d*$/i;
const LINK_TTL = 60_000;
const FAILED_CHECKS = new Set(["ACTION_REQUIRED", "CANCELLED", "ERROR", "FAILURE", "STALE", "STARTUP_FAILURE", "TIMED_OUT"]);
const PASSED_CHECKS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const REVIEW_DECISIONS = new Set(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]);

function checkStatus(checks) {
    const results = checks.map((check) =>
        check.status ? (check.status === "COMPLETED" ? check.conclusion : "PENDING") : check.state);
    if (results.some((result) => FAILED_CHECKS.has(result))) return "failing";
    if (results.some((result) => !PASSED_CHECKS.has(result))) return "pending";
    return results.length ? "passing" : null;
}

export function createGitHubStatusCache({ exec = run, now = Date.now } = {}) {
    const entries = new Map();
    let running = 0;
    let retryAfter = 0;

    async function refresh(url, kind, entry) {
        running++;
        entry.pending = true;
        try {
            const fields = kind === "pr" ? "state,statusCheckRollup,reviewDecision" : "state";
            const { stdout } = await exec("gh", [kind, "view", url, "--json", fields], {
                env: { ...process.env, GH_PROMPT_DISABLED: "1" },
                timeout: 5_000,
                windowsHide: true,
            });
            const data = JSON.parse(stdout);
            if (!["OPEN", "CLOSED", ...(kind === "pr" ? ["MERGED"] : [])].includes(data.state)) {
                throw new Error("Unexpected GitHub state");
            }
            entry.value = {
                kind,
                state: data.state.toLowerCase(),
                checks: kind === "pr" && Array.isArray(data.statusCheckRollup) ? checkStatus(data.statusCheckRollup) : null,
                review: kind === "pr" && REVIEW_DECISIONS.has(data.reviewDecision) ? data.reviewDecision : null,
            };
        } catch (error) {
            entry.value = { kind, state: "unavailable" };
            if (error.code === "ENOENT") retryAfter = now() + LINK_TTL;
        } finally {
            entry.expires = now() + LINK_TTL;
            entry.pending = false;
            running--;
        }
    }

    // Snapshot polling drives refreshes without waiting for GitHub or creating a background timer.
    return function statusSnapshot(steps) {
        const links = new Set(steps.flatMap((step) => (step.artifacts?.links ?? []).map(({ value }) => value)));
        const statuses = {};
        const at = now();
        for (const [url, entry] of entries) {
            if (!entry.pending && entry.expires + LINK_TTL <= at) entries.delete(url);
        }
        for (const url of links) {
            const match = typeof url === "string" && LINK.exec(url);
            if (!match) continue;
            const kind = match[1].toLowerCase() === "pull" ? "pr" : "issue";
            let entry = entries.get(url);
            if (at >= retryAfter && running < 3 && !entry?.pending && !(entry?.expires > at)) {
                if (!entry) entries.set(url, entry = {});
                void refresh(url, kind, entry);
            }
            if (entry?.value) statuses[url] = entry.value;
            else if (at < retryAfter) statuses[url] = { kind, state: "unavailable" };
        }
        return statuses;
    };
}
