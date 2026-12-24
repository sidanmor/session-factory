// Turn raw tool events into per-step artifacts (files, commands, commits,
// links). Pure so it can be unit-tested without the runtime.

const COMMIT_RE = /\[[\w/.+-]+(?: \([^)]*\))? ([0-9a-f]{7,40})\]/g;
const LINK_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+/g;
const SHELL_TOOLS = new Set(["powershell", "bash", "shell", "run_in_terminal"]);

export function extractActivity({ toolName, command, fileEdits, resultText } = {}) {
    const files = (fileEdits ?? []).map((edit) => edit?.path).filter(Boolean);
    const commands = [];
    const commits = [];
    const links = [];
    if (command && SHELL_TOOLS.has(toolName)) commands.push(command);
    const text = String(resultText ?? "");
    if (text) {
        for (const match of text.matchAll(COMMIT_RE)) commits.push(match[1]);
        for (const match of text.matchAll(LINK_RE)) links.push(match[0]);
    }
    return { files, commands, commits: [...new Set(commits)], links: [...new Set(links)] };
}

// Completion signals: evidence-like tool outcomes that suggest the active step
// may be finished. They are hints only; nothing here changes step status.
const TEST_RE = /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w:-]+)?|node\s+(?:[^|;&]*\s)?--test|npx\s+(?:jest|vitest|mocha|playwright\s+test)|jest|vitest|mocha|pytest|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+(?:\S+\s+)*test|gradlew?\s+(?:\S+\s+)*test|rspec|phpunit)\b/i;
const PUSH_RE = /\bgit\s+push\b/i;
const PR_CREATE_RE = /\bgh\s+pr\s+create\b/i;
const PR_MERGE_RE = /\bgh\s+pr\s+merge\b/i;
const PR_AUTO_MERGE_RE = /(?:^|\s)--(?:auto|disable-auto)\b/i;
const PR_TOOLS = new Set(["create_pull_request"]);
const EXIT_RE = /exit code (-?\d+)/gi;
const TEST_FAIL_RE = /(?:#|ℹ)\s*fail\s+[1-9]|\bnot ok\b|\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b|\bTests?\s+failed\b|\bFAIL(?:ED)?\b/;
const GIT_FAIL_RE = /\b(?:fatal:|error:|rejected\b|failed to push)/i;

export const SIGNAL_LABELS = {
    tests: "tests passed",
    push: "pushed to remote",
    "pr-created": "PR opened",
    "pr-merged": "PR merged",
};

function exitCode(text) {
    let code = null;
    for (const match of text.matchAll(EXIT_RE)) code = Number(match[1]);
    return code;
}

/**
 * Detect completion signals in one finished tool call. Returns a list of
 * `{ kind, ok, detail }`: `ok: false` means the same kind of check ran and
 * failed, so an earlier positive signal of that kind no longer applies.
 */
export function detectCompletionSignals({ toolName, command, success, resultText } = {}) {
    const text = String(resultText ?? "");
    const signals = [];
    const failedCall = success === false;
    if (PR_TOOLS.has(toolName)) {
        const link = text.match(LINK_RE)?.find((url) => url.includes("/pull/"));
        if (!failedCall && link) signals.push({ kind: "pr-created", ok: true, detail: link });
        return signals;
    }
    if (!command || !SHELL_TOOLS.has(toolName)) return signals;
    const code = exitCode(text);
    const shellFailed = failedCall || (code !== null && code !== 0);
    const cmd = command.trim();
    if (TEST_RE.test(cmd)) {
        signals.push({ kind: "tests", ok: !shellFailed && !TEST_FAIL_RE.test(text), detail: cmd });
    }
    const gitFailed = shellFailed || GIT_FAIL_RE.test(text);
    if (PUSH_RE.test(cmd)) signals.push({ kind: "push", ok: !gitFailed, detail: cmd });
    if (PR_CREATE_RE.test(cmd)) {
        const link = text.match(LINK_RE)?.find((url) => url.includes("/pull/"));
        if (!gitFailed && link) signals.push({ kind: "pr-created", ok: true, detail: link });
    }
    // --auto only enables auto-merge (and --disable-auto turns it off): neither merges now.
    if (PR_MERGE_RE.test(cmd) && !PR_AUTO_MERGE_RE.test(cmd)) signals.push({ kind: "pr-merged", ok: !gitFailed, detail: cmd });
    return signals;
}

export function hasActivity(activity) {
    return Object.values(activity).some((list) => list.length > 0);
}
