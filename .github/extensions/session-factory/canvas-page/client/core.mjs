// Core: token, escaping/time helpers, api() and the current view.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

import { elapsedStepMs, projectedFinish, stepSlipMs } from "../../store.mjs";

export function coreScript(token) {
    return `const TOKEN = ${JSON.stringify(token ?? "")};
${elapsedStepMs.toString()}
${stepSlipMs.toString()}
${projectedFinish.toString()}
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const time = (iso) => { try { return new Date(iso).toLocaleTimeString(); } catch { return ""; } };
const stamp = (iso) => { try { return iso ? new Date(iso).toLocaleString() : ""; } catch { return ""; } };
function duration(from, to) {
  if (!from) return '';
  const ms = Math.max(0, (to ? new Date(to) : new Date()) - new Date(from));
  return durationLabel(ms);
}
function durationLabel(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  return h < 24 ? h + 'h ' + (m % 60) + 'm' : Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
}
function slipLabel(step, now) {
  const ms = stepSlipMs(step, now);
  return ms ? 'Over estimate by ' + (ms < 60000 ? '<1 min' : Math.floor(ms / 60000) + ' min') : '';
}
const api = async (path, opts = {}) => {
  const res = await fetch(path, { cache: 'no-store', ...opts, headers: { 'Content-Type': 'application/json', 'X-Session-Factory-Token': TOKEN, ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
  return body;
};
let view = 'list';

`;
}
