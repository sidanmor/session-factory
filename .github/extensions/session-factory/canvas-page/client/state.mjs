// Page state: DOM references, mutable state, paint(), refreshes and view/scope switching.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const STATE_SCRIPT = `const gear = document.getElementById('gear');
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
let dashboardRequest = 0;
let analyticsPending = false;
const analyticsFilters = { repository: '', template: '' };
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
  viewSeg.hidden = scope === 'dashboard' || scope === 'factory' || scope === 'team';
  if (scope === 'session') {
    root.innerHTML = sessionFlow ? renderSession(sessionFlow) : '<p class="muted">' + (sessionError || 'Loading full session flow…') + '</p>';
  } else if (scope === 'dashboard') {
    const filterFocus = document.activeElement?.dataset.analyticsFilter;
    root.innerHTML = dashboard ? renderDashboard(dashboard) : '<p class="muted">' + esc(dashboardError || 'Scanning sessions…') + '</p>';
    if (filterFocus) root.querySelector('[data-analytics-filter="' + filterFocus + '"]')?.focus();
  } else if (scope === 'team') {
    root.innerHTML = renderTeam();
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
async function refreshDashboard(force = false, filterChanged = false) {
  if (scope !== 'dashboard') return;
  if (!force && !filterChanged && (analyticsPending || Date.now() - dashboardAt < 15000)) return;
  dashboardAt = Date.now();
  const request = ++dashboardRequest;
  const params = new URLSearchParams(Object.entries(analyticsFilters).filter(([, value]) => value));
  if (force) params.set('force', '1');
  if (filterChanged) {
    analyticsPending = true;
    dashboardError = '';
    paint();
  }
  try {
    const next = await api('./dashboard' + (params.size ? '?' + params : ''));
    if (request !== dashboardRequest) return;
    const hadError = !!dashboardError;
    dashboardError = '';
    const changed = !dashboard || JSON.stringify(next.sessions) !== JSON.stringify(dashboard.sessions) ||
      JSON.stringify(next.analytics) !== JSON.stringify(dashboard.analytics);
    dashboard = next;
    if (!force && !changed && !analyticsPending && !hadError) return;
  } catch (e) {
    if (request !== dashboardRequest) return;
    dashboardError = 'Could not scan sessions: ' + e.message;
  }
  analyticsPending = false;
  if (scope === 'dashboard' && (force || filterChanged || !hasSelectionIn(root))) paint();
}
root.addEventListener('change', (e) => {
  const key = e.target.dataset.analyticsFilter;
  if (key !== 'repository' && key !== 'template') return;
  analyticsFilters[key] = e.target.value;
  refreshDashboard(false, true);
});
function hasSelectionIn(el) {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && el.contains(sel.anchorNode);
}
function setView(next) {
  view = ['graph', 'timeline'].includes(next) ? next : 'list';
  viewButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
}
function setScope(next) {
  scope = ['session', 'factory', 'dashboard', 'team'].includes(next) ? next : 'mission';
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
  refreshTeam();
}));

`;
