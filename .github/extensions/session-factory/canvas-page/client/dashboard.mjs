// All Sessions and Team dashboards.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const DASHBOARD_SCRIPT = `function renderAnalytics(a) {
  const select = (label, key, choices) => {
    const selected = analyticsFilters[key];
    if (selected && !choices.some(([id]) => id === selected)) choices.push([selected, 'Unavailable']);
    const options = choices.map(([id, name]) => '<option value="' + esc(id) + '"' +
      (selected === id ? ' selected' : '') + '>' + esc(name) + '</option>').join('');
    return '<label class="setting">' + label + '<select data-analytics-filter="' + key + '"><option value="">All</option>' + options + '</select></label>';
  };
  const rate = (ratio, count, total) => ratio === null ? 'Not available' :
    Math.round(ratio * 100) + '% (' + count + '/' + total + ' missions)';
  const list = (rows, describe, empty) => rows.length
    ? '<ol class="activity">' + rows.map((row) => '<li>' + esc(row.title) + ' — ' + describe(row) + '</li>').join('') + '</ol>'
    : '<p class="muted">' + empty + '</p>';
  const average = (ms, count) => count ? esc(durationLabel(ms)) + ' (' + count + ' timed)' : 'Not available';
  const delta = a.averageEstimateDeltaMs;
  const comparison = delta === 0 ? 'matched estimate on average' :
    esc(durationLabel(Math.abs(delta))) + (delta > 0 ? ' over' : ' under') + ' estimate on average';
  return '<section class="summary" aria-labelledby="analytics-heading"><h2 id="analytics-heading">Analytics</h2>' +
    '<div class="meta">' + select('Repository', 'repository', a.repositories.map((repo) => [repo, repo])) +
    select('Mission template', 'template', a.templates.map((t) => [t.id, t.name])) + '</div>' +
    '<div aria-live="polite">' + (dashboardError
      ? '<p class="muted">' + esc(dashboardError) + '</p>'
      : analyticsPending ? '<p class="muted">Updating analytics…</p>'
      : '<div class="meta"><span>Average completed step: ' + average(a.averageStepDurationMs, a.timedSteps) +
        '</span><span>Average completed sub-step: ' + average(a.averageSubStepDurationMs, a.timedSubSteps) +
        '</span><span>Blocker rate: ' + rate(a.blockerRate, a.blocked, a.missions) +
        '</span><span>Mission completion rate: ' + rate(a.completionRate, a.completed, a.missions) + '</span></div>' +
        (a.estimatedSteps ? '<p class="detail">Actual vs. estimate: ' + comparison + ' (' +
          a.overEstimate + '/' + a.estimatedSteps + ' timed steps over estimate)</p>' : '') +
        '<h3>Most stalled or blocked step titles</h3>' +
        list(a.problemSteps, (row) => row.stalled + ' stalled, ' + row.blocked + ' blocked', 'No recorded stalled or blocked steps.') +
        '<h3>Configured-run retries by stage</h3>' +
        (analyticsFilters.template ? '<p class="muted">Configured runs are not linked to mission templates.</p>'
          : list(a.stageRetries, (row) => row.count + (row.count === 1 ? ' retry' : ' retries'), 'No recorded stage retries.'))) +
    '</div></section>';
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
    (d.analytics ? renderAnalytics(d.analytics) : '') +
    '<div class="cards">' + (cards || '<p class="muted">No sessions have a mission flow yet.</p>') + '</div>';
}

let team = null;
let teamError = '';
let loadingTeam = false;

