// Canvas page styles (the <style> block).
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const STYLES = `  :root { color-scheme: light dark; --muted: var(--text-color-muted, #8b949e); --ok: #2da44e; --active: #0969da; --blocked: #cf222e; --warn: #bf8700;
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
  .github-status { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; }
  .detail { font-size: 12px; color: var(--muted); }
  .sub-steps { margin: 6px 0 0 12px; padding-left: 8px; border-left: 1px solid var(--border); }
  .sub-steps li { padding: 2px 0; gap: 6px; }
  .meta { font-size: 11px; color: var(--muted); display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 2px; }
  .blocker, .notice, .stalled, .approval-box { border-radius: 8px; padding: 8px 12px; margin: 8px 0; border: 1px solid; }
  .blocker { border-color: color-mix(in srgb, var(--blocked) 45%, transparent); background: color-mix(in srgb, var(--blocked) 8%, transparent); }
  .notice { border-color: color-mix(in srgb, var(--active) 40%, transparent); background: color-mix(in srgb, var(--active) 7%, transparent); }
  .notice.link { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .stalled { border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 8%, transparent); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button.btn.chip-done { height: 20px; padding: 0 8px; border-radius: 10px; font-size: 11px; color: var(--ok); border-color: color-mix(in srgb, var(--ok) 55%, transparent); }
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
           background: var(--bg); box-shadow: 0 6px 20px rgba(0,0,0,.2); max-height: 80vh; overflow-y: auto; }
  .panel[hidden] { display: none; }
  .panel h2 { font-size: 13px; margin: 0 0 8px; }
  .row { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; }
  .row input { margin-top: 3px; }
  .setting { display: grid; gap: 4px; margin-top: 12px; font-size: 12px; }
  .setting select, .setting input { width: 100%; padding: 5px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: inherit; font: inherit; }
  #notification-settings input { box-sizing: border-box; }
  #notification-settings input[type="checkbox"] { width: auto; }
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
  .wf-node.skipped { border-style: dashed; }
  .wf-node.blocked { border-color: var(--blocked); box-shadow: 0 0 0 3px color-mix(in srgb, var(--blocked) 15%, transparent); }
  .wf-node.awaiting { border-color: var(--warn); box-shadow: 0 0 0 3px color-mix(in srgb, var(--warn) 15%, transparent); }
  .wf-node .evidence { margin-top: 4px; font-size: 12px; overflow-wrap: anywhere; }
  .wf-node .evidence.fail { color: var(--blocked); }
  .wf-node .evidence.ok { color: var(--muted); }
  .verify.ok { color: var(--ok); }
  .verify.fail { color: var(--blocked); }
  .verify.skip { color: var(--warn); }
  .verify-out { margin: 4px 0 0; padding: 6px 8px; max-height: 180px; overflow: auto; font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--surface); border-radius: 6px; }
  .wf-edge { height: 20px; border-left: 2px solid var(--border); position: relative; }
  .wf-edge::after { content: ""; position: absolute; bottom: -1px; left: -5px; border-left: 4px solid transparent; border-right: 4px solid transparent; border-top: 6px solid var(--border); }
  .wf-edge.done { border-left-color: var(--ok); } .wf-edge.done::after { border-top-color: var(--ok); }
  .wf-parallel { display: grid; grid-auto-columns: minmax(180px, 1fr); grid-auto-flow: column; gap: 8px; overflow-x: auto; width: 100%; }
  .wf-branch { display: flex; flex-direction: column; align-items: center; border-block: 2px solid var(--border); }
  .wf-branch .wf-node { flex: 1; align-self: stretch; width: auto; }
  .wf-join.done { border-color: var(--ok); color: var(--ok); }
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
  .tl-github { white-space: normal; margin-top: 2px; }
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
  .tl-row.tl-mission-step .tl-label { padding-left: 14px; }
  .tl-row.tl-mission-step.tl-child .tl-label { padding-left: 28px; }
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
  .hist-diff { margin: 6px 0 0; padding-left: 18px; font-size: 12px; }
  .hist-diff .hist-add { color: var(--ok); } .hist-diff .hist-del { color: var(--blocked); }
  .stage-chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0 2px; padding: 0; list-style: none; }
  .stage-chips li { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 11px; background: var(--surface); border: 1px solid var(--border); }
  .stage-chips li.custom { border-color: color-mix(in srgb, var(--warn) 60%, transparent); }
  .form-card { border: 1px solid var(--border); border-radius: 10px; padding: 4px 14px 14px; margin-top: 12px; background: var(--surface); }
  .empty { text-align: center; border: 1px dashed var(--border); border-radius: 10px; padding: 18px 16px; margin: 12px 0; }
  .empty p { margin: 0 0 10px; }
  .run-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
  .run-head h2 { margin: 0; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .run-comparison { width: 100%; border-collapse: collapse; table-layout: fixed; }
  .run-comparison th, .run-comparison td { padding: 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; border-bottom: 1px solid var(--border); }
  .run-comparison thead th:first-child { width: 20%; }
  .run-controls { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 4px; }
  .decision-timeouts { padding: 8px 12px; border-bottom: 1px solid var(--border); color: var(--warn); }
`;
