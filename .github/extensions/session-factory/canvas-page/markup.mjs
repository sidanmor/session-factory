// Canvas page body markup: toolbar, settings panel, #root, step details drawer and dialog shell.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.
import { MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS } from "../settings.mjs";

export function bodyMarkup() {
    return `<div class="toolbar">
  <button class="btn" type="button" data-scope="factory" aria-pressed="false" title="Session Factory: configured stages from planning to production">Session Factory</button>
  <div class="seg" role="group" aria-label="Flow scope">
    <button type="button" data-scope="mission" aria-pressed="true">Current Mission</button>
    <button type="button" data-scope="session" aria-pressed="false">Full Session</button>
  </div>
  <div class="seg" role="group" aria-label="Session Flow view" id="view-seg">
    <button type="button" id="view-list" data-view="list" aria-pressed="true">List</button>
    <button type="button" id="view-graph" data-view="graph" aria-pressed="false">Graph</button>
    <button type="button" id="view-timeline" data-view="timeline" aria-pressed="false">Timeline</button>
  </div>
  <button class="btn" type="button" data-scope="dashboard" aria-pressed="false">All Sessions</button>
  <button class="btn" type="button" data-scope="team" aria-pressed="false">Team</button>
  <div class="tb-actions">
  <button class="icon" id="templates-btn" title="Mission templates" aria-label="Mission templates">Templates</button>
  <button class="icon" id="plan-history-btn" title="Plan history" aria-label="Plan history">History</button>
  <button class="icon" id="configurations-btn" title="Session configurations" aria-label="Session configurations">Configurations</button>
  <button class="icon" id="export-btn" title="Export the flow" aria-label="Export the flow">Export</button>
  <button class="icon gear" id="gear" title="Session Factory settings" aria-label="Session Factory settings" aria-haspopup="true" aria-expanded="false" aria-controls="panel">⚙</button>
  </div>
  <div class="panel" id="panel" hidden role="dialog" aria-label="Session Factory settings">
    <h2>Session Factory settings</h2>
    <label class="row">
      <input type="checkbox" id="auto" />
      <span>Automatic mission flow
        <div class="muted">Open this canvas in every session, draft the mission from the chat, and have Copilot keep the plan updated on every prompt and answer.</div>
      </span>
    </label>
    <label class="row">
      <input type="checkbox" id="auto-answer" />
      <span>Auto-answer recommended choices
        <div class="muted">For agent-initiated forms only. Every field must have an explicit, valid recommended choice.</div>
      </span>
    </label>
    <label class="setting" for="decision-timeout">Decision timeout (seconds)
      <input type="number" id="decision-timeout" min="1" max="86400" step="1" />
    </label>
    <label class="setting" for="recommended-timeout">Recommended option timeout (seconds)
      <input type="number" id="recommended-timeout" min="0" max="${MAX_RECOMMENDED_OPTION_TIMEOUT_SECONDS}" step="1" required disabled aria-describedby="recommended-timeout-help" />
      <span class="muted" id="recommended-timeout-help">Applies to new Copilot plan approvals. Set to 0 to turn it off.</span>
    </label>
    <label class="setting" for="supervisor-mode">Session Supervisor (this session)
      <select id="supervisor-mode" disabled>
        <option value="off">Off</option>
        <option value="suggest" selected>Suggest in Session Flow</option>
        <option value="guide">Guide in chat</option>
      </select>
    </label>
    <div class="muted">Guide can ask the agent for a read-only progress check after an interactive turn. It does not approve requests or advance a configured run.</div>
    <label class="setting" for="default-view">Default view
      <select id="default-view">
        <option value="list">List</option>
        <option value="graph">Graph</option>
        <option value="timeline">Timeline</option>
      </select>
    </label>
    <label class="setting" for="default-scope">Default flow
      <select id="default-scope">
        <option value="mission">Current Mission</option>
        <option value="session">Full Session</option>
        <option value="factory">Session Factory</option>
        <option value="dashboard">All Sessions</option>
        <option value="team">Team</option>
      </select>
    </label>
    <fieldset class="setting" id="notification-settings" disabled>
      <legend>Notifications</legend>
      <label class="row"><input type="checkbox" id="notify-desktop" /> Desktop notifications</label>
      <label class="row"><input type="checkbox" id="notify-webhook" /> Webhook notifications</label>
      <label for="webhook-url">HTTPS webhook URL</label>
      <input type="password" id="webhook-url" maxlength="2048" autocomplete="off" spellcheck="false" aria-describedby="webhook-status" />
      <span class="muted" id="webhook-status"></span>
      <div>
        <button class="btn" type="button" id="save-webhook">Save URL</button>
        <button class="btn" type="button" id="remove-webhook">Remove URL</button>
      </div>
    </fieldset>
    <div class="muted" id="settings-status" aria-live="polite"></div>
  </div>
</div>
<div class="decision-timeouts" id="decision-timeouts" role="status" aria-live="polite" hidden></div>
<div id="root"><p class="muted">Loading session flow…</p></div>
<div class="scrim" id="scrim" hidden></div>
<aside class="drawer" id="drawer" hidden role="dialog" aria-label="Step details">
  <div class="dhead"><h1 id="drawer-title">Step</h1><button class="btn" id="drawer-close" aria-label="Close step details">Close</button></div>
  <div id="drawer-info"></div>
  <div id="drawer-controls"></div>
</aside>
<div class="modal" id="modal" hidden role="dialog" aria-modal="true" aria-labelledby="modal-title">
  <div class="dhead"><h1 id="modal-title"></h1><button class="btn" id="modal-close" aria-label="Close dialog">Close</button></div>
  <div id="modal-body"></div>
</div>
`;
}
