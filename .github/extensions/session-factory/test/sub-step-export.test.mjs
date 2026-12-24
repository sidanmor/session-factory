import assert from "node:assert/strict";
import { test } from "node:test";
import { toMarkdown, toMermaid } from "../export.mjs";
import { setPlan, summarizeSession, updateStep } from "../store.mjs";

function plan() {
    return setPlan(null, { mission: "Ship", steps: [
        { title: "Build", subSteps: ['Compile "<preview>"', "Package"] }, "Release",
    ] });
}

test("exports nest sub-steps without changing the primary sequence or totals", () => {
    let state = updateStep(plan(), { step: 1, subStep: 1, status: "done", evidence: "Build passed" });
    state = updateStep(state, { step: 1, subStep: 2, status: "blocked", note: "Registry unavailable" });
    state = setPlan(state, { mission: "Next", steps: ["Plan"], newMission: true });
    const flow = summarizeSession(state, []);
    const markdown = toMarkdown("session", flow);
    assert.match(markdown, /Progress: 0\/3 steps done/);
    assert.match(markdown, /- \[ \] 1\. Build \(1\/2 sub-steps done\)\n  - \[x\] 1\.1\. Compile "<preview>" — Build passed\n  - \[ \] 1\.2\. Package _\(blocked\)_ — Registry unavailable/);
    assert.doesNotMatch(toMarkdown("mission", flow), /Package/);
    const diagram = toMermaid("session", flow);
    assert.match(diagram, /m0s1\["1\. Build \(1\/2 sub-steps done\)"\]/);
    assert.match(diagram, /m0s1c1\["1\.1\. Compile ''preview'' \(done\)"\]/);
    assert.match(diagram, /m0s1 -\.-> m0s1c1/);
    assert.match(diagram, /m0s1 --> m0s2/);
    assert.match(diagram, /class m0s1c2 blocked/);
});
