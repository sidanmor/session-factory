// Dialogs: mission templates (plus the Templates and Configurations toolbar buttons).
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
export const DIALOGS_TEMPLATES_SCRIPT = `function templateTiming(step) {
  if (step.medianDurationMs != null) return esc(durationLabel(step.medianDurationMs)) + ' median';
  if (step.medianEstimateMinutes != null) return step.medianEstimateMinutes + 'm median estimate';
  return 'no timing';
}
async function openTemplates(savedName) {
  openModal('Mission templates', '<p class="muted">Loading templates…</p>');
  const loading = modalBody.firstElementChild;
  let data;
  try { data = await api('./templates'); } catch (e) {
    if (!modal.hidden && modalBody.contains(loading)) loading.outerHTML = '<p class="msg err">' + esc(e.message) + '</p>';
    return;
  }
  if (modal.hidden || !modalBody.contains(loading)) return;
  const { templates: list, suggestions } = data;
  const hasPlan = !!lastState?.exists && (lastState.steps?.length || 0) > 0;
  modalBody.innerHTML =
    (hasPlan ? '<div class="notice">Applying a template starts a new mission; the current one moves to Full Session.</div>' : '') +
    '<div class="controls"><input class="txt" id="tpl-mission" placeholder="Mission (optional; defaults to the template name)" aria-label="Mission" /></div>' +
    list.map((t) => '<div class="tpl"><div class="thead"><strong>' + esc(t.name) + (t.builtIn ? '' : ' <span class="badge pending">yours</span>') + '</strong><span>' +
      (t.builtIn ? '' : '<button class="btn danger" data-tpl-delete="' + esc(t.id) + '">Delete</button> ') +
      '<button class="btn primary" data-tpl-apply="' + esc(t.id) + '">Apply</button></span></div>' +
      '<div class="detail">' + t.steps.map((s, i) => (i + 1) + '. ' + esc(typeof s === 'string' ? s : s.title) +
        (s.subSteps?.length ? ' (' + s.subSteps.map(esc).join(', ') + ')' : '')).join(' · ') + '</div></div>').join('') +
    '<h2>Suggested from history</h2>' +
    (suggestions.map((t) => '<div class="tpl"><div class="thead"><strong>' + esc(t.name) +
      ' <span class="badge pending">' + t.count + ' plans</span></strong>' +
      '<button class="btn" data-tpl-suggest="' + esc(t.id) + '">Save as template</button></div>' +
      '<div class="detail">' + t.steps.map((s, i) => (i + 1) + '. ' + esc(s.title) + ' (' + templateTiming(s) + ')' +
        (s.subSteps?.length ? ' [' + s.subSteps.map((sub) => esc(sub.title) + ' (' + templateTiming(sub) + ')').join(', ') + ']' : '')
      ).join(' · ') + '</div></div>').join('') || '<p class="muted">No new recurring plans found in session history.</p>') +
    (hasPlan ? '<h2>Save the current plan as a template</h2><div class="controls"><div class="line"><input class="txt" id="tpl-name" placeholder="Template name" aria-label="Template name" />' +
      '<button class="btn" id="tpl-save">Save</button></div></div>' : '') +
    '<div class="msg" id="tpl-msg" aria-live="polite"></div>';
  const feedback = document.getElementById('tpl-msg');
  const isOpen = () => !modal.hidden && modalBody.contains(feedback);
  const msg = (text, ok) => { feedback.textContent = text; feedback.className = 'msg ' + (ok ? 'ok' : 'err'); };
  if (savedName) msg('Saved "' + savedName + '" as a template.', true);
  modalBody.onclick = async (e) => {
    const apply = e.target.closest('[data-tpl-apply]');
    const del = e.target.closest('[data-tpl-delete]');
    const suggestion = e.target.closest('[data-tpl-suggest]');
    try {
      if (apply) {
        const next = await api('./templates', { method: 'POST', body: JSON.stringify({ action: 'apply', id: apply.dataset.tplApply, mission: document.getElementById('tpl-mission').value }) });
        lastState = { ...next, settings: lastState?.settings }; last = ''; sessionText = '';
        setScope('mission'); paint(); closeModal();
      } else if (del) {
        await api('./templates', { method: 'POST', body: JSON.stringify({ action: 'delete', id: del.dataset.tplDelete }) });
        openTemplates();
      } else if (suggestion) {
        suggestion.disabled = true;
        const { template } = await api('./templates', { method: 'POST', body: JSON.stringify({ action: 'save-suggestion', id: suggestion.dataset.tplSuggest }) });
        if (isOpen()) openTemplates(template.name);
      } else if (e.target.id === 'tpl-save') {
        await api('./templates', { method: 'POST', body: JSON.stringify({ action: 'save', name: document.getElementById('tpl-name').value }) });
        openTemplates();
      }
    } catch (err) {
      if (isOpen()) {
        if (suggestion) suggestion.disabled = false;
        msg(err.message, false);
      }
    }
  };
}
document.getElementById('templates-btn').addEventListener('click', (e) => { e.stopPropagation(); openTemplates(); });
document.getElementById('configurations-btn').addEventListener('click', (e) => { e.stopPropagation(); openConfigurations(); });
`;
