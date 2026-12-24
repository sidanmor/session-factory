import assert from "node:assert/strict";
import { test } from "node:test";
import { extractActivity } from "../activity.mjs";
import { createGitHubStatusCache } from "../github-status.mjs";
import { recordToolActivity, setPlan, updateStep } from "../store.mjs";

const PR = "https://github.com/example/project/pull/1";
const ISSUE = "https://github.com/other/project/issues/2";
const stepsWith = (...urls) => {
    const state = setPlan(null, { mission: "Ship the change", steps: ["Open a PR"] });
    return recordToolActivity(updateStep(state, { step: 1, status: "active" }),
        extractActivity({ resultText: urls.join(" ") })).steps;
};
const flush = () => new Promise(setImmediate);

test("status snapshots share in-flight requests, cache results and refresh after expiry", async () => {
    let now = 0;
    let state = "OPEN";
    const calls = [];
    const get = createGitHubStatusCache({
        now: () => now,
        exec: async (file, args) => {
            calls.push([file, ...args]);
            const data = args[0] === "pr" ? {
                state,
                reviewDecision: "CHANGES_REQUESTED",
                statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }, { state: "FAILURE" }],
            } : { state: "CLOSED" };
            return { stdout: JSON.stringify(data) };
        },
    });
    const steps = stepsWith(PR, ISSUE);
    assert.deepEqual(get([...steps, ...steps]), {});
    assert.deepEqual(get(steps), {});
    await flush();
    assert.deepEqual(calls, [
        ["gh", "pr", "view", PR, "--json", "state,statusCheckRollup,reviewDecision"],
        ["gh", "issue", "view", ISSUE, "--json", "state"],
    ]);
    assert.deepEqual(get(steps), {
        [PR]: { kind: "pr", state: "open", checks: "failing", review: "CHANGES_REQUESTED" },
        [ISSUE]: { kind: "issue", state: "closed", checks: null, review: null },
    });
    now = 59_999;
    get(steps);
    assert.equal(calls.length, 2);
    state = "MERGED";
    now++;
    assert.equal(get(steps)[PR].state, "open");
    await flush();
    assert.equal(get(steps)[PR].state, "merged");
    assert.equal(calls.length, 4);
});

test("check rollup distinguishes pending, passing and absent checks", async () => {
    for (const [statusCheckRollup, expected] of [
        [[{ status: "QUEUED", conclusion: "" }, { state: "SUCCESS" }], "pending"],
        [[{ status: "COMPLETED", conclusion: "SKIPPED" }, { state: "SUCCESS" }], "passing"],
        [[], null],
    ]) {
        const get = createGitHubStatusCache({
            exec: async () => ({ stdout: JSON.stringify({ state: "OPEN", statusCheckRollup, reviewDecision: "" }) }),
        });
        const steps = stepsWith(PR);
        get(steps);
        await flush();
        assert.deepEqual(get(steps)[PR], { kind: "pr", state: "open", checks: expected, review: null });
    }
});

test("missing gh backs off for all links and ignores non-GitHub URLs", async () => {
    let calls = 0;
    let now = 0;
    const get = createGitHubStatusCache({
        now: () => now,
        exec: async () => {
            calls++;
            throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
        },
    });
    get(stepsWith(PR));
    await flush();
    const unsafe = { artifacts: { links: [{ value: "https://github.com.evil.test/example/project/pull/1" }] } };
    const steps = [...stepsWith(PR, ISSUE), unsafe];
    assert.deepEqual(get(steps), {
        [PR]: { kind: "pr", state: "unavailable" },
        [ISSUE]: { kind: "issue", state: "unavailable" },
    });
    assert.equal(calls, 1);
    now = 60_000;
    get(steps);
    assert.equal(calls, 3);
    await flush();
});

test("a failed lookup reports unavailable without hiding another link", async () => {
    const get = createGitHubStatusCache({
        exec: async (_file, [kind]) => {
            if (kind === "pr") throw new Error("not authorized");
            return { stdout: '{"state":"OPEN"}' };
        },
    });
    const steps = stepsWith(PR, ISSUE);
    get(steps);
    await flush();
    assert.equal(get(steps)[PR].state, "unavailable");
    assert.equal(get(steps)[ISSUE].state, "open");
});
