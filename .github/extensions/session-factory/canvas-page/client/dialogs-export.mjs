// Dialogs: export.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const DIALOGS_EXPORT_SCRIPT = `async function openExport() {
  openModal('Export flow',
    '<div class="controls"><div class="line"><select class="txt" id="ex-scope" aria-label="Export scope"><option value="mission">Current Mission</option><option value="session"' +
    (scope === 'session' ? ' selected' : '') + '>Full Session</option></select>' +
    '<select class="txt" id="ex-format" aria-label="Export format"><option value="markdown">Markdown</option><option value="mermaid">Mermaid</option></select>' +
    '<button class="btn" id="ex-copy">Copy</button><button class="btn primary" id="ex-save">Save to session files</button></div>' +
    '<textarea class="txt" id="ex-text" readonly aria-label="Exported text"></textarea><div class="msg" id="ex-msg" aria-live="polite"></div></div>');
  const msg = (text, ok) => { const m = document.getElementById('ex-msg'); m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); };
  const params = () => ({ scope: document.getElementById('ex-scope').value, format: document.getElementById('ex-format').value });
  const load = async () => {
    try {
      const p = params();
      const out = await api('./export?scope=' + p.scope + '&format=' + p.format);
      document.getElementById('ex-text').value = out.text; msg('', true);
    } catch (e) { msg(e.message, false); }
  };
  document.getElementById('ex-scope').onchange = load;
  document.getElementById('ex-format').onchange = load;
  document.getElementById('ex-copy').onclick = async () => {
    const area = document.getElementById('ex-text');
    try { await navigator.clipboard.writeText(area.value); msg('Copied.', true); }
    catch { area.select(); try { document.execCommand('copy'); msg('Copied.', true); } catch { msg('Select the text and copy it manually.', false); } }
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