function renderTeam() {
  const actions = '<button class="btn" type="button" data-team-refresh' + (loadingTeam ? ' disabled' : '') + '>Refresh</button>' +
    (team?.destination ? ' <button class="btn" type="button" data-team-preview>Publish summary</button>' : '');
  return pageHead('Team', '', actions) +
    '<p class="muted">Only manually published summaries appear here. Refresh reads configured sources and never publishes.</p>' +
    (loadingTeam ? '<p role="status">Loading Team summaries…</p>' : '') +
    (teamError ? '<p role="alert">' + esc(teamError) + '</p>' : '') +
    (team && !team.configured ? '<p>No Team sources configured. See Team dashboard in the Session Factory README.</p>' : '') +
    (team?.configured && !team.summaries.length ? '<p>No published Team summaries found.</p>' : '') +
    (team?.summaries.length ? '<div class="cards">' + team.summaries.map((item) =>
      '<article class="card"><h2>' + esc(item.mission) + '</h2><p class="muted">' + esc(item.publisher) +
      ' · ' + esc(stamp(item.publishedAt)) + '</p><p>' + item.progress.done + '/' + item.progress.total + ' steps done' +
      (item.blocked ? ' · Blocked' : '') + (item.stalled ? ' · Stalled' : '') + '</p>' +
      (item.activeStep ? '<p>Active: ' + item.activeStep.number + '. ' + esc(item.activeStep.title) +
        (item.activeStep.subStepProgress ? ' · ' + item.activeStep.subStepProgress.done + '/' +
          item.activeStep.subStepProgress.total + ' sub-steps done' : '') + '</p>' : '') +
      item.prLinks.map((url) => '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(url) + '</a>').join('<br>') +
      '</article>').join('') + '</div>' : '') +
    (team?.warnings.length ? '<ul>' + team.warnings.map((warning) => '<li>' + esc(warning) + '</li>').join('') + '</ul>' : '');
}

async function refreshTeam() {
  if (scope !== 'team' || loadingTeam) return;
  loadingTeam = true;
  team = null;
  teamError = '';
  paint();
  try { team = await api('./team'); }
  catch (e) { teamError = 'Could not load Team summaries: ' + e.message; }
  finally {
    loadingTeam = false;
    if (scope === 'team') paint();
  }
}

function openTeamPublish() {
  const active = lastState?.activeStep;
  openModal('Publish Team summary',
    '<p>Publishing to <strong>' + esc(team.destination) + '</strong> replaces your previous snapshot there, but history may remain. ' +
    'Anyone with the secret Gist link or access to the repository (everyone if public) can read it. Do not enter secrets or paste prompts.</p>' +
    '<form data-team-form><p><label>Mission label <input name="mission" required maxlength="120" autocomplete="off"></label></p>' +
    (active ? '<p><label>Active-step label <input name="activeStep" required maxlength="100" autocomplete="off"></label></p>' : '') +
    '<p><label><input type="checkbox" name="includePrLinks"> Include GitHub PR links from this mission</label></p>' +
    '<p class="muted">Also includes progress, active-step number and sub-step progress (if any), blocked/stalled flags and the snapshot time. ' +
    'Does not copy mission text, step titles, prompts, commands, evidence or blocker reasons.</p>' +
    '<button class="btn" type="submit">Preview summary</button><p role="status"></p></form>');
  const form = modalBody.querySelector('[data-team-form]');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const button = form.querySelector('button');
    const status = form.querySelector('[role=status]');
    button.disabled = true;
    try {
      const preview = await api('./team', { method: 'POST', body: JSON.stringify({
        action: 'preview', mission: data.get('mission'), activeStep: data.get('activeStep'),
        includePrLinks: data.has('includePrLinks'),
      }) });
      if (modal.hidden || !modalBody.contains(form)) return;
      modalBody.innerHTML = '<p>Review exactly what will be sent to <strong>' + esc(preview.destination) +
        '</strong>. Cancel by closing this dialog.</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere">' +
        esc(JSON.stringify(preview.summary, null, 2)) + '</pre>' +
        '<button class="btn" type="button" data-team-confirm>Confirm and publish</button><p role="status"></p>';
      const confirm = modalBody.querySelector('[data-team-confirm]');
      const result = modalBody.querySelector('[role=status]');
      confirm.focus();
      confirm.addEventListener('click', async () => {
        confirm.disabled = true;
        result.textContent = 'Publishing…';
        try {
          await api('./team', { method: 'POST', body: JSON.stringify({ action: 'publish', id: preview.id }) });
          result.textContent = 'Published.';
          refreshTeam();
        } catch (e) {
          result.textContent = 'Could not confirm publication: ' + e.message;
        }
      }, { once: true });
    } catch (e) {
      status.textContent = e.message;
      button.disabled = false;
    }
  });
}
`;
