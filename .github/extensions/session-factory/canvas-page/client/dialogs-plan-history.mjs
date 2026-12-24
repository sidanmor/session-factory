// Dialogs: plan history with per-revision diffs, Undo last change and Restore this revision.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.

export const DIALOGS_PLAN_HISTORY_SCRIPT = `function planHistoryDiff(d) {
  if (!d) return '<li class="muted">First recorded revision</li>';
  const items = [];
  if (d.mission) items.push('<li>Mission: <s>' + esc(d.mission.from || '—') + '</s> → ' + esc(d.mission.to || '—') + '</li>');
  for (const t of d.added) items.push('<li class="hist-add">+ Added: ' + esc(t) + '</li>');
  for (const t of d.removed) items.push('<li class="hist-del">− Removed: ' + esc(t) + '</li>');
  for (const r of d.renamed) items.push('<li>✎ Renamed: ' + esc(r.from) + ' → ' + esc(r.to) + '</li>');
  for (const c of d.statusChanged) items.push('<li>' + esc(c.title) + ': <span class="badge ' + esc(c.from) + '">' + esc(c.from) + '</span> → <span class="badge ' + esc(c.to) + '">' + esc(c.to) + '</span></li>');
  const estimateLabel = (minutes) => minutes == null ? 'Not set' : esc(minutes) + ' min';
  for (const c of d.estimateChanged ?? []) items.push('<li>Estimate for ' + esc(c.title) + ': ' + estimateLabel(c.from) + ' → ' + estimateLabel(c.to) + '</li>');
  if (d.reordered) items.push('<li>Steps reordered</li>');
  if (d.blocker) items.push('<li>Blocker: ' + (d.blocker.to ? esc(d.blocker.to.reason) : 'cleared') + '</li>');
  return items.join('') || '<li class="muted">No visible change</li>';
}
const PLAN_HISTORY_SOURCES = { agent: 'Copilot (tool)', user: 'You (canvas)', system: 'Session Factory' };
function planHistoryStep(s) {
  return '<li><span class="badge ' + esc(s.status) + '">' + esc(s.status) + '</span> ' + esc(s.title) +
    (s.evidence ? ' <span class="muted">— ' + esc(s.evidence) + '</span>' : '') +
    (s.subSteps?.length ? '<ol>' + s.subSteps.map(planHistoryStep).join('') + '</ol>' : '') + '</li>';
}
async function openPlanHistory() {
  openModal('Plan history', '<p class="muted">Loading plan history…</p>');
  let h;
  try { h = await api('./plan-history'); } catch (e) { modalBody.innerHTML = '<p class="msg err">' + esc(e.message) + '</p>'; return; }
  const revisions = h.revisions || [];
  if (!revisions.length) { modalBody.innerHTML = '<p class="muted">No plan revisions recorded yet for the current mission.</p>'; return; }
  modalBody.innerHTML =
    '<div class="controls"><div class="line"><button class="btn primary" id="hist-undo"' + (revisions.length < 2 ? ' disabled' : '') + '>Undo last change</button>' +
    '<span class="muted">Undo and restore add a new revision; earlier revisions and evidence are kept.</span></div></div>' +
    '<div class="msg" id="hist-msg" aria-live="polite"></div>' +
    revisions.map((r) => '<div class="tpl' + (r.isCurrent ? ' is-default' : '') + '"><div class="thead"><strong>Revision ' + esc(r.revision) +
      (r.isCurrent ? ' <span class="badge active">current</span>' : '') + '</strong><span>' +
      (r.isCurrent ? '' : '<button class="btn" data-hist-restore="' + esc(r.revision) + '">Restore this revision</button>') + '</span></div>' +
      '<div class="detail muted">' + esc(stamp(r.at)) + ' · ' + esc(PLAN_HISTORY_SOURCES[r.source] || r.source) + ' · ' + esc(r.summary || r.action) + '</div>' +
      '<ul class="hist-diff">' + planHistoryDiff(r.diff) + '</ul>' +
      '<details><summary>' + r.steps.length + ' steps</summary><ol>' + r.steps.map(planHistoryStep).join('') + '</ol></details></div>').join('') +
    ((h.retiredSteps || []).length ? '<h2>Removed steps kept for evidence</h2>' + h.retiredSteps.map((s) => '<div class="detail"><span class="badge ' + esc(s.status) + '">' + esc(s.status) + '</span> ' +
      (s.parentTitle ? esc(s.parentTitle) + ' › ' : '') + esc(s.title) + (s.evidence ? ' <span class="muted">— ' + esc(s.evidence) + '</span>' : '') + '</div>').join('') : '');
  const apply = async (payload) => {
    try {
      const next = await api('./plan-history', { method: 'POST', body: JSON.stringify(payload) });
      lastState = { ...lastState, ...next, settings: lastState?.settings }; last = ''; paint();
      openPlanHistory();
    } catch (err) { const m = document.getElementById('hist-msg'); m.textContent = err.message; m.className = 'msg err'; }
  };
  modalBody.onclick = (e) => {
    const restore = e.target.closest('[data-hist-restore]');
    if (restore) apply({ action: 'restore', revision: Number(restore.dataset.histRestore) });
    else if (e.target.id === 'hist-undo') apply({ action: 'undo' });
  };
}
document.getElementById('plan-history-btn').addEventListener('click', (e) => { e.stopPropagation(); openPlanHistory(); });
`;
