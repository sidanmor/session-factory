// Assembles the canvas page's inline browser script from its fragments.
// Order matters: fragments are concatenated into one <script> and run top to
// bottom, so declarations used during the initial run (DOM references, state)
// must come before the code that runs immediately (listeners, tick()).

import { coreScript } from "./core.mjs";
import { VIEWS_SCRIPT } from "./views.mjs";
import { RENDER_SCRIPT } from "./render.mjs";
import { DASHBOARD_SCRIPT } from "./dashboard.mjs";
import { STATE_SCRIPT } from "./state.mjs";
import { DRAWER_SCRIPT } from "./drawer.mjs";
import { DIALOGS_MODAL_SCRIPT } from "./dialogs-modal.mjs";
import { DIALOGS_CONFIGURATIONS_SCRIPT } from "./dialogs-configurations.mjs";
import { DIALOGS_TEMPLATES_SCRIPT } from "./dialogs-templates.mjs";
import { DIALOGS_PLAN_HISTORY_SCRIPT } from "./dialogs-plan-history.mjs";
import { DIALOGS_EXPORT_SCRIPT } from "./dialogs-export.mjs";
import { settingsScript } from "./settings.mjs";
import { pollScript } from "./poll.mjs";

export function clientScript(token) {
    return [
        coreScript(token),
        VIEWS_SCRIPT,
        RENDER_SCRIPT,
        DASHBOARD_SCRIPT,
        STATE_SCRIPT,
        DRAWER_SCRIPT,
        DIALOGS_MODAL_SCRIPT,
        DIALOGS_CONFIGURATIONS_SCRIPT,
        DIALOGS_TEMPLATES_SCRIPT,
        DIALOGS_PLAN_HISTORY_SCRIPT,
        DIALOGS_EXPORT_SCRIPT,
        settingsScript(),
        pollScript(),
    ].join("");
}
