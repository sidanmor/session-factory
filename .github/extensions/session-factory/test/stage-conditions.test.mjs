import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateStageCondition, normalizeStageCondition } from "../stage-conditions.mjs";

async function tempDirectory(t) {
    const root = await mkdtemp(join(tmpdir(), "sf-conditions-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    return root;
}

test("conditions reject unsupported expressions, Git options, and paths outside the repository", () => {
    for (const invalid of [
        "process.exit()",
        { type: "env", name: "FOO", command: "echo hi" },
        { type: "changedFiles", glob: "**", base: "--help" },
        { type: "changedFiles", glob: "**" },
        { type: "branch", glob: "release/@(one|two)" },
        { type: "file", path: "../outside" },
        { type: "file", path: "C:/outside" },
        { type: "file", path: "/outside" },
    ]) {
        assert.throws(() => normalizeStageCondition(invalid), /Stage condition|Changed-files base/);
    }
});

test("env checks only presence, including an empty value", async () => {
    const when = { type: "env", name: "RUN_CHECKS" };
    assert.equal(await evaluateStageCondition(when, { env: { RUN_CHECKS: "" } }), null);
    assert.match(await evaluateStageCondition(when, { env: Object.create({ RUN_CHECKS: "inherited" }) }), /RUN_CHECKS is not set/);
});

test("file must exist inside the repository and must not be a directory", async (t) => {
    const parent = await tempDirectory(t);
    const repoRoot = join(parent, "repo");
    await mkdir(join(repoRoot, "config"), { recursive: true });
    await writeFile(join(repoRoot, "config", "dev.yml"), "");
    assert.equal(await evaluateStageCondition({ type: "file", path: "config/dev.yml" }, { repoRoot }), null);
    for (const path of ["config", "config/missing.yml"]) {
        assert.match(await evaluateStageCondition({ type: "file", path }, { repoRoot }), /does not exist/);
    }
    // A Windows junction does not require the privilege needed to create a file symlink.
    await symlink(parent, join(repoRoot, "outside"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(join(parent, "outside.yml"), "");
    await assert.rejects(evaluateStageCondition({ type: "file", path: "outside/outside.yml" }, { repoRoot }), /outside the repository/);
});

test("Git conditions match the actual branch and tracked changes since the merge base", async (t) => {
    const repoRoot = await tempDirectory(t);
    const git = (...args) => execFileSync("git", [
        "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgSign=false", ...args,
    ], { cwd: repoRoot });
    const check = (when) => evaluateStageCondition(when, { repoRoot });
    const changed = (glob, base = "main") => check({ type: "changedFiles", glob, base });
    git("init", "-q", "-b", "main");
    await writeFile(join(repoRoot, "tracked.txt"), "original");
    git("add", "--", "tracked.txt");
    git("commit", "-qm", "initial");
    git("branch", "release/v1");
    await writeFile(join(repoRoot, "base-only.js"), "");
    git("add", "--", "base-only.js");
    git("commit", "-qm", "base advances");
    git("switch", "-q", "release/v1");
    git("tag", "release/v1");
    assert.equal(await check({ type: "branch", glob: "release/*" }), null);
    assert.match(await check({ type: "branch", glob: "feature/**" }), /does not match/);
    await mkdir(join(repoRoot, "src"));
    await writeFile(join(repoRoot, "src", "commit.js"), "");
    git("add", "--", "src");
    git("commit", "-qm", "feature commit");
    await writeFile(join(repoRoot, "tracked.txt"), "unstaged");
    await writeFile(join(repoRoot, "staged.js"), "");
    git("add", "--", "staged.js");
    await writeFile(join(repoRoot, "untracked.js"), "");
    for (const glob of ["src/**/*.js", "tracked.txt", "staged.js"]) assert.equal(await changed(glob), null);
    for (const glob of ["base-only.js", "untracked.js"]) assert.match(await changed(glob), /No changed files match/);
    await assert.rejects(changed("**", "missing"), /Could not diff against Git base missing/);
    git("switch", "-q", "--detach", "HEAD");
    assert.match(await check({ type: "branch", glob: "**" }), /HEAD is detached/);
});
