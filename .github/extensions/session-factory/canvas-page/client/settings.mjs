// Settings panel (⚙) and global keyboard handling.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.
import { DEFAULT_SETTINGS } from "../../settings.mjs";

export function settingsScript() {
    return `// ---- Settings ----
function setPanel(open) { panel.hidden = !open; gear.setAttribute('aria-expanded', String(open)); if (open) autoBox.focus(); }
gear.addEventListener('click', (e) => { e.stopPropagation(); setPanel(panel.hidden); });
panel.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => setPanel(false));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!panel.hidden) { setPanel(false); gear.focus(); }
  else if (!modal.hidden) closeModal();
  else closeDrawer();
});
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
autoAnswerBox.addEventListener('change', async () => {
  saving = true; autoAnswerBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ autoAnswerRecommendedChoices: autoAnswerBox.checked });
    autoAnswerBox.checked = !!saved.autoAnswerRecommendedChoices;
    status.textContent = 'Saved. Applies to all sessions.';
    last = ''; tick();
  } catch (e) {
    autoAnswerBox.checked = !autoAnswerBox.checked;
    status.textContent = 'Could not save the setting. Try again.';
  } finally { saving = false; autoAnswerBox.disabled = false; }
});
decisionTimeoutBox.addEventListener('change', async () => {
  const previousTimeout = lastState?.settings?.decisionTimeoutSeconds || 60;
  const value = Number(decisionTimeoutBox.value);
  saving = true; decisionTimeoutBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ decisionTimeoutSeconds: value });
    if (lastState?.settings) lastState.settings.decisionTimeoutSeconds = saved.decisionTimeoutSeconds;
    decisionTimeoutBox.value = saved.decisionTimeoutSeconds;
    status.textContent = 'Saved. Applies to new decision prompts.';
    last = '';
  } catch (e) {
    decisionTimeoutBox.value = previousTimeout;
    status.textContent = 'Could not save the timeout. Enter a whole number from 1 to 86400.';
  } finally { saving = false; decisionTimeoutBox.disabled = false; }
});
supervisorModeBox.addEventListener('change', async () => {
  savingSupervisor = true; supervisorModeBox.disabled = true;
  try {
    const res = await fetch('./supervisor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Factory-Token': TOKEN },
      body: JSON.stringify({ mode: supervisorModeBox.value })
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || 'Could not save the supervisor mode.');
    lastState.supervisor = body;
    status.textContent = 'Supervisor mode saved for this session.';
    paint();
    last = '';
  } catch (e) {
    status.textContent = e.message || 'Could not save the supervisor mode.';
  } finally {
    savingSupervisor = false;
    supervisorModeBox.value = lastState?.supervisor?.mode || 'suggest';
    supervisorModeBox.disabled = !lastState?.supervisor;
  }
});
defaultViewBox.addEventListener('change', async () => {
  const previousDefault = lastState?.settings?.defaultView || 'list';
  saving = true; defaultViewBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ defaultView: defaultViewBox.value });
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
  saving = true; defaultScopeBox.disabled = true; status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ defaultScope: defaultScopeBox.value });
    if (lastState?.settings) lastState.settings.defaultScope = saved.defaultScope;
    defaultScopeBox.value = saved.defaultScope;
    setScope(saved.defaultScope);
    closeDrawer();
    paint();
    refreshSession();
    refreshDashboard(true);
    status.textContent = 'Default saved. Applies to newly opened sessions.';
    last = '';
  } catch (e) {
    defaultScopeBox.value = previousDefault;
    status.textContent = 'Could not save the default flow. Try again.';
  } finally { saving = false; defaultScopeBox.disabled = false; }
});
recommendedTimeoutBox.addEventListener('change', async () => {
  const previous = lastState?.settings?.recommendedOptionTimeoutSeconds ?? ${DEFAULT_SETTINGS.recommendedOptionTimeoutSeconds};
  if (!recommendedTimeoutBox.checkValidity()) {
    status.textContent = recommendedTimeoutBox.validationMessage;
    recommendedTimeoutBox.value = previous;
    return;
  }
  recommendedTimeoutBox.disabled = true;
  status.textContent = 'Saving…';
  try {
    const saved = await postSettings({ recommendedOptionTimeoutSeconds: recommendedTimeoutBox.valueAsNumber });
    if (lastState?.settings) lastState.settings.recommendedOptionTimeoutSeconds = saved.recommendedOptionTimeoutSeconds;
    recommendedTimeoutBox.value = saved.recommendedOptionTimeoutSeconds;
    status.textContent = 'Saved. Applies to new plan approval prompts.';
    last = '';
  } catch (e) {
    recommendedTimeoutBox.value = previous;
    status.textContent = 'Could not save the recommended option timeout. Try again.';
  } finally { recommendedTimeoutBox.disabled = false; }
});
`;
}
