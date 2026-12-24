// Dialogs: configuration editor, custom stages, run editor and configured-run actions.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const DIALOGS_CONFIGURATIONS_SCRIPT = `function openConfigurationEditor(configuration = null, stageCatalog = [], sources = null) {
  const repository = sources?.repository || null;
  const knownIds = new Set(stageCatalog.map((stage) => stage.id));
  const catalogIds = configuration?.stageIds ??
    (configuration?.stages?.every((stage) => knownIds.has(stage.id) && stage.when === undefined &&
      stage.parallelGroup === stageCatalog.find((entry) => entry.id === stage.id)?.parallelGroup) ? configuration.stages.map((stage) => stage.id) : null);
  const editing = configuration?.id && !configuration.builtIn ? configuration : null;
  if (editing && !catalogIds) {
    openModal('Edit legacy configuration',
      '<p class="muted">This saved configuration uses custom stages. It is preserved in the legacy editor; create a new configuration to use the checkbox stage catalog.</p>' +
      '<label class="setting">Configuration JSON<textarea class="txt json" id="config-json" spellcheck="false"></textarea></label>' +
      '<div class="controls"><div class="line"><button class="btn primary" id="config-save">Save configuration</button><button class="btn" id="config-catalog">New catalog configuration</button><span class="msg" id="config-msg" aria-live="polite"></span></div></div>');
    document.getElementById('config-json').value = JSON.stringify(configuration, null, 2);
    document.getElementById('config-catalog').addEventListener('click', () => openConfigurationEditor(null, stageCatalog, sources));
    document.getElementById('config-save').addEventListener('click', async () => {
      const message = document.getElementById('config-msg');
      try {
        const value = JSON.parse(document.getElementById('config-json').value);
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'save', scope: editing.scope, configuration: value }) });
        await openConfigurations();
      } catch (err) {
        message.textContent = err.message;
        message.className = 'msg err';
      }
    });
    return;
  }
  const selectedIds = new Set(catalogIds || []);
  const catalogById = new Map(stageCatalog.map((stage) => [stage.id, stage]));
  const scopeField = editing
    ? '<p class="muted">Saved in ' + (editing.scope === 'repository' ? 'this repository (' + esc(repository?.file || '.github/session-factory.json') + ')' : 'your personal configurations') + '.</p>'
    : repository
      ? '<label class="setting">Save to<select id="config-scope"><option value="repository">This repository (' + esc(repository.file) + ')</option><option value="personal">Personal (all repositories)</option></select></label>'
      : '<p class="muted">Not in a git repository: this configuration is saved to your personal configurations.</p>';
  const defaultField = repository && (!editing || editing.scope === 'repository')
    ? '<label class="setting"><span><input type="checkbox" id="config-default"' + (editing && sources?.defaultConfigurationId === editing.id ? ' checked' : '') +
      ' /> Make this the repository default</span></label>'
    : '';
  openModal(editing ? 'Edit configuration' : 'New session configuration',
    '<p class="muted">Stages run in the order shown. Select their prerequisites too. Failures follow the indicated retry routes, or pause the run when no retry is configured. Only stages marked as manual gates require approval in Session Factory.' +
    (repository ? ' Need a step this list lacks, such as an extra dev or test environment? Add it from Custom stages.' : '') + '</p>' +
    '<label class="setting">Configuration name<input class="txt" id="config-name" maxlength="60" value="' + esc(editing?.name || (configuration?.builtIn ? 'Copy of ' + configuration.name : 'New workflow')) + '" /></label>' +
    scopeField + defaultField +
    '<div class="picker-head"><h3 style="margin:0">Stages</h3><span class="line"><button class="btn" type="button" id="stages-all">Select all</button>' +
    '<button class="btn" type="button" id="stages-none">Clear</button></span></div>' +
    '<div class="catalog-picker" id="catalog-picker">' + stageCatalog
      .filter((stage) => !stage.owner || stage.owner === repository?.username || selectedIds.has(stage.id))
      .map((stage) => {
      const requirements = stage.requires.length
        ? '<small>Requires: ' + stage.requires.map((id) => esc(catalogById.get(id)?.title || id)).join(', ') + '</small>'
        : '';
      const retry = stage.retryTargetId
        ? '<small>↶ On failure: return to ' + esc(catalogById.get(stage.retryTargetId)?.title || stage.retryTargetId) +
          (catalogById.get(stage.retryTargetId)?.manualApproval ? ' after user approval' : '') + '</small>'
        : '';
      return '<label class="catalog-option"><input type="checkbox" data-stage-check value="' + esc(stage.id) + '"' +
        (selectedIds.has(stage.id) ? ' checked' : '') + ' /><span><strong>' + esc(stage.title) + '</strong>' +
        stageOwnerTag(stage, repository?.username) + '<small>' +
        esc(stage.summary || stage.instructions) + '</small>' + requirements + retry +
        (stage.manualApproval ? '<small>Manual gate — never dispatched automatically.</small>' : '') + '</span></label>';
    }).join('') + '</div>' +
    '<div id="catalog-validation" class="msg" role="status" aria-live="polite"></div>' +
    '<h3>Flow preview</h3><div id="catalog-preview" class="card"></div>' +
    '<div class="run-controls"><button class="btn primary" id="config-save">Save configuration</button><span class="msg" id="config-msg" aria-live="polite"></span></div>');
  const scopeSelect = document.getElementById('config-scope');
  const defaultBox = document.getElementById('config-default');
  if (scopeSelect && defaultBox) {
    scopeSelect.addEventListener('change', () => {
      defaultBox.disabled = scopeSelect.value !== 'repository';
      if (defaultBox.disabled) defaultBox.checked = false;
    });
  }
  const updatePreview = () => {
    const ids = [...document.querySelectorAll('[data-stage-check]:checked')].map((input) => input.value);
    const selected = new Set(ids);
    const missing = [];
    for (const id of ids) {
      const stage = catalogById.get(id);
      for (const requiredId of stage?.requires || []) {
        if (!selected.has(requiredId)) missing.push(stage.title + ' requires ' + (catalogById.get(requiredId)?.title || requiredId) + '.');
      }
      if (stage?.retryTargetId && !selected.has(stage.retryTargetId)) {
        missing.push(stage.title + ' needs ' + (catalogById.get(stage.retryTargetId)?.title || stage.retryTargetId) + ' selected for its retry route.');
      }
    }
    const validation = document.getElementById('catalog-validation');
    validation.textContent = missing.length ? [...new Set(missing)].join(' ')
      : ids.length ? ids.length + ' stage' + (ids.length === 1 ? '' : 's') + ' selected.' : 'Select the stages to include.';
    validation.className = 'msg' + (missing.length ? ' err' : ids.length ? ' ok' : '');
    document.getElementById('catalog-preview').innerHTML = configuredGraph(stageCatalog.filter((stage) => selected.has(stage.id)));
    document.getElementById('config-save').disabled = !ids.length || missing.length > 0;
  };
  document.getElementById('catalog-picker').addEventListener('change', updatePreview);
  const setAll = (checked) => {
    document.querySelectorAll('[data-stage-check]').forEach((input) => { input.checked = checked; });
    updatePreview();
  };
  document.getElementById('stages-all').addEventListener('click', () => setAll(true));
  document.getElementById('stages-none').addEventListener('click', () => setAll(false));
  updatePreview();
  document.getElementById('config-save').addEventListener('click', async () => {
    const message = document.getElementById('config-msg');
    try {
      const stageIds = [...document.querySelectorAll('[data-stage-check]:checked')].map((input) => input.value);
      const scope = editing ? editing.scope : (scopeSelect ? scopeSelect.value : 'personal');
      await api('./configurations', { method: 'POST', body: JSON.stringify({
        action: 'save',
        scope,
        configuration: {
          id: editing?.id, name: document.getElementById('config-name').value, stageIds,
          makeDefault: scope === 'repository' && !!defaultBox?.checked,
        },
      }) });
      if (editing && scope === 'repository' && defaultBox && !defaultBox.checked && sources?.defaultConfigurationId === editing.id) {
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'set-default', id: 'builtin-default' }) });
      }
      await openConfigurations();
    } catch (err) {
      message.textContent = err.message;
      message.className = 'msg err';
    }
  });
}
function configurationCard(configuration, sources) {
  const isDefault = configuration.id === sources.defaultConfigurationId;
  const canDefault = !!sources.repository && !isDefault && !configuration.error &&
    (configuration.builtIn || configuration.scope === 'repository');
  const buttons = (configuration.error ? '' : '<button class="btn primary" data-config-start="' + esc(configuration.id) + '">Start</button> ') +
    (configuration.builtIn
      ? '<button class="btn" data-config-copy="' + esc(configuration.id) + '">Copy</button> '
      : '<button class="btn" data-config-edit="' + esc(configuration.id) + '">Edit</button> ') +
    (canDefault ? '<button class="btn" data-config-default="' + esc(configuration.id) + '">Set as default</button> ' : '') +
    (configuration.builtIn ? '' : '<button class="btn danger" data-config-delete="' + esc(configuration.id) + '" data-config-scope="' + esc(configuration.scope) + '">Delete</button>');
  return '<div class="tpl' + (isDefault ? ' is-default' : '') + '"><div class="thead"><strong>' + esc(configuration.name) + (isDefault ? ' <span class="badge active">default</span>' : '') +
    '</strong><span>' + buttons + '</span></div>' +
    (configuration.error
      ? '<div class="msg err">Cannot start: ' + esc(configuration.error) + '</div>'
      : '<ul class="stage-chips" aria-label="' + configuration.stages.length + ' stages">' +
        configuration.stages.map((stage) => '<li' + (stage.custom ? ' class="custom" title="Custom stage"' : '') + '>' + esc(stage.title) + '</li>').join('') + '</ul>' +
        '<details><summary class="detail">' + configuration.stages.length + ' stages · revision ' + configuration.revision + ' · preview flow graph</summary>' +
        configuredGraph(configuration.stages) + '</details>') +
    '</div>';
}
async function startConfiguration(id) {
  const result = await api('./run', { method: 'POST', body: JSON.stringify({ action: 'start', configurationId: id }) });
  lastState = { ...result, settings: lastState?.settings };
  last = ''; setScope('factory'); paint(); closeModal();
}
async function startDefaultConfiguration(button) {
  if (button) button.disabled = true;
  try {
    const { defaultConfigurationId } = await api('./configurations');
    await startConfiguration(defaultConfigurationId);
  } catch (err) {
    openModal('Start default configuration', '<p class="msg err">' + esc(err.message) + '</p>');
  } finally {
    if (button) button.disabled = false;
  }
}
async function openConfigurations() {
  openModal('Session configurations', '<p class="muted">Loading configurations…</p>');
  try {
    const sources = await api('./configurations');
    const { configurations, stageCatalog = [], repository } = sources;
    const group = (title, items, empty) => '<h3>' + title + (items.length ? ' (' + items.length + ')' : '') + '</h3>' +
      (items.length ? items.map((item) => configurationCard(item, sources)).join('') : '<p class="muted">' + empty + '</p>');
    modalBody.innerHTML =
      '<p class="muted">Pick a configuration to start a pinned, ordered workflow in this session. The agent completes one stage at a time; you can edit the flow while it runs.</p>' +
      (repository
        ? '<div class="notice">Repository configurations are saved in <code>' + esc(repository.file) + '</code>' +
          (repository.exists ? '' : ' (created when you first save one)') + '. Commit it to share them with everyone working in this repository.</div>'
        : '<div class="notice">This session is not in a git repository, so only personal configurations are available.</div>') +
      '<div class="run-controls">' +
      '<button class="btn primary" id="config-new">+ New configuration</button>' +
      (repository ? '<button class="btn" id="config-stages">Custom stages (' + (repository.customStages?.length || 0) + ')</button>' : '') +
      '</div>' +
      group('Built-in', configurations.filter((item) => item.builtIn), '') +
      (repository ? group('This repository', configurations.filter((item) => item.scope === 'repository'),
        'No repository configurations yet. Create one, or copy the Default flow, to save it in ' + esc(repository.file) + '.') : '') +
      group('Personal', configurations.filter((item) => item.scope === 'personal'), 'No personal configurations.') +
      '<div class="msg" id="config-list-msg" aria-live="polite"></div>';
    modalBody.onclick = async (event) => {
      const start = event.target.closest('[data-config-start]');
      const edit = event.target.closest('[data-config-edit]');
      const copy = event.target.closest('[data-config-copy]');
      const makeDefault = event.target.closest('[data-config-default]');
      const remove = event.target.closest('[data-config-delete]');
      try {
        if (start) {
          await startConfiguration(start.dataset.configStart);
        } else if (edit) {
          openConfigurationEditor(configurations.find((item) => item.id === edit.dataset.configEdit), stageCatalog, sources);
        } else if (copy) {
          openConfigurationEditor(configurations.find((item) => item.id === copy.dataset.configCopy), stageCatalog, sources);
        } else if (makeDefault) {
          await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'set-default', id: makeDefault.dataset.configDefault }) });
          await openConfigurations();
        } else if (remove) {
          await api('./configurations', { method: 'POST', body: JSON.stringify({
            action: 'delete', id: remove.dataset.configDelete, scope: remove.dataset.configScope,
          }) });
          await openConfigurations();
        } else if (event.target.id === 'config-new') {
          openConfigurationEditor(null, stageCatalog, sources);
        } else if (event.target.id === 'config-stages') {
          openCustomStages(sources);
        }
      } catch (err) {
        const message = document.getElementById('config-list-msg');
        if (message) { message.textContent = err.message; message.className = 'msg err'; }
      }
    };
  } catch (err) {
    modalBody.innerHTML = '<p class="msg err">' + esc(err.message) + '</p>';
  }
}
function stageOwnerTag(stage, username) {
  if (!stage.custom) return '';
  if (!stage.owner) return '<small class="tag">Shared repository stage</small>';
  return '<small class="tag">' + (stage.owner === username ? 'Your stage' : esc(stage.owner) + '’s stage') + '</small>';
}
function openCustomStages(sources, editingStage = null) {
  const repository = sources.repository || {};
  const username = repository.username || null;
  const custom = repository.customStages || [];
  // Teammates' stages are hidden: you can only build on built-in, shared, or your own stages.
  const catalog = (sources.stageCatalog || []).filter((stage) => !stage.owner || stage.owner === username);
  const titleOf = (id) => esc(catalog.find((item) => item.id === id)?.title || id);
  const others = catalog.filter((stage) => stage.id !== editingStage?.id);
  const options = (selected, includeEmpty) => (includeEmpty ? '<option value="">' + includeEmpty + '</option>' : '') +
    others.map((stage) =>
      '<option value="' + esc(stage.id) + '"' + (stage.id === selected ? ' selected' : '') + '>' + esc(stage.title) + '</option>').join('');
  const required = new Set(editingStage?.requires || []);
  const sharedCount = custom.filter((stage) => !stage.owner).length;
  const migrate = username && sharedCount && !editingStage
    ? '<div class="notice"><strong>' + sharedCount + ' shared stage' + (sharedCount === 1 ? '' : 's') + ' in ' + esc(repository.file) + '.</strong> ' +
      'Move ' + (sharedCount === 1 ? 'it' : 'them') + ' to your <code>' + esc(repository.userStagesFile) + '</code>. ' +
      'IDs stay the same, so configurations that use ' + (sharedCount === 1 ? 'it' : 'them') + ' keep working.' +
      '<div class="run-controls"><button class="btn primary" id="stage-migrate">Move shared stages to my stages</button></div></div>'
    : '';
  const where = editingStage
    ? '<p class="muted">Saved in <code>' + esc(editingStage.owner ? repository.userStagesFile : repository.file) + '</code>.</p>'
    : username
      ? '<label class="setting">Save to<select id="stage-scope">' +
        '<option value="user">My stages (' + esc(repository.userStagesFile) + ')</option>' +
        '<option value="repository">Shared with the repository (' + esc(repository.file) + ')</option></select></label>'
      : '<p class="msg err">Could not determine your username, so new stages are saved to the shared ' + esc(repository.file) +
        '. Sign in with <code>gh auth login</code> or set <code>git config user.email</code> to save your own stages.</p>';
  openModal('Custom stages',
    '<p class="muted">Add stages just like the built-in ones. Your stages are saved in <code>' +
    esc(repository.userStagesFile || '.github/session-factory/<username>/stages.json') + '</code>; shared stages in <code>' + esc(repository.file) +
    '</code>. Commit them to keep them with the repository. They appear as checkboxes in configurations, placed right after the stage you choose.</p>' + migrate +
    (custom.length ? custom.map((stage) =>
      '<div class="tpl"><div class="thead"><strong>' + esc(stage.title) + '</strong><span>' +
      '<button class="btn" data-stage-edit="' + esc(stage.id) + '">Edit</button> ' +
      '<button class="btn danger" data-stage-delete="' + esc(stage.id) + '">Delete</button></span></div>' +
      stageOwnerTag(stage, username) +
      (stage.summary ? '<div class="detail">' + esc(stage.summary) + '</div>' : '') +
      '<div class="detail">After: ' + (stage.after ? titleOf(stage.after) : 'the start') +
      (stage.requires?.length ? ' · requires: ' + stage.requires.map(titleOf).join(', ') : '') +
      (stage.retryTargetId ? ' · ↶ On failure: return to ' + titleOf(stage.retryTargetId) : '') +
      (stage.manualApproval ? ' · approval gate' : '') +
      (stage.verify ? ' · verify: <code>' + esc(stage.verify) + '</code>' + (stage.verifyTimeoutSeconds ? ' (' + Number(stage.verifyTimeoutSeconds) + 's)' : '') : '') +
      (stage.userInput ? ' · asks you: ' + esc(stage.userInput) : '') + '</div>' +
      (stage.when ? '<div class="detail">Run when: ' + esc(conditionLabel(stage.when)) + '</div>' : '') + '</div>').join('')
      : '<div class="empty"><p class="muted" style="margin:0">No custom stages yet. Add one below.</p></div>') +
    '<div class="form-card"><h3>' + (editingStage ? 'Edit ' + esc(editingStage.title) : 'Add a stage') + '</h3>' + where +
    '<label class="setting">Title<input class="txt" id="stage-title" maxlength="120" value="' + esc(editingStage?.title || '') + '" placeholder="Dev env deployment" /></label>' +
    '<label class="setting">Summary (optional)<input class="txt" id="stage-summary" maxlength="200" value="' + esc(editingStage?.summary || '') + '" placeholder="Deploy the reviewed change to dev." /></label>' +
    '<label class="setting">Instructions for the agent<textarea class="txt" id="stage-instructions" rows="3" maxlength="4000" placeholder="Deploy the reviewed change to the dev environment.">' + esc(editingStage?.instructions || '') + '</textarea></label>' +
    '<label class="setting">Done when<textarea class="txt" id="stage-criterion" rows="2" maxlength="1000" placeholder="The dev deployment is healthy and its version is recorded.">' + esc(editingStage?.completionCriterion || '') + '</textarea></label>' +
    '<label class="setting">Verify command (optional; Session Factory runs it in the session working directory when the stage is reported done and rejects completion on a non-zero exit)<input class="txt" id="stage-verify" maxlength="500" value="' + esc(editingStage?.verify || '') + '" placeholder="npm test" /></label>' +
    '<label class="setting">Verify timeout in seconds (optional, 1–900; default 120)<input class="txt" id="stage-verify-timeout" type="number" min="1" max="900" step="1" value="' + esc(editingStage?.verifyTimeoutSeconds || '') + '" placeholder="120" /></label>' +
    '<label class="setting">Parallel group (optional)<input class="txt" id="stage-parallel-group" maxlength="80" placeholder="e.g. checks" value="' + esc(editingStage?.parallelGroup || '') + '"></label>' +
    '<label class="setting">Place after<select id="stage-after">' + options(editingStage ? editingStage.after : 'automated-checks', 'At the start') + '</select></label>' +
    '<fieldset class="setting"><legend>Requires (must also be selected, and come earlier)</legend><div class="catalog-picker" id="stage-requires">' +
    others.map((stage) => '<label class="catalog-option"><input type="checkbox" data-stage-require value="' + esc(stage.id) + '"' +
      (required.has(stage.id) ? ' checked' : '') + ' /><span>' + esc(stage.title) + '</span></label>').join('') + '</div></fieldset>' +
    '<label class="setting">On failure, return to<select id="stage-retry">' + options(editingStage?.retryTargetId, 'No retry route') + '</select></label>' +
    '<label class="setting"><span><input type="checkbox" id="stage-approval"' + (editingStage?.manualApproval ? ' checked' : '') +
    ' /> Approval gate: wait for your explicit approval before continuing</span></label>' +
    '<label class="setting">Run when<select id="stage-condition">' +
    [['', 'Always'], ['changedFiles', 'Changed files match a glob'], ['branch', 'Branch matches a glob'],
      ['env', 'Environment variable is set'], ['file', 'Repository file exists']].map(([value, title]) =>
      '<option value="' + value + '"' + ((editingStage?.when?.type || '') === value ? ' selected' : '') + '>' + title + '</option>').join('') +
    '</select></label>' +
    '<label class="setting" id="stage-condition-value-row"><span id="stage-condition-label"></span>' +
    '<input class="txt" id="stage-condition-value" maxlength="200" value="' +
    esc(editingStage?.when?.glob ?? editingStage?.when?.name ?? editingStage?.when?.path ?? '') + '" /></label>' +
    '<label class="setting" id="stage-condition-base-row">Git base<input class="txt" id="stage-condition-base" maxlength="200" value="' +
    esc(editingStage?.when?.base || '') + '" placeholder="origin/master" /></label>' +
    '<label class="setting">Question to ask you first (optional)<input class="txt" id="stage-input" maxlength="500" value="' + esc(editingStage?.userInput || '') + '" placeholder="Which dev environment should I deploy to?" /></label>' +
    '<div class="run-controls"><button class="btn primary" id="stage-save">' + (editingStage ? 'Save stage' : 'Add stage') + '</button>' +
    (editingStage ? '<button class="btn" id="stage-cancel">Cancel edit</button>' : '') + '</div>' +
    '<span class="msg" id="stage-msg" aria-live="polite"></span></div>' +
    '<div class="run-controls"><button class="btn" id="stage-back">← Back to configurations</button></div>');
  const conditionType = document.getElementById('stage-condition');
  const conditionValue = document.getElementById('stage-condition-value');
  const conditionBase = document.getElementById('stage-condition-base');
  const conditionFields = {
    changedFiles: ['glob', 'Changed-file glob', 'src/**/*.ts'],
    branch: ['glob', 'Branch glob', 'release/*'],
    env: ['name', 'Variable name', 'RUN_DEV_TESTS'],
    file: ['path', 'Repository-relative file', 'docker-compose.yml'],
  };
  const updateConditionFields = () => {
    const field = conditionFields[conditionType.value];
    document.getElementById('stage-condition-value-row').style.display = field ? '' : 'none';
    document.getElementById('stage-condition-base-row').style.display = conditionType.value === 'changedFiles' ? '' : 'none';
    if (field) {
      document.getElementById('stage-condition-label').textContent = field[1];
      conditionValue.placeholder = field[2];
    }
  };
  conditionType.addEventListener('change', updateConditionFields);
  updateConditionFields();
  const fail = (err) => { const m = document.getElementById('stage-msg'); m.textContent = err.message; m.className = 'msg err'; };
  const reload = async (nextEditing = null) => {
    const fresh = await api('./configurations');
    openCustomStages(fresh, nextEditing ? (fresh.repository?.customStages || []).find((stage) => stage.id === nextEditing) : null);
  };
  modalBody.onclick = async (event) => {
    const editBtn = event.target.closest('[data-stage-edit]');
    const deleteBtn = event.target.closest('[data-stage-delete]');
    try {
      if (editBtn) await reload(editBtn.dataset.stageEdit);
      else if (deleteBtn) {
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'delete-stage', id: deleteBtn.dataset.stageDelete }) });
        await reload();
      } else if (event.target.id === 'stage-cancel') await reload();
      else if (event.target.id === 'stage-back') await openConfigurations();
      else if (event.target.id === 'stage-migrate') {
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'migrate-stages' }) });
        await reload();
      }
      else if (event.target.id === 'stage-save') {
        const scopeSelect = document.getElementById('stage-scope');
        const type = conditionType.value;
        const when = type ? { type, [conditionFields[type][0]]: conditionValue.value } : null;
        if (type === 'changedFiles') when.base = conditionBase.value;
        await api('./configurations', { method: 'POST', body: JSON.stringify({ action: 'save-stage',
          stageScope: scopeSelect ? scopeSelect.value : (username ? 'user' : 'repository'),
          stage: {
            id: editingStage?.id,
            title: document.getElementById('stage-title').value,
            summary: document.getElementById('stage-summary').value,
            instructions: document.getElementById('stage-instructions').value,
            completionCriterion: document.getElementById('stage-criterion').value,
            verify: document.getElementById('stage-verify').value,
            verifyTimeoutSeconds: document.getElementById('stage-verify-timeout').value ? Number(document.getElementById('stage-verify-timeout').value) : null,
            parallelGroup: document.getElementById('stage-parallel-group').value.trim(),
            after: document.getElementById('stage-after').value || null,
            requires: [...document.querySelectorAll('[data-stage-require]:checked')].map((input) => input.value),
            retryTargetId: document.getElementById('stage-retry').value || null,
            manualApproval: document.getElementById('stage-approval').checked,
            userInput: document.getElementById('stage-input').value,
            when,
          } }) });
        await reload();
      }
    } catch (err) { fail(err); }
  };
}
async function openRunEditor() {
  try {
    const { run } = await api('./run');
    if (!run) throw new Error('There is no configured run to edit.');
    openModal('Edit active flow',
      '<p class="muted">Edit instructions, criteria, and unfinished stages. Set "when" to null to remove a condition. Completed and skipped stages are immutable. Changes apply before the next stage attempt.</p>' +
      '<label class="setting">Ordered stages JSON<textarea class="txt json" id="run-stages" spellcheck="false"></textarea></label>' +
      '<div class="controls"><div class="line"><button class="btn primary" id="run-edit-save">Apply flow revision</button><span class="msg" id="run-edit-msg" aria-live="polite"></span></div></div>');
    document.getElementById('run-stages').value = JSON.stringify(run.stages.map(({ id, title, instructions, completionCriterion,
      summary, requires, retryTargetId, manualApproval, userInput, when, parallelGroup, verify, verifyTimeoutSeconds }) => ({
      id, title, instructions, completionCriterion, summary, requires, retryTargetId, manualApproval, userInput, when, parallelGroup,
      ...(verify ? { verify } : {}), ...(verifyTimeoutSeconds ? { verifyTimeoutSeconds } : {}),
    })), null, 2);
    document.getElementById('run-edit-save').addEventListener('click', async () => {
      const message = document.getElementById('run-edit-msg');
      try {
        const stages = JSON.parse(document.getElementById('run-stages').value);
        const result = await api('./run', { method: 'POST', body: JSON.stringify({ action: 'edit', stages }) });
        lastState = { ...result, settings: lastState?.settings }; last = ''; paint(); closeModal();
      } catch (err) {
        message.textContent = err.message; message.className = 'msg err';
      }
    });
  } catch (err) {
    openModal('Edit active flow', '<p class="msg err">' + esc(err.message) + '</p>');
  }
}
function runHistoryLabel(run) {
  return run.configurationName + ' · ' + run.status + ' · ' + stamp(run.createdAt) + ' · ' + run.id.slice(0, 8);
}
function historyDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  return seconds >= 60 ? Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's' : (ms / 1000).toFixed(1) + 's';
}
function historyStage(stage) {
  if (!stage) return '<span class="muted">Not in this run</span>';
  const lastAttempt = stage.attempts.at(-1);
  const outcome = stage.status === 'pending' && !lastAttempt ? 'not reached' : stage.status;
  const total = stage.durationMs == null ? (stage.status === 'skipped' && !stage.partialDuration ? 'not dispatched' : 'duration unavailable')
    : historyDuration(stage.durationMs) + (stage.partialDuration ? ' (partial)' : '');
  return '<strong>' + esc(stage.title) + '</strong><div class="detail">' + esc(outcome) +
    (lastAttempt && lastAttempt.outcome !== 'skipped' ? ' · last attempt: ' + esc(lastAttempt.outcome) : '') + ' · ' + esc(total) +
    ' · ' + stage.retries + ' ' + (stage.retries === 1 ? 'retry' : 'retries') + '</div>' +
    (stage.parallelGroup ? '<div class="detail">Parallel group: ' + esc(stage.parallelGroup) + '</div>' : '') +
    (stage.when ? '<div class="detail">Run when: ' + esc(conditionLabel(stage.when)) + '</div>' : '') +
    (stage.skipReason ? '<div class="detail">Skipped: ' + esc(stage.skipReason) + '</div>' : '') +
    (stage.attempts.length ? '<details><summary>Attempts and evidence</summary><ol>' + stage.attempts.map((attempt) =>
      '<li><div>' + esc(attempt.outcome) + (attempt.revision ? ' · flow revision ' + esc(attempt.revision) : '') +
      (attempt.parallelGroup && attempt.attemptId ? ' · branch attempt ' + esc(attempt.attemptId) : '') +
      (attempt.startedAt ? ' · ' + esc(historyDuration(Math.max(0, Date.parse(attempt.completedAt) - Date.parse(attempt.startedAt)))) : '') +
      (attempt.childSessionId ? ' <button type="button" class="btn open-btn" data-open-session="' + esc(attempt.childSessionId) + '">Open branch ↗</button>' : '') +
      (attempt.outcome === 'skipped' && attempt.reason ? '<div class="detail">' + esc(attempt.reason) + '</div>' :
        attempt.evidence ? '<div class="detail">' + esc(attempt.evidence) + '</div>' : '') + '</div></li>').join('') +
    '</ol></details>' : stage.evidence ? '<div class="detail">' + esc(stage.evidence) + '</div>' : '');
}
function historyRunInfo(run, replayDisabled) {
  return '<p><strong>' + esc(run.mission) + '</strong><br>' + esc(runHistoryLabel(run)) +
    '<br>Configuration revision ' + esc(run.configurationRevision ?? 'unknown') + ' · flow revision ' + esc(run.revision) +
    ' · finished ' + esc(stamp(run.finishedAt)) + '</p>' +
    (run.resolution ? '<p>Rollback recorded: ' + esc(run.resolution.evidence) + '</p>' : '') +
    (run.revisions?.length ? '<details><summary>Flow revisions</summary><ul>' + run.revisions.map((entry) =>
      '<li>Revision ' + esc(entry.revision) + ' replaced by revision ' + esc(entry.revision + 1) +
      ' · ' + esc(entry.source) + ' · ' + esc(stamp(entry.changedAt)) + '</li>').join('') + '</ul></details>' : '') +
    (run.canReplay ? '<button class="btn" data-replay-run="' + esc(run.id) + '"' + (replayDisabled ? ' disabled' : '') + '>Start again</button>'
      : '<p class="muted">The original configuration snapshot is unavailable for this older edited run.</p>');
}
async function openRunHistory() {
  openModal('Run history', '<p class="muted">Loading run history…</p>');
  modalBody.onclick = null;
  const loading = modalBody.firstElementChild;
  try {
    const { runs, active, readOnly } = await api('./run?history=1');
    const replayDisabled = active || readOnly;
    if (modal.hidden || modalBody.firstElementChild !== loading) return;
    if (!runs.length) {
      loading.textContent = 'No finished configured runs in this session.';
      return;
    }
    const options = runs.map((run) => '<option value="' + esc(run.id) + '">' + esc(runHistoryLabel(run)) + '</option>').join('');
    modalBody.innerHTML =
      '<div class="controls"><label class="setting">Run<select id="history-first">' + options + '</select></label>' +
      '<label class="setting">Compare with<select id="history-second"><option value="">No comparison</option>' + options + '</select></label></div>' +
      '<p class="muted">Durations are per stage and add up recorded attempts, including time waiting for approval. Parallel branches can overlap. Start again uses the original pinned configuration, not live flow edits or prior results.' +
      (readOnly ? ' Update Session Factory to replay runs from this read-only session.' :
        active ? ' Finish or stop the active run before starting again.' : '') + '</p>' +
      '<div id="history-results"></div><p id="history-error" class="msg err" aria-live="polite"></p>';
    const first = document.getElementById('history-first');
    const second = document.getElementById('history-second');
    const result = document.getElementById('history-results');
    const error = document.getElementById('history-error');
    const render = () => {
      for (const option of second.options) option.disabled = option.value === first.value;
      if (second.value === first.value) second.value = '';
      const a = runs.find((run) => run.id === first.value);
      const b = runs.find((run) => run.id === second.value);
      const left = new Map(a.stages.map((stage) => [stage.id, stage]));
      const right = new Map(b?.stages.map((stage) => [stage.id, stage]));
      const ids = new Set([...left.keys(), ...right.keys()]);
      result.innerHTML = b
        ? '<table class="run-comparison" aria-label="Configured run comparison"><thead><tr><th scope="col">Stage</th>' +
          [a, b].map((run) => '<th scope="col">' + historyRunInfo(run, replayDisabled) + '</th>').join('') +
          '</tr></thead><tbody>' + [...ids].map((id) => '<tr><th scope="row">' + esc(id) +
            '</th><td>' + historyStage(left.get(id)) + '</td><td>' + historyStage(right.get(id)) + '</td></tr>').join('') + '</tbody></table>'
        : historyRunInfo(a, replayDisabled) + '<ol>' + a.stages.map((stage) => '<li><div>' + historyStage(stage) + '</div></li>').join('') + '</ol>';
      error.textContent = '';
    };
    first.addEventListener('change', render);
    second.addEventListener('change', render);
    result.addEventListener('click', async (event) => {
      const branch = event.target.closest('button[data-open-session]');
      if (branch) return openSession(branch);
      const button = event.target.closest('[data-replay-run]');
      if (!button || button.disabled) return;
      button.disabled = true;
      try {
        const next = await api('./run', { method: 'POST', body: JSON.stringify({ action: 'replay', runId: button.dataset.replayRun }) });
        lastState = { ...next, settings: lastState?.settings }; last = ''; paint();
        if (document.contains(result)) closeModal();
      } catch (err) {
        error.textContent = err.message;
        button.disabled = false;
      }
    });
    render();
  } catch (err) {
    if (!modal.hidden && modalBody.firstElementChild === loading) {
      loading.className = 'msg err';
      loading.textContent = err.message;
    }
  }
}
async function runAction(action) {
  if (action === 'rollback') {
    openModal('Record production rollback',
      '<p class="muted">This only records a rollback already completed through your authorized process. It does not execute deployment or rollback commands.</p>' +
      '<label class="setting">Rollback verification evidence<textarea class="txt" id="rollback-evidence" maxlength="500" required></textarea></label>' +
      '<div class="controls"><div class="line"><button class="btn danger" id="rollback-save">Record rollback and stop</button><span class="msg" id="rollback-msg" aria-live="polite"></span></div></div>');
    document.getElementById('rollback-save').addEventListener('click', async () => {
      const message = document.getElementById('rollback-msg');
      try {
        const evidence = document.getElementById('rollback-evidence').value;
        const result = await api('./run', { method: 'POST', body: JSON.stringify({ action, evidence }) });
        lastState = { ...result, settings: lastState?.settings }; last = ''; paint(); closeModal();
      } catch (err) { message.textContent = err.message; message.className = 'msg err'; }
    });
    return;
  }
  if (action === 'save-as-configuration') {
    openModal('Save flow as configuration',
      '<div class="controls"><input class="txt" id="run-config-name" aria-label="Configuration name" placeholder="Configuration name" />' +
      '<div class="line"><button class="btn primary" id="run-config-save">Save</button><span class="msg" id="run-config-msg" aria-live="polite"></span></div></div>');
    document.getElementById('run-config-save').addEventListener('click', async () => {
      const message = document.getElementById('run-config-msg');
      try {
        await api('./run', { method: 'POST', body: JSON.stringify({
          action, name: document.getElementById('run-config-name').value,
        }) });
        await openConfigurations();
      } catch (err) { message.textContent = err.message; message.className = 'msg err'; }
    });
    return;
  }
  try {
    const result = await api('./run', { method: 'POST', body: JSON.stringify({ action }) });
    lastState = { ...result, settings: lastState?.settings }; last = ''; paint();
  } catch (err) {
    openModal('Configured run', '<p class="msg err">' + esc(err.message) + '</p>');
  }
}
// One-time approval of a verify command defined in a repository file.
function approveVerify(stageId) {
  const stage = (lastState?.run?.stages || []).find((item) => item.id === stageId);
  if (!stage) return;
  openModal('Approve verify command',
    '<p>Session Factory will run this command from <code>' + esc(stage.verifyApprovalSource) + '</code> in the session' + "'" + 's working directory (a parallel branch uses its own worktree) whenever the stage is reported done, with your permissions:</p>' +
    '<pre class="verify-out">' + esc(stage.verifyApprovalCommand) + '</pre>' +
    '<p class="muted">Approval is remembered for this exact command and file. If the command changes, it needs approval again.</p>' +
    '<div class="controls"><div class="line"><button class="btn primary" id="verify-approve-save">Approve</button><span class="msg" id="verify-approve-msg" aria-live="polite"></span></div></div>');
  document.getElementById('verify-approve-save').addEventListener('click', async () => {
    try {
      const result = await api('./run', { method: 'POST', body: JSON.stringify({ action: 'approve-verify', stageId }) });
      lastState = { ...result, settings: lastState?.settings }; last = ''; paint(); closeModal();
    } catch (err) {
      const m = document.getElementById('verify-approve-msg'); m.textContent = err.message; m.className = 'msg err';
    }
  });
}
`;
