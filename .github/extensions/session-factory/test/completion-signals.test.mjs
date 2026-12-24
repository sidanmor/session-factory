import { test } from "node:test";
import assert from "node:assert/strict";
import { detectCompletionSignals } from "../activity.mjs";
import {
    completionSuggestion,
    contextReminder,
    recordCompletionSignals,
    setPlan,
    summarize,
    updateStep,
} from "../store.mjs";

const plan = () => setPlan(null, { mission: "Ship it", steps: ["Implement", "Test", "Open PR"] });
const shell = (command, resultText, success = true) =>
    detectCompletionSignals({ toolName: "powershell", command, success, resultText });

test("detects passing tests, pushes and PRs; failures yield negative signals", () => {
    assert.deepEqual(shell("node --test test/", "ℹ pass 12\nℹ fail 0\n<shellId: 1 completed with exit code 0>"),
        [{ kind: "tests", ok: true, detail: "node --test test/" }]);
    assert.equal(shell("npm test", "ℹ fail 2\n<shellId: 1 completed with exit code 1>")[0].ok, false);
    assert.equal(shell("pytest -q", "3 failed, 9 passed")[0].ok, false);
    assert.equal(shell("npm test", "ok", false)[0].ok, false);
    assert.deepEqual(shell("git push -u origin feat", "To github.com:o/r.git\n * [new branch] feat -> feat").map((s) => [s.kind, s.ok]),
        [["push", true]]);
    assert.equal(shell("git push", "! [rejected] main -> main (fetch first)\nerror: failed to push")[0].ok, false);
    assert.deepEqual(shell("gh pr create --fill", "https://github.com/o/r/pull/7"),
        [{ kind: "pr-created", ok: true, detail: "https://github.com/o/r/pull/7" }]);
    assert.deepEqual(shell("gh pr merge 7 --squash", "✓ Merged pull request #7").map((s) => [s.kind, s.ok]), [["pr-merged", true]]);
    assert.deepEqual(shell("gh pr merge 7 --auto --squash", "✓ Pull request #7 will be automatically merged"), [],
        "--auto only enables auto-merge");
    assert.deepEqual(shell("gh pr merge 7 --disable-auto", "✓ Auto-merge disabled"), []);
    assert.deepEqual(detectCompletionSignals({ toolName: "create_pull_request", success: true, resultText: "Created https://github.com/o/r/pull/9" }),
        [{ kind: "pr-created", ok: true, detail: "https://github.com/o/r/pull/9" }]);
    assert.deepEqual(shell("git status", "clean"), []);
    assert.deepEqual(detectCompletionSignals({ toolName: "view", command: "npm test", resultText: "" }), []);
});

test("signals attach to the active step as a suggestion and never change status", () => {
    let s = updateStep(plan(), { step: 2, status: "active" });
    assert.equal(recordCompletionSignals(plan(), [{ kind: "tests", ok: true, detail: "npm test" }]).steps[1].signals, undefined,
        "no active step, nothing recorded");
    assert.equal(completionSuggestion(s), null);
    s = recordCompletionSignals(s, shell("npm test", "ℹ fail 0"), "2026-01-01T00:00:00Z");
    assert.equal(s.steps[1].status, "active");
    assert.deepEqual(summarize(s).completionSuggestion, {
        step: 2, title: "Test", since: "2026-01-01T00:00:00Z",
        signals: [{ kind: "tests", detail: "npm test", at: "2026-01-01T00:00:00Z" }],
    });
    assert.match(contextReminder(s), /Completion signals for step 2 \(tests passed\).*hint, not proof/);
    assert.equal(recordCompletionSignals(s, [{ kind: "tests", ok: true, detail: "npm test" }], "2026-01-01T00:00:00Z"), s,
        "an identical signal returns prev");

    const failed = recordCompletionSignals(s, shell("npm test", "ℹ fail 1"));
    assert.equal(completionSuggestion(failed), null, "a later failing run withdraws the suggestion");
    assert.doesNotMatch(contextReminder(failed), /Completion signals/);
    assert.equal(completionSuggestion({ ...s, blocker: { reason: "waiting" } }), null);
});

test("signals are cleared when the step leaves active and dropped from archived missions", () => {
    let s = updateStep(plan(), { step: 2, status: "active" });
    s = recordCompletionSignals(s, [{ kind: "push", ok: true, detail: "git push" }]);
    assert.equal(updateStep(s, { step: 3, status: "active" }).steps[1].signals, undefined);
    assert.equal(updateStep(s, { step: 2, status: "pending" }).steps[1].signals, undefined);
    const done = updateStep(s, { step: 2, status: "done", evidence: "verified push" });
    assert.equal(completionSuggestion(done), null);
    const next = setPlan(s, { mission: "Next", steps: ["One"], newMission: true });
    assert.equal(next.pastMissions[0].steps[1].signals, undefined);
});

test("the canvas offers a non-binding Looks done chip that only sends a verify request", async () => {
    const { renderPage } = await import("../canvas-page.mjs");
    const html = renderPage("test-token");
    assert.match(html, /function looksDoneChip/);
    assert.match(html, /chip-done" data-ask="verify"/);
    assert.match(html, /Looks done — confirm\?/);
});

test("schema validation keeps well-formed completion signals and repairs malformed ones", async () => {
    const { validateState } = await import("../schema.mjs");
    let s = updateStep(plan(), { step: 2, status: "active" });
    s = recordCompletionSignals(s, [{ kind: "tests", ok: true, detail: "npm test" }], "2026-01-01T00:00:00Z");
    const kept = validateState(s);
    assert.deepEqual(kept.state.steps[1].signals, s.steps[1].signals);
    assert.deepEqual(kept.repairs, []);

    s.steps[1].signals.push({ kind: 7 }, "bogus");
    s.steps[0].signals = "nope";
    const repaired = validateState(s);
    assert.deepEqual(repaired.state.steps[1].signals, [{ at: "2026-01-01T00:00:00Z", kind: "tests", detail: "npm test" }]);
    assert.equal(repaired.state.steps[0].signals, undefined);
    assert.equal(repaired.repairs.filter((r) => /completion signals/.test(r)).length, 2);
});
