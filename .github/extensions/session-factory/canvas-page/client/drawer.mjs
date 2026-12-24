// Step details drawer: info, Ask Copilot controls, activation handlers and opening sessions.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

import { MAX_ESTIMATE_MINUTES } from "../../schema.mjs";

export const DRAWER_SCRIPT = `// ---- Step details drawer ----
function selectedStep() {
  if (!selected) return null;
  if (selected.mission === null) {
    const st = lastState?.steps?.[selected.step - 1];
    return st ? { step: { number: selected.step, ...st }, current: true, mission: lastState.mission, startedAt: lastState.startedAt } : null;
  }
  const missions = sessionFlow ? sessionMissions(sessionFlow) : [];
  const m = missions[selected.mission];
  const st = m?.steps?.[selected.step - 1];
  return st ? { step: st, current: m === sessionFlow.currentMission, mission: m.mission, startedAt: m.startedAt } : null;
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
  const slip = slipLabel(st, Date.now());
  const statuses = (selected.mission === null ? lastState : sessionFlow)?.gitHubStatuses || {};
  const kv = [
    ['Status', '<span class="badge ' + esc(st.status) + '">' + esc(st.status) + '</span>' + ((st.idleTurns || 0) >= 3 && st.status === 'active' ? ' <span class="badge stalled">stalled ' + st.idleTurns + ' turns</span>' : '')],
    ['Mission', esc(mission)],
    ['Started', st.startedAt ? esc(stamp(st.startedAt)) : '<span class="muted">not started</span>'],
    ['Finished', st.finishedAt ? esc(stamp(st.finishedAt)) : '<span class="muted">—</span>'],
    ['Estimate', st.estimateMinutes ? esc(st.estimateMinutes) + ' min' : '<span class="muted">Not set</span>'],
    ['Actual duration', st.startedAt ? esc(duration(st.startedAt, st.finishedAt)) + (st.finishedAt ? '' : ' so far') +
      (slip ? ' <span class="badge stalled">' + esc(slip) + '</span>' : '') : '<span class="muted">—</span>'],
    ['Updated', esc(stamp(st.updatedAt))],
  ];
  if (st.prompt) kv.push(['Prompt', esc(st.prompt.text) + ' <span class="muted">' + esc(time(st.prompt.at)) + '</span>']);
  if (st.reply) kv.push(['Last reply', esc(st.reply.text) + ' <span class="muted">' + esc(time(st.reply.at)) + '</span>']);
  if (st.evidence) kv.push(['Evidence', esc(st.evidence)]);
  if (st.verify || st.verification) kv.push(['Verification', verificationHtml(st.verify, st.verification, st.verifyTimeoutSeconds)]);
  if (st.priorEvidence?.length) kv.push(['Earlier evidence', st.priorEvidence.map((e) => esc(e.evidence) + ' <span class="muted">(was ' + esc(e.status) + ', replaced in revision ' + esc(e.revision) + ')</span>').join('<br>')]);
  if (st.note) kv.push(['Note', esc(st.note)]);
  if (st.signals?.length) kv.push(['Completion signals', st.signals.map((x) => esc(SIGNAL_LABELS[x.kind] || x.kind) + ' <code>' + esc(x.detail || '') + '</code> <span class="muted">' + esc(time(x.at)) + '</span>').join('<br>') +
    (st.status === 'active' ? '<div class="muted">Hints only — use Verify this step to confirm.</div>' : '')]);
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
    subStepList(st) +
    (kids ? '<h2>Nested sessions (' + st.children.length + ')</h2>' + kids : '') +
    artifactList('Files changed', a.files, (v) => '<code>' + esc(v) + '</code>') +
    artifactList('Commits', a.commits, commitLinks) +
    artifactList('Links', a.links, (v) => '<span class="github-status"><a href="' + esc(v) +
      '" target="_blank" rel="noopener">' + esc(v.replace('https://github.com/', '')) + '</a>' + gitHubBadges(statuses[v]) + '</span>') +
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
    ((selected.mission === null ? lastState : sessionFlow)?.readOnly ? '' : '<form class="line controls"><div class="line">' +
      '<label>Estimate (minutes) <input name="estimateMinutes" type="number" min="1" max="${MAX_ESTIMATE_MINUTES}" step="1" value="' + esc(st.estimateMinutes) + '"></label>' +
      '<button class="btn" type="submit">Save estimate</button></div>' +
      '<div class="muted">Leave blank to clear the estimate.</div><div role="status"></div></form>') +
    '<h2>Ask Copilot</h2><div class="line controls"><div class="line">' +
      '<button class="btn" data-ask="continue" data-ask-step="' + st.number + '">Continue this step</button>' +
      '<button class="btn" data-ask="verify" data-ask-step="' + st.number + '">Verify this step</button>' +
      '<button class="btn" data-ask="explain" data-ask-step="' + st.number + '">Explain status</button>' +
      '<button class="btn" data-ask="nested" data-ask-step="' + st.number + '" title="Copilot opens a nested session for this step and continues the flow when it reports back">Start in nested session</button></div>' +
      '<div class="muted">Sends a message to this chat as you.</div></div>';
  const form = drawerControls.querySelector('form');
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = form.elements.estimateMinutes;
    const button = form.querySelector('button');
    const status = form.querySelector('[role="status"]');
    const estimateMinutes = input.value ? input.valueAsNumber : null;
    input.disabled = button.disabled = true;
    status.textContent = 'Saving…';
    try {
      await api('./step-estimate', { method: 'POST', body: JSON.stringify({
        step: st.number, title: st.title, missionStartedAt: found.startedAt, estimateMinutes,
      }) });
      status.textContent = 'Estimate saved.';
      await (scope === 'session' ? refreshSession() : tick());
    } catch (e) {
      status.textContent = 'Could not save estimate: ' + e.message;
    } finally {
      input.disabled = button.disabled = false;
    }
  });
}
function openDrawer(mission, step) {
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
    if (button?.dataset.signalKey) confirmedSignals.add(button.dataset.signalKey);
  } catch (e) {
    if (button) { button.textContent = 'Failed: ' + e.message; button.disabled = false; }
  }
}
function handleActivate(target) {
  const askBtn = target.closest('[data-ask]');
  if (askBtn) { ask(askBtn.dataset.ask, askBtn.dataset.askStep, askBtn); return true; }
  if (target.closest('[data-open-configurations]')) { openConfigurations(); return true; }
  if (target.closest('[data-open-run-history]')) { openRunHistory(); return true; }
  const startDefault = target.closest('[data-start-default]');
  if (startDefault) { startDefaultConfiguration(startDefault); return true; }
  const gotoScope = target.closest('[data-goto-scope]');
  if (gotoScope) { setScope(gotoScope.dataset.gotoScope); closeDrawer(); paint(); return true; }
  if (target.closest('[data-run-edit]')) { openRunEditor(); return true; }
  const verifyApproveButton = target.closest('[data-verify-approve]');
  if (verifyApproveButton) { approveVerify(verifyApproveButton.dataset.verifyApprove); return true; }
  const runActionButton = target.closest('[data-run-action]');
  if (runActionButton) { runAction(runActionButton.dataset.runAction); return true; }
  if (target.closest('[data-run-save]')) { runAction('save-as-configuration'); return true; }
  if (target.closest('[data-open-templates]')) { openTemplates(); return true; }
  if (target.closest('[data-rescan]')) { refreshDashboard(true); return true; }
  if (target.closest('[data-team-refresh]')) { refreshTeam(); return true; }
  if (target.closest('[data-team-preview]')) { openTeamPublish(); return true; }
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

`;
