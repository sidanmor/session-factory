// Canvas page. The server serves this shell plus JSON snapshots (./state,
// ./session-flow, ./dashboard); the page polls them and renders the flow as a
// list, a graph or a timeline. Clicking a step opens a details drawer with
// timing, prompt, reply, artifacts, Ask Copilot actions and edit controls.
// The drawer and dialogs live outside #root so polling never wipes forms.
//
// The page is assembled from modules under ./canvas-page/:
//   styles.mjs            the <style> block
//   markup.mjs            body markup (toolbar, settings panel, drawer, dialog shell)
//   client/index.mjs      the inline <script>, concatenated from client/*.mjs
//                         fragments (core, views, render, dashboard, state, drawer,
//                         dialogs-*, settings, poll) that share one browser scope.

import { STYLES } from "./canvas-page/styles.mjs";
import { bodyMarkup } from "./canvas-page/markup.mjs";
import { clientScript } from "./canvas-page/client/index.mjs";

export function renderPage(token) {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Session Flow</title>
<style>
${STYLES}</style>
</head>
<body>
${bodyMarkup()}<script>
${clientScript(token)}</script>
</body>
</html>`;
}