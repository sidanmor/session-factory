// Dialogs: export.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
import { EXPORT_FORMATS } from "../../export.mjs";

export const DIALOGS_EXPORT_SCRIPT = `async function openExport() {
  openModal('Export flow',
    '<div class="controls"><div class="line"><select class="txt" id="ex-scope" aria-label="Export scope"><option value="mission">Current Mission</option><option value="session"' +
    (scope === 'session' ? ' selected' : '') + '>Full Session</option></select>' +
    '<select class="txt" id="ex-format" aria-label="Export format">${Object.entries(EXPORT_FORMATS).map(([id, { label }]) => `<option value="${id}">${label}</option>`).join("")}</select>' +
    '<button class="btn" id="ex-copy" disabled>Copy</button><button class="btn primary" id="ex-save">Save to session files</button></div>' +
    '<textarea class="txt" id="ex-text" readonly aria-label="Exported text"></textarea><div class="msg" id="ex-msg" aria-live="polite"></div></div>');
  const message = document.getElementById('ex-msg');
  const area = document.getElementById('ex-text');
  const copy = document.getElementById('ex-copy');
  const msg = (text, ok) => { message.textContent = text; message.className = 'msg ' + (ok ? 'ok' : 'err'); };
  const params = () => ({ scope: document.getElementById('ex-scope').value, format: document.getElementById('ex-format').value });
  let previewRequest = 0;
  const load = async () => {
    const request = ++previewRequest;
    area.value = ''; copy.disabled = true; msg('', true);
    try {
      const p = params();
      const out = await api('./export?scope=' + p.scope + '&format=' + p.format);
      if (request !== previewRequest) return;
      area.value = out.text; copy.disabled = false;
    } catch (e) { if (request === previewRequest) msg(e.message, false); }
  };
  document.getElementById('ex-scope').onchange = load;
  document.getElementById('ex-format').onchange = load;
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(area.value); msg('Copied.', true); }
    catch {
      area.select();
      try {
        if (document.execCommand('copy')) { msg('Copied.', true); return; }
      } catch {}
      msg('Select the text and copy it manually.', false);
    }
  };
  document.getElementById('ex-save').onclick = async () => {
    try {
      const out = await api('./export', { method: 'POST', body: JSON.stringify(params()) });
      msg('Saved to ' + out.file, true);
    } catch (e) { msg(e.message, false); }
  };
  load();
}
document.getElementById('export-btn').addEventListener('click', (e) => { e.stopPropagation(); openExport(); });

`;
