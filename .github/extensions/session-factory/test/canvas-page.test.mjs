// UI tests for the canvas page. Zero dependencies: the inline client script from
// renderPage() runs in a node:vm context against a minimal fake DOM and a stubbed
// fetch, so tests can drive the real render, paint, drawer and scope code paths.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { renderPage } from "../canvas-page.mjs";
import { aggregateAnalytics, analyticsSample } from "../analytics.mjs";
import { validateState } from "../schema.mjs";
import { DEFAULT_SETTINGS, publicSettings } from "../settings.mjs";
import { planHistory, recordCompletionSignals, recordToolActivity, setPlan, summarize, summarizeSession, updateStep } from "../store.mjs";

function fakeElement(doc, id, dataset = {}) {
    const listeners = {};
    return {
        id, dataset, hidden: false, innerHTML: "", textContent: "", value: "", checked: false, disabled: false,
        attributes: {}, style: {},
        setAttribute(name, value) { this.attributes[name] = String(value); },
        getAttribute(name) { return this.attributes[name] ?? null; },
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        fire(type, event = {}) {
            for (const fn of listeners[type] || []) fn({ target: this, stopPropagation() {}, preventDefault() {}, ...event });
        },
        focus() { doc.activeElement = this; },
        contains(node) { return node === this || node?.parentNode === this; },
        closest() { return null; },
        matches() { return false; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        checkValidity() { return true; },
        get valueAsNumber() { return Number(this.value); },
    };
}

// A click target inside `parent` that matches `selector` with the given data-* values.
function fakeTarget(parent, selector, dataset) {
    const target = { parentNode: parent, dataset, disabled: false, textContent: "" };
    target.closest = (sel) => (sel === selector ? target : null);
    target.matches = (sel) => sel === selector;
    return target;
}

async function flush() {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function bootCanvas({ state, sessionFlow = null, dashboard = null, team = null, runHistory = null, planHistory = null, templates = null, token = "test-token" } = {}) {
    const html = renderPage(token);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1, "the page has exactly one inline script");
    const doc = { activeElement: null };
    const byId = new Map();
    const byData = (attr) => [...html.matchAll(new RegExp(`<button[^>]*data-${attr}="(\\w+)"`, "g"))]
        .map((m) => fakeElement(doc, `${attr}-${m[1]}`, { [attr]: m[1] }));
    const viewButtons = byData("view");
    const scopeButtons = byData("scope");
    const docListeners = {};
    Object.assign(doc, {
        body: fakeElement(doc, "body"),
        getElementById(id) {
            if (!byId.has(id)) {
                const element = fakeElement(doc, id);
                const tag = html.match(new RegExp(`<[^>]*\\sid="${id}"[^>]*>`))?.[0] || "";
                element.hidden = /\shidden[\s/>]/.test(tag);
                byId.set(id, element);
            }
            return byId.get(id);
        },
        querySelectorAll(selector) {
            if (selector === "[data-view]") return viewButtons;
            if (selector === "[data-scope]") return scopeButtons;
            return [];
        },
        addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
        fire(type, event = {}) { for (const fn of docListeners[type] || []) fn({ stopPropagation() {}, preventDefault() {}, ...event }); },
        contains() { return true; },
    });
    const requests = [];
    const intervals = [];
    const respond = (body, status = 200) => {
        const text = JSON.stringify(body);
        return { ok: status < 400, status, text: async () => text, json: async () => JSON.parse(text) };
    };
    const fetch = async (path, opts = {}) => {
        requests.push({ path, method: opts.method || "GET", headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
        if (path === "./state") return respond(state);
        if (path === "./settings" && opts.method === "POST") {
            const { webhookUrl, ...patch } = JSON.parse(opts.body);
            state = { ...state, settings: {
                ...state.settings, ...patch,
                webhookConfigured: webhookUrl === undefined ? state.settings.webhookConfigured : Boolean(webhookUrl),
            } };
            return respond(state.settings);
        }
        if (path === "./session-flow") return respond(sessionFlow);
        if (path.startsWith("./dashboard")) return respond(dashboard);
        if (path === "./team") {
            if (opts.method !== "POST") return respond(team);
            return respond(JSON.parse(opts.body).action === "preview" ? team.preview : { published: true });
        }
        if (path === "./run?history=1") return respond(runHistory);
        if (path === "./run" && opts.method === "POST") return respond(state);
        if (path === "./plan-history") return respond(opts.method === "POST" ? state : planHistory);
        if (path === "./templates" && templates) {
            if (opts.method !== "POST") return respond(templates);
            const template = { id: "user-build", name: "Build workflow", steps: [{ title: "Build", subSteps: ["Compile <preview>"] }] };
            templates = { templates: [template], suggestions: [] };
            return respond({ template });
        }
        if (path.startsWith("./export?")) return respond({ text: `Preview for ${path}` });
        if (path === "./export" && opts.method === "POST") return respond({ file: "session-postmortem.md" });
        return respond({});
    };
    const context = vm.createContext({
        URLSearchParams,
        document: doc, fetch, console, FormData,
        setInterval: (fn, ms) => { intervals.push(ms); return intervals.length; },
        setTimeout: () => 0,
        getSelection: () => null,
    });
    context.window = context;
    vm.runInContext(scripts[0][1], context);
    await flush();
    const evaluate = (expression) => vm.runInContext(expression, context);
    return { html, doc, el: (id) => doc.getElementById(id), viewButtons, scopeButtons, requests, intervals, evaluate, context };
}

test("the split Templates dialog shows history timing and saves a suggestion in one click", async () => {
    const { el, doc, requests } = await bootCanvas({
        state: stateOf(plan()),
        templates: { templates: [], suggestions: [{
            id: "history", name: "Build workflow", count: 3, steps: [{
                title: "Build", medianDurationMs: null, medianEstimateMinutes: 12,
                subSteps: [{ title: "Compile <preview>", medianDurationMs: 180000 }],
            }],
        }] },
    });
    const body = el("modal-body");
    body.firstElementChild = { parentNode: body };
    el("tpl-msg").parentNode = body;
    el("templates-btn").fire("click");
    await flush();
    assert.match(body.innerHTML, /3 plans/);
    assert.match(body.innerHTML, /12m median estimate/);
    assert.match(body.innerHTML, /Compile &lt;preview&gt; \(3m median\)/);
    const target = fakeTarget(body, "[data-tpl-suggest]", { tplSuggest: "history" });
    await body.onclick({ target });
    await flush();
    assert.deepEqual(requests.find((r) => r.path === "./templates" && r.method === "POST")?.body,
        { action: "save-suggestion", id: "history" });
    assert.match(body.innerHTML, /data-tpl-apply="user-build"/);
    assert.doesNotMatch(body.innerHTML, /data-tpl-suggest=/);
    assert.equal(doc.getElementById("tpl-msg").textContent, 'Saved "Build workflow" as a template.');
});

test("the split export dialog previews, copies, and saves the selected report", async () => {
    const { el, requests, context } = await bootCanvas({ state: stateOf(plan()) });
    let copied;
    context.navigator = { clipboard: { writeText: async (text) => { copied = text; } } };
    el("ex-scope").value = "mission";
    el("ex-format").value = "markdown";
    el("export-btn").fire("click");
    await flush();
    el("ex-scope").value = "session";
    el("ex-format").value = "postmortem";
    await el("ex-format").onchange();
    assert.equal(el("ex-text").value, "Preview for ./export?scope=session&format=postmortem");
    await el("ex-copy").onclick();
    assert.equal(copied, el("ex-text").value);
    await el("ex-save").onclick();
    assert.deepEqual(requests.at(-1).body, { scope: "session", format: "postmortem" });
    assert.equal(el("ex-msg").textContent, "Saved to session-postmortem.md");
});

const stateOf = (mission, settings = {}) => ({
    ...summarize(mission),
    settings: publicSettings({ ...DEFAULT_SETTINGS, ...settings }),
    decisionTimeouts: [],
    recommendedOptionDeadline: null,
});
const plan = () => {
    let s = setPlan(null, { mission: "Ship <b>feature</b>", steps: ["Design", "Build <img src=x>", "Test"] });
    s = updateStep(s, { step: 1, status: "done", evidence: "Approved" });
    return updateStep(s, { step: 2, status: "active" });
};

test("notification settings save an opt-in and set or remove the URL without showing it", async () => {
    const { el, requests } = await bootCanvas({ state: stateOf(plan()) });
    assert.equal(el("notify-desktop").checked, false);
    assert.equal(el("remove-webhook").disabled, true);
    el("notify-desktop").checked = true;
    el("notify-desktop").fire("change");
    await flush();
    assert.deepEqual(requests.at(-1).body, { notifyDesktop: true });
    el("notify-webhook").checked = true;
    el("notify-webhook").fire("change");
    await flush();
    assert.deepEqual(requests.at(-1).body, { notifyWebhook: true });
    const webhookUrl = "https://example.test/hooks?token=private";
    el("webhook-url").value = webhookUrl;
    el("save-webhook").fire("click");
    await flush();
    assert.deepEqual(requests.at(-1).body, { webhookUrl });
    assert.equal(el("webhook-url").value, "");
    assert.match(el("webhook-status").textContent, /URL saved/);
    assert.equal(el("remove-webhook").disabled, false);
    el("remove-webhook").fire("click");
    await flush();
    assert.deepEqual(requests.at(-1).body, { webhookUrl: "" });
    assert.match(el("webhook-status").textContent, /No URL saved/);
});

test("step drawer compares timings and submits estimate changes without losing sub-steps", async () => {
    const now = new Date();
    const startedAt = new Date(now.getTime() - 180000).toISOString();
    let state = setPlan(null, { mission: "Ship", steps: [
        { title: "Build", estimateMinutes: 2, subSteps: ["Compile"] }, { title: "Release", estimateMinutes: 10 },
    ] }, startedAt);
    state = updateStep(state, { step: 1, status: "active" }, startedAt);
    const page = await bootCanvas({ state: stateOf(state, { defaultView: "timeline" }) });
    const controls = page.el("drawer-controls");
    const form = fakeElement(page.doc, "estimate-form");
    const input = fakeElement(page.doc, "estimate");
    input.value = "6";
    form.elements = { estimateMinutes: input };
    const status = fakeElement(page.doc, "estimate-status");
    form.querySelector = (selector) => selector === "button" ? fakeElement(page.doc, "save") : status;
    controls.querySelector = () => form;
    page.evaluate("openDrawer(null, 1)");
    assert.match(page.el("root").innerHTML, /Over estimate by 1 min/);
    assert.match(page.el("root").innerHTML, /Projected finish:/);
    assert.match(page.el("drawer-info").innerHTML, /Estimate<\/dt><dd>2 min/);
    assert.match(page.el("drawer-info").innerHTML, /Actual duration/);
    assert.match(page.el("drawer-info").innerHTML, /Compile/);
    form.fire("submit");
    await flush();
    assert.deepEqual(page.requests.find((r) => r.path === "./step-estimate")?.body,
        { step: 1, title: "Build", missionStartedAt: startedAt, estimateMinutes: 6 });
    assert.equal(status.textContent, "Estimate saved.");
});

test("canvas renders escaped sub-steps and their counts in all views before work starts", async () => {
    const state = setPlan(null, { mission: "Ship", steps: [
        { title: "Build", subSteps: ['Compile "<preview>"', "Package"] }, "Release",
    ] });
    const scope = { ...summarizeSession(state, []), settings: DEFAULT_SETTINGS };
    const { evaluate } = await bootCanvas({ state: stateOf(state), sessionFlow: scope });
    for (const view of ["list", "graph", "timeline"]) {
        for (const render of [`render(${JSON.stringify(stateOf(state))})`, `renderSession(${JSON.stringify(scope)})`]) {
            const html = evaluate(`view = '${view}'; ${render}`);
            assert.match(html, /0\/2 sub-steps done/, view);
            assert.match(html, /Compile &quot;&lt;preview&gt;&quot;/);
            assert.match(html, /1\.1/);
            assert.match(html, /<span class="badge pending">pending<\/span>/);
        }
    }
});

test("Plan history lists escaped revision diffs and restores the selected revision", async () => {
    let s = setPlan(null, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Compile"] }, "Test"] });
    s = setPlan(s, { mission: "Ship", steps: [{ title: "Build", subSteps: ["Compile", "Sign <x>"] }, "Test"] }, undefined, { source: "user" });
    const page = await bootCanvas({ state: stateOf(s), planHistory: planHistory(s) });
    page.el("plan-history-btn").fire("click");
    await flush();
    const body = page.el("modal-body");
    assert.match(body.innerHTML, /Revision 2 <span class="badge active">current<\/span>/);
    assert.match(body.innerHTML, /You \(canvas\)/);
    assert.match(body.innerHTML, /\+ Added: Build › Sign &lt;x&gt;/);
    assert.match(body.innerHTML, /data-hist-restore="1"/);
    assert.doesNotMatch(body.innerHTML, /data-hist-restore="2"/);
    page.context.histTarget = fakeTarget(body, "[data-hist-restore]", { histRestore: "1" });
    page.evaluate("modalBody.onclick({ target: histTarget })");
    await flush();
    assert.deepEqual(page.requests.find((r) => r.path === "./plan-history" && r.method === "POST")?.body,
        { action: "restore", revision: 1 });
});

test("Session Factory opens history, compares runs and replays the selected source", async () => {
    const stage = { id: "build", title: "Build", status: "done", durationMs: 12000, retries: 1,
        attempts: [{ outcome: "completed", evidence: "<passed>" }] };
    const first = { id: "first", configurationName: "Feature", status: "completed", canReplay: true, stages: [stage] };
    const reason = "Branch <main> does not match release/*.";
    const skipped = { id: stage.id, title: stage.title, status: "skipped", retries: 0, durationMs: null, parallelGroup: "checks",
        when: { type: "branch", glob: "release/*" }, skipReason: reason, attempts: [{ outcome: "skipped", reason }] };
    const second = { ...first, id: "second", stages: [skipped, { ...stage, id: "test", parallelGroup: "checks",
        attempts: [{ outcome: "completed", parallelGroup: "checks", attemptId: "second:1", evidence: "Passed in child" }] }] };
    const page = await bootCanvas({ state: stateOf(plan(), { defaultScope: "factory" }),
        runHistory: { runs: [first, second], active: false } });
    const root = page.el("root");
    assert.match(root.innerHTML, /data-open-run-history/);
    page.el("history-first").value = first.id;
    const comparison = page.el("history-second");
    comparison.options = ["", first.id, second.id].map((value) => ({ value }));
    root.fire("click", { target: fakeTarget(root, "[data-open-run-history]") });
    await flush();
    const result = page.el("history-results");
    assert.match(result.innerHTML, /12\.0s · 1 retry/);
    assert.match(result.innerHTML, /&lt;passed&gt;/);
    comparison.value = second.id;
    comparison.fire("change");
    assert.match(result.innerHTML, /Configured run comparison/);
    assert.match(result.innerHTML, /Not in this run/);
    assert.match(result.innerHTML, /skipped · not dispatched · 0 retries/);
    assert.match(result.innerHTML, /Run when: the branch matches release\/\*/);
    assert.match(result.innerHTML, /Skipped: Branch &lt;main&gt; does not match/);
    assert.match(result.innerHTML, /Parallel group: checks/);
    assert.match(result.innerHTML, /branch attempt second:1.*Passed in child/);
    result.fire("click", { target: fakeTarget(result, "[data-replay-run]", { replayRun: second.id }) });
    await flush();
    assert.deepEqual(page.requests.find((r) => r.path === "./run" && r.method === "POST")?.body,
        { action: "replay", runId: second.id });
});

test("the split custom-stage editor submits a condition and the graph escapes its skip reason", async () => {
    const { el, evaluate, requests } = await bootCanvas({ state: stateOf(plan()) });
    evaluate("openCustomStages({ repository: { file: '.github/session-factory.json' }, stageCatalog: [] })");
    assert.match(el("modal-body").innerHTML, /Run when<select id="stage-condition">/);
    assert.equal(el("stage-condition-base-row").style.display, "none");
    el("stage-condition").value = "changedFiles";
    el("stage-condition").fire("change");
    assert.equal(el("stage-condition-base-row").style.display, "");
    el("stage-condition-value").value = "src/**/*.ts";
    el("stage-condition-base").value = "origin/master";
    await el("modal-body").onclick({ target: el("stage-save") });
    assert.deepEqual(requests.find((r) => r.path === "./configurations" && r.method === "POST").body.stage.when,
        { type: "changedFiles", glob: "src/**/*.ts", base: "origin/master" });

    const graph = evaluate(`configuredGraph([
        { id: 'build', title: 'Build', status: 'skipped', skipReason: '<missing>' },
        { id: 'test', title: 'Test', status: 'active' }
    ])`);
    assert.match(graph, /class="wf-node skipped"/);
    assert.match(graph, /Skipped: &lt;missing&gt;/);
    assert.equal(graph.match(/class="wf-edge done"/g).length, 2);
});

test("the work-items panel shows escaped links, sync errors and non-binding hints", async () => {
    const s = { ...stateOf(plan()), workItems: {
        enabled: true, github: { repo: "o/r", number: 7, mode: "comment", url: "javascript:alert(1)" }, ado: { id: 5, state: "Active" },
        lastSyncAt: null, lastError: "gh <failed>", hints: [{ at: "x", text: "Issue <closed>" }],
    } };
    const page = await bootCanvas({ state: s });
    const html = page.evaluate(`render(${JSON.stringify(s)})`);
    assert.match(html, /<strong>Work items<\/strong> GitHub o\/r#7 \(comment\) · ADO 5 · Active/);
    assert.doesNotMatch(html, /javascript:/);
    assert.match(html, /Last sync: never/);
    assert.match(html, /gh &lt;failed&gt;/);
    assert.match(html, /External hint \(not applied\): Issue &lt;closed&gt;/);
    const linked = page.evaluate(`render(${JSON.stringify({ ...s, workItems: { ...s.workItems, github: { ...s.workItems.github, url: "https://github.com/o/r/issues/7" } } })})`);
    assert.match(linked, /<a href="https:\/\/github.com\/o\/r\/issues\/7" target="_blank"/);
    assert.doesNotMatch(page.evaluate(`render(${JSON.stringify(stateOf(plan()))})`), /Work items/);
});

test("the client script boots, polls ./state with the token and renders the current mission escaped", async () => {
    const page = await bootCanvas({ state: stateOf(plan()) });
    const state = page.requests.find((r) => r.path === "./state");
    assert.equal(state.headers["X-Session-Factory-Token"], "test-token");
    assert.deepEqual(page.intervals, [1500, 1000, 1500, 5000, 30000]);
    const root = page.el("root").innerHTML;
    assert.match(root, /<h1>Current Mission<\/h1>/);
    assert.match(root, /Ship &lt;b&gt;feature&lt;\/b&gt;/);
    assert.match(root, /Build &lt;img src=x&gt;/);
    assert.doesNotMatch(root, /<img src=x>/);
    assert.match(root, /<ol>[\s\S]*data-step="1"[\s\S]*data-step="2"[\s\S]*data-step="3"/);
    assert.match(root, /class="clickable done"[\s\S]*class="clickable active"/);
    assert.match(root, /Evidence: Approved/);
    assert.equal(page.el("settings-status").textContent, "");
    assert.equal(page.el("recommended-timeout").disabled, false);
    assert.equal(String(page.el("recommended-timeout").value), String(DEFAULT_SETTINGS.recommendedOptionTimeoutSeconds));
});

test("the default view setting selects the graph, and the toolbar switches to the timeline", async () => {
    const page = await bootCanvas({ state: stateOf(plan(), { defaultView: "graph" }) });
    const pressed = () => page.viewButtons.filter((b) => b.attributes["aria-pressed"] === "true").map((b) => b.dataset.view);
    assert.deepEqual(pressed(), ["graph"]);
    assert.match(page.el("root").innerHTML, /<div class="flow" aria-label="Session Flow graph">/);
    assert.match(page.el("root").innerHTML, /STEP 2/);
    page.viewButtons.find((b) => b.dataset.view === "timeline").fire("click");
    assert.deepEqual(pressed(), ["timeline"]);
    assert.match(page.el("root").innerHTML, /<div class="tl" aria-label="Timeline">/);
    assert.doesNotMatch(page.el("root").innerHTML, /class="flow"/);
});

test("live GitHub badges coexist with persisted completion signals and render in the drawer", async () => {
    const pr = "https://github.com/example/project/pull/1";
    const issue = "https://github.com/example/project/issues/2";
    const recorded = recordCompletionSignals(recordToolActivity(plan(), { links: [pr, issue] }),
        [{ kind: "pr-created", ok: true, detail: pr }]);
    const { state: stored } = validateState(JSON.parse(JSON.stringify(recorded)));
    const state = {
        ...stateOf(stored),
        gitHubStatuses: {
            [pr]: { kind: "pr", state: "open", checks: "failing", review: "REVIEW_REQUIRED" },
            [issue]: { kind: "issue", state: "unavailable" },
        },
        supervisor: { mode: "suggest", checkAlert: { step: 2, title: "Build <img src=x>", links: [pr] } },
    };
    const page = await bootCanvas({ state });
    const root = page.el("root");
    assert.match(root.innerHTML, /Session Supervisor[\s\S]*Checks failing[\s\S]*Step 2: Build &lt;img src=x&gt;/);
    assert.match(root.innerHTML, /example\/project PR #1[\s\S]*Checks failing[\s\S]*Review required/);
    assert.match(root.innerHTML, /example\/project issue #2[\s\S]*Status unavailable/);
    assert.match(root.innerHTML, /Looks done/);

    root.fire("click", { target: fakeTarget(root, "[data-step]", { step: "2" }) });
    const drawer = page.el("drawer-info").innerHTML;
    assert.match(drawer, /href="https:\/\/github\.com\/example\/project\/pull\/1"[^]*Checks failing[^]*Review required/);
    assert.match(drawer, /href="https:\/\/github\.com\/example\/project\/issues\/2"[^]*Status unavailable/);
    page.viewButtons.find((b) => b.dataset.view === "timeline").fire("click");
    assert.match(root.innerHTML, /class="tl-github"[^]*example\/project PR #1/);
});

test("clicking a step opens the details drawer, Ask Copilot posts to ./ask, and Escape closes it", async () => {
    const page = await bootCanvas({ state: stateOf(plan()) });
    const root = page.el("root");
    assert.match(root.innerHTML, /data-step="2"/);
    root.fire("click", { target: fakeTarget(root, "[data-step]", { step: "2" }) });
    assert.equal(page.el("drawer").hidden, false);
    assert.equal(page.el("drawer-title").textContent, "Step 2");
    assert.match(page.el("drawer-info").innerHTML, /Build &lt;img src=x&gt;/);
    assert.match(page.el("drawer-info").innerHTML, /badge active/);
    assert.match(page.el("drawer-controls").innerHTML, /data-ask="verify" data-ask-step="2"/);
    const controls = page.el("drawer-controls");
    const button = fakeTarget(controls, "[data-ask]", { ask: "verify", askStep: "2" });
    controls.fire("click", { target: button });
    await flush();
    const ask = page.requests.find((r) => r.path === "./ask");
    assert.deepEqual({ method: ask.method, body: ask.body }, { method: "POST", body: { action: "verify", step: 2 } });
    assert.equal(button.textContent, "Sent ✓");
    page.doc.fire("keydown", { key: "Escape" });
    assert.equal(page.el("drawer").hidden, true);
    assert.equal(page.evaluate("selected"), null);
});

test("an empty session offers templates instead of a plan", async () => {
    const page = await bootCanvas({ state: stateOf(null, { autoMissionFlow: false }) });
    const root = page.el("root").innerHTML;
    assert.match(root, /No mission yet/);
    assert.match(root, /data-open-templates/);
    assert.doesNotMatch(root, /<ol>/);
});

test("All Sessions fetches the dashboard and nests child sessions under their parent", async () => {
    const at = "2025-01-01T10:00:00Z";
    const session = (id, name, extra = {}) => ({
        id, name, mission: name + " mission", updatedAt: at, progress: { done: 1, total: 2 }, activeStep: null, ...extra,
    });
    const dashboard = {
        scannedAt: at,
        sessions: [session("a", "Parent", { children: ["b"], current: true }), session("b", "Child <x>", { stalled: true })],
        analytics: aggregateAnalytics([analyticsSample(plan(), "owner/repo")]),
    };
    const page = await bootCanvas({ state: stateOf(plan()), dashboard });
    page.scopeButtons.find((b) => b.dataset.scope === "dashboard").fire("click");
    await flush();
    assert.ok(page.requests.some((r) => r.path === "./dashboard?force=1"));
    assert.equal(page.el("view-seg").hidden, true);
    const root = page.el("root").innerHTML;
    assert.match(root, /<h1>All Sessions<\/h1>/);
    assert.match(root, /2 sessions with a mission flow/);
    assert.match(root, /1 stalled/);
    assert.match(root, /class="card current"[\s\S]*Parent[\s\S]*class="nest"[\s\S]*↳ Child &lt;x&gt;/);
    assert.match(root, /data-open-session="b"/);
    assert.match(root, /<h2 id="analytics-heading">Analytics<\/h2>/);
    page.el("root").fire("change", { target: { dataset: { analyticsFilter: "repository" }, value: "owner/repo" } });
    await flush();
    assert.ok(page.requests.some((r) => r.path === "./dashboard?repository=owner%2Frepo"));
    assert.match(page.el("root").innerHTML, /value="owner\/repo" selected/);
    assert.match(page.el("root").innerHTML, /2 sessions with a mission flow/);
});

test("Team reads snapshots without publishing and renders separate sub-step progress", async () => {
    const page = await bootCanvas({
        state: stateOf(plan(), { defaultScope: "team" }),
        team: { configured: true, destination: "example/team @ status", warnings: [], summaries: [{
            mission: "Teammate <mission>", publisher: "teammate", publishedAt: "2025-01-01T10:00:00Z",
            progress: { done: 1, total: 3 }, activeStep: { number: 2, title: "Review", subStepProgress: { done: 1, total: 2 } },
            blocked: true, stalled: false, prLinks: [],
        }] },
    });
    const root = page.el("root");
    assert.equal(page.el("view-seg").hidden, true);
    assert.match(root.innerHTML, /Teammate &lt;mission&gt;/);
    assert.match(root.innerHTML, /1\/3 steps done · Blocked/);
    assert.match(root.innerHTML, /Active: 2\. Review · 1\/2 sub-steps done/);
    assert.match(root.innerHTML, /data-team-preview/);
    root.fire("click", { target: fakeTarget(root, "[data-team-refresh]", {}) });
    await flush();
    const requests = page.requests.filter((r) => r.path === "./team");
    assert.equal(requests.length, 2);
    assert.ok(requests.every((r) => r.method === "GET" && r.headers["X-Session-Factory-Token"] === "test-token"));
});

test("Team publish submits labels for preview and sends only the preview ID on confirmation", async () => {
    const destination = "example/team @ status";
    const page = await bootCanvas({
        state: stateOf(plan()),
        team: { configured: true, destination, warnings: [], summaries: [],
            preview: { id: "reviewed", destination, summary: { mission: "Team <release>" } } },
    });
    page.scopeButtons.find((b) => b.dataset.scope === "team").fire("click");
    await flush();
    const root = page.el("root");
    const modalBody = page.el("modal-body");
    const form = fakeElement(page.doc, "publish-form");
    form.parentNode = modalBody;
    const status = fakeElement(page.doc, "publish-status");
    form.querySelector = (selector) => selector === "button" ? fakeElement(page.doc, "preview-button") : status;
    const confirm = fakeElement(page.doc, "confirm");
    modalBody.querySelector = (selector) => ({
        "[data-team-form]": form, "[data-team-confirm]": confirm, "[role=status]": status,
    })[selector] ?? null;
    page.context.FormData = class {
        get(name) { return { mission: "Team <release>", activeStep: "Review" }[name]; }
        has() { return false; }
    };
    root.fire("click", { target: fakeTarget(root, "[data-team-preview]", {}) });
    form.fire("submit");
    await flush();
    const writes = () => page.requests.filter((r) => r.path === "./team" && r.method === "POST").map((r) => r.body);
    assert.match(modalBody.innerHTML, /Team &lt;release&gt;/);
    assert.deepEqual(writes(), [{ action: "preview", mission: "Team <release>", activeStep: "Review", includePrLinks: false }]);
    confirm.fire("click");
    await flush();
    assert.deepEqual(writes().at(-1), { action: "publish", id: "reviewed" });
    assert.equal(status.textContent, "Published.");
});

test("pure render helpers: escaping, durations, timeline and configured retry routes", async () => {
    const { evaluate } = await bootCanvas({ state: stateOf(null) });
    assert.equal(evaluate(`esc('<a href="x">\\'&')`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
    assert.equal(evaluate("duration('2025-01-01T10:00:00Z', '2025-01-01T10:00:20Z')"), "<1m");
    assert.equal(evaluate("duration('2025-01-01T10:00:00Z', '2025-01-01T11:05:00Z')"), "1h 5m");
    assert.equal(evaluate("duration('2025-01-01T10:00:00Z', '2025-01-03T11:00:00Z')"), "2d 1h");
    assert.equal(evaluate("timelineView([{ number: 1, title: 'x', status: 'pending' }], 'Nothing <yet>')"),
        '<p class="muted">Nothing &lt;yet&gt;</p>');
    const graph = evaluate(`configuredGraph([
        { id: 'build', title: 'Build', status: 'done', evidence: 'ok' },
        { id: 'test', title: 'Test', status: 'active', retryTargetId: 'build', lastFailure: { evidence: 'red' } },
    ], 'test', [{ fromStageId: 'test' }])`);
    assert.match(graph, /Failed 1 time; retry path active/);
    assert.match(graph, /On failure, <strong>Test<\/strong> returns to <strong>Build<\/strong> · 1 retry recorded/);
    assert.match(graph, /Last failure: red/);
    assert.equal(evaluate("configuredGraph([])"), '<p class="muted">Select stages to preview the flow.</p>');
});

test("configured graph fans out and joins only after each branch completes or skips", async () => {
    const { evaluate } = await bootCanvas();
    const stages = [
        { id: "a", title: "A", status: "skipped", skipReason: "not configured", parallelGroup: "checks" },
        { id: "b", title: "B", status: "active", childSessionId: "child-b", parallelGroup: "checks" },
        { id: "join", title: "Next stage" },
    ];
    const graph = () => evaluate(`configuredGraph(${JSON.stringify(stages)}, 'a')`);
    assert.match(graph(), /Fan out: checks.*wf-parallel.*Skipped: not configured.*data-open-session="child-b".*wf-join">Join: all branches complete.*Next stage/);
    stages[1].status = "done";
    assert.match(graph(), /wf-join done">Join: all branches complete/);
    const history = evaluate(`historyStage({ title: 'B', status: 'done', parallelGroup: 'checks', retries: 0, durationMs: 2000,
        attempts: [{ outcome: 'completed', parallelGroup: 'checks', attemptId: 'run:1', childSessionId: 'child-b', evidence: 'Tests passed' }] })`);
    assert.match(history, /2\.0s.*Parallel group: checks.*branch attempt run:1.*data-open-session="child-b".*Tests passed/);
});

test("verify results render escaped in the drawer and on stage nodes, with the approval button", async () => {
    let state = setPlan(null, { mission: "Ship", steps: [{ title: "Test", verify: "npm test", verifyTimeoutSeconds: 30 }] });
    state = updateStep(state, { step: 1, status: "done", evidence: "ok", verification: {
        command: "npm test", exitCode: 0, ok: true, timedOut: false, durationMs: 1500, output: "<all> passed", at: "2025-01-01T10:00:00Z",
    } });
    const page = await bootCanvas({ state: stateOf(state) });
    page.evaluate("openDrawer(null, 1)");
    const drawer = page.el("drawer-info").innerHTML;
    assert.match(drawer, /Verification<\/dt><dd><code>npm test<\/code> <span class="muted">timeout 30s/);
    assert.match(drawer, /class="verify ok">✓ passed · exit 0 · 1\.5s/);
    assert.match(drawer, /&lt;all&gt; passed/);
    const graph = page.evaluate(`configuredGraph(${JSON.stringify([
        { id: "lint", title: "Lint", status: "active", verify: "npm run lint", verifyTimeoutSeconds: 60,
            verification: { command: "npm run lint", exitCode: 2, ok: false, output: "<err>", durationMs: 10 },
            verifyApproval: "required", verifyApprovalCommand: "npm run lint", verifyApprovalSource: "/repo/.github/session-factory.json" },
        { id: "smoke", title: "Smoke", status: "skipped", skipReason: "no changes", verify: "npm run smoke" },
    ])}, 'lint')`);
    assert.match(graph, /Verify: <code>npm run lint<\/code> <span class="muted">timeout 60s<\/span> · <span class="verify fail">✗ failed · exit 2/);
    assert.match(graph, /<pre class="verify-out">&lt;err&gt;<\/pre>/);
    assert.match(graph, /data-verify-approve="lint">Approve verify command/);
    assert.match(graph, /Verify not run: stage skipped/);
    assert.doesNotMatch(graph, /npm run smoke/);
});
