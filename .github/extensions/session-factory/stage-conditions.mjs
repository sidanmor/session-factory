import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const fields = new Map([
    ["changedFiles", ["glob", "base"]],
    ["branch", ["glob"]],
    ["env", ["name"]],
    ["file", ["path"]],
]);

export function normalizeStageCondition(input) {
    if (input == null) return null;
    const keys = fields.get(input.type);
    if (typeof input !== "object" || Array.isArray(input) || !keys ||
        Object.keys(input).some((key) => key !== "type" && !keys.includes(key))) {
        throw new Error("Stage condition must be a changedFiles, branch, env, or file object with only its supported fields.");
    }
    const condition = { type: input.type };
    for (const key of keys) {
        const value = input[key];
        if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) {
            throw new Error(`Stage condition ${key} must be nonempty text of at most 200 characters.`);
        }
        condition[key] = value.trim();
    }
    if (condition.glob && /[\\[\]{}()!]/.test(condition.glob)) {
        throw new Error("Stage condition globs use / separators and support only *, ** and ? wildcards.");
    }
    if (condition.base && !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(condition.base)) {
        throw new Error("Changed-files base must be a Git branch, tag, or commit SHA.");
    }
    if (condition.name && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(condition.name)) {
        throw new Error("Stage condition env name must be a valid environment variable name.");
    }
    if (condition.path && (/[\\:<>|?*"]/u.test(condition.path) ||
        condition.path.split("/").some((part) => !part || /[. ]$/.test(part)))) {
        throw new Error("Stage condition file path must be repository-relative, use / separators, and contain no . or .. segments.");
    }
    return condition;
}

async function git(repoRoot, args) {
    const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", ...args], {
        cwd: repoRoot, timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    });
    return stdout;
}

async function fileExists(repoRoot, path) {
    const root = await realpath(repoRoot);
    try {
        const file = await realpath(resolve(root, path));
        const fromRoot = relative(root, file);
        if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
            throw new Error("File resolves outside the repository.");
        }
        return (await stat(file)).isFile();
    } catch (err) {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
        if (typeof err.code !== "string") throw err;
        throw new Error(`Could not check repository file (${err.code}).`);
    }
}

/** Return a skip reason, or null when the stage should run. Errors are not skips. */
export async function evaluateStageCondition(input, { repoRoot, env = process.env } = {}) {
    const condition = normalizeStageCondition(input);
    if (!condition) return null;
    const { type, name, path, glob, base } = condition;
    if (type === "env") return Object.hasOwn(env, name) ? null : `Environment variable ${name} is not set.`;
    if (!repoRoot) throw new Error("This condition requires a Git repository.");
    if (type === "file") return await fileExists(repoRoot, path) ? null : `Repository file ${path} does not exist.`;
    if (type === "branch") {
        let branch;
        try {
            branch = (await git(repoRoot, ["symbolic-ref", "--quiet", "HEAD"])).trimEnd().replace(/^refs\/heads\//, "");
        } catch (err) {
            if (err.code === 1) return "HEAD is detached; there is no current branch.";
            throw new Error("Could not determine the current Git branch.");
        }
        return posix.matchesGlob(branch, glob) ? null : `Branch ${branch} does not match ${glob}.`;
    }

    let changed;
    try {
        const ref = (await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])).trim();
        const mergeBase = (await git(repoRoot, ["merge-base", ref, "HEAD"])).trim();
        changed = await git(repoRoot, ["diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", mergeBase, "--"]);
    } catch {
        throw new Error(`Could not diff against Git base ${base}; check that the ref exists locally and shares history with HEAD.`);
    }
    return changed.split("\0").some((file) => file && posix.matchesGlob(file, glob))
        ? null : `No changed files match ${glob} since the merge base with ${base}.`;
}
