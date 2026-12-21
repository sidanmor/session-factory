// Canvas page. The server serves this shell plus a JSON snapshot at ./state;
// the page polls the snapshot and renders it. The only control is the
// settings button (top right), which toggles automatic mission flow through
// a token-protected POST to ./settings. The mission flow itself is read-only.

export function renderPage(token) {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Mission flow</title>
<style>
  :root { color-scheme: light dark; --muted: var(--text-color-muted, #8b949e); --ok: #2da44e; --active: #0969da; --blocked: #cf222e;
          --bg: var(--background-color-default, Canvas); --border: var(--border-color-default, rgba(127,127,127,.35)); }
  body { font: 14px/1.45 var(--font-sans, system-ui, sans-serif); margin: 0; padding: 16px 20px; background: var(--bg); color: var(--text-color-default, CanvasText); }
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
  #root { padding-right: 36px; }
  .gear { position: fixed; top: 10px; right: 12px; width: 30px; height: 30px; border-radius: 6px; border: 1px solid var(--border);
          background: var(--bg); color: inherit; cursor: pointer; font-size: 16px; line-height: 1; z-index: 2; }
  .gear:hover, .gear[aria-expanded="true"] { border-color: var(--active); }
  .gear:focus-visible { outline: 2px solid var(--color-focus-outline, var(--active)); }
  .panel { position: fixed; top: 46px; right: 12px; width: 260px; padding: 12px; border: 1px solid var(--border); border-radius: 8px;
           background: var(--bg); box-shadow: 0 6px 20px rgba(0,0,0,.2); z-index: 2; }
  .panel[hidden] { display: none; }
  .panel h2 { font-size: 13px; margin: 0 0 8px; }
  .row { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; }
  .row input { margin-top: 3px; }
  .auto-tag { font-size: 11px; color: var(--muted); }
</style>
</head>
<body>
<button class="gear" id="gear" title="Session Factory settings" aria-label="Session Factory settings" aria-haspopup="true" aria-expanded="false" aria-controls="panel">⚙</button>
<div class="panel" id="panel" hidden role="dialog" aria-label="Session Factory settings">
  <h2>Session Factory settings</h2>
  <label class="row">
    <input type="checkbox" id="auto" />
    <span>Automatic mission flow
      <div class="muted">Open this canvas in every session, draft the mission from the chat, and have Copilot keep the plan updated on every prompt and answer.</div>
    </span>
  </label>
  <div class="muted" id="settings-status" aria-live="polite"></div>
</div>
<div id="root"><p class="muted">Loading mission flow…</p></div>
<script>
const TOKEN = ${JSON.stringify(token ?? "")};
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const time = (iso) => { try { return new Date(iso).toLocaleTimeString(); } catch { return ""; } };
function activityList(s) {
  const items = (s.activity || []).slice(-12).reverse().map((a) =>
    '<li><span class="muted">' + esc(time(a.at)) + '</span> <span class="kind">' + esc(a.kind) + '</span>' + esc(a.text) + '</li>').join('');
  return '<h1>Activity</h1><ul class="activity">' + (items || '<li class="muted">No activity yet.</li>') + '</ul>';
}
function render(s) {
  const auto = !!(s.settings && s.settings.autoMissionFlow);
  const tag = '<div class="auto-tag">Automatic mission flow: ' + (auto ? 'on' : 'off') + '</div>';
  if (!s.exists) {
    return '<h1>Mission flow</h1>' + tag + (auto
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
  const pct = s.progress.total ? Math.round((s.progress.done / s.progress.total) * 100) : 0;
  const active = s.activeStep ? 'Step ' + s.activeStep.number + ': ' + esc(s.activeStep.title) : 'none';
  const steps = s.steps.map((st) =>
    '<li class="' + esc(st.status) + '"><span class="muted">' + st.number + '.</span>' +
    '<div style="flex:1"><div class="title">' + esc(st.title) + '</div>' +
    (st.evidence ? '<div class="detail">Evidence: ' + esc(st.evidence) + '</div>' : '') +
    (st.note ? '<div class="detail">Note: ' + esc(st.note) + '</div>' : '') +
    '</div><span class="badge ' + esc(st.status) + '">' + esc(st.status) + '</span></li>').join('');
  const blocker = s.blocker
    ? '<div class="blocker"><strong>Blocked' + (s.blocker.step ? ' at step ' + s.blocker.step : '') + ':</strong> ' + esc(s.blocker.reason) + '</div>'
    : '';
  const turn = s.turn && s.turn.lastOutcome && s.turn.lastOutcome !== 'completed'
    ? '<div class="muted">Last turn: ' + esc(s.turn.lastOutcome) + '</div>' : '';
  return '<h1>Mission</h1>' + tag + '<p class="mission">' + esc(s.mission) + '</p>' +
    '<div><strong>' + s.progress.done + '/' + s.progress.total + '</strong> steps done</div>' +
    '<div class="bar"><div style="width:' + pct + '%"></div></div>' +
    '<div class="muted">Active: ' + active + (s.turn && s.turn.state === 'running' ? ' · turn in progress' : '') + '</div>' +
    turn + blocker + '<ol>' + steps + '</ol>' + activityList(s);
}
const gear = document.getElementById('gear');
const panel = document.getElementById('panel');
const autoBox = document.getElementById('auto');
const status = document.getElementById('settings-status');
let saving = false;
function setPanel(open) { panel.hidden = !open; gear.setAttribute('aria-expanded', String(open)); if (open) autoBox.focus(); }
gear.addEventListener('click', (e) => { e.stopPropagation(); setPanel(panel.hidden); });
panel.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => setPanel(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { setPanel(false); gear.focus(); } });
autoBox.addEventListener('change', async () => {
  saving = true; autoBox.disabled = true; status.textContent = 'Saving…';
  try {
    const res = await fetch('./settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Factory-Token': TOKEN },
      body: JSON.stringify({ autoMissionFlow: autoBox.checked }) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const saved = await res.json();
    autoBox.checked = !!saved.autoMissionFlow;
    status.textContent = 'Saved. Applies to all sessions.';
    last = ''; tick();
  } catch (e) {
    autoBox.checked = !autoBox.checked;
    status.textContent = 'Could not save the setting. Try again.';
  } finally { saving = false; autoBox.disabled = false; }
});
let last = '';
async function tick() {
  try {
    const res = await fetch('./state', { cache: 'no-store' });
    const text = await res.text();
    if (text !== last) {
      last = text;
      const s = JSON.parse(text);
      if (!saving && s.settings) autoBox.checked = !!s.settings.autoMissionFlow;
      document.getElementById('root').innerHTML = render(s);
    }
  } catch (e) { /* extension may be reloading; keep last render */ }
}
tick();
setInterval(tick, 1500);
</script>
</body>
</html>`;
}
