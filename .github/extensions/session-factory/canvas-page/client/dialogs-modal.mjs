// Dialogs: shared modal open/close.
// Browser-side script fragment (inline <script> of the canvas page). All fragments share
// one global scope in the browser, so they may reference each other's declarations.
// Moved verbatim from canvas-page.mjs; the text is concatenated by renderPage() in order.

export const DIALOGS_MODAL_SCRIPT = `// ---- Dialogs: templates and export ----
function openModal(title, html) {
  lastFocus = document.activeElement;
  modalTitle.textContent = title; modalBody.innerHTML = html;
  modal.hidden = false; scrim.hidden = false;
  document.getElementById('modal-close').focus();
}
function closeModal() {
  if (modal.hidden) return;
  modal.hidden = true;
  if (drawer.hidden) scrim.hidden = true;
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}
document.getElementById('modal-close').addEventListener('click', closeModal);
`;
