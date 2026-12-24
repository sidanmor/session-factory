// Extension-run verify checks. A step or configured stage may carry a `verify`
// shell command; when it is marked done, Session Factory runs the command in the
// session's working directory and only accepts completion on exit code 0.
// Commands from repository files need a one-time user approval first; until
// then, and when no working directory is known, they are recorded as not run.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { settingsFilePath } from "./settings.mjs";

export const MAX_VERIFY_COMMAND_CHARS = 500;
export const DEFAULT_VERIFY_TIMEOUT_SECONDS = 120;
export const MAX_VERIFY_TIMEOUT_SECONDS = 900;
export const DEFAULT_VERIFY_TIMEOUT_MS = DEFAULT_VERIFY_TIMEOUT_SECONDS * 1000;
export const MAX_VERIFY_OUTPUT_CHARS = 2000;
const MAX_VERIFY_OUTPUT_LINES = 20;
const MAX_BUFFERED_CHARS = 64_000;
const MAX_APPROVALS = 500;

/** Why a verify command was recorded without running. */
export const VERIFY_SKIPPED = Object.freeze({
    awaitingApproval: "awaiting-approval",
    noWorkingDirectory: "no-working-directory",
});

/** Trimmed single-line command, or "" when absent. Throws on overlong input. */
export function normalizeVerifyCommand(value) {
    if (value === undefined || value === null) return "";
    const command = String(value).replace(/\s+/g, " ").trim();
    if (command.length > MAX_VERIFY_COMMAND_CHARS) {
        throw new VerifyCommandError(`Verify commands must be ${MAX_VERIFY_COMMAND_CHARS} characters or fewer.`);
    }
    return command;
}

/** Whole seconds from 1 to 900, or null when absent (the 120 s default applies). */
export function normalizeVerifyTimeout(value) {
    if (value === undefined || value === null || value === "") return null;
    const seconds = Number(value);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_VERIFY_TIMEOUT_SECONDS) {
        throw new VerifyCommandError(`verifyTimeoutSeconds must be a whole number from 1 to ${MAX_VERIFY_TIMEOUT_SECONDS}.`);
    }
    return seconds;
}

/** A recorded, non-blocking result for a verify command that was not run. */
export function skippedVerification(command, reason, { source = null, now = () => new Date() } = {}) {
    return {
        command, cwd: null, exitCode: null, ok: false, timedOut: false, durationMs: 0, output: "",
        skipped: reason, ...(source ? { source } : {}), at: now().toISOString(),
    };
}

// ---- Approvals for commands that come from repository files ----

export function verifyApprovalsFilePath(settingsFile = settingsFilePath()) {
    return join(dirname(settingsFile), "verify-approvals.json");
}

/** Approval key: the exact command and the absolute file it came from. */
export function verifyApprovalKey(command, source) {
    return createHash("sha256").update(`${source}\n${command}`).digest("hex");
}

export async function loadVerifyApprovals(file = verifyApprovalsFilePath()) {
    try {
        const parsed = JSON.parse(await readFile(file, "utf-8"));
        return Array.isArray(parsed?.approvals) ? parsed.approvals : [];
    } catch (err) {
        if (err?.code === "ENOENT") return [];
        throw err;
    }
}

export async function isVerifyApproved(command, source, file = verifyApprovalsFilePath()) {
    const key = verifyApprovalKey(command, source);
    return (await loadVerifyApprovals(file)).some((entry) => entry?.key === key);
}

