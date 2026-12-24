// Canvas page. The server serves this shell plus JSON snapshots (./state,
// ./session-flow, ./dashboard); the page polls them and renders the flow as a
// list, a graph or a timeline. Clicking a step opens a details drawer with
// timing, prompt, reply, artifacts, Ask Copilot actions and edit controls.
// The drawer and dialogs live outside #root so polling never wipes forms.

import { DEFAULT_SETTINGS, MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS } from "./settings.mjs";

export function renderPage(token) {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Session Flow</title>
<style>
  :root { color-scheme: light dark; --muted: var(--text-color-muted, #8b949e); --ok: #2da44e; --active: #0969da; --blocked: #cf222e; --warn: #bf8700;
          --bg: var(--background-color-default, Canvas); --border: var(--border-color-default, rgba(127,127,127,.35));
          --surface: color-mix(in srgb, CanvasText 4%, transparent); --hover: color-mix(in srgb, var(--active) 8%, transparent); }
  body { font: 13px/1.5 var(--font-sans, system-ui, sans-serif); margin: 0; padding: 0 20px 24px; background: var(--bg); color: var(--text-color-default, CanvasText); }
  h1 { font-size: 18px; line-height: 1.3; margin: 0; }
  h2 { font-size: 14px; margin: 18px 0 6px; }
  h3 { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin: 18px 0 6px; }
  code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; padding: 0 4px; border-radius: 4px; background: var(--surface); }
  .page-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin: 6px 0 4px; }
  .page-head .title-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .page-head .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .sub { color: var(--muted); font-size: 12px; margin: 2px 0 12px; }
  .summary { border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; margin: 8px 0 12px; background: var(--surface); }
  .summary .mission { margin-bottom: 10px; }
  .progress-line { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
  .mission { font-size: 15px; font-weight: 500; margin: 0 0 12px; }
  .bar { height: 6px; border-radius: 3px; background: rgba(127,127,127,.22); overflow: hidden; margin: 6px 0 4px; }
  .bar > div { height: 100%; background: var(--ok); border-radius: 3px; transition: width .3s ease; }
  .muted { color: var(--muted); font-size: 12px; }
  .hint { color: var(--muted); font-size: 12px; margin: 10px 0 4px; }
  ol { padding-left: 0; list-style: none; margin: 8px 0 12px; }
  li { display: flex; gap: 10px; align-items: flex-start; padding: 8px 10px; border-radius: 8px; border: 1px solid transparent; }
  li > .muted:first-child { min-width: 18px; text-align: right; padding-top: 1px; }
  li.active { border-color: var(--active); background: color-mix(in srgb, var(--active) 7%, transparent); }
  li.done .title, li.skipped .title { color: var(--muted); }
  li.blocked { border-color: var(--blocked); background: color-mix(in srgb, var(--blocked) 7%, transparent); }
  .clickable { cursor: pointer; }
  .clickable:hover { background: var(--hover); }
  .clickable:focus-visible { outline: 2px solid var(--color-focus-outline, var(--active)); }
  .badge { font-size: 11px; line-height: 16px; padding: 0 7px; border-radius: 10px; border: 1px solid currentColor; white-space: nowrap; height: fit-content; }
  .badge.active { color: var(--active); } .badge.done { color: var(--ok); } .badge.blocked { color: var(--blocked); }
  .badge.pending, .badge.draft, .badge.skipped { color: var(--muted); } .badge.stalled { color: var(--warn); }
  .badge.paused, .badge.awaiting_approval { color: var(--warn); } .badge.running { color: var(--active); }
  .badge.completed { color: var(--ok); } .badge.stopped { color: var(--muted); }
  .detail { font-size: 12px; color: var(--muted); }
  .meta { font-size: 11px; color: var(--muted); display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 2px; }
  .blocker, .notice, .stalled, .approval-box { border-radius: 8px; padding: 8px 12px; margin: 8px 0; border: 1px solid; }
  .blocker { border-color: color-mix(in srgb, var(--blocked) 45%, transparent); background: color-mix(in srgb, var(--blocked) 8%, transparent); }
  .notice { border-color: color-mix(in srgb, var(--active) 40%, transparent); background: color-mix(in srgb, var(--active) 7%, transparent); }
  .notice.link { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .stalled { border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 8%, transparent); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .activity { font-size: 12px; margin: 0; padding-left: 0; list-style: none; }
  .activity li { padding: 3px 0; display: block; border: 0; }
  .kind { display: inline-block; min-width: 44px; margin: 0 6px; padding: 0 6px; border-radius: 8px; font-size: 11px; text-align: center; color: var(--muted); background: var(--surface); }
  .auto-tag { font-size: 11px; color: var(--muted); border: 1px solid var(--border); border-radius: 10px; padding: 0 7px; font-weight: 400; }
  button.btn, .icon { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 28px; box-sizing: border-box; border: 1px solid var(--border); background: var(--bg); color: inherit;
                      border-radius: 6px; padding: 0 10px; font: inherit; font-size: 12px; line-height: 1; cursor: pointer; white-space: nowrap; }
  button.btn:hover, .icon:hover { border-color: var(--active); background: var(--hover); }
  button.btn.primary { background: var(--active); border-color: var(--active); color: var(--color-white, #fff); }
  button.btn.primary:hover { filter: brightness(1.1); }
  button.btn.danger { color: var(--blocked); }
  button.btn.danger:hover { border-color: var(--blocked); background: color-mix(in srgb, var(--blocked) 8%, transparent); }
  button.btn:disabled { opacity: .5; cursor: default; }
  input.txt, select.txt, textarea.txt { box-sizing: border-box; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: inherit; font: inherit; font-size: 12px; }
  input.txt:focus, textarea.txt:focus, select:focus { outline: 2px solid color-mix(in srgb, var(--active) 50%, transparent); outline-offset: 0; border-color: var(--active); }

  /* Toolbar */
  .toolbar { position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 10px 0; margin-bottom: 6px; background: var(--bg); border-bottom: 1px solid var(--border); }
  .tb-actions { display: flex; gap: 6px; margin-left: auto; }
  .seg { display: inline-flex; height: 28px; box-sizing: border-box; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  .seg[hidden] { display: none; }
  .seg button { border: 0; background: transparent; color: inherit; padding: 0 10px; font: inherit; font-size: 12px; cursor: pointer; }
  .seg button + button { border-left: 1px solid var(--border); }
  .seg button:hover { background: var(--hover); }
  .seg button[aria-pressed="true"] { background: var(--active); color: var(--color-white, #fff); }
  .toolbar > button.btn[aria-pressed="true"] { background: var(--active); border-color: var(--active); color: var(--color-white, #fff); }
  .icon { min-width: 30px; }
  .icon.gear { font-size: 15px; padding: 0 8px; }
  .icon[aria-expanded="true"] { border-color: var(--active); }
  .seg button:focus-visible, .icon:focus-visible, button.btn:focus-visible { outline: 2px solid var(--color-focus-outline, var(--active)); outline-offset: 1px; }
  .panel { position: absolute; top: 100%; right: 0; width: 260px; max-width: 100%; box-sizing: border-box; padding: 12px; border: 1px solid var(--border); border-radius: 8px;
           background: var(--bg); box-shadow: 0 6px 20px rgba(0,0,0,.2); }
  .panel[hidden] { display: none; }
  .panel h2 { font-size: 13px; margin: 0 0 8px; }
  .row { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; }
  .row input { margin-top: 3px; }
  .setting { display: grid; gap: 4px; margin-top: 12px; font-size: 12px; }
  .setting select, .setting input { width: 100%; padding: 5px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: inherit; font: inherit; }
  fieldset.setting { border: 0; padding: 0; min-width: 0; }
  fieldset.setting legend { padding: 0; margin-bottom: 4px; }
  fieldset.setting .catalog-picker { max-height: 22vh; }
  .tpl > .tag { display: inline-block; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: var(--warn); }

  /* Graph */
  .flow { display: flex; flex-direction: column; align-items: center; margin: 14px 0 18px; }
  .node { width: min(100%, 360px); box-sizing: border-box; border: 2px solid var(--border); border-radius: 10px; padding: 8px 12px; background: var(--bg); }
  .node .nhead { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 2px; }
  .node .num { font-size: 11px; color: var(--muted); font-weight: 600; letter-spacing: .02em; }
  .node .ntitle { font-weight: 600; }
  .node.done { border-color: var(--ok); }
  .node.done .ntitle, .node.skipped .ntitle { color: var(--muted); }
  .node.skipped { border-style: dashed; }
  .node.active { border-color: var(--active); box-shadow: 0 0 0 4px color-mix(in srgb, var(--active) 22%, transparent); }
  .node.blocked { border-color: var(--blocked); box-shadow: 0 0 0 4px color-mix(in srgb, var(--blocked) 18%, transparent); }
  .node.terminal { width: auto; min-width: 140px; border-radius: 999px; text-align: center; padding: 6px 16px; font-size: 12px; font-weight: 600; }
  .node.terminal.done { color: var(--ok); }
  .edge { position: relative; width: 2px; height: 28px; background: var(--border); }
  .edge::after { content: ""; position: absolute; bottom: -1px; left: 50%; transform: translateX(-50%);
                 border-left: 6px solid transparent; border-right: 6px solid transparent; border-top: 7px solid var(--border); }
  .edge.done { background: var(--ok); } .edge.done::after { border-top-color: var(--ok); }
  .edge.todo { background: repeating-linear-gradient(to bottom, var(--border) 0 4px, transparent 4px 8px); }
  .catalog-picker { display: grid; gap: 6px; max-height: 40vh; overflow: auto; margin: 8px 0; padding-right: 2px; }
  .catalog-option { display: flex; gap: 10px; align-items: flex-start; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; cursor: pointer; }
  .catalog-option:hover { background: var(--hover); }
  .catalog-option:has(input:checked) { border-color: var(--active); background: color-mix(in srgb, var(--active) 8%, transparent); }
  .catalog-option input { margin-top: 3px; }
  .catalog-option span { display: grid; gap: 2px; }
  .catalog-option small { color: var(--muted); font-size: 11px; }
  .catalog-option .tag { justify-self: start; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: var(--warn); }
  .picker-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 14px; }
  .picker-head .line { display: flex; gap: 6px; }
  .configured-flow { display: flex; flex-direction: column; align-items: center; margin: 10px 0; }
  .wf-node { width: min(100%, 440px); box-sizing: border-box; border: 1.5px solid var(--border); border-radius: 10px; padding: 8px 12px; background: var(--bg); }
  .wf-node.active { border-color: var(--active); box-shadow: 0 0 0 3px color-mix(in srgb, var(--active) 18%, transparent); }
  .wf-node.done { border-color: var(--ok); }
  .wf-node.blocked { border-color: var(--blocked); box-shadow: 0 0 0 3px color-mix(in srgb, var(--blocked) 15%, transparent); }
  .wf-node.awaiting { border-color: var(--warn); box-shadow: 0 0 0 3px color-mix(in srgb, var(--warn) 15%, transparent); }
  .wf-node .evidence { margin-top: 4px; font-size: 12px; overflow-wrap: anywhere; }
  .wf-node .evidence.fail { color: var(--blocked); }
  .wf-node .evidence.ok { color: var(--muted); }
  .wf-edge { height: 20px; border-left: 2px solid var(--border); position: relative; }
  .wf-edge::after { content: ""; position: absolute; bottom: -1px; left: -5px; border-left: 4px solid transparent; border-right: 4px solid transparent; border-top: 6px solid var(--border); }
  .wf-edge.done { border-left-color: var(--ok); } .wf-edge.done::after { border-top-color: var(--ok); }
  .wf-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .retry-paths { width: min(100%, 440px); box-sizing: border-box; margin-top: 12px; border: 1px dashed color-mix(in srgb, var(--warn) 60%, transparent); border-radius: 8px; padding: 8px 12px; }
  .retry-path { display: flex; align-items: flex-start; gap: 6px; padding: 3px 0; font-size: 12px; }
  .retry-arrow { color: var(--warn); font-size: 15px; line-height: 1.2; }
  .retry-path.failed { font-weight: 600; }
  @media (prefers-reduced-motion: no-preference) {
    .node.active { animation: pulse 2s ease-in-out infinite; }
    @keyframes pulse { 50% { box-shadow: 0 0 0 7px color-mix(in srgb, var(--active) 10%, transparent); } }
  }

  /* Timeline */
  .tl { margin: 14px 0; display: grid; gap: 6px; }
  .tl-row { display: grid; grid-template-columns: minmax(120px, 34%) 1fr; gap: 10px; align-items: center; padding: 4px 6px; border-radius: 6px; }
  .tl-label { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tl-track { position: relative; height: 14px; background: rgba(127,127,127,.12); border-radius: 7px; }
  .tl-bar { position: absolute; top: 0; height: 100%; border-radius: 7px; min-width: 4px; background: var(--muted); }
  .tl-bar.done { background: var(--ok); } .tl-bar.active { background: var(--active); } .tl-bar.blocked { background: var(--blocked); } .tl-bar.skipped { background: transparent; border: 1px dashed var(--muted); box-sizing: border-box; }
  .tl-axis { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-left: calc(34% + 10px); }

  /* Dashboard */
  .cards { display: grid; gap: 10px; margin: 12px 0; }
  .card { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
  .card.current { border-color: var(--active); }
  .card .chead { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
  .card .cname { font-weight: 600; }
  .card { user-select: text; }
  .open-btn { margin-left: 6px; }
  .nest { margin: 8px 0 0 14px; padding-left: 10px; border-left: 2px dashed var(--border); display: grid; gap: 8px; }

  /* Nested sessions */
  .badge.running { color: var(--active); } .badge.idle, .badge.unavailable { color: var(--muted); } .badge.waiting { color: var(--warn); }
  .child { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; margin-top: 4px; padding: 2px 0 2px 8px; border-left: 2px dashed var(--border); }
  .child .cname { font-weight: 600; }
  .child .open-btn { margin-left: 0; padding: 1px 8px; font-size: 11px; }
  .strip { margin: 6px 0 10px; }
  .kid { border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; margin: 6px 0; }
  .kid ol { margin: 6px 0 0; }
  .kid li { padding: 2px 4px; font-size: 12px; }
  .tl-row.tl-child .tl-label { padding-left: 14px; color: var(--muted); overflow: visible; }
  .tl-row.tl-child .open-btn { margin-left: 4px; padding: 0 6px; font-size: 11px; }

  /* Drawer and dialogs */
  .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(420px, 92vw); z-index: 5; background: var(--bg); border-left: 1px solid var(--border);
            box-shadow: -8px 0 24px rgba(0,0,0,.2); overflow-y: auto; padding: 12px 16px 20px; box-sizing: border-box; }
  .drawer[hidden], .modal[hidden], .scrim[hidden] { display: none; }
  .scrim { position: fixed; inset: 0; z-index: 4; background: rgba(0,0,0,.25); }
  .dhead { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .kv { display: grid; grid-template-columns: 80px 1fr; gap: 2px 8px; font-size: 12px; margin: 8px 0; }
  .kv dt { color: var(--muted); } .kv dd { margin: 0; overflow-wrap: anywhere; }
  .chips { list-style: none; padding: 0; margin: 4px 0; font-size: 12px; }
  .chips li { display: block; padding: 2px 0; overflow-wrap: anywhere; }
  .chips code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; }
  .controls { display: grid; gap: 8px; margin-top: 8px; }
  .controls .line { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .controls .line .txt { flex: 1; min-width: 120px; }
  .approval-box { border-color: color-mix(in srgb, var(--warn) 50%, transparent); background: color-mix(in srgb, var(--warn) 8%, transparent); }
  .msg { font-size: 12px; min-height: 16px; }
  .msg.err { color: var(--blocked); } .msg.ok { color: var(--ok); }
  .modal { position: fixed; z-index: 6; left: 50%; top: 32px; transform: translateX(-50%); width: min(640px, 94vw); max-height: calc(100vh - 64px); overflow-y: auto;
           background: var(--bg); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 12px 36px rgba(0,0,0,.35); padding: 0 18px 18px; box-sizing: border-box; }
  .modal > .dhead { position: sticky; top: 0; z-index: 1; background: var(--bg); padding: 14px 0 10px; margin-bottom: 4px; border-bottom: 1px solid var(--border); }
  .modal textarea.txt { width: 100%; min-height: 72px; resize: vertical; line-height: 1.45; }
  .modal textarea.json, .modal #ex-text { min-height: 220px; font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; }
  .modal .setting input.txt, .modal .setting select { width: 100%; }
  .tpl { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; margin: 8px 0; }
  .tpl.is-default { border-color: color-mix(in srgb, var(--active) 55%, transparent); }
  .tpl .thead { display: flex; justify-content: space-between; gap: 8px; align-items: center; flex-wrap: wrap; }
  .tpl .thead > span:last-child { display: flex; gap: 6px; flex-wrap: wrap; }
  .tpl details { margin-top: 4px; }
  .stage-chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0 2px; padding: 0; list-style: none; }
  .stage-chips li { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 11px; background: var(--surface); border: 1px solid var(--border); }
  .stage-chips li.custom { border-color: color-mix(in srgb, var(--warn) 60%, transparent); }
  .form-card { border: 1px solid var(--border); border-radius: 10px; padding: 4px 14px 14px; margin-top: 12px; background: var(--surface); }
  .empty { text-align: center; border: 1px dashed var(--border); border-radius: 10px; padding: 18px 16px; margin: 12px 0; }
  .empty p { margin: 0 0 10px; }
  .run-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
  .run-head h2 { margin: 0; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .run-controls { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 4px; }
  .decision-timeouts { padding: 8px 12px; border-bottom: 1px solid var(--border); color: var(--warn); }
</style>
</head>
<body>
<div class="toolbar">
  <button class="btn" type="button" data-scope="factory" aria-pressed="false" title="Session Factory: configured stages from planning to production">Session Factory</button>
  <div class="seg" role="group" aria-label="Flow scope">
    <button type="button" data-scope="mission" aria-pressed="true">Current Mission</button>
    <button type="button" data-scope="session" aria-pressed="false">Full Session</button>
  </div>
  <div class="seg" role="group" aria-label="Session Flow view" id="view-seg">
    <button type="button" id="view-list" data-view="list" aria-pressed="true">List</button>
    <button type="button" id="view-graph" data-view="graph" aria-pressed="false">Graph</button>
    <button type="button" id="view-timeline" data-view="timeline" aria-pressed="false">Timeline</button>
  </div>
  <button class="btn" type="button" data-scope="dashboard" aria-pressed="false">All Sessions</button>
  <div class="tb-actions">
  <button class="icon" id="templates-btn" title="Mission templates" aria-label="Mission templates">Templates</button>
  <button class="icon" id="configurations-btn" title="Session configurations" aria-label="Session configurations">Configurations</button>
  <button class="icon" id="export-btn" title="Export the flow" aria-label="Export the flow">Export</button>
  <button class="icon gear" id="gear" title="Session Factory settings" aria-label="Session Factory settings" aria-haspopup="true" aria-expanded="false" aria-controls="panel">⚙</button>
  </div>
  <div class="panel" id="panel" hidden role="dialog" aria-label="Session Factory settings">
    <h2>Session Factory settings</h2>
    <label class="row">
      <input type="checkbox" id="auto" />
      <span>Automatic mission flow
        <div class="muted">Open this canvas in every session, draft the mission from the chat, and have Copilot keep the plan updated on every prompt and answer.</div>
      </span>
    </label>
    <label class="row">
      <input type="checkbox" id="auto-answer" />
      <span>Auto-answer recommended choices
        <div class="muted">For agent-initiated forms only. Every field must have an explicit, valid recommended choice.</div>
      </span>
    </label>
    <label class="setting" for="decision-timeout">Decision timeout (seconds)
      <input type="number" id="decision-timeout" min="1" max="86400" step="1" />
    </label>
    <label class="setting" for="recommended-timeout">Recommended option timeout (seconds)
      <input type="number" id="recommended-timeout" min="0" max="${MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS}" step="1" required disabled aria-describedby="recommended-timeout-help" />
      <span class="muted" id="recommended-timeout-help">Applies to new Copilot plan approvals. Set to 0 to turn it off.</span>
    </label>
    <label class="setting" for="supervisor-mode">Session Supervisor (this session)
      <select id="supervisor-mode" disabled>
        <option value="off">Off</option>
        <option value="suggest" selected>Suggest in Session Flow</option>
        <option value="guide">Guide in chat</option>
      </select>
    </label>
    <div class="muted">Guide can ask the agent for a read-only progress check after an interactive turn. It does not approve requests or advance a configured run.</div>
    <label class="setting" for="default-view">Default view
      <select id="default-view">
        <option value="list">List</option>
        <option value="graph">Graph</option>
        <option value="timeline">Timeline</option>
      </select>
    </label>
    <label class="setting" for="default-scope">Default flow
      <select id="default-scope">
        <option value="mission">Current Mission</option>
        <option value="session">Full Session</option>
        <option value="factory">Session Factory</option>
        <option value="dashboard">All Sessions</option>
      </select>
    </label>
    <div class="muted" id="settings-status" aria-live="polite"></div>
  </div>
</div>
<div class="decision-timeouts" id="decision-timeouts" role="status" aria-live="polite" hidden></div>
<div id="root"><p class="muted">Loading session flow…</p></div>
<div class="scrim" id="scrim" hidden></div>
<aside class="drawer" id="drawer" hidden role="dialog" aria-label="Step details">
  <div class="dhead"><h1 id="drawer-title">Step</h1><button class="btn" id="drawer-close" aria-label="Close step details">Close</button></div>
  <div id="drawer-info"></div>
  <div id="drawer-controls"></div>
</aside>
<div class="modal" id="modal" hidden role="dialog" aria-modal="true" aria-labelledby="modal-title">
  <div class="dhead"><h1 id="modal-title"></h1><button class="btn" id="modal-close" aria-label="Close dialog">Close</button></div>
  <div id="modal-body"></div>
</div>
<script>
const TOKEN = ${JSON.stringify(token ?? "")};
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const time = (iso) => { try { return new Date(iso).toLocaleTimeString(); } catch { return ""; } };
const stamp = (iso) => { try { return iso ? new Date(iso).toLocaleString() : ""; } catch { return ""; } };
function duration(from, to) {
  if (!from) return '';
  const ms = Math.max(0, (to ? new Date(to) : new Date()) - new Date(from));
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  return h < 24 ? h + 'h ' + (m % 60) + 'm' : Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
}
const api = async (path, opts = {}) => {
  const res = await fetch(path, { cache: 'no-store', ...opts, headers: { 'Content-Type': 'application/json', 'X-Session-Factory-Token': TOKEN, ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
  return body;
};
let view = 'list';

function activityList(s) {
  const items = (s.activity || []).slice(-12).reverse().map((a) =>
    '<li><span class="muted">' + esc(time(a.at)) + '</span><span class="kind">' + esc(a.kind) + '</span>' + esc(a.text) + '</li>').join('');
  return '<h2>Activity</h2><ul class="activity">' + (items || '<li class="muted">No activity yet.</li>') + '</ul>';
}
function pageHead(title, extras = '', actions = '') {
  return '<div class="page-head"><div class="title-line"><h1>' + title + '</h1>' + extras + '</div>' +
    (actions ? '<div class="actions">' + actions + '</div>' : '') + '</div>';
}
function stepMeta(st) {
  const bits = [];
  if (st.startedAt) bits.push('⏱ ' + duration(st.startedAt, st.finishedAt) + (st.finishedAt ? '' : ' so far'));
  const a = st.artifacts || {};
  if (a.files?.length) bits.push(a.files.length + ' file' + (a.files.length === 1 ? '' : 's'));
  if (a.commits?.length) bits.push(a.commits.length + ' commit' + (a.commits.length === 1 ? '' : 's'));
  if (a.links?.length) bits.push(a.links.length + ' link' + (a.links.length === 1 ? '' : 's'));
  if (st.children?.length) bits.push(st.children.length + ' nested session' + (st.children.length === 1 ? '' : 's'));
  if (waitingOnChild(st)) bits.push('<span class="badge waiting">waiting on child</span>');
  if ((st.idleTurns || 0) >= 3 && st.status === 'active') bits.push('<span class="badge stalled">stalled</span>');
  return bits.length ? '<div class="meta">' + bits.join('<span>·</span>') + '</div>' : '';
}
function stepDetail(st) {
  return (st.evidence ? '<div class="detail">Evidence: ' + esc(st.evidence) + '</div>' : '') +
    (st.note ? '<div class="detail">Note: ' + esc(st.note) + '</div>' : '') + stepMeta(st) +
    (st.children || []).map(childLine).join('');
}

// ---- Nested sessions ----
// Recorded links (name, createdAt, lastReportAt) merged with the live summary
// the server reads from the child's own session folder.
function childInfo(c) {
  const live = (lastState?.nested || {})[c.id];
  return { ...c, ...(live || {}), name: live?.name || c.name || 'Nested session', status: live ? live.status : 'unavailable' };
}
function childBadge(status) {
  return '<span class="badge ' + esc(status) + '">' + (status === 'unavailable' ? 'no flow here' : esc(status)) + '</span>';
}
function childLine(c) {
  const x = childInfo(c);
  return '<div class="child" title="' + esc(x.id) + '"><span class="cname">↳ ' + esc(x.name) + '</span>' +
    (x.progress ? '<span>' + x.progress.done + '/' + x.progress.total + '</span>' : '') + childBadge(x.status) +
    (x.lastReportAt ? '<span class="muted">reported ' + esc(time(x.lastReportAt)) + '</span>' : '') +
    '<button type="button" class="btn open-btn" data-open-session="' + esc(x.id) + '" aria-label="Open nested session ' + esc(x.name) + '">Open ↗</button></div>';
}
function waitingOnChild(st) {
  return !['done', 'skipped'].includes(st.status) && (st.children || []).some((c) => childInfo(c).status === 'running');
}
function childRow(c) {
  const x = childInfo(c);
  const status = { running: 'active', done: 'done', blocked: 'blocked' }[x.status] || 'pending';
  return { id: c.id, number: '', title: '↳ ' + x.name, status, clickable: false, child: true,
    start: c.createdAt, end: x.status === 'running' ? null : (x.updatedAt || c.lastReportAt || c.createdAt) };
}
function nestedStrip(s) {
  const unattached = s.children || [];
  const unlinked = (s.unlinkedChildren || []).map((id) => ({ id }));
  const parent = s.parent?.sessionId
    ? '<div class="muted">Nested session of <button type="button" class="btn open-btn" data-open-session="' + esc(s.parent.sessionId) + '" aria-label="Open parent session">parent session ↗</button></div>'
    : '';
  if (!unattached.length && !unlinked.length) return parent;
  return parent + '<h2>Nested sessions</h2><div class="strip">' + unattached.map(childLine).join('') +
    (unlinked.length ? unlinked.map(childLine).join('') + '<div class="muted">Linked by the child session only.</div>' : '') + '</div>';
}
function clickAttrs(st, mission) {
  if (st.clickable === false) return '';
  return ' class="clickable" tabindex="0" role="button" data-step="' + st.number + '"' + (mission !== undefined ? ' data-mission="' + mission + '"' : '') +
    ' aria-label="Open details for step ' + st.number + ': ' + esc(st.title) + '"';
}
function listView(s, detail = stepDetail, mission) {
  return '<ol>' + s.steps.map((st) => {
    const attrs = clickAttrs(st, mission);
    return '<li' + (attrs ? attrs.replace('class="clickable"', 'class="clickable ' + esc(st.status) + '"') : ' class="' + esc(st.status) + '"') + '><span class="muted">' + st.number + '.</span>' +
      '<div style="flex:1"><div class="title">' + esc(st.title) + '</div>' + detail(st) +
      '</div><span class="badge ' + esc(st.status) + '">' + esc(st.status) + '</span></li>';
  }).join('') + '</ol>';
}
function graphView(s, detail = stepDetail, endLabel = 'Mission complete', mission) {
  const allDone = s.progress.total > 0 && s.progress.done === s.progress.total;
  const parts = ['<div class="node terminal done" aria-label="Start">Start</div>'];
  s.steps.forEach((st, i) => {
    const reached = i === 0 || ['done', 'skipped'].includes(s.steps[i - 1].status);
    const attrs = clickAttrs(st, mission);
    parts.push('<div class="edge ' + (reached ? 'done' : 'todo') + '" aria-hidden="true"></div>');
    parts.push('<div' + (attrs ? attrs.replace('class="clickable"', 'class="clickable node ' + esc(st.status) + '"') : ' class="node ' + esc(st.status) + '"') + '>' +
      '<div class="nhead"><span class="num">STEP ' + st.number + '</span><span class="badge ' + esc(st.status) + '">' + esc(st.status) + '</span></div>' +
      '<div class="ntitle">' + esc(st.title) + '</div>' + detail(st) + '</div>');
  });
  parts.push('<div class="edge ' + (allDone ? 'done' : 'todo') + '" aria-hidden="true"></div>');
  parts.push('<div class="node terminal' + (allDone ? ' done' : '') + '">' + endLabel + (allDone ? ' ✓' : '') + '</div>');
  return '<div class="flow" aria-label="Session Flow graph">' + parts.join('') + '</div>';
}
function configuredGraph(stages, currentStageId = null, retryHistory = []) {
  if (!stages?.length) return '<p class="muted">Select stages to preview the flow.</p>';
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const parts = ['<div class="node terminal done">Start</div>'];
  stages.forEach((stage, index) => {
    const status = stage.manualApproval && stage.dispatchState === 'approval' ? 'awaiting' : (stage.status || 'pending');
    const edgeDone = index === 0 || stages[index - 1].status === 'done';
    const failures = (retryHistory || []).filter((entry) => entry.fromStageId === stage.id).length;
    parts.push('<div class="wf-edge' + (edgeDone ? ' done' : '') + '" aria-hidden="true"></div>');
    parts.push('<div class="wf-node ' + esc(status) + '">' +
      '<div class="wf-head"><strong>' + esc(stage.title) + '</strong><span class="badge ' + esc(status === 'awaiting' ? 'pending' : status) + '">' +
      esc(status === 'awaiting' ? 'awaiting approval' : status) + '</span></div>' +
      (stage.summary ? '<div class="detail">' + esc(stage.summary) + '</div>' : '') +
      (stage.id === currentStageId ? '<div class="detail">Current attempt ' + Number(stage.attempt || 0) +
        (stage.dispatchRevision ? ' · flow revision ' + stage.dispatchRevision : '') + '</div>' : '') +
      (failures ? '<div class="detail">Failed ' + failures + ' time' + (failures === 1 ? '' : 's') + '; retry path active.</div>' : '') +
      (stage.status === 'done' && stage.evidence ? '<div class="evidence ok">✓ ' + esc(stage.evidence) + '</div>' : '') +
      (stage.status !== 'done' && stage.lastFailure ? '<div class="evidence fail">Last failure: ' + esc(stage.lastFailure.evidence) + '</div>' : '') +
      '</div>');
  });
  parts.push('<div class="wf-edge" aria-hidden="true"></div><div class="node terminal">End</div>');
  const routes = stages.filter((stage) => stage.retryTargetId && byId.has(stage.retryTargetId)).map((stage) => {
    const target = byId.get(stage.retryTargetId);
    const failures = (retryHistory || []).filter((entry) => entry.fromStageId === stage.id);
    return '<div class="retry-path' + (failures.length ? ' failed' : '') + '"><span class="retry-arrow" aria-hidden="true">↶</span>' +
      '<span>On failure, <strong>' + esc(stage.title) + '</strong> returns to <strong>' + esc(target.title) + '</strong>' +
      (target.manualApproval ? ' after user approval' : '') + (failures.length ? ' · ' + failures.length + ' retry' + (failures.length === 1 ? '' : 'ies') + ' recorded' : '') +
      '</span></div>';
  }).join('');
  return '<div class="configured-flow" aria-label="Configured session flow graph">' + parts.join('') +
    (routes ? '<div class="retry-paths"><h3 style="margin:0 0 4px">Failure and retry routes</h3>' + routes + '</div>' : '') + '</div>';
}
// rows: [{ number, title, status, start, end, mission? }]
function timelineView(rows, emptyText) {
  const started = rows.filter((r) => r.start);
  if (!started.length) return '<p class="muted">' + esc(emptyText) + '</p>';
  const now = Date.now();
  const t0 = Math.min(...started.map((r) => +new Date(r.start)));
  const t1 = Math.max(now, ...started.map((r) => +new Date(r.end || now)));
  const span = Math.max(1, t1 - t0);
  const body = rows.map((r) => {
    let bar = '<span class="muted" style="font-size:11px">' + (['done', 'skipped'].includes(r.status) ? 'no timing recorded' : 'not started') + '</span>';
    if (r.start) {
      const left = ((+new Date(r.start) - t0) / span) * 100;
      const width = ((+new Date(r.end || now) - +new Date(r.start)) / span) * 100;
      bar = '<div class="tl-track"><div class="tl-bar ' + esc(r.status) + '" style="left:' + left.toFixed(2) + '%;width:' + Math.max(0.8, width).toFixed(2) +
        '%" title="' + esc(stamp(r.start)) + ' → ' + esc(r.end ? stamp(r.end) : 'now') + ' (' + esc(duration(r.start, r.end)) + ')"></div></div>';
    }
    const attrs = r.clickable === false ? ' class="tl-row' + (r.child ? ' tl-child' : '') + '"' : clickAttrs(r, r.mission).replace('class="clickable"', 'class="clickable tl-row"');
    return '<div' + attrs + '><div class="tl-label">' + (r.child ? '' : '<span class="muted">' + r.number + '.</span> ') + esc(r.title) +
      (r.child && r.id ? ' <button type="button" class="btn open-btn" data-open-session="' + esc(r.id) + '" aria-label="Open nested session ' + esc(r.title.replace(/^↳ /, '')) + '">Open ↗</button>' : '') +
      (r.start ? ' <span class="muted">' + esc(duration(r.start, r.end)) + '</span>' : '') + '</div>' + bar + '</div>';
  }).join('');
  return '<div class="tl" aria-label="Timeline">' + body + '</div><div class="tl-axis"><span>' + esc(stamp(new Date(t0).toISOString())) + '</span><span>now</span></div>';
}
function automaticTag(auto) {
  return '<span class="auto-tag" title="Automatic mission flow is ' + (auto ? 'on' : 'off') + ' (change it in ⚙ settings)">automatic ' + (auto ? 'on' : 'off') + '</span>';
}
function progressSummary({ progress, activeStep, turn }, unit = 'steps') {
  const { done, total } = progress;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const active = activeStep ? 'Step ' + activeStep.number + ': ' + esc(activeStep.title) : 'none';
  return '<div class="progress-line"><span><strong>' + done + '</strong> of ' + total + ' ' + unit + ' done</span><span class="muted">' + pct + '%</span></div>' +
    '<div class="bar"><div style="width:' + pct + '%"></div></div>' +
    (activeStep !== undefined ? '<div class="muted">Active: ' + active + (turn?.state === 'running' ? ' · turn in progress' : '') + '</div>' : '');
}
function stalledBanner(st) {
  if (!st) return '';
  return '<div class="stalled" role="status"><span><strong>Stalled:</strong> step ' + st.number + ' has been active for ' + st.idleTurns +
    ' turns without a plan update.</span><button class="btn" data-ask="continue" data-ask-step="' + st.number + '">Ask Copilot to continue</button>' +
    '<button class="btn" data-ask="verify" data-ask-step="' + st.number + '">Verify step</button></div>';
}
function runRevisionHistory(run) {
  if (!run.history?.length) return '';
  const history = run.history.map((entry, index) => {
    const next = run.history[index + 1] ?? { stages: run.stages };
    const before = new Map(entry.stages.map((stage) => [stage.id, stage]));
    const after = new Map(next.stages.map((stage) => [stage.id, stage]));
    const changes = [];
    for (const stage of entry.stages) {
      const current = after.get(stage.id);
      if (!current) changes.push('Removed ' + stage.title);
      else if (stage.title !== current.title || stage.instructions !== current.instructions ||
          stage.completionCriterion !== current.completionCriterion) changes.push('Updated ' + current.title);
    }
    for (const stage of next.stages) if (!before.has(stage.id)) changes.push('Added ' + stage.title);
    if (entry.stages.map((stage) => stage.id).join('|') !== next.stages.map((stage) => stage.id).join('|') &&
        !changes.some((change) => change.startsWith('Added ') || change.startsWith('Removed '))) changes.push('Reordered stages');
    return '<li><strong>Revision ' + entry.revision + '</strong> · ' + esc(entry.source || 'user') + ' · ' +
      esc(stamp(entry.changedAt)) + '<div class="detail">' + esc(changes.join('; ') || 'No stage content change') + '</div></li>';
  }).join('');
  return '<details><summary class="detail">Flow revision history</summary><ol>' + history + '</ol></details>';
}
function runPanel(run) {
  if (!run) return '';
  const active = run.stages.find((stage) => stage.id === run.currentStageId);
  const retryApproval = run.status === 'awaiting_approval' && run.pendingApproval?.kind === 'production-retry';
  const productionGate = (active?.catalogId || active?.id) === 'production-approval';
  const canRecordRollback = retryApproval || (['running', 'paused'].includes(run.status) && run.productionRetry);
  const rollbackControl = canRecordRollback ? '<button class="btn" data-run-action="rollback">Record rollback</button>' : '';
  const controls = run.status === 'running'
    ? '<button class="btn" data-run-edit>Edit flow</button>' +
      (active?.dispatchState === 'sent'
        ? (run.restartRequested ? '<button class="btn" disabled>Restart queued</button>' : '<button class="btn" data-run-action="restart">Restart stage</button>')
        : '') +
      '<button class="btn" data-run-action="pause">' + (run.pauseRequested ? 'Pausing…' : 'Pause after stage') + '</button>' +
      '<button class="btn danger" data-run-action="stop">Stop</button>'
    : run.status === 'paused'
      ? '<button class="btn primary" data-run-action="resume">Resume / retry current stage</button>' +
        '<button class="btn" data-run-edit>Edit flow</button>' +
        '<button class="btn danger" data-run-action="stop">Stop</button>'
      : run.status === 'awaiting_approval'
        ? '<button class="btn primary" data-run-action="approve">' +
          (retryApproval ? 'Approve production retry' : productionGate ? 'Approve production deployment'
            : run.pendingApproval?.kind === 'retry' ? 'Approve retry' : 'Approve and continue') + '</button>' +
          ' <button class="btn danger" data-run-action="stop">Stop</button>'
      : '';
  const suggestion = run.suggestion
    ? '<div class="notice"><strong>Suggested flow edit</strong><div class="detail">The agent proposed ' + run.suggestion.stages.length +
      ' stages. This does not affect the run until approved.</div><ol>' + run.suggestion.stages.map((stage) =>
        '<li><div><strong>' + esc(stage.title) + '</strong><div class="detail">' + esc(stage.instructions) +
        '</div><div class="detail">Done when: ' + esc(stage.completionCriterion) + '</div></div></li>').join('') +
      '</ol><button class="btn primary" data-run-action="accept-suggestion">Approve</button> ' +
      '<button class="btn" data-run-action="reject-suggestion">Reject</button></div>' : '';
  return '<section class="summary"><div class="run-head"><h2>' + esc(run.configurationName) +
    ' <span class="badge ' + esc(run.status) + '">' + esc(run.status.replace('_', ' ')) + '</span></h2>' +
    '<span class="muted">flow revision ' + run.revision + '</span></div>' +
    (run.pauseReason ? '<div class="blocker">' + esc(run.pauseReason) + '</div>' : '') +
    (run.status === 'awaiting_approval' ? '<div class="approval-box"><strong>' +
      (productionGate ? 'Production approval required.' : esc(active?.title || 'Approval') + ' needs your approval.') + '</strong> ' +
      (retryApproval
        ? 'A production stage failed. Approve a retry only after reviewing the failure, or record a completed rollback.'
        : productionGate ? 'The selected flow is waiting for explicit approval before deploying to production.'
          : 'The flow is waiting for your explicit approval before it continues.') + '</div>' : '') +
    (run.resolution?.outcome === 'rolled_back' ? '<div class="notice"><strong>Rollback recorded.</strong> ' + esc(run.resolution.evidence) + '</div>' : '') +
    (run.restartRequested ? '<div class="notice">Restart queued; the current attempt will be discarded when its turn ends.</div>' : '') +
    '<div class="run-controls">' + controls + rollbackControl +
    (['completed', 'stopped'].includes(run.status) ? '<button class="btn" data-run-save>Save as configuration</button>' : '') + '</div>' +
    (['running', 'paused'].includes(run.status) ? '<div class="muted">Stop prevents later stages from being dispatched; it does not cancel an agent turn already in progress.</div>' : '') +
    '</section>' + suggestion +
    '<h3>Flow</h3>' + configuredGraph(run.stages, run.currentStageId, run.retryHistory) +
    runRevisionHistory(run);
}
function factoryLink(run) {
  if (!run || !['running', 'paused', 'awaiting_approval'].includes(run.status)) return '';
  const stage = run.stages.find((item) => item.id === run.currentStageId);
  return '<div class="notice link"><span>Session Factory: <strong>' + esc(run.configurationName) + '</strong> · ' + esc(run.status.replace('_', ' ')) +
    (stage ? ' · stage: ' + esc(stage.title) : '') + '</span>' +
    '<button class="btn" data-goto-scope="factory">Open Session Factory</button></div>';
}
function renderFactory(s) {
  const run = s.run;
  const live = run && ['running', 'paused', 'awaiting_approval'].includes(run.status);
  const head = pageHead('Session Factory', '',
    (live ? '' : '<button class="btn primary" data-start-default>Start default configuration</button>') +
    '<button class="btn" data-open-configurations>Configurations</button>') +
    '<p class="sub">The full pipeline, from planning and implementation to deployment and validation. ' +
    'Session Factory runs one stage at a time; the agent tracks its own work for each stage in Current Mission.</p>';
  if (!run) {
    return head + '<div class="empty"><p><strong>No Session Factory run in this session yet.</strong></p>' +
      '<p class="muted">Start the default configuration, or open Configurations to choose, create or customize one for this repository.</p>' +
      '<button class="btn primary" data-start-default>Start default configuration</button> <button class="btn" data-open-configurations>Configurations</button></div>';
  }
  const done = run.stages.filter((stage) => stage.status === 'done').length;
  return head + (run.mission && run.mission !== run.configurationName ? '<p class="mission">' + esc(run.mission) + '</p>' : '') +
    progressSummary({ progress: { done, total: run.stages.length } }, 'stages') + supervisorPanel(s) + runPanel(run);
}
function supervisorPanel(s) {
  const recommendation = s.supervisor?.recommendation;
  if (!recommendation) return '';
  return '<div class="summary"><strong>Session Supervisor</strong>' +
    (recommendation.step ? '<p>Step ' + esc(recommendation.step) + ': ' + esc(recommendation.title) + '</p>' : '') +
    '<p>' + esc(recommendation.text) + '</p>' +
    (recommendation.detail ? '<div class="muted">' + esc(recommendation.detail) + '</div>' : '') + '</div>';
}
function render(s) {
  const auto = !!s.settings?.autoMissionFlow;
  const tag = automaticTag(auto);
  const factory = factoryLink(s.run);
  if (!s.exists) {
    return pageHead('Current Mission', tag) + factory + '<div class="empty"><p class="muted">' + (auto
      ? 'Waiting for the first prompt. Copilot will draft the mission from this chat and keep the plan updated automatically.'
      : 'No mission yet. Ask Copilot to plan the session\\'s mission, start from a template, or turn on automatic mission flow in settings (⚙).') +
      '</p><button class="btn" data-open-templates>Start from a template</button></div>';
  }
  if (s.draft || !s.steps.length) {
    return pageHead('Current Mission', '<span class="badge draft">draft</span>' + tag) + factory +
      '<div class="summary"><p class="mission">' + esc(s.mission) + '</p><div class="muted">' + (auto
        ? 'Drafted from this chat. Copilot will build the plan steps on its next turn.'
        : 'Drafted from this chat. Ask Copilot to plan the mission, or turn on automatic mission flow in settings (⚙).') +
      '</div><p style="margin:10px 0 0"><button class="btn" data-open-templates>Use a template</button></p></div>' +
      activityList(s);
  }
  const blocker = s.blocker
    ? '<div class="blocker"><strong>Blocked' + (s.blocker.step ? ' at step ' + s.blocker.step : '') + ':</strong> ' + esc(s.blocker.reason) + '</div>'
    : '';
  const turn = s.turn && s.turn.lastOutcome && s.turn.lastOutcome !== 'completed'
    ? '<div class="muted">Last turn: ' + esc(s.turn.lastOutcome) + '</div>' : '';
  const body = view === 'graph' ? graphView(s)
    : view === 'timeline' ? timelineView(s.steps.flatMap((st) => [{ ...st, start: st.startedAt, end: st.finishedAt }, ...(st.children || []).map(childRow)]), 'No step has started yet.')
    : listView(s);
  return pageHead('Current Mission', tag) + factory +
    '<div class="summary"><p class="mission">' + esc(s.mission) + '</p>' + progressSummary(s) + '</div>' +
    turn + blocker + supervisorPanel(s) + stalledBanner(s.stalledStep) + nestedStrip(s) +
    '<div class="hint">Click a step for details or to Ask Copilot.</div>' + body + activityList(s);
}
function sessionMissions(s) {
  return [...s.pastMissions, ...(s.currentMission ? [s.currentMission] : [])];
}
// Missions archived before timing existed: approximate from step update times.
function missionEdge(m, pick) {
  const times = (m.steps || []).map((st) => +new Date(st.startedAt || st.updatedAt)).filter((t) => !isNaN(t));
  return times.length ? new Date(pick(...times)).toISOString() : null;
}
function renderSession(s) {
  const missions = sessionMissions(s);
  const steps = missions.map((m, i) => {
    const current = m === s.currentMission;
    const complete = m.progress.total > 0 && m.progress.done === m.progress.total;
    return {
      number: i + 1,
      title: m.mission + (current ? ' (current)' : ''),
      status: m.blocker ? 'blocked' : complete ? 'done' : current ? 'active' : 'pending',
      mission: m, index: i, clickable: false,
      start: m.startedAt || missionEdge(m, Math.min), end: current && !complete ? null : (m.updatedAt || missionEdge(m, Math.max)),
    };
  });
  const missionChildren = (m) => [...(m.steps || []).flatMap((st) => st.children || []),
    ...(m === s.currentMission ? (lastState?.children || []) : [])];
  const detail = ({ mission: m, index }) => {
    const kids = missionChildren(m);
    const summary = (m.draft ? 'Draft' : m.progress.done + '/' + m.progress.total + ' steps done') +
      (kids.length ? ' · ' + kids.length + ' nested session' + (kids.length === 1 ? '' : 's') : '');
    const blocker = m.blocker ? '<div class="detail">Blocker: ' + esc(m.blocker.reason) + '</div>' : '';
    return blocker + (m.steps.length
      ? '<details><summary class="detail">' + summary + '</summary>' + listView(m, stepDetail, index) + '</details>'
      : '<div class="detail">' + summary + '</div>') + kids.map(childLine).join('');
  };
  const flow = { steps, progress: { done: steps.filter((st) => st.status === 'done').length, total: steps.length } };
  const history = s.requests.map((r) =>
    '<li><span class="muted">' + (r.at ? esc(new Date(r.at).toLocaleString()) + ' · ' : '') +
    '</span>' + esc(r.text) + '</li>').join('');
  const body = !steps.length ? '<p class="muted">No saved missions yet.</p>'
    : view === 'graph' ? graphView(flow, detail, 'Latest mission')
    : view === 'timeline' ? timelineView(steps.flatMap((row) => [row, ...missionChildren(row.mission).map(childRow)]), 'No mission has started yet.')
    : listView(flow, detail);
  return pageHead('Full Session', automaticTag(s.settings.autoMissionFlow)) +
    '<p class="sub">Every mission saved in this session, oldest first, and the requests that led to them.</p>' +
    '<div class="summary">' + (s.currentMission ? '<p class="mission"><span class="muted">Current mission</span><br>' + esc(s.currentMission.mission) + '</p>' : '') +
    progressSummary(s) + '</div>' + stalledBanner(s.stalledStep) + body +
    '<h2>Session requests</h2><p class="muted">Requests from the chat, including those without a saved plan.</p>' +
    '<ol class="activity">' + (history || '<li class="muted">No requests yet.</li>') + '</ol>';
}
function renderDashboard(d) {
  // Parent links come from both sides: a parent's recorded children and a child's own parent.
  const byId = new Map(d.sessions.map((x) => [x.id, x]));
  const parentOf = new Map();
  for (const x of d.sessions) for (const c of x.children || []) if (byId.has(c) && c !== x.id) parentOf.set(c, x.id);
  for (const x of d.sessions) if (x.parent && x.parent !== x.id && !parentOf.has(x.id)) parentOf.set(x.id, x.parent);
  const kidsOf = (id) => d.sessions.filter((x) => parentOf.get(x.id) === id);
  const card = (x, depth) => {
    const pct = x.progress.total ? Math.round((x.progress.done / x.progress.total) * 100) : 0;
    const kids = kidsOf(x.id);
    const flags = [x.current ? '<span class="badge active">this session</span>' : '', x.draft ? '<span class="badge draft">draft</span>' : '',
      x.stalled ? '<span class="badge stalled">stalled</span>' : '', x.blocker ? '<span class="badge blocked">blocked</span>' : '',
      x.turn === 'running' ? '<span class="badge active">running</span>' : '',
      x.parent && !byId.has(x.parent) ? '<span class="badge pending">child of another session</span>' : ''].join(' ');
    const nestedMeta = kids.length ? '<span>' + kids.length + ' nested</span>' : '';
    return '<div class="card' + (x.current ? ' current' : '') + '"><div class="chead"><span class="cname">' + (depth ? '↳ ' : '') + esc(x.name || 'Untitled session') +
      '</span><span class="muted">' + esc(stamp(x.updatedAt)) + ' ' + (x.current
        ? '<span class="badge active">you are here</span>'
        : '<button type="button" class="btn open-btn" data-open-session="' + esc(x.id) + '" aria-label="Open session ' + esc(x.name || x.mission) + '">Open ↗</button>') +
      '</span></div>' +
      '<div class="detail" title="' + esc(x.id) + '">' + esc(x.mission) + '</div>' +
      '<div class="bar"><div style="width:' + pct + '%"></div></div>' +
      '<div class="meta"><span>' + x.progress.done + '/' + x.progress.total + ' steps</span>' +
      (x.pastMissions ? '<span>' + x.pastMissions + ' earlier mission' + (x.pastMissions === 1 ? '' : 's') + '</span>' : '') +
      '<span>Active: ' + (x.activeStep ? esc(x.activeStep.number + '. ' + x.activeStep.title) : 'none') + '</span>' + nestedMeta + flags + '</div>' +
      (x.blocker ? '<div class="detail">Blocker: ' + esc(x.blocker.reason) + '</div>' : '') +
      (depth === 0 && kids.length ? '<div class="nest">' + kids.map((k) => card(k, 1)).join('') + '</div>' : '') + '</div>';
  };
  const isTop = (x) => { const p = parentOf.get(x.id); return !byId.has(p) || (parentOf.get(p) === x.id && x.id < p); };
  const cards = d.sessions.filter(isTop).map((x) => card(x, 0)).join('');
  const stalled = d.sessions.filter((x) => x.stalled).length;
  const blocked = d.sessions.filter((x) => x.blocker).length;
  return pageHead('All Sessions', '', '<button class="btn" data-rescan>Rescan</button>') +
    '<div class="meta"><span>' + d.sessions.length + ' sessions with a mission flow</span>' +
    (stalled ? '<span>' + stalled + ' stalled</span>' : '') + (blocked ? '<span>' + blocked + ' blocked</span>' : '') +
    '<span>Scanned ' + esc(time(d.scannedAt)) + '</span></div>' +
    '<div class="cards">' + (cards || '<p class="muted">No sessions have a mission flow yet.</p>') + '</div>';
}

const gear = document.getElementById('gear');
const panel = document.getElementById('panel');
const autoBox = document.getElementById('auto');
const autoAnswerBox = document.getElementById('auto-answer');
const decisionTimeoutBox = document.getElementById('decision-timeout');
const supervisorModeBox = document.getElementById('supervisor-mode');
let savingSupervisor = false;
const decisionTimeoutStatus = document.getElementById('decision-timeouts');
const defaultViewBox = document.getElementById('default-view');
const defaultScopeBox = document.getElementById('default-scope');
const status = document.getElementById('settings-status');
const recommendedTimeoutBox = document.getElementById('recommended-timeout');
let recommendedDeadline = null;
const viewSeg = document.getElementById('view-seg');
const viewButtons = Array.from(document.querySelectorAll('[data-view]'));
const scopeButtons = Array.from(document.querySelectorAll('[data-scope]'));
const root = document.getElementById('root');
const drawer = document.getElementById('drawer');
const drawerInfo = document.getElementById('drawer-info');
const drawerControls = document.getElementById('drawer-controls');
const drawerTitle = document.getElementById('drawer-title');
const scrim = document.getElementById('scrim');
const modal = document.getElementById('modal');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');
let saving = false;
let lastState = null;
let scope = 'mission';
let sessionFlow = null;
let sessionText = '';
let sessionError = '';
let fetchingSession = false;
let dashboard = null;
let dashboardError = '';
let dashboardAt = 0;
let viewInitialized = false;
let selected = null; // { mission: index|null, step }
let lastFocus = null;

async function postSettings(patch) {
  return api('./settings', { method: 'POST', body: JSON.stringify(patch) });
}
function updateDecisionTimeoutStatus() {
  const deadlines = lastState?.decisionTimeouts || [];
  const now = Date.now();
  const messages = deadlines.map((item) => {
    const seconds = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - now) / 1000));
    return 'Recommended choice will be submitted in ' + seconds + 's: ' + item.question;
  });
  const planSeconds = Math.ceil((recommendedDeadline - now) / 1000);
  if (planSeconds > 0) messages.push('Session Factory will select the recommended plan option in ' + planSeconds + 's unless you respond first.');
  const text = messages.join(' · ');
  decisionTimeoutStatus.hidden = !text;
  if (decisionTimeoutStatus.textContent !== text) decisionTimeoutStatus.textContent = text;
}
function paint() {
  viewSeg.hidden = scope === 'dashboard' || scope === 'factory';
  if (scope === 'session') {
    root.innerHTML = sessionFlow ? renderSession(sessionFlow) : '<p class="muted">' + (sessionError || 'Loading full session flow…') + '</p>';
  } else if (scope === 'dashboard') {
    root.innerHTML = dashboard ? renderDashboard(dashboard) : '<p class="muted">' + (dashboardError || 'Scanning sessions…') + '</p>';
  } else if (scope === 'factory') {
    root.innerHTML = lastState ? renderFactory(lastState) : '<p class="muted">Loading Session Factory…</p>';
  } else {
    root.innerHTML = lastState ? render(lastState) : '<p class="muted">Loading session flow…</p>';
  }
  if (selected) paintDrawerInfo();
}
async function refreshSession() {
  if (scope !== 'session' || fetchingSession) return;
  fetchingSession = true;
  try {
    const res = await fetch('./session-flow', { cache: 'no-store', headers: { 'X-Session-Factory-Token': TOKEN } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    if (text !== sessionText) {
      sessionFlow = JSON.parse(text);
      sessionText = text;
      if (scope === 'session') paint();
    }
  } catch {
    sessionError = 'Could not load the full session flow. Retrying…';
    if (scope === 'session' && !sessionFlow) paint();
  } finally { fetchingSession = false; }
}
async function refreshDashboard(force = false) {
  if (scope !== 'dashboard') return;
  if (!force && Date.now() - dashboardAt < 15000) return;
  dashboardAt = Date.now();
  try {
    const next = await api('./dashboard' + (force ? '?force=1' : ''));
    dashboardError = '';
    const changed = !dashboard || JSON.stringify(next.sessions) !== JSON.stringify(dashboard.sessions);
    dashboard = next;
    if (!force && !changed) return;
  } catch (e) {
    dashboardError = 'Could not scan sessions: ' + e.message;
  }
  if (scope === 'dashboard' && !(force === false && hasSelectionIn(root))) paint();
}
function hasSelectionIn(el) {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && el.contains(sel.anchorNode);
}
function setView(next) {
  view = ['graph', 'timeline'].includes(next) ? next : 'list';
  viewButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
}
function setScope(next) {
  scope = ['session', 'factory', 'dashboard'].includes(next) ? next : 'mission';
  scopeButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.scope === scope)));
}
viewButtons.forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.view === view) return;
  setView(b.dataset.view); paint();
}));
scopeButtons.forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.scope === scope) return;
  setScope(b.dataset.scope);
  closeDrawer();
  paint();
  refreshSession();
  refreshDashboard(true);
}));

// ---- Step details drawer ----
function selectedStep() {
  if (!selected) return null;
  if (selected.mission === null) {
    const st = lastState?.steps?.[selected.step - 1];
    return st ? { step: { number: selected.step, ...st }, current: true, mission: lastState.mission } : null;
  }
  const missions = sessionFlow ? sessionMissions(sessionFlow) : [];
  const m = missions[selected.mission];
  const st = m?.steps?.[selected.step - 1];
  return st ? { step: st, current: m === sessionFlow.currentMission, mission: m.mission } : null;
}
function artifactList(label, items, fmt) {
  if (!items?.length) return '';
  return '<h2>' + label + ' (' + items.length + ')</h2><ul class="chips">' + items.slice().reverse().map((x) => '<li>' + fmt(x.value) + '</li>').join('') + '</ul>';
}
function paintDrawerInfo() {
  const found = selectedStep();
  if (!found) { drawerInfo.innerHTML = '<p class="muted">This step no longer exists.</p>'; drawerControls.innerHTML = ''; return; }
  const { step: st, mission } = found;
  drawerTitle.textContent = 'Step ' + st.number;
  const a = st.artifacts || {};
  const kv = [
    ['Status', '<span class="badge ' + esc(st.status) + '">' + esc(st.status) + '</span>' + ((st.idleTurns || 0) >= 3 && st.status === 'active' ? ' <span class="badge stalled">stalled ' + st.idleTurns + ' turns</span>' : '')],
    ['Mission', esc(mission)],
    ['Started', st.startedAt ? esc(stamp(st.startedAt)) : '<span class="muted">not started</span>'],
    ['Finished', st.finishedAt ? esc(stamp(st.finishedAt)) : '<span class="muted">—</span>'],
    ['Duration', st.startedAt ? esc(duration(st.startedAt, st.finishedAt)) + (st.finishedAt ? '' : ' so far') : '<span class="muted">—</span>'],
    ['Updated', esc(stamp(st.updatedAt))],
  ];
  if (st.prompt) kv.push(['Prompt', esc(st.prompt.text) + ' <span class="muted">' + esc(time(st.prompt.at)) + '</span>']);
  if (st.reply) kv.push(['Last reply', esc(st.reply.text) + ' <span class="muted">' + esc(time(st.reply.at)) + '</span>']);
  if (st.evidence) kv.push(['Evidence', esc(st.evidence)]);
  if (st.note) kv.push(['Note', esc(st.note)]);
  const commitLinks = (sha) => '<code>' + esc(sha) + '</code>';
  const kids = (st.children || []).map((c) => {
    const x = childInfo(c);
    return '<div class="kid">' + childLine(c) +
      (x.mission ? '<div class="detail">Mission: ' + esc(x.mission) + '</div>' : '') +
      (x.blocker ? '<div class="detail">Blocker: ' + esc(x.blocker.reason) + '</div>' : '') +
      (x.steps?.length ? '<ol>' + x.steps.map((t, i) => '<li class="' + esc(t.status) + '"><span class="muted">' + (i + 1) + '.</span><span class="title" style="flex:1">' +
        esc(t.title) + '</span><span class="badge ' + esc(t.status) + '">' + esc(t.status) + '</span></li>').join('') + '</ol>'
        : x.available === false ? '<div class="detail">No mission flow for this session on this machine.</div>' : '') + '</div>';
  }).join('');
  drawerInfo.innerHTML = '<p class="mission">' + esc(st.title) + '</p><dl class="kv">' + kv.map(([k, v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('') + '</dl>' +
    (kids ? '<h2>Nested sessions (' + st.children.length + ')</h2>' + kids : '') +
    artifactList('Files changed', a.files, (v) => '<code>' + esc(v) + '</code>') +
    artifactList('Commits', a.commits, commitLinks) +
    artifactList('Links', a.links, (v) => '<a href="' + esc(v) + '" target="_blank" rel="noopener">' + esc(v.replace('https://github.com/', '')) + '</a>') +
    artifactList('Commands', a.commands, (v) => '<code>' + esc(v) + '</code>') +
    (!a.files?.length && !a.commits?.length && !a.links?.length && !a.commands?.length ? '<p class="muted">No files, commits or commands recorded for this step yet.</p>' : '');
}
function paintDrawerControls() {
  const found = selectedStep();
  if (!found || !found.current) {
    drawerControls.innerHTML = found ? '<p class="muted">Archived mission: read-only.</p>' : '';
    return;
  }
  const st = found.step;
  drawerControls.innerHTML =
    '<h2>Ask Copilot</h2><div class="line controls"><div class="line">' +
      '<button class="btn" data-ask="continue" data-ask-step="' + st.number + '">Continue this step</button>' +
      '<button class="btn" data-ask="verify" data-ask-step="' + st.number + '">Verify this step</button>' +
      '<button class="btn" data-ask="explain" data-ask-step="' + st.number + '">Explain status</button>' +
      '<button class="btn" data-ask="nested" data-ask-step="' + st.number + '" title="Copilot opens a nested session for this step and continues the flow when it reports back">Start in nested session</button></div>' +
      '<div class="muted">Sends a message to this chat as you.</div></div>';
}function openDrawer(mission, step) {
  lastFocus = document.activeElement;
  selected = { mission, step };
  drawer.hidden = false; scrim.hidden = false;
  paintDrawerInfo(); paintDrawerControls();
  document.getElementById('drawer-close').focus();
}
function closeDrawer() {
  if (drawer.hidden) return;
  drawer.hidden = true; scrim.hidden = true; selected = null;
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}
document.getElementById('drawer-close').addEventListener('click', closeDrawer);
scrim.addEventListener('click', () => { closeDrawer(); closeModal(); });

async function ask(action, step, button) {
  if (button) { button.disabled = true; }
  try {
    await api('./ask', { method: 'POST', body: JSON.stringify({ action, step: Number(step) }) });
    if (button) button.textContent = 'Sent ✓';
  } catch (e) {
    if (button) { button.textContent = 'Failed: ' + e.message; button.disabled = false; }
  }
}
function handleActivate(target) {
  const askBtn = target.closest('[data-ask]');
  if (askBtn) { ask(askBtn.dataset.ask, askBtn.dataset.askStep, askBtn); return true; }
  if (target.closest('[data-open-configurations]')) { openConfigurations(); return true; }
  const startDefault = target.closest('[data-start-default]');
  if (startDefault) { startDefaultConfiguration(startDefault); return true; }
  const gotoScope = target.closest('[data-goto-scope]');
  if (gotoScope) { setScope(gotoScope.dataset.gotoScope); closeDrawer(); paint(); return true; }
  if (target.closest('[data-run-edit]')) { openRunEditor(); return true; }
  const runActionButton = target.closest('[data-run-action]');
  if (runActionButton) { runAction(runActionButton.dataset.runAction); return true; }
  if (target.closest('[data-run-save]')) { runAction('save-as-configuration'); return true; }
  if (target.closest('[data-open-templates]')) { openTemplates(); return true; }
  if (target.closest('[data-rescan]')) { refreshDashboard(true); return true; }
  const openBtn = target.closest('button[data-open-session]');
  if (openBtn) { openSession(openBtn); return true; }
  if (target.closest('summary')) return false;
  const stepEl = target.closest('[data-step]');
  if (stepEl && root.contains(stepEl)) {
    const m = stepEl.dataset.mission;
    openDrawer(m === undefined ? null : Number(m), Number(stepEl.dataset.step));
    return true;
  }
  return false;
}
root.addEventListener('click', (e) => { if (handleActivate(e.target)) e.stopPropagation(); });
root.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-step]')) { e.preventDefault(); handleActivate(e.target); }
});
async function openSession(button) {
  if (button.disabled) return;
  button.disabled = true; button.textContent = 'Opening…';
  try {
    await api('./open-session', { method: 'POST', body: JSON.stringify({ id: button.dataset.openSession }) });
    button.textContent = 'Opened ✓';
  } catch (e) {
    button.textContent = 'Could not open: ' + e.message;
  }
  setTimeout(() => { button.disabled = false; button.textContent = 'Open ↗'; }, 2500);
}
drawerControls.addEventListener('click', (e) => { const b = e.target.closest('[data-ask]'); if (b) ask(b.dataset.ask, b.dataset.askStep, b); });
drawerInfo.addEventListener('click', (e) => { const b = e.target.closest('button[data-open-session]'); if (b) openSession(b); });

// ---- Dialogs: templates and export ----
function openModal(title, html) {
  lastFocus = document.activeElement;
  modalTitle.textContent = title; modalBody.innerHTML = html;
  modal.hidden = false; scrim.hidden = false;
  document.getElementById('modal-close').focus();
}
function closeModal() {
  if (modal.hidden) return;
  modal.hidden = true;
  if (drawer.hidden) scrim.hidden = true;
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}
document.getElementById('modal-close').addEventListener('click', closeModal);
function openConfigurationEditor(configuration = null, stageCatalog = [], sources = null) {
  const repository = sources?.repository || null;
  const knownIds = new Set(stageCatalog.map((stage) => stage.id));
  const catalogIds = configuration?.stageIds ??
    (configuration?.stages?.every((stage) => knownIds.has(stage.id)) ? configuration.stages.map((stage) => stage.id) : null);
  const editing = configuration?.id && !configuration.builtIn ? configuration : null;
  if (editing && !catalogIds) {
    openModal('Edit legacy configuration',
      '<p class="muted">This saved configuration uses custom stages. It is preserved in the legacy editor; create a new configuration to use the checkbox stage catalog.</p>' +
      '<label class="setting">Configuration JSON<textarea class="txt json" id="config-json" spellcheck="false"></textarea></label>' +
      '<div class="controls"><div class="line"><button class="btn primary" id="config-save">Save configuration</button><button class="btn" id="config-catalog">New catalog configuration</button><span class="msg" id="config-msg" aria-live="polite"></span></div></div>');
    document.getElementById('config-json').value = JSON.stringify(configuration, null, 2);
    document.getElementById('config-catalog').addEventListener('click', () => openConfigurationEditor(null, stageCatalog, sources));
    document.getElementById('config-save').addEventListener('click', async () => {
      const message = document.getElementById('config-msg');
      try {
        const value = JSON.parse(document.getElementById('config-json').value);
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'save', scope: editing.scope, configuration: value }) });
        await openConfigurations();
      } catch (err) {
        message.textContent = err.message;
        message.className = 'msg err';
      }
    });
    return;
  }
  const selectedIds = new Set(catalogIds || []);
  const catalogById = new Map(stageCatalog.map((stage) => [stage.id, stage]));
  const scopeField = editing
    ? '<p class="muted">Saved in ' + (editing.scope === 'repository' ? 'this repository (' + esc(repository?.file || '.github/session-factory.json') + ')' : 'your personal configurations') + '.</p>'
    : repository
      ? '<label class="setting">Save to<select id="config-scope"><option value="repository">This repository (' + esc(repository.file) + ')</option><option value="personal">Personal (all repositories)</option></select></label>'
      : '<p class="muted">Not in a git repository: this configuration is saved to your personal configurations.</p>';
  const defaultField = repository && (!editing || editing.scope === 'repository')
    ? '<label class="setting"><span><input type="checkbox" id="config-default"' + (editing && sources?.defaultConfigurationId === editing.id ? ' checked' : '') +
      ' /> Make this the repository default</span></label>'
    : '';
  openModal(editing ? 'Edit configuration' : 'New session configuration',
    '<p class="muted">Stages run in the order shown. Select their prerequisites too. Failures follow the indicated retry routes, or pause the run when no retry is configured. Only stages marked as manual gates require approval in Session Factory.' +
    (repository ? ' Need a step this list lacks, such as an extra dev or test environment? Add it from Custom stages.' : '') + '</p>' +
    '<label class="setting">Configuration name<input class="txt" id="config-name" maxlength="60" value="' + esc(editing?.name || (configuration?.builtIn ? 'Copy of ' + configuration.name : 'New workflow')) + '" /></label>' +
    scopeField + defaultField +
    '<div class="picker-head"><h3 style="margin:0">Stages</h3><span class="line"><button class="btn" type="button" id="stages-all">Select all</button>' +
    '<button class="btn" type="button" id="stages-none">Clear</button></span></div>' +
    '<div class="catalog-picker" id="catalog-picker">' + stageCatalog
      .filter((stage) => !stage.owner || stage.owner === repository?.username || selectedIds.has(stage.id))
      .map((stage) => {
      const requirements = stage.requires.length
        ? '<small>Requires: ' + stage.requires.map((id) => esc(catalogById.get(id)?.title || id)).join(', ') + '</small>'
        : '';
      const retry = stage.retryTargetId
        ? '<small>↶ On failure: return to ' + esc(catalogById.get(stage.retryTargetId)?.title || stage.retryTargetId) +
          (catalogById.get(stage.retryTargetId)?.manualApproval ? ' after user approval' : '') + '</small>'
        : '';
      return '<label class="catalog-option"><input type="checkbox" data-stage-check value="' + esc(stage.id) + '"' +
        (selectedIds.has(stage.id) ? ' checked' : '') + ' /><span><strong>' + esc(stage.title) + '</strong>' +
        stageOwnerTag(stage, repository?.username) + '<small>' +
        esc(stage.summary || stage.instructions) + '</small>' + requirements + retry +
        (stage.manualApproval ? '<small>Manual gate — never dispatched automatically.</small>' : '') + '</span></label>';
    }).join('') + '</div>' +
    '<div id="catalog-validation" class="msg" role="status" aria-live="polite"></div>' +
    '<h3>Flow preview</h3><div id="catalog-preview" class="card"></div>' +
    '<div class="run-controls"><button class="btn primary" id="config-save">Save configuration</button><span class="msg" id="config-msg" aria-live="polite"></span></div>');
  const scopeSelect = document.getElementById('config-scope');
  const defaultBox = document.getElementById('config-default');
  if (scopeSelect && defaultBox) {
    scopeSelect.addEventListener('change', () => {
      defaultBox.disabled = scopeSelect.value !== 'repository';
      if (defaultBox.disabled) defaultBox.checked = false;
    });
  }
  const updatePreview = () => {
    const ids = [...document.querySelectorAll('[data-stage-check]:checked')].map((input) => input.value);
    const selected = new Set(ids);
    const missing = [];
    for (const id of ids) {
      const stage = catalogById.get(id);
      for (const requiredId of stage?.requires || []) {
        if (!selected.has(requiredId)) missing.push(stage.title + ' requires ' + (catalogById.get(requiredId)?.title || requiredId) + '.');
      }
      if (stage?.retryTargetId && !selected.has(stage.retryTargetId)) {
        missing.push(stage.title + ' needs ' + (catalogById.get(stage.retryTargetId)?.title || stage.retryTargetId) + ' selected for its retry route.');
      }
    }
    const validation = document.getElementById('catalog-validation');
    validation.textContent = missing.length ? [...new Set(missing)].join(' ')
      : ids.length ? ids.length + ' stage' + (ids.length === 1 ? '' : 's') + ' selected.' : 'Select the stages to include.';
    validation.className = 'msg' + (missing.length ? ' err' : ids.length ? ' ok' : '');
    document.getElementById('catalog-preview').innerHTML = configuredGraph(stageCatalog.filter((stage) => selected.has(stage.id)));
    document.getElementById('config-save').disabled = !ids.length || missing.length > 0;
  };
  document.getElementById('catalog-picker').addEventListener('change', updatePreview);
  const setAll = (checked) => {
    document.querySelectorAll('[data-stage-check]').forEach((input) => { input.checked = checked; });
    updatePreview();
  };
  document.getElementById('stages-all').addEventListener('click', () => setAll(true));
  document.getElementById('stages-none').addEventListener('click', () => setAll(false));
  updatePreview();
  document.getElementById('config-save').addEventListener('click', async () => {
    const message = document.getElementById('config-msg');
    try {
      const stageIds = [...document.querySelectorAll('[data-stage-check]:checked')].map((input) => input.value);
      const scope = editing ? editing.scope : (scopeSelect ? scopeSelect.value : 'personal');
      await api('./configurations', { method: 'POST', body: JSON.stringify({
        action: 'save',
        scope,
        configuration: {
          id: editing?.id, name: document.getElementById('config-name').value, stageIds,
          makeDefault: scope === 'repository' && !!defaultBox?.checked,
        },
      }) });
      if (editing && scope === 'repository' && defaultBox && !defaultBox.checked && sources?.defaultConfigurationId === editing.id) {
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'set-default', id: 'builtin-default' }) });
      }
      await openConfigurations();
    } catch (err) {
      message.textContent = err.message;
      message.className = 'msg err';
    }
  });
}
function configurationCard(configuration, sources) {
  const isDefault = configuration.id === sources.defaultConfigurationId;
  const canDefault = !!sources.repository && !isDefault && !configuration.error &&
    (configuration.builtIn || configuration.scope === 'repository');
  const buttons = (configuration.error ? '' : '<button class="btn primary" data-config-start="' + esc(configuration.id) + '">Start</button> ') +
    (configuration.builtIn
      ? '<button class="btn" data-config-copy="' + esc(configuration.id) + '">Copy</button> '
      : '<button class="btn" data-config-edit="' + esc(configuration.id) + '">Edit</button> ') +
    (canDefault ? '<button class="btn" data-config-default="' + esc(configuration.id) + '">Set as default</button> ' : '') +
    (configuration.builtIn ? '' : '<button class="btn danger" data-config-delete="' + esc(configuration.id) + '" data-config-scope="' + esc(configuration.scope) + '">Delete</button>');
  return '<div class="tpl' + (isDefault ? ' is-default' : '') + '"><div class="thead"><strong>' + esc(configuration.name) + (isDefault ? ' <span class="badge active">default</span>' : '') +
    '</strong><span>' + buttons + '</span></div>' +
    (configuration.error
      ? '<div class="msg err">Cannot start: ' + esc(configuration.error) + '</div>'
      : '<ul class="stage-chips" aria-label="' + configuration.stages.length + ' stages">' +
        configuration.stages.map((stage) => '<li' + (stage.custom ? ' class="custom" title="Custom stage"' : '') + '>' + esc(stage.title) + '</li>').join('') + '</ul>' +
        '<details><summary class="detail">' + configuration.stages.length + ' stages · revision ' + configuration.revision + ' · preview flow graph</summary>' +
        configuredGraph(configuration.stages) + '</details>') +
    '</div>';
}
async function startConfiguration(id) {
  const result = await api('./run', { method: 'POST', body: JSON.stringify({ action: 'start', configurationId: id }) });
  lastState = { ...result, settings: lastState?.settings };
  last = ''; setScope('factory'); paint(); closeModal();
}
async function startDefaultConfiguration(button) {
  if (button) button.disabled = true;
  try {
    const { defaultConfigurationId } = await api('./configurations');
    await startConfiguration(defaultConfigurationId);
  } catch (err) {
    openModal('Start default configuration', '<p class="msg err">' + esc(err.message) + '</p>');
  } finally {
    if (button) button.disabled = false;
  }
}
async function openConfigurations() {
  openModal('Session configurations', '<p class="muted">Loading configurations…</p>');
  try {
    const sources = await api('./configurations');
    const { configurations, stageCatalog = [], repository } = sources;
    const group = (title, items, empty) => '<h3>' + title + (items.length ? ' (' + items.length + ')' : '') + '</h3>' +
      (items.length ? items.map((item) => configurationCard(item, sources)).join('') : '<p class="muted">' + empty + '</p>');
    modalBody.innerHTML =
      '<p class="muted">Pick a configuration to start a pinned, ordered workflow in this session. The agent completes one stage at a time; you can edit the flow while it runs.</p>' +
      (repository
        ? '<div class="notice">Repository configurations are saved in <code>' + esc(repository.file) + '</code>' +
          (repository.exists ? '' : ' (created when you first save one)') + '. Commit it to share them with everyone working in this repository.</div>'
        : '<div class="notice">This session is not in a git repository, so only personal configurations are available.</div>') +
      '<div class="run-controls">' +
      '<button class="btn primary" id="config-new">+ New configuration</button>' +
      (repository ? '<button class="btn" id="config-stages">Custom stages (' + (repository.customStages?.length || 0) + ')</button>' : '') +
      '</div>' +
      group('Built-in', configurations.filter((item) => item.builtIn), '') +
      (repository ? group('This repository', configurations.filter((item) => item.scope === 'repository'),
        'No repository configurations yet. Create one, or copy the Default flow, to save it in ' + esc(repository.file) + '.') : '') +
      group('Personal', configurations.filter((item) => item.scope === 'personal'), 'No personal configurations.') +
      '<div class="msg" id="config-list-msg" aria-live="polite"></div>';
    modalBody.onclick = async (event) => {
      const start = event.target.closest('[data-config-start]');
      const edit = event.target.closest('[data-config-edit]');
      const copy = event.target.closest('[data-config-copy]');
      const makeDefault = event.target.closest('[data-config-default]');
      const remove = event.target.closest('[data-config-delete]');
      try {
        if (start) {
          await startConfiguration(start.dataset.configStart);
        } else if (edit) {
          openConfigurationEditor(configurations.find((item) => item.id === edit.dataset.configEdit), stageCatalog, sources);
        } else if (copy) {
          openConfigurationEditor(configurations.find((item) => item.id === copy.dataset.configCopy), stageCatalog, sources);
        } else if (makeDefault) {
          await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'set-default', id: makeDefault.dataset.configDefault }) });
          await openConfigurations();
        } else if (remove) {
          await api('./configurations', { method: 'POST', body: JSON.stringify({
            action: 'delete', id: remove.dataset.configDelete, scope: remove.dataset.configScope,
          }) });
          await openConfigurations();
        } else if (event.target.id === 'config-new') {
          openConfigurationEditor(null, stageCatalog, sources);
        } else if (event.target.id === 'config-stages') {
          openCustomStages(sources);
        }
      } catch (err) {
        const message = document.getElementById('config-list-msg');
        if (message) { message.textContent = err.message; message.className = 'msg err'; }
      }
    };
  } catch (err) {
    modalBody.innerHTML = '<p class="msg err">' + esc(err.message) + '</p>';
  }
}
function stageOwnerTag(stage, username) {
  if (!stage.custom) return '';
  if (!stage.owner) return '<small class="tag">Shared repository stage</small>';
  return '<small class="tag">' + (stage.owner === username ? 'Your stage' : esc(stage.owner) + '’s stage') + '</small>';
}
function openCustomStages(sources, editingStage = null) {
  const repository = sources.repository || {};
  const username = repository.username || null;
  const custom = repository.customStages || [];
  // Teammates' stages are hidden: you can only build on built-in, shared, or your own stages.
  const catalog = (sources.stageCatalog || []).filter((stage) => !stage.owner || stage.owner === username);
  const titleOf = (id) => esc(catalog.find((item) => item.id === id)?.title || id);
  const others = catalog.filter((stage) => stage.id !== editingStage?.id);
  const options = (selected, includeEmpty) => (includeEmpty ? '<option value="">' + includeEmpty + '</option>' : '') +
    others.map((stage) =>
      '<option value="' + esc(stage.id) + '"' + (stage.id === selected ? ' selected' : '') + '>' + esc(stage.title) + '</option>').join('');
  const required = new Set(editingStage?.requires || []);
  const sharedCount = custom.filter((stage) => !stage.owner).length;
  const migrate = username && sharedCount && !editingStage
    ? '<div class="notice"><strong>' + sharedCount + ' shared stage' + (sharedCount === 1 ? '' : 's') + ' in ' + esc(repository.file) + '.</strong> ' +
      'Move ' + (sharedCount === 1 ? 'it' : 'them') + ' to your <code>' + esc(repository.userStagesFile) + '</code>. ' +
      'IDs stay the same, so configurations that use ' + (sharedCount === 1 ? 'it' : 'them') + ' keep working.' +
      '<div class="run-controls"><button class="btn primary" id="stage-migrate">Move shared stages to my stages</button></div></div>'
    : '';
  const where = editingStage
    ? '<p class="muted">Saved in <code>' + esc(editingStage.owner ? repository.userStagesFile : repository.file) + '</code>.</p>'
    : username
      ? '<label class="setting">Save to<select id="stage-scope">' +
        '<option value="user">My stages (' + esc(repository.userStagesFile) + ')</option>' +
        '<option value="repository">Shared with the repository (' + esc(repository.file) + ')</option></select></label>'
      : '<p class="msg err">Could not determine your username, so new stages are saved to the shared ' + esc(repository.file) +
        '. Sign in with <code>gh auth login</code> or set <code>git config user.email</code> to save your own stages.</p>';
  openModal('Custom stages',
    '<p class="muted">Add stages just like the built-in ones. Your stages are saved in <code>' +
    esc(repository.userStagesFile || '.github/session-factory/<username>/stages.json') + '</code>; shared stages in <code>' + esc(repository.file) +
    '</code>. Commit them to keep them with the repository. They appear as checkboxes in configurations, placed right after the stage you choose.</p>' + migrate +
    (custom.length ? custom.map((stage) =>
      '<div class="tpl"><div class="thead"><strong>' + esc(stage.title) + '</strong><span>' +
      '<button class="btn" data-stage-edit="' + esc(stage.id) + '">Edit</button> ' +
      '<button class="btn danger" data-stage-delete="' + esc(stage.id) + '">Delete</button></span></div>' +
      stageOwnerTag(stage, username) +
      (stage.summary ? '<div class="detail">' + esc(stage.summary) + '</div>' : '') +
      '<div class="detail">After: ' + (stage.after ? titleOf(stage.after) : 'the start') +
      (stage.requires?.length ? ' · requires: ' + stage.requires.map(titleOf).join(', ') : '') +
      (stage.retryTargetId ? ' · ↶ On failure: return to ' + titleOf(stage.retryTargetId) : '') +
      (stage.manualApproval ? ' · approval gate' : '') +
      (stage.userInput ? ' · asks you: ' + esc(stage.userInput) : '') + '</div></div>').join('')
      : '<div class="empty"><p class="muted" style="margin:0">No custom stages yet. Add one below.</p></div>') +
    '<div class="form-card"><h3>' + (editingStage ? 'Edit ' + esc(editingStage.title) : 'Add a stage') + '</h3>' + where +
    '<label class="setting">Title<input class="txt" id="stage-title" maxlength="120" value="' + esc(editingStage?.title || '') + '" placeholder="Dev env deployment" /></label>' +
    '<label class="setting">Summary (optional)<input class="txt" id="stage-summary" maxlength="200" value="' + esc(editingStage?.summary || '') + '" placeholder="Deploy the reviewed change to dev." /></label>' +
    '<label class="setting">Instructions for the agent<textarea class="txt" id="stage-instructions" rows="3" maxlength="4000" placeholder="Deploy the reviewed change to the dev environment.">' + esc(editingStage?.instructions || '') + '</textarea></label>' +
    '<label class="setting">Done when<textarea class="txt" id="stage-criterion" rows="2" maxlength="1000" placeholder="The dev deployment is healthy and its version is recorded.">' + esc(editingStage?.completionCriterion || '') + '</textarea></label>' +
    '<label class="setting">Place after<select id="stage-after">' + options(editingStage ? editingStage.after : 'automated-checks', 'At the start') + '</select></label>' +
    '<fieldset class="setting"><legend>Requires (must also be selected, and come earlier)</legend><div class="catalog-picker" id="stage-requires">' +
    others.map((stage) => '<label class="catalog-option"><input type="checkbox" data-stage-require value="' + esc(stage.id) + '"' +
      (required.has(stage.id) ? ' checked' : '') + ' /><span>' + esc(stage.title) + '</span></label>').join('') + '</div></fieldset>' +
    '<label class="setting">On failure, return to<select id="stage-retry">' + options(editingStage?.retryTargetId, 'No retry route') + '</select></label>' +
    '<label class="setting"><span><input type="checkbox" id="stage-approval"' + (editingStage?.manualApproval ? ' checked' : '') +
    ' /> Approval gate: wait for your explicit approval before continuing</span></label>' +
    '<label class="setting">Question to ask you first (optional)<input class="txt" id="stage-input" maxlength="500" value="' + esc(editingStage?.userInput || '') + '" placeholder="Which dev environment should I deploy to?" /></label>' +
    '<div class="run-controls"><button class="btn primary" id="stage-save">' + (editingStage ? 'Save stage' : 'Add stage') + '</button>' +
    (editingStage ? '<button class="btn" id="stage-cancel">Cancel edit</button>' : '') + '</div>' +
    '<span class="msg" id="stage-msg" aria-live="polite"></span></div>' +
    '<div class="run-controls"><button class="btn" id="stage-back">← Back to configurations</button></div>');
  const fail = (err) => { const m = document.getElementById('stage-msg'); m.textContent = err.message; m.className = 'msg err'; };
  const reload = async (nextEditing = null) => {
    const fresh = await api('./configurations');
    openCustomStages(fresh, nextEditing ? (fresh.repository?.customStages || []).find((stage) => stage.id === nextEditing) : null);
  };
  modalBody.onclick = async (event) => {
    const editBtn = event.target.closest('[data-stage-edit]');
    const deleteBtn = event.target.closest('[data-stage-delete]');
    try {
      if (editBtn) await reload(editBtn.dataset.stageEdit);
      else if (deleteBtn) {
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'delete-stage', id: deleteBtn.dataset.stageDelete }) });
        await reload();
      } else if (event.target.id === 'stage-cancel') await reload();
      else if (event.target.id === 'stage-back') await openConfigurations();
      else if (event.target.id === 'stage-migrate') {
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'migrate-stages' }) });
        await reload();
      }
      else if (event.target.id === 'stage-save') {
        const scopeSelect = document.getElementById('stage-scope');
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'save-stage',
          stageScope: scopeSelect ? scopeSelect.value : (username ? 'user' : 'repository'),
          stage: {
            id: editingStage?.id,
            title: document.getElementById('stage-title').value,
            summary: document.getElementById('stage-summary').value,
            instructions: document.getElementById('stage-instructions').value,
            completionCriterion: document.getElementById('stage-criterion').value,
            after: document.getElementById('stage-after').value || null,
            requires: [...document.querySelectorAll('[data-stage-require]:checked')].map((input) => input.value),
            retryTargetId: document.getElementById('stage-retry').value || null,
            manualApproval: document.getElementById('stage-approval').checked,
            userInput: document.getElementById('stage-input').value,
          } }) });
        await reload();
      }
    } catch (err) { fail(err); }
  };
}
async function openRunEditor() {
  try {
    const { run } = await api('./run');
    if (!run) throw new Error('There is no configured run to edit.');
    openModal('Edit active flow',
      '<p class="muted">Edit instructions, criteria, and unfinished stages. Completed stages and their evidence are immutable. Changes apply before the next stage attempt.</p>' +
      '<label class="setting">Ordered stages JSON<textarea class="txt json" id="run-stages" spellcheck="false"></textarea></label>' +
      '<div class="controls"><div class="line"><button class="btn primary" id="run-edit-save">Apply flow revision</button><span class="msg" id="run-edit-msg" aria-live="polite"></span></div></div>');
    document.getElementById('run-stages').value = JSON.stringify(run.stages.map(({ id, title, instructions, completionCriterion }) => ({
      id, title, instructions, completionCriterion,
    })), null, 2);
    document.getElementById('run-edit-save').addEventListener('click', async () => {
      const message = document.getElementById('run-edit-msg');
      try {
        const stages = JSON.parse(document.getElementById('run-stages').value);
        const result = await api('./run', { method: 'POST', body: JSON.stringify({ action: 'edit', stages }) });
        lastState = { ...result, settings: lastState?.settings }; last = ''; paint(); closeModal();
      } catch (err) {
        message.textContent = err.message; message.className = 'msg err';
      }
    });
  } catch (err) {
    openModal('Edit active flow', '<p class="msg err">' + esc(err.message) + '</p>');
  }
}
async function runAction(action) {
  if (action === 'rollback') {
    openModal('Record production rollback',
      '<p class="muted">This only records a rollback already completed through your authorized process. It does not execute deployment or rollback commands.</p>' +
      '<label class="setting">Rollback verification evidence<textarea class="txt" id="rollback-evidence" maxlength="500" required></textarea></label>' +
      '<div class="controls"><div class="line"><button class="btn danger" id="rollback-save">Record rollback and stop</button><span class="msg" id="rollback-msg" aria-live="polite"></span></div></div>');
    document.getElementById('rollback-save').addEventListener('click', async () => {
      const message = document.getElementById('rollback-msg');
      try {
        const evidence = document.getElementById('rollback-evidence').value;
        const result = await api('./run', { method: 'POST', body: JSON.stringify({ action, evidence }) });
        lastState = { ...result, settings: lastState?.settings }; last = ''; paint(); closeModal();
      } catch (err) { message.textContent = err.message; message.className = 'msg err'; }
    });
    return;
  }
  if (action === 'save-as-configuration') {
    openModal('Save flow as configuration',
      '<div class="controls"><input class="txt" id="run-config-name" aria-label="Configuration name" placeholder="Configuration name" />' +
      '<div class="line"><button class="btn primary" id="run-config-save">Save</button><span class="msg" id="run-config-msg" aria-live="polite"></span></div></div>');
    document.getElementById('run-config-save').addEventListener('click', async () => {
      const message = document.getElementById('run-config-msg');
      try {
        await api('./run', { method: 'POST', body: JSON.stringify({
          action, name: document.getElementById('run-config-name').value,
        }) });
        await openConfigurations();
      } catch (err) { message.textContent = err.message; message.className = 'msg err'; }
    });
    return;
  }
  try {
    const result = await api('./run', { method: 'POST', body: JSON.stringify({ action }) });
    lastState = { ...result, settings: lastState?.settings }; last = ''; paint();
  } catch (err) {
    openModal('Configured run', '<p class="msg err">' + esc(err.message) + '</p>');
  }
}
async function openTemplates() {
  openModal('Mission templates', '<p class="muted">Loading templates…</p>');
  let list = [];
  try { list = (await api('./templates')).templates; } catch (e) { modalBody.innerHTML = '<p class="msg err">' + esc(e.message) + '</p>'; return; }
  const hasPlan = !!lastState?.exists && (lastState.steps?.length || 0) > 0;
  modalBody.innerHTML =
    (hasPlan ? '<div class="notice">Applying a template starts a new mission; the current one moves to Full Session.</div>' : '') +
    '<div class="controls"><input class="txt" id="tpl-mission" placeholder="Mission (optional; defaults to the template name)" aria-label="Mission" /></div>' +
    list.map((t) => '<div class="tpl"><div class="thead"><strong>' + esc(t.name) + (t.builtIn ? '' : ' <span class="badge pending">yours</span>') + '</strong><span>' +
      (t.builtIn ? '' : '<button class="btn danger" data-tpl-delete="' + esc(t.id) + '">Delete</button> ') +
      '<button class="btn primary" data-tpl-apply="' + esc(t.id) + '">Apply</button></span></div>' +
      '<div class="detail">' + t.steps.map((s, i) => (i + 1) + '. ' + esc(s)).join(' · ') + '</div></div>').join('') +
    (hasPlan ? '<h2>Save the current plan as a template</h2><div class="controls"><div class="line"><input class="txt" id="tpl-name" placeholder="Template name" aria-label="Template name" />' +
      '<button class="btn" id="tpl-save">Save</button></div></div>' : '') +
    '<div class="msg" id="tpl-msg" aria-live="polite"></div>';
  const msg = (text, ok) => { const m = document.getElementById('tpl-msg'); m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); };
  modalBody.onclick = async (e) => {
    const apply = e.target.closest('[data-tpl-apply]');
    const del = e.target.closest('[data-tpl-delete]');
    try {
      if (apply) {
        const next = await api('./templates', { method: 'POST', body: JSON.stringify({ action: 'apply', id: apply.dataset.tplApply, mission: document.getElementById('tpl-mission').value }) });
        lastState = { ...next, settings: lastState?.settings }; last = ''; sessionText = '';
        setScope('mission'); paint(); closeModal();
      } else if (del) {
        await api('./templates', { method: 'POST', body: JSON.stringify({ action: 'delete', id: del.dataset.tplDelete }) });
        openTemplates();
      } else if (e.target.id === 'tpl-save') {
        await api('./templates', { method: 'POST', body: JSON.stringify({ action: 'save', name: document.getElementById('tpl-name').value }) });
        openTemplates();
      }
    } catch (err) { msg(err.message, false); }
  };
}
document.getElementById('templates-btn').addEventListener('click', (e) => { e.stopPropagation(); openTemplates(); });
document.getElementById('configurations-btn').addEventListener('click', (e) => { e.stopPropagation(); openConfigurations(); });
async function openExport() {
  openModal('Export flow',
    '<div class="controls"><div class="line"><select class="txt" id="ex-scope" aria-label="Export scope"><option value="mission">Current Mission</option><option value="session"' +
    (scope === 'session' ? ' selected' : '') + '>Full Session</option></select>' +
    '<select class="txt" id="ex-format" aria-label="Export format"><option value="markdown">Markdown</option><option value="mermaid">Mermaid</option></select>' +
    '<button class="btn" id="ex-copy">Copy</button><button class="btn primary" id="ex-save">Save to session files</button></div>' +
    '<textarea class="txt" id="ex-text" readonly aria-label="Exported text"></textarea><div class="msg" id="ex-msg" aria-live="polite"></div></div>');
  const msg = (text, ok) => { const m = document.getElementById('ex-msg'); m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); };
  const params = () => ({ scope: document.getElementById('ex-scope').value, format: document.getElementById('ex-format').value });
  const load = async () => {
    try {
      const p = params();
      const out = await api('./export?scope=' + p.scope + '&format=' + p.format);
      document.getElementById('ex-text').value = out.text; msg('', true);
    } catch (e) { msg(e.message, false); }
  };
  document.getElementById('ex-scope').onchange = load;
  document.getElementById('ex-format').onchange = load;
  document.getElementById('ex-copy').onclick = async () => {
    const area = document.getElementById('ex-text');
    try { await navigator.clipboard.writeText(area.value); msg('Copied.', true); }
    catch { area.select(); try { document.execCommand('copy'); msg('Copied.', true); } catch { msg('Select the text and copy it manually.', false); } }
  };
  document.getElementById('ex-save').onclick = async () => {
    try {
      const out = await api('./export', { method: 'POST', body: JSON.stringify(params()) });
      msg('Saved to ' + out.file, true);
    } catch (e) { msg(e.message, false); }
  };
  load();
}
document.getElementById('export-btn').addEventListener('click', (e) => { e.stopPropagation(); openExport(); });

