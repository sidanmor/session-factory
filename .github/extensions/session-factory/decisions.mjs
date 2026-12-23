export function recommendedFormValues(schema) {
    if (
        schema?.type !== "object"
        || !schema.properties
        || typeof schema.properties !== "object"
        || Array.isArray(schema.properties)
    ) return null;

    const fields = Object.entries(schema.properties);
    if (fields.length === 0) return null;

    const values = {};
    for (const [name, field] of fields) {
        if (!field || typeof field !== "object" || Array.isArray(field) || field.type !== "string") return null;
        let choices;
        if (Array.isArray(field?.enum)) choices = field.enum;
        else if (Array.isArray(field?.oneOf)) choices = field.oneOf.map((choice) => choice?.const);
        else return null;

        if (
            typeof field.default !== "string"
            || !choices.includes(field.default)
        ) return null;

        values[name] = field.default;
    }
    return values;
}

export async function submitRecommendedDecision(ui, requestId) {
    const snapshot = await ui.snapshot();
    const request = snapshot.pendingElicitationRequests?.find((item) => item.requestId === requestId);
    if (!request || request.elicitationSource) return false;
    const content = recommendedFormValues(request.request?.requestedSchema);
    if (!content) return false;

    const result = await ui.handlePendingElicitation({
        requestId,
        result: { action: "accept", content },
    });
    return result.success;
}