export async function approveVerifyCommand(command, source, file = verifyApprovalsFilePath(), now = new Date().toISOString()) {
    if (!command || !source) throw new VerifyCommandError("Only verify commands from repository files need approval.");
    const key = verifyApprovalKey(command, source);
    const approvals = (await loadVerifyApprovals(file)).filter((entry) => entry?.key !== key);
    approvals.push({ key, command, source, approvedAt: now });
    if (approvals.length > MAX_APPROVALS) approvals.splice(0, approvals.length - MAX_APPROVALS);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, approvals }, null, 2)}\n`, "utf-8");
    await rename(tmp, file);
    return key;
}

/** First candidate that is an existing directory, or null. */
export async function pickWorkingDirectory(candidates) {
    for (const candidate of candidates) {
        if (typeof candidate !== "string" || !candidate) continue;
        try {
            if ((await stat(candidate)).isDirectory()) return candidate;
        } catch {
            // Try the next source.
        }
    }
    return null;
}

export class VerifyCommandError extends Error {
    constructor(message) {
        super(message);
        this.userFacing = true;
    }
}

/** Last lines of combined output, bounded in characters. */
export function outputTail(text, maxChars = MAX_VERIFY_OUTPUT_CHARS, maxLines = MAX_VERIFY_OUTPUT_LINES) {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "").split("\n");
    let tail = lines.slice(-maxLines).join("\n");
    if (tail.length > maxChars) tail = `…${tail.slice(-(maxChars - 1))}`;
    return tail;
}

function killTree(child) {
    if (!child.pid) return;
    if (process.platform === "win32") {
        execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    } else {
        try {
            process.kill(-child.pid, "SIGKILL");
        } catch {
            child.kill("SIGKILL");
        }
    }
}

/**
 * Run `command` through the platform shell in `cwd`. Never rejects: spawn
 * failures and timeouts resolve as failed results.
 */
export function runVerifyCommand(command, { cwd, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, now = () => new Date() } = {}) {
    const startedAt = Date.now();
    return new Promise((resolve) => {
        let output = "";
        let timedOut = false;
        let settled = false;
        let timer;
        const append = (chunk) => {
            output += chunk;
            if (output.length > MAX_BUFFERED_CHARS) output = output.slice(-MAX_BUFFERED_CHARS);
        };
        const finish = (exitCode, extra = "") => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (extra) append(`${output && !output.endsWith("\n") ? "\n" : ""}${extra}`);
            resolve({
                command,
                cwd: cwd ?? null,
                exitCode,
                ok: exitCode === 0 && !timedOut,
                timedOut,
                durationMs: Date.now() - startedAt,
                output: outputTail(output),
                at: now().toISOString(),
            });
        };
        let child;
        try {
            child = spawn(command, {
                cwd,
                shell: true,
                windowsHide: true,
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (err) {
            finish(null, `Could not start verify command: ${err.message}`);
            return;
        }
        const timeoutMessage = `Verify command timed out after ${Math.round(timeoutMs / 1000)}s.`;
        timer = setTimeout(() => {
            timedOut = true;
            killTree(child);
            // Resolve once the killed tree exits; fall back if it never closes its pipes.
            setTimeout(() => finish(null, timeoutMessage), 5000).unref?.();
        }, timeoutMs);
        child.stdout.setEncoding("utf-8").on("data", append);
        child.stderr.setEncoding("utf-8").on("data", append);
        child.once("error", (err) => finish(null, `Could not start verify command: ${err.message}`));
        child.once("close", (code, signal) => {
            if (timedOut) finish(null, timeoutMessage);
            else finish(code ?? null, code === null && signal ? `Terminated by ${signal}.` : "");
        });
    });
}

/** One-line summary used in tool results and evidence. */
export function describeVerification(v) {
    if (!v) return "";
    if (v.skipped === VERIFY_SKIPPED.awaitingApproval) return `Verify \`${v.command}\` not run — awaiting approval in Session Flow`;
    if (v.skipped === VERIFY_SKIPPED.noWorkingDirectory) return `Verify \`${v.command}\` not run — no working directory`;
    const status = v.timedOut ? "timed out" : v.exitCode === null ? "failed to run" : `exited ${v.exitCode}`;
    return `Verify \`${v.command}\` ${status} in ${(v.durationMs / 1000).toFixed(1)}s`;
}