// ---- Settings ----
function setPanel(open) { panel.hidden = !open; gear.setAttribute('aria-expanded', String(open)); if (open) autoBox.focus(); }
gear.addEventListener('click', (e) => { e.stopPropagation(); setPanel(panel.hidden); });
panel.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => setPanel(false));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!panel.hidden) { setPanel(false); gear.focus(); }
  else if (!modal.hidden) closeModal();
  else closeDrawer();
});
autoBox.addEventListener('change', async () => {
  saving = true; autoBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ autoMissionFlow: autoBox.checked });
    autoBox.checked = !!saved.autoMissionFlow;
    status.textContent = 'Saved. Applies to all sessions.';
    last = ''; tick();
  } catch (e) {
    autoBox.checked = !autoBox.checked;
    status.textContent = 'Could not save the setting. Try again.';
  } finally { saving = false; autoBox.disabled = false; }
});
autoAnswerBox.addEventListener('change', async () => {
  saving = true; autoAnswerBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ autoAnswerRecommendedChoices: autoAnswerBox.checked });
    autoAnswerBox.checked = !!saved.autoAnswerRecommendedChoices;
    status.textContent = 'Saved. Applies to all sessions.';
    last = ''; tick();
  } catch (e) {
    autoAnswerBox.checked = !autoAnswerBox.checked;
    status.textContent = 'Could not save the setting. Try again.';
  } finally { saving = false; autoAnswerBox.disabled = false; }
});
decisionTimeoutBox.addEventListener('change', async () => {
  const previousTimeout = lastState?.settings?.decisionTimeoutSeconds || 60;
  const value = Number(decisionTimeoutBox.value);
  saving = true; decisionTimeoutBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ decisionTimeoutSeconds: value });
    if (lastState?.settings) lastState.settings.decisionTimeoutSeconds = saved.decisionTimeoutSeconds;
    decisionTimeoutBox.value = saved.decisionTimeoutSeconds;
    status.textContent = 'Saved. Applies to new decision prompts.';
    last = '';
  } catch (e) {
    decisionTimeoutBox.value = previousTimeout;
    status.textContent = 'Could not save the timeout. Enter a whole number from 1 to 86400.';
  } finally { saving = false; decisionTimeoutBox.disabled = false; }
});
supervisorModeBox.addEventListener('change', async () => {
  savingSupervisor = true; supervisorModeBox.disabled = true;
  try {
    const res = await fetch('./supervisor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Factory-Token': TOKEN },
      body: JSON.stringify({ mode: supervisorModeBox.value })
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || 'Could not save the supervisor mode.');
    lastState.supervisor = body;
    status.textContent = 'Supervisor mode saved for this session.';
    paint();
    last = '';
  } catch (e) {
    status.textContent = e.message || 'Could not save the supervisor mode.';
  } finally {
    savingSupervisor = false;
    supervisorModeBox.value = lastState?.supervisor?.mode || 'suggest';
    supervisorModeBox.disabled = !lastState?.supervisor;
  }
});
defaultViewBox.addEventListener('change', async () => {
  const previousDefault = lastState?.settings?.defaultView || 'list';
  saving = true; defaultViewBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ defaultView: defaultViewBox.value });
    if (lastState?.settings) lastState.settings.defaultView = saved.defaultView;
    setView(saved.defaultView);
    paint();
    status.textContent = 'Default saved. Applies to newly opened sessions.';
    last = '';
  } catch (e) {
    defaultViewBox.value = previousDefault;
    status.textContent = 'Could not save the default view. Try again.';
  } finally { saving = false; defaultViewBox.disabled = false; }
});
defaultScopeBox.addEventListener('change', async () => {
  const previousDefault = lastState?.settings?.defaultScope || 'mission';
  saving = true; defaultScopeBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ defaultScope: defaultScopeBox.value });
    if (lastState?.settings) lastState.settings.defaultScope = saved.defaultScope;
    defaultScopeBox.value = saved.defaultScope;
    setScope(saved.defaultScope);
    closeDrawer();
    paint();
    refreshSession();
    refreshDashboard(true);
    status.textContent = 'Default saved. Applies to newly opened sessions.';
    last = '';
  } catch (e) {
    defaultScopeBox.value = previousDefault;
    status.textContent = 'Could not save the default flow. Try again.';
  } finally { saving = false; defaultScopeBox.disabled = false; }
});
recommendedTimeoutBox.addEventListener('change', async () => {
  const previous = lastState?.settings?.recommendedOptionTimeoutSeconds ?? ${DEFAULT_SETTINGS.recommendedOptionTimeoutSeconds};
  if (!recommendedTimeoutBox.checkValidity()) {
    status.textContent = recommendedTimeoutBox.validationMessage;
    recommendedTimeoutBox.value = previous;
    return;
  }
  recommendedTimeoutBox.disabled = true;
  status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ recommendedOptionTimeoutSeconds: recommendedTimeoutBox.valueAsNumber });
    if (lastState?.settings) lastState.settings.recommendedOptionTimeoutSeconds = saved.recommendedOptionTimeoutSeconds;
    recommendedTimeoutBox.value = saved.recommendedOptionTimeoutSeconds;
    status.textContent = 'Saved. Applies to new plan approval prompts.';
    last = '';
  } catch (e) {
    recommendedTimeoutBox.value = previous;
    status.textContent = 'Could not save the recommended option timeout. Try again.';
  } finally { recommendedTimeoutBox.disabled = false; }
});
let last = '';
async function tick() {
  try {
    const res = await fetch('./state', { cache: 'no-store', headers: { 'X-Session-Factory-Token': TOKEN } });
    const text = await res.text();
    if (text !== last) {
      last = text;
      lastState = JSON.parse(text);
      if (!savingSupervisor) {
        supervisorModeBox.value = lastState.supervisor?.mode || 'suggest';
        supervisorModeBox.disabled = !lastState.supervisor;
      }
      recommendedDeadline = lastState.recommendedOptionDeadline;
      const initializeView = !viewInitialized && !!lastState.settings;
      if (lastState.settings) {
        autoBox.checked = !!lastState.settings.autoMissionFlow;
        if (!saving) autoAnswerBox.checked = !!lastState.settings.autoAnswerRecommendedChoices;
        if (!saving) decisionTimeoutBox.value = lastState.settings.decisionTimeoutSeconds || 60;
        if (!saving) defaultViewBox.value = lastState.settings.defaultView || 'list';
        if (!saving) defaultScopeBox.value = lastState.settings.defaultScope || 'mission';
        if (initializeView || (!recommendedTimeoutBox.disabled && document.activeElement !== recommendedTimeoutBox)) {
          recommendedTimeoutBox.value = lastState.settings.recommendedOptionTimeoutSeconds ?? ${DEFAULT_SETTINGS.recommendedOptionTimeoutSeconds};
          recommendedTimeoutBox.disabled = false;
        }
        if (initializeView) {
          setView(defaultViewBox.value);
          setScope(defaultScopeBox.value);
          viewInitialized = true;
          refreshSession();
          refreshDashboard(true);
        }
      }
      updateDecisionTimeoutStatus();
      if (scope === 'mission' || scope === 'factory' || initializeView) paint();
    }
  } catch (e) { /* extension may be reloading; keep last render */ }
}
tick();
setInterval(tick, 1500);
setInterval(updateDecisionTimeoutStatus, 1000);
setInterval(refreshSession, 1500);
setInterval(() => refreshDashboard(false), 5000);
// Keep "so far" durations fresh while nothing else changes.
setInterval(() => { if (scope !== 'dashboard' && (view === 'timeline' || selected) && !hasSelectionIn(document.body)) paint(); }, 30000);
</script>
</body>
</html>`;
}
