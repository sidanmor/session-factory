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

export function hasActivity(activity) {
    return Object.values(activity).some((list) => list.length > 0);
}
