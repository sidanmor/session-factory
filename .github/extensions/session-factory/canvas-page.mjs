// Read-only canvas page. The server serves this static shell plus a JSON
// snapshot at ./state; the page polls the snapshot and renders it. There are
// no controls: the canvas only displays the mission flow.

export function renderPage() {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Mission flow</title>
<style>
  :root { color-scheme: light dark; --muted: #8b949e; --ok: #2da44e; --active: #0969da; --blocked: #cf222e; }
  body { font: 14px/1.45 system-ui, sans-serif; margin: 0; padding: 16px 20px; }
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
  .badge.active { color: var(--active); } .badge.done { color: var(--ok); } .badge.blocked { color: var(--blocked); } .badge.pending { color: var(--muted); }
  .detail { font-size: 12px; color: var(--muted); }
  .blocker { border-left: 3px solid var(--blocked); padding: 6px 10px; margin: 8px 0; }
  .activity { font-size: 12px; margin: 0; padding-left: 0; list-style: none; }
  .activity li { padding: 2px 0; display: block; }
  .kind { display: inline-block; width: 52px; color: var(--muted); }
</style>
</head>
<body>
<div id="root"><p class="muted">Loading mission flow…</p></div>
<script>
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const time = (iso) => { try { return new Date(iso).toLocaleTimeString(); } catch { return ""; } };
function render(s) {
  if (!s.exists) {
    return '<h1>Mission flow</h1><p class="muted">No mission yet. Ask Copilot to plan the session\\'s mission; the plan appears here.</p>';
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
  const activity = s.activity.slice(-12).reverse().map((a) =>
    '<li><span class="muted">' + esc(time(a.at)) + '</span> <span class="kind">' + esc(a.kind) + '</span>' + esc(a.text) + '</li>').join('');
  return '<h1>Mission</h1><p class="mission">' + esc(s.mission) + '</p>' +
    '<div><strong>' + s.progress.done + '/' + s.progress.total + '</strong> steps done</div>' +
    '<div class="bar"><div style="width:' + pct + '%"></div></div>' +
    '<div class="muted">Active: ' + active + (s.turn && s.turn.state === 'running' ? ' · turn in progress' : '') + '</div>' +
    turn + blocker + '<ol>' + steps + '</ol>' +
    '<h1>Activity</h1><ul class="activity">' + (activity || '<li class="muted">No activity yet.</li>') + '</ul>';
}
let last = '';
async function tick() {
  try {
    const res = await fetch('./state', { cache: 'no-store' });
    const text = await res.text();
    if (text !== last) { last = text; document.getElementById('root').innerHTML = render(JSON.parse(text)); }
  } catch (e) { /* extension may be reloading; keep last render */ }
}
tick();
setInterval(tick, 1500);
</script>
</body>
</html>`;
}
