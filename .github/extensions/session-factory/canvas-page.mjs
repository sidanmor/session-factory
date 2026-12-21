// Canvas page. The server serves this shell plus a JSON snapshot at ./state;
// the page polls the snapshot and renders it as a list or a graph flow. The
// toolbar switches flow scope and layout locally. Only settings are saved.

export function renderPage(token) {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Session Flow</title>
<style>
  :root { color-scheme: light dark; --muted: var(--text-color-muted, #8b949e); --ok: #2da44e; --active: #0969da; --blocked: #cf222e;
          --bg: var(--background-color-default, Canvas); --border: var(--border-color-default, rgba(127,127,127,.35)); }
  body { font: 14px/1.45 var(--font-sans, system-ui, sans-serif); margin: 0; padding: 0 20px 16px; background: var(--bg); color: var(--text-color-default, CanvasText); }
  h1 { font-size: 16px; margin: 0 0 4px; }
  .mission { font-size: 15px; margin: 0 0 12px; }
  .bar { height: 8px; border-radius: 4px; background: rgba(127,127,127,.25); overflow: hidden; margin: 4px 0 2px; }
  .bar > div { height: 100%; background: var(--ok); }
  .muted { color: var(--muted); font-size: 12px; }
  ol { padding-left: 0; list-style: none; margin: 12px 0; }
  li { display: flex; gap: 8px; padding: 6px 8px; border-radius: 6px; }
  li.active { outline: 2px solid var(--active); }
  li.done .title { text-decoration: line-through; color: var(--muted); }
  li.blocked { outline: 2px solid var(--blocked); }
  .badge { font-size: 11px; padding: 1px 6px; border-radius: 10px; border: 1px solid currentColor; white-space: nowrap; height: fit-content; }
  .badge.active { color: var(--active); } .badge.done { color: var(--ok); } .badge.blocked { color: var(--blocked); } .badge.pending, .badge.draft { color: var(--muted); }
  .detail { font-size: 12px; color: var(--muted); }
  .blocker { border-left: 3px solid var(--blocked); padding: 6px 10px; margin: 8px 0; }
  .notice { border-left: 3px solid var(--active); padding: 6px 10px; margin: 8px 0; }
  .activity { font-size: 12px; margin: 0; padding-left: 0; list-style: none; }
  .activity li { padding: 2px 0; display: block; }
  .kind { display: inline-block; width: 52px; color: var(--muted); }
  .auto-tag { font-size: 11px; color: var(--muted); }

  /* Toolbar: view switch + settings, pinned top right. */
  .toolbar { position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; padding: 10px 0 8px; background: var(--bg); }
  .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  .seg button { border: 0; background: transparent; color: inherit; padding: 4px 10px; font: inherit; font-size: 12px; cursor: pointer; }
  .seg button + button { border-left: 1px solid var(--border); }
  .seg button[aria-pressed="true"] { background: var(--active); color: var(--color-white, #fff); }
  .gear { width: 30px; height: 28px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: inherit; cursor: pointer; font-size: 16px; line-height: 1; }
  .gear:hover, .gear[aria-expanded="true"] { border-color: var(--active); }
  .seg button:focus-visible, .gear:focus-visible { outline: 2px solid var(--color-focus-outline, var(--active)); outline-offset: 1px; }
  .panel { position: absolute; top: 100%; right: 0; width: 260px; max-width: 100%; box-sizing: border-box; padding: 12px; border: 1px solid var(--border); border-radius: 8px;
           background: var(--bg); box-shadow: 0 6px 20px rgba(0,0,0,.2); }
  .panel[hidden] { display: none; }
  .panel h2 { font-size: 13px; margin: 0 0 8px; }
  .row { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; }
  .row input { margin-top: 3px; }
  .setting { display: grid; gap: 4px; margin-top: 12px; font-size: 12px; }
  .setting select { width: 100%; padding: 5px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: inherit; font: inherit; }

  /* Graph flow view: start node -> one node per step -> end node. */
  .flow { display: flex; flex-direction: column; align-items: center; margin: 14px 0 18px; }
  .node { width: min(100%, 360px); box-sizing: border-box; border: 2px solid var(--border); border-radius: 10px; padding: 8px 12px; background: var(--bg); }
  .node .nhead { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 2px; }
  .node .num { font-size: 11px; color: var(--muted); font-weight: 600; letter-spacing: .02em; }
  .node .ntitle { font-weight: 600; }
  .node.done { border-color: var(--ok); }
  .node.done .ntitle { color: var(--muted); }
  .node.active { border-color: var(--active); box-shadow: 0 0 0 4px color-mix(in srgb, var(--active) 22%, transparent); }
  .node.blocked { border-color: var(--blocked); box-shadow: 0 0 0 4px color-mix(in srgb, var(--blocked) 18%, transparent); }
  .node.terminal { width: auto; min-width: 140px; border-radius: 999px; text-align: center; padding: 6px 16px; font-size: 12px; font-weight: 600; }
  .node.terminal.done { color: var(--ok); }
  .edge { position: relative; width: 2px; height: 28px; background: var(--border); }
  .edge::after { content: ""; position: absolute; bottom: -1px; left: 50%; transform: translateX(-50%);
                 border-left: 6px solid transparent; border-right: 6px solid transparent; border-top: 7px solid var(--border); }
  .edge.done { background: var(--ok); } .edge.done::after { border-top-color: var(--ok); }
  .edge.todo { background: repeating-linear-gradient(to bottom, var(--border) 0 4px, transparent 4px 8px); }
  @media (prefers-reduced-motion: no-preference) {
    .node.active { animation: pulse 2s ease-in-out infinite; }
    @keyframes pulse { 50% { box-shadow: 0 0 0 7px color-mix(in srgb, var(--active) 10%, transparent); } }
  }
</style>
</head>
<body>
<div class="toolbar">
  <div class="seg" role="group" aria-label="Flow scope">
    <button type="button" data-scope="mission" aria-pressed="true">Current Mission</button>
    <button type="button" data-scope="session" aria-pressed="false">Full Session</button>
  </div>
  <div class="seg" role="group" aria-label="Session Flow view">
    <button type="button" id="view-list" data-view="list" aria-pressed="true">List</button>
    <button type="button" id="view-graph" data-view="graph" aria-pressed="false">Graph</button>
  </div>
  <button class="gear" id="gear" title="Session Factory settings" aria-label="Session Factory settings" aria-haspopup="true" aria-expanded="false" aria-controls="panel">⚙</button>
  <div class="panel" id="panel" hidden role="dialog" aria-label="Session Factory settings">
    <h2>Session Factory settings</h2>
    <label class="row">
      <input type="checkbox" id="auto" />
      <span>Automatic mission flow
        <div class="muted">Open this canvas in every session, draft the mission from the chat, and have Copilot keep the plan updated on every prompt and answer.</div>
      </span>
    </label>
    <label class="setting" for="default-view">Default view
      <select id="default-view">
        <option value="list">List</option>
        <option value="graph">Graph</option>
      </select>
    </label>
    <label class="setting" for="default-scope">Default flow
      <select id="default-scope">
        <option value="mission">Current Mission</option>
        <option value="session">Full Session</option>
      </select>
    </label>
    <div class="muted" id="settings-status" aria-live="polite"></div>
  </div>
</div>
<div id="root"><p class="muted">Loading session flow…</p></div>
<script>
const TOKEN = ${JSON.stringify(token ?? "")};
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const time = (iso) => { try { return new Date(iso).toLocaleTimeString(); } catch { return ""; } };
let view = 'list';
function activityList(s) {
  const items = (s.activity || []).slice(-12).reverse().map((a) =>
    '<li><span class="muted">' + esc(time(a.at)) + '</span> <span class="kind">' + esc(a.kind) + '</span>' + esc(a.text) + '</li>').join('');
  return '<h1>Activity</h1><ul class="activity">' + (items || '<li class="muted">No activity yet.</li>') + '</ul>';
}
function stepDetail(st) {
  return (st.evidence ? '<div class="detail">Evidence: ' + esc(st.evidence) + '</div>' : '') +
    (st.note ? '<div class="detail">Note: ' + esc(st.note) + '</div>' : '');
}
function listView(s, detail = stepDetail) {
  return '<ol>' + s.steps.map((st) =>
    '<li class="' + esc(st.status) + '"><span class="muted">' + st.number + '.</span>' +
    '<div style="flex:1"><div class="title">' + esc(st.title) + '</div>' + detail(st) +
    '</div><span class="badge ' + esc(st.status) + '">' + esc(st.status) + '</span></li>').join('') + '</ol>';
}
function graphView(s, detail = stepDetail, endLabel = 'Mission complete') {
  const allDone = s.progress.total > 0 && s.progress.done === s.progress.total;
  const parts = ['<div class="node terminal done" aria-label="Start">Start</div>'];
  s.steps.forEach((st, i) => {
    const reached = i === 0 || s.steps[i - 1].status === 'done';
    parts.push('<div class="edge ' + (reached ? 'done' : 'todo') + '" aria-hidden="true"></div>');
    parts.push('<div class="node ' + esc(st.status) + '" role="listitem" aria-label="Step ' + st.number + ', ' + esc(st.status) + ': ' + esc(st.title) + '">' +
      '<div class="nhead"><span class="num">STEP ' + st.number + '</span><span class="badge ' + esc(st.status) + '">' + esc(st.status) + '</span></div>' +
      '<div class="ntitle">' + esc(st.title) + '</div>' + detail(st) + '</div>');
  });
  parts.push('<div class="edge ' + (allDone ? 'done' : 'todo') + '" aria-hidden="true"></div>');
  parts.push('<div class="node terminal' + (allDone ? ' done' : '') + '">' + endLabel + (allDone ? ' ✓' : '') + '</div>');
  return '<div class="flow" role="list" aria-label="Session Flow graph">' + parts.join('') + '</div>';
}
function automaticTag(auto) {
  return '<div class="auto-tag">Automatic mission flow: ' + (auto ? 'on' : 'off') + '</div>';
}
function progressSummary({ progress, activeStep, turn }) {
  const { done, total } = progress;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const active = activeStep ? 'Step ' + activeStep.number + ': ' + esc(activeStep.title) : 'none';
  return '<div><strong>' + done + '/' + total + '</strong> steps done</div>' +
    '<div class="bar"><div style="width:' + pct + '%"></div></div>' +
    '<div class="muted">Active: ' + active + (turn?.state === 'running' ? ' · turn in progress' : '') + '</div>';
}
function render(s) {
  const auto = !!s.settings?.autoMissionFlow;
  const tag = automaticTag(auto);
  if (!s.exists) {
    return '<h1>Session Flow</h1>' + tag + (auto
      ? '<p class="muted">Waiting for the first prompt. Copilot will draft the mission from this chat and keep the plan updated automatically.</p>'
      : '<p class="muted">No mission yet. Ask Copilot to plan the session\\'s mission, or turn on automatic mission flow in settings (⚙).</p>');
  }
  if (s.draft || !s.steps.length) {
    return '<h1>Mission <span class="badge draft">draft</span></h1>' + tag + '<p class="mission">' + esc(s.mission) + '</p>' +
      '<div class="notice">' + (auto
        ? 'Drafted from this chat. Copilot will build the plan steps on its next turn.'
        : 'Drafted from this chat. Ask Copilot to plan the mission, or turn on automatic mission flow in settings (⚙).') + '</div>' +
      activityList(s);
  }
  const blocker = s.blocker
    ? '<div class="blocker"><strong>Blocked' + (s.blocker.step ? ' at step ' + s.blocker.step : '') + ':</strong> ' + esc(s.blocker.reason) + '</div>'
    : '';
  const turn = s.turn && s.turn.lastOutcome && s.turn.lastOutcome !== 'completed'
    ? '<div class="muted">Last turn: ' + esc(s.turn.lastOutcome) + '</div>' : '';
  return '<h1>Mission</h1>' + tag + '<p class="mission">' + esc(s.mission) + '</p>' +
    progressSummary(s) +
    turn + blocker + (view === 'graph' ? graphView(s) : listView(s)) + activityList(s);
}
function renderSession(s) {
  const missions = [...s.pastMissions, ...(s.currentMission ? [s.currentMission] : [])];
  const steps = missions.map((m, i) => {
    const current = m === s.currentMission;
    const complete = m.progress.total > 0 && m.progress.done === m.progress.total;
    return {
      number: i + 1,
      title: m.mission + (current ? ' (current)' : ''),
      status: m.blocker ? 'blocked' : complete ? 'done' : current ? 'active' : 'pending',
      mission: m,
    };
  });
  const detail = ({ mission: m }) => {
    const summary = m.draft ? 'Draft' : m.progress.done + '/' + m.progress.total + ' steps done';
    const blocker = m.blocker ? '<div class="detail">Blocker: ' + esc(m.blocker.reason) + '</div>' : '';
    return blocker + (m.steps.length
      ? '<details><summary class="detail">' + summary + '</summary>' + listView(m) + '</details>'
      : '<div class="detail">' + summary + '</div>');
  };
  const flow = { steps, progress: { done: steps.filter((st) => st.status === 'done').length, total: steps.length } };
  const history = s.requests.map((r) =>
    '<li><span class="muted">' + (r.at ? esc(new Date(r.at).toLocaleString()) + ' · ' : '') +
    '</span>' + esc(r.text) + '</li>').join('');
  return '<h1>Full Session</h1>' + automaticTag(s.settings.autoMissionFlow) +
    (s.currentMission ? '<p class="mission">Current mission: ' + esc(s.currentMission.mission) + '</p>' : '') +
    progressSummary(s) +
    (steps.length ? (view === 'graph' ? graphView(flow, detail, 'Latest mission') : listView(flow, detail))
      : '<p class="muted">No saved missions yet.</p>') +
    '<h1>Session requests</h1><p class="muted">Requests from the chat, including those without a saved plan.</p>' +
    '<ol class="activity">' + (history || '<li class="muted">No requests yet.</li>') + '</ol>';
}
const gear = document.getElementById('gear');
const panel = document.getElementById('panel');
const autoBox = document.getElementById('auto');
const defaultViewBox = document.getElementById('default-view');
const defaultScopeBox = document.getElementById('default-scope');
const status = document.getElementById('settings-status');
const viewButtons = Array.from(document.querySelectorAll('[data-view]'));
const scopeButtons = Array.from(document.querySelectorAll('[data-scope]'));
let saving = false;
let lastState = null;
let scope = 'mission';
let sessionFlow = null;
let sessionText = '';
let sessionError = '';
let fetchingSession = false;
let viewInitialized = false;
async function postSettings(patch) {
  const res = await fetch('./settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Factory-Token': TOKEN },
    body: JSON.stringify(patch) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
function paint() {
  const root = document.getElementById('root');
  if (scope === 'session') {
    root.innerHTML = sessionFlow ? renderSession(sessionFlow) : '<p class="muted">' +
      (sessionError || 'Loading full session flow…') + '</p>';
  } else {
    root.innerHTML = lastState ? render(lastState) : '<p class="muted">Loading session flow…</p>';
  }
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
function setView(next) {
  view = next === 'graph' ? 'graph' : 'list';
  viewButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
}
viewButtons.forEach((b) => b.addEventListener('click', async () => {
  if (b.dataset.view === view) return;
  setView(b.dataset.view); paint();
}));
scopeButtons.forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.scope === scope) return;
  scope = b.dataset.scope;
  scopeButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.scope === scope)));
  paint();
  refreshSession();
}));
function setScope(next) {
  scope = next === 'session' ? 'session' : 'mission';
  scopeButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.scope === scope)));
}
function setPanel(open) { panel.hidden = !open; gear.setAttribute('aria-expanded', String(open)); if (open) autoBox.focus(); }
gear.addEventListener('click', (e) => { e.stopPropagation(); setPanel(panel.hidden); });
panel.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => setPanel(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { setPanel(false); gear.focus(); } });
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
defaultViewBox.addEventListener('change', async () => {
  const previousDefault = lastState?.settings?.defaultView || 'list';
  const nextDefault = defaultViewBox.value;
  saving = true; defaultViewBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ defaultView: nextDefault });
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
  const nextDefault = defaultScopeBox.value;
  saving = true; defaultScopeBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ defaultScope: nextDefault });
    if (lastState?.settings) lastState.settings.defaultScope = saved.defaultScope;
    defaultScopeBox.value = saved.defaultScope;
    setScope(saved.defaultScope);
    paint();
    refreshSession();
    status.textContent = 'Default saved. Applies to newly opened sessions.';
    last = '';
  } catch (e) {
    defaultScopeBox.value = previousDefault;
    status.textContent = 'Could not save the default flow. Try again.';
  } finally { saving = false; defaultScopeBox.disabled = false; }
});
let last = '';
async function tick() {
  try {
    const res = await fetch('./state', { cache: 'no-store' });
    const text = await res.text();
    if (text !== last) {
      last = text;
      lastState = JSON.parse(text);
      const initializeView = !viewInitialized && !!lastState.settings;
      if (lastState.settings) {
        autoBox.checked = !!lastState.settings.autoMissionFlow;
        if (!saving) defaultViewBox.value = lastState.settings.defaultView || 'list';
        if (!saving) defaultScopeBox.value = lastState.settings.defaultScope || 'mission';
        if (initializeView) {
          setView(defaultViewBox.value);
          setScope(defaultScopeBox.value);
          viewInitialized = true;
        }
      }
      if (scope === 'mission' || initializeView) paint();
    }
  } catch (e) { /* extension may be reloading; keep last render */ }
}
tick();
setInterval(tick, 1500);
setInterval(refreshSession, 1500);
</script>
</body>
</html>`;
}
