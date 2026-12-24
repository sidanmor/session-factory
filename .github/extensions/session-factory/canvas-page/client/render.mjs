// Renderers: Current Mission, Session Factory (configured run) and Full Session pages.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const RENDER_SCRIPT = `function automaticTag(auto) {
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
function missionEta(mission) {
  const finish = projectedFinish(mission, Date.now());
  if (!mission?.steps.some((step) => step && !['done', 'skipped'].includes(step.status))) return '';
  return '<div class="muted" id="mission-eta">Projected finish: <span>' +
    (finish === null ? 'Not enough timing data' : esc(stamp(finish))) + '</span></div>';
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
          stage.completionCriterion !== current.completionCriterion ||
          stage.parallelGroup !== current.parallelGroup ||
          JSON.stringify(stage.when ?? null) !== JSON.stringify(current.when ?? null)) changes.push('Updated ' + current.title);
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
      (!active?.parallelGroup && active?.dispatchState === 'sent'
        ? (run.restartRequested ? '<button class="btn" disabled>Restart queued</button>' : '<button class="btn" data-run-action="restart">Restart stage</button>')
        : '') +
      '<button class="btn" data-run-action="pause">' + (run.pauseRequested ? 'Pausing…' : active?.parallelGroup ? 'Pause group' : 'Pause after stage') + '</button>' +
      '<button class="btn danger" data-run-action="stop">Stop</button>'
    : run.status === 'paused'
      ? '<button class="btn primary" data-run-action="resume">' + (active?.parallelGroup ? 'Resume / retry unfinished branches' : 'Resume / retry current stage') + '</button>' +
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
        '</div><div class="detail">Done when: ' + esc(stage.completionCriterion) + '</div>' +
        (stage.when !== undefined ? '<div class="detail">Run when: ' +
          esc(stage.when ? conditionLabel(stage.when) : 'always') + '</div>' : '') +
        (stage.verify ? '<div class="detail">Verify: <code>' + esc(stage.verify) + '</code></div>' : '') + '</div></li>').join('') +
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
    (stage?.parallelGroup ? ' · parallel group: ' + esc(stage.parallelGroup) : stage ? ' · stage: ' + esc(stage.title) : '') + '</span>' +
    '<button class="btn" data-goto-scope="factory">Open Session Factory</button></div>';
}
function renderFactory(s) {
  const run = s.run;
  const live = run && ['running', 'paused', 'awaiting_approval'].includes(run.status);
  const head = pageHead('Session Factory', '',
    (live ? '' : '<button class="btn primary" data-start-default>Start default configuration</button>') +
    '<button class="btn" data-open-configurations>Configurations</button>' +
    '<button class="btn" data-open-run-history>Run history</button>') +
    '<p class="sub">The full pipeline, from planning and implementation to deployment and validation. ' +
    'Session Factory runs stages in order and runs grouped branches in separate nested sessions.</p>';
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
  const alert = s.supervisor?.checkAlert;
  if (!recommendation && !alert) return '';
  return '<div class="summary"><strong>Session Supervisor</strong>' +
    (alert ? '<p><span class="badge blocked">Checks failing</span> Step ' + esc(alert.step) + ': ' + esc(alert.title) +
      ' (' + alert.links.map((url) => esc(gitHubLabel(url))).join(', ') + ')</p>' : '') +
    (recommendation?.step ? '<p>Step ' + esc(recommendation.step) + ': ' + esc(recommendation.title) + '</p>' : '') +
    (recommendation ? '<p>' + esc(recommendation.text) + '</p>' : '') +
    (recommendation?.detail ? '<div class="muted">' + esc(recommendation.detail) + '</div>' : '') + '</div>';
}
function workItemsPanel(s) {
  const wi = s.workItems;
  if (!wi) return '';
  const links = [];
  if (wi.github) {
    const label = 'GitHub ' + wi.github.repo + '#' + wi.github.number + ' (' + wi.github.mode + ')';
    links.push(String(wi.github.url || '').startsWith('https://github.com/') ? '<a href="' + esc(wi.github.url) + '" target="_blank" rel="noopener">' + esc(label) + '</a>' : esc(label));
  }
  if (wi.ado) links.push(esc('ADO ' + wi.ado.id + (wi.ado.state ? ' · ' + wi.ado.state : '')));
  return '<div class="summary work-items"><strong>Work items</strong> ' + links.join(' · ') +
    '<div class="muted">Last sync: ' + esc(wi.lastSyncAt ? new Date(wi.lastSyncAt).toLocaleTimeString() : 'never') + '</div>' +
    (wi.lastError ? '<div class="blocker">' + esc(wi.lastError) + '</div>' : '') +
    (wi.hints || []).map((h) => '<div class="notice">External hint (not applied): ' + esc(h.text) + '</div>').join('') + '</div>';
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
  const readOnly = s.readOnly
    ? '<div class="blocker"><strong>Read-only:</strong> this mission flow was saved by a newer Session Factory (schema v' + esc(s.schemaVersion) + '). Update the extension to change it.</div>'
    : '';
  const body = view === 'graph' ? graphView(s)
    : view === 'timeline' ? timelineView(s.steps.flatMap((st) => [...stepTimelineRows(st), ...(st.children || []).map(childRow)]), 'No step has started yet.')
    : listView(s);
  return pageHead('Current Mission', tag) + factory +
    '<div class="summary"><p class="mission">' + esc(s.mission) + '</p>' + progressSummary(s) + missionEta(s) + '</div>' +
    readOnly + turn + blocker + supervisorPanel(s) + workItemsPanel(s) + stalledBanner(s.stalledStep) + nestedStrip(s) +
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
    : view === 'timeline' ? timelineView(steps.flatMap((row) => [
        row, ...row.mission.steps.filter((st) => st.subSteps?.length).flatMap((st) => stepTimelineRows(st, row.index)),
        ...missionChildren(row.mission).map(childRow),
      ]), 'No mission has started yet.')
    : listView(flow, detail);
  return pageHead('Full Session', automaticTag(s.settings.autoMissionFlow)) +
    '<p class="sub">Every mission saved in this session, oldest first, and the requests that led to them.</p>' +
    '<div class="summary">' + (s.currentMission ? '<p class="mission"><span class="muted">Current mission</span><br>' + esc(s.currentMission.mission) + '</p>' : '') +
    progressSummary(s) + missionEta(s.currentMission) + '</div>' + stalledBanner(s.stalledStep) + body +
    '<h2>Session requests</h2><p class="muted">Requests from the chat, including those without a saved plan.</p>' +
    '<ol class="activity">' + (history || '<li class="muted">No requests yet.</li>') + '</ol>';
}
`;
