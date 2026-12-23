import { test } from "node:test";
import assert from "node:assert/strict";
import { recommendedFormValues, submitRecommendedDecision } from "../decisions.mjs";

test("recommended defaults must exist and match an allowed option for every form field", () => {
    assert.deepEqual(recommendedFormValues({
        type: "object",
        properties: {
            environment: { type: "string", enum: ["test", "prod"], default: "test" },
            workflow: { type: "string", oneOf: [{ const: "blue" }, { const: "green" }], default: "green" },
        },
    }), { environment: "test", workflow: "green" });

    assert.equal(recommendedFormValues({ type: "object", properties: {} }), null);
    assert.equal(recommendedFormValues({
        type: "object",
        properties: { environment: { type: "string", enum: ["test", "prod"] } },
    }), null);
    assert.equal(recommendedFormValues({
        type: "object",
        properties: { environment: { type: "string", enum: ["test", "prod"], default: "staging" } },
    }), null);
    assert.equal(recommendedFormValues({
        type: "object",
        properties: {
            environment: { type: "string", enum: ["test", "prod"], default: "test" },
            note: { type: "string", default: "ok" },
        },
    }), null);
});

test("submission rechecks the exact pending request and ignores MCP-originated prompts", async () => {
    const submitted = [];
    const ui = {
        snapshot: async () => ({
            pendingElicitationRequests: [{
                requestId: "current",
                request: {
                    requestedSchema: {
                        type: "object",
                        properties: { environment: { type: "string", enum: ["test", "prod"], default: "test" } },
                    },
                },
            }],
        }),
        handlePendingElicitation: async (request) => {
            submitted.push(request);
            return { success: true };
        },
    };

    assert.equal(await submitRecommendedDecision(ui, "stale"), false);
    assert.equal(await submitRecommendedDecision(ui, "current"), true);
    assert.deepEqual(submitted, [{
        requestId: "current",
        result: { action: "accept", content: { environment: "test" } },
    }]);

    ui.handlePendingElicitation = async () => ({ success: false });
    assert.equal(await submitRecommendedDecision(ui, "current"), false);

    ui.snapshot = async () => ({
        pendingElicitationRequests: [{
            requestId: "mcp",
            elicitationSource: "external-tool",
            request: { requestedSchema: { type: "object", properties: {
                environment: { type: "string", enum: ["test"], default: "test" },
            } } },
        }],
    });
    assert.equal(await submitRecommendedDecision(ui, "mcp"), false);
    assert.equal(submitted.length, 1);
});
