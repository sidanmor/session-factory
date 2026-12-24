// Polling loop: tick() and refresh intervals.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.
import { DEFAULT_SETTINGS } from "../../settings.mjs";

export function pollScript() {
    return `let last = '';
async function tick() {
  try {
    const res = await fetch('./state', { cache: 'no-store', headers: { 'X-Session-Factory-Token': TOKEN } });
    const text = await res.text();
    if (text !== last) {
      last = text;
      lastState = JSON.parse(text);
      if (!savingSupervisor) {
        supervisorModeBox.value = lastState.supervisor?.mode || 'suggest';
        supervisorModeBox.disabled = !lastState.supervisor;
      }
      recommendedDeadline = lastState.recommendedOptionDeadline;
      const initializeView = !viewInitialized && !!lastState.settings;
      if (lastState.settings) {
        syncNotificationSettings(lastState.settings);
        autoBox.checked = !!lastState.settings.autoMissionFlow;
        if (!saving) autoAnswerBox.checked = !!lastState.settings.autoAnswerRecommendedChoices;
        if (!saving) decisionTimeoutBox.value = lastState.settings.decisionTimeoutSeconds || 60;
        if (!saving) defaultViewBox.value = lastState.settings.defaultView || 'list';
        if (!saving) defaultScopeBox.value = lastState.settings.defaultScope || 'mission';
        if (initializeView || (!recommendedTimeoutBox.disabled && document.activeElement !== recommendedTimeoutBox)) {
          recommendedTimeoutBox.value = lastState.settings.recommendedOptionTimeoutSeconds ?? ${DEFAULT_SETTINGS.recommendedOptionTimeoutSeconds};
          recommendedTimeoutBox.disabled = false;
        }
        if (initializeView) {
          setView(defaultViewBox.value);
          setScope(defaultScopeBox.value);
          viewInitialized = true;
          refreshSession();
          refreshDashboard(true);
          refreshTeam();
        }
      }
      updateDecisionTimeoutStatus();
      if (scope === 'mission' || scope === 'factory' || initializeView) paint();
    }
  } catch (e) { /* extension may be reloading; keep last render */ }
}
tick();
setInterval(tick, 1500);
setInterval(updateDecisionTimeoutStatus, 1000);
setInterval(refreshSession, 1500);
setInterval(() => refreshDashboard(false), 5000);
// Keep "so far" durations fresh while nothing else changes.
setInterval(() => {
  if (!['mission', 'session'].includes(scope) || hasSelectionIn(document.body)) return;
  if (view === 'timeline' || selected) paint();
  else {
    const eta = root.querySelector('#mission-eta span');
    const finish = projectedFinish(scope === 'session' ? sessionFlow?.currentMission : lastState, Date.now());
    if (eta && finish !== null) eta.textContent = stamp(finish);
  }
}, 30000);
`;
}
