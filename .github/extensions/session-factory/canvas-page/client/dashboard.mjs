// All Sessions dashboard renderer.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const DASHBOARD_SCRIPT = `function renderDashboard(d) {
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
    '<div class="cards">' + (cards || '<p class="muted">No sessions have a mission flow yet.</p>') + '</div>';
}

`;
