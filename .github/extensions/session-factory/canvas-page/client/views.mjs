// Views: activity, step details, nested sessions, list, graph, configured graph and timeline.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const VIEWS_SCRIPT = `function activityList(s) {
  const items = (s.activity || []).slice(-12).reverse().map((a) =>
    '<li><span class="muted">' + esc(time(a.at)) + '</span><span class="kind">' + esc(a.kind) + '</span>' + esc(a.text) + '</li>').join('');
  return '<h2>Activity</h2><ul class="activity">' + (items || '<li class="muted">No activity yet.</li>') + '</ul>';
}
function pageHead(title, extras = '', actions = '') {
  return '<div class="page-head"><div class="title-line"><h1>' + title + '</h1>' + extras + '</div>' +
    (actions ? '<div class="actions">' + actions + '</div>' : '') + '</div>';
}
function gitHubLabel(url) {
  return url.replace('https://github.com/', '').replace('/pull/', ' PR #').replace('/issues/', ' issue #');
}
function gitHubBadges(status) {
  if (!status) return '';
  const stateTone = { open: 'active', merged: 'done', closed: 'pending', unavailable: 'unavailable' };
  const checksTone = { passing: 'done', pending: 'waiting', failing: 'blocked' };
  const reviewLabel = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', REVIEW_REQUIRED: 'Review required' };
  const badge = (text, tone) => '<span class="badge ' + esc(tone) + '">' + esc(text) + '</span>';
  return badge(status.state === 'unavailable' ? 'Status unavailable' : status.state, stateTone[status.state]) +
    (status.checks ? badge('Checks ' + status.checks, checksTone[status.checks]) : '') +
    (status.review ? badge(reviewLabel[status.review], status.review === 'APPROVED' ? 'done' : 'waiting') : '');
}
function stepGitHubStatuses(st) {
  const statuses = (scope === 'session' ? sessionFlow : lastState)?.gitHubStatuses || {};
  return (st.artifacts?.links || []).map(({ value }) => statuses[value]
    ? '<span class="github-status">' + esc(gitHubLabel(value)) + ' ' + gitHubBadges(statuses[value]) + '</span>' : '').join(' ');
}
function stepMeta(st) {
  const bits = [];
  if (st.startedAt) bits.push('⏱ ' + duration(st.startedAt, st.finishedAt) + (st.finishedAt ? '' : ' so far'));
  const a = st.artifacts || {};
  if (a.files?.length) bits.push(a.files.length + ' file' + (a.files.length === 1 ? '' : 's'));
  if (a.commits?.length) bits.push(a.commits.length + ' commit' + (a.commits.length === 1 ? '' : 's'));
  if (a.links?.length) bits.push(a.links.length + ' link' + (a.links.length === 1 ? '' : 's'));
  const gitHub = stepGitHubStatuses(st);
  if (gitHub) bits.push(gitHub);
  if (st.children?.length) bits.push(st.children.length + ' nested session' + (st.children.length === 1 ? '' : 's'));
  if (waitingOnChild(st)) bits.push('<span class="badge waiting">waiting on child</span>');
  if ((st.idleTurns || 0) >= 3 && st.status === 'active') bits.push('<span class="badge stalled">stalled</span>');
  const chip = looksDoneChip(st);
  if (chip) bits.push(chip);
  return bits.length ? '<div class="meta">' + bits.join('<span>·</span>') + '</div>' : '';
}
// Non-binding completion hint: the extension never marks a step done. The chip
// only sends a [Session Flow] Verify request; it hides once clicked until a
// newer signal arrives.
const SIGNAL_LABELS = { tests: 'tests passed', push: 'pushed', 'pr-created': 'PR opened', 'pr-merged': 'PR merged' };
const confirmedSignals = new Set();
function signalKey(st) { return st.number + '@' + (st.signals?.at(-1)?.at || ''); }
function signalSummary(st) { return (st.signals || []).map((x) => SIGNAL_LABELS[x.kind] || x.kind).join(', '); }
function looksDoneChip(st) {
  if (st.status !== 'active' || !st.signals?.length || confirmedSignals.has(signalKey(st))) return '';
  return '<button class="btn chip-done" data-ask="verify" data-ask-step="' + st.number + '" data-signal-key="' + esc(signalKey(st)) +
    '" title="Signals: ' + esc(signalSummary(st)) + '. Asks Copilot to verify; the step is not marked done automatically.">✓ Looks done — confirm?</button>';
}
function verificationSummary(v) {
  if (!v) return '';
  if (v.skipped === 'awaiting-approval') return 'not run — awaiting approval';
  if (v.skipped === 'no-working-directory') return 'not run — no working directory';
  const status = v.timedOut ? 'timed out' : v.exitCode === null || v.exitCode === undefined ? 'failed to run' : 'exit ' + v.exitCode;
  return (v.ok ? '✓ passed' : '✗ failed') + ' · ' + status + ' · ' + ((Number(v.durationMs) || 0) / 1000).toFixed(1) + 's';
}
function verificationClass(v) { return v.ok ? 'ok' : v.skipped ? 'skip' : 'fail'; }
// Extension-run verify command and its latest result (exit code, output tail).
function verificationHtml(command, v, timeoutSeconds) {
  const stale = v && command && v.command !== command;
  return (command ? '<code>' + esc(command) + '</code> <span class="muted">timeout ' + Number(timeoutSeconds || 120) + 's</span>' : '') +
    (v && !stale
      ? '<div class="verify ' + verificationClass(v) + '">' + esc(verificationSummary(v)) +
        (v.at ? ' <span class="muted">' + esc(time(v.at)) + '</span>' : '') + '</div>' +
        (v.output ? '<pre class="verify-out">' + esc(v.output) + '</pre>' : '')
      : '<div class="muted">Not run yet. Session Factory runs it when this is marked done.</div>');
}
// Verify command, latest result and any pending repository approval on a configured stage node.
function stageVerifyHtml(stage) {
  if (stage.status === 'skipped') return stage.verify ? '<div class="detail muted">Verify not run: stage skipped.</div>' : '';
  const v = stage.verification && stage.verification.command === stage.verify ? stage.verification : null;
  return (stage.verify ? '<div class="detail">Verify: <code>' + esc(stage.verify) + '</code>' +
      (stage.verifyTimeoutSeconds ? ' <span class="muted">timeout ' + Number(stage.verifyTimeoutSeconds) + 's</span>' : '') +
      (v ? ' · <span class="verify ' + verificationClass(v) + '">' + esc(verificationSummary(v)) + '</span>' : '') + '</div>' +
      (v && !v.ok && !v.skipped && v.output ? '<pre class="verify-out">' + esc(v.output) + '</pre>' : '') : '') +
    (stage.verifyApproval === 'required'
      ? '<div class="detail verify skip">From <code>' + esc(stage.verifyApprovalSource) + '</code>: runs only after you approve <code>' + esc(stage.verifyApprovalCommand) + '</code>. ' +
        '<button class="btn" data-verify-approve="' + esc(stage.id) + '">Approve verify command</button></div>'
      : stage.verifyApproval === 'approved' ? '<div class="detail muted">Repository verify command approved.</div>' : '');
}
function stepDetail(st) {
  return (st.evidence ? '<div class="detail">Evidence: ' + esc(st.evidence) + '</div>' : '') +
    (st.verification ? '<div class="detail verify ' + verificationClass(st.verification) + '">Verify: ' + esc(verificationSummary(st.verification)) + '</div>' : '') +
    (st.note ? '<div class="detail">Note: ' + esc(st.note) + '</div>' : '') + stepMeta(st) +
    subStepList(st) + (st.children || []).map(childLine).join('');
}
function subStepSummary(st) {
  const p = st.subStepProgress;
  return p ? p.done + '/' + p.total + ' sub-steps done' : '';
}
function subStepList(st) {
  if (!st.subSteps?.length) return '';
  return '<div class="sub-steps"><div class="muted">' + subStepSummary(st) + '</div><ol aria-label="Sub-steps">' +
    st.subSteps.map((sub, i) =>
      '<li><span class="muted">' + st.number + '.' + (i + 1) + '</span><div>' + esc(sub.title) +
      (sub.evidence ? '<div class="detail">Evidence: ' + esc(sub.evidence) + '</div>' : '') +
      (sub.note ? '<div class="detail">Note: ' + esc(sub.note) + '</div>' : '') +
      '</div>' + childBadge(sub.status) + '</li>').join('') + '</ol></div>';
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
function conditionLabel(when) {
  switch (when.type) {
    case 'changedFiles': return 'files matching ' + when.glob + ' changed since the merge base with ' + when.base;
    case 'branch': return 'the branch matches ' + when.glob;
    case 'env': return when.name + ' is set';
    case 'file': return when.path + ' exists';
  }
  return 'unknown condition';
}
function configuredGraph(stages, currentStageId = null, retryHistory = []) {
  if (!stages?.length) return '<p class="muted">Select stages to preview the flow.</p>';
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const parts = ['<div class="node terminal done">Start</div>'];
  const currentGroup = byId.get(currentStageId)?.parallelGroup;
  const edge = (done) => '<div class="wf-edge' + (done ? ' done' : '') + '" aria-hidden="true"></div>';
  const settled = (stage) => ['done', 'skipped'].includes(stage.status);
  const node = (stage) => {
    const status = stage.manualApproval && stage.dispatchState === 'approval' ? 'awaiting' : (stage.status || 'pending');
    const failures = (retryHistory || []).filter((entry) => entry.fromStageId === stage.id).length;
    return '<div class="wf-node ' + esc(status) + '">' +
      '<div class="wf-head"><strong>' + esc(stage.title) + '</strong><span class="badge ' + esc(status === 'awaiting' ? 'pending' : status) + '">' +
      esc(status === 'awaiting' ? 'awaiting approval' : status) + '</span></div>' +
      (stage.summary ? '<div class="detail">' + esc(stage.summary) + '</div>' : '') +
      (stage.when ? '<div class="detail">Run when: ' + esc(conditionLabel(stage.when)) + '</div>' : '') +
      (stage.status !== 'skipped' && (stage.id === currentStageId || (currentGroup && stage.parallelGroup === currentGroup)) ? '<div class="detail">Current attempt ' + Number(stage.attempt || 0) +
        (stage.dispatchRevision ? ' · flow revision ' + stage.dispatchRevision : '') + '</div>' : '') +
      (stage.childSessionId ? '<button type="button" class="btn open-btn" data-open-session="' + esc(stage.childSessionId) + '">Open branch ↗</button>' : '') +
      (failures ? '<div class="detail">Failed ' + failures + ' time' + (failures === 1 ? '' : 's') + '; retry path active.</div>' : '') +
      (stage.status === 'done' && stage.evidence ? '<div class="evidence ok">✓ ' + esc(stage.evidence) + '</div>' : '') +
      (stage.status === 'skipped' && stage.skipReason ? '<div class="evidence">Skipped: ' + esc(stage.skipReason) + '</div>' : '') +
      (stage.status !== 'done' && stage.lastFailure ? '<div class="evidence fail">Last failure: ' + esc(stage.lastFailure.evidence) + '</div>' : '') +
      stageVerifyHtml(stage) +
      '</div>';
  };
  let reached = true;
  for (let index = 0; index < stages.length;) {
    const stage = stages[index++];
    parts.push(edge(reached));
    if (!stage.parallelGroup) {
      parts.push(node(stage));
      reached = settled(stage);
      continue;
    }
    const branches = [stage];
    while (stages[index]?.parallelGroup === stage.parallelGroup) branches.push(stages[index++]);
    const joined = branches.every(settled);
    parts.push('<div class="node terminal">Fan out: ' + esc(stage.parallelGroup) + '</div>', edge(reached),
      '<div class="wf-parallel">' + branches.map((branch) => '<div class="wf-branch">' +
        edge(reached) + node(branch) + edge(settled(branch)) + '</div>').join('') + '</div>',
      edge(joined), '<div class="node terminal wf-join' + (joined ? ' done' : '') + '">Join: all branches complete</div>');
    reached = joined;
  }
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
function stepTimelineRows(st, mission) {
  return [
    { ...st, mission, start: st.startedAt, end: st.finishedAt },
    ...(st.subSteps || []).map((sub, i) => ({
      ...sub, number: st.number + '.' + (i + 1), start: sub.startedAt, end: sub.finishedAt,
      mission, subStep: true, clickable: false,
    })),
  ];
}
function timelineView(rows, emptyText) {
  const started = rows.filter((r) => r.start);
  if (!started.length && !rows.some((r) => r.subStep)) return '<p class="muted">' + esc(emptyText) + '</p>';
  const now = Date.now();
  const t0 = started.length ? Math.min(...started.map((r) => +new Date(r.start))) : now;
  const t1 = Math.max(now, ...started.map((r) => +new Date(r.end || now)));
  const span = Math.max(1, t1 - t0);
  const body = rows.map((r) => {
    const slip = slipLabel(r, now);
    let bar = '<span class="muted" style="font-size:11px">' + (['done', 'skipped'].includes(r.status) ? 'no timing recorded' : 'not started') + '</span>';
    if (r.start) {
      const left = ((+new Date(r.start) - t0) / span) * 100;
      const width = ((+new Date(r.end || now) - +new Date(r.start)) / span) * 100;
      bar = '<div class="tl-track"><div class="tl-bar ' + esc(r.status) + '" style="left:' + left.toFixed(2) + '%;width:' + Math.max(0.8, width).toFixed(2) +
        '%" title="' + esc(stamp(r.start)) + ' → ' + esc(r.end ? stamp(r.end) : 'now') + ' (' + esc(duration(r.start, r.end)) + ')"></div></div>';
    }
    const classes = 'tl-row' + (r.child || r.subStep ? ' tl-child' : '') +
      (typeof r.mission === 'number' ? ' tl-mission-step' : '');
    const attrs = r.clickable === false ? ' class="' + classes + '"' : clickAttrs(r, r.mission).replace('class="clickable"', 'class="clickable ' + classes + '"');
    const label = subStepSummary(r);
    const gitHub = stepGitHubStatuses(r);
    return '<div' + attrs + '><div class="tl-label">' + (r.child ? '' : '<span class="muted">' + r.number + '.</span> ') + esc(r.title) +
      (r.child && r.id ? ' <button type="button" class="btn open-btn" data-open-session="' + esc(r.id) + '" aria-label="Open nested session ' + esc(r.title.replace(/^↳ /, '')) + '">Open ↗</button>' : '') +
      (r.subStep ? ' ' + childBadge(r.status) : '') +
      (r.start ? ' <span class="muted">' + esc(duration(r.start, r.end)) + '</span>' : '') +
      (slip ? ' <span class="badge stalled">' + esc(slip) + '</span>' : '') +
      (label ? '<div class="muted">' + label + '</div>' : '') +
      (gitHub ? '<div class="tl-github">' + gitHub + '</div>' : '') + '</div>' + bar + '</div>';
  }).join('');
  return '<div class="tl" aria-label="Timeline">' + body + '</div>' +
    (started.length ? '<div class="tl-axis"><span>' + esc(stamp(new Date(t0).toISOString())) + '</span><span>now</span></div>' : '');
}
`;
