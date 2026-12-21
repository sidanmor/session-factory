# Session Factory

A project-scoped GitHub Copilot extension that gives each Copilot session a persistent
**mission flow**: one linear checklist (mission, ordered steps, active step, blocker, progress)
plus a short activity trail, shown in a **Session Flow** canvas. With automatic mission flow (on by
default) it appears in every session and Copilot keeps it updated on each prompt and answer.

## What's here

| Path | Purpose |
| --- | --- |
| `.github/extensions/session-factory/extension.mjs` | Extension entry (scaffolded with `extensions_manage scaffold kind=canvas`): tools, hook, session-event observers, canvas. |
| `.github/extensions/session-factory/extension.json` | Canvas declaration (`session-factory`) and its read-only `get_mission_flow` action. |
| `.github/extensions/session-factory/store.mjs` | Pure state transitions and JSON persistence. |
| `.github/extensions/session-factory/settings.mjs` | Global user settings (automatic mission flow and default view). |
| `.github/extensions/session-factory/canvas-page.mjs` | Canvas page: list and graph flow views, view switch and ⚙ settings button. |
| `.github/extensions/session-factory/test/` | `node:test` suite for the state and settings logic. |
| `.github/skills/mission-flow/SKILL.md` | Skill telling the agent how to read/update the plan each turn. |

## How it works

- **Storage.** State lives in the session workspace (`session.workspacePath`) at
  `files/session-factory/mission-flow.json`, so it is per session and survives resume. It is
  written atomically (temp file + rename) and all writes are serialized in-process.
- **Agent tools.** `mission_flow_get`, `mission_flow_set_plan`, `mission_flow_update_step`,
  `mission_flow_set_blocker`. Marking a step `done` is rejected without `evidence`; `blocked`
  requires a `note`. Only one step can be `active`.
- **Per-turn guidance.** The `onUserPromptSubmitted` hook records a ≤120-character prompt excerpt
  in the activity trail and, while a mission exists, injects a short `additionalContext` reminder
  (mission, progress, active step, blocker, previous-turn outcome) that points to the skill.
- **Turn outcomes.** `session.idle`, `abort` and `session.error` events (root agent only) record a
  turn-end entry: `completed`, `interrupted` or `error`, whether the plan changed, and whether
  the active step was left incomplete. Turn ends **never** change step status.
- **Canvas.** A loopback HTTP server per canvas instance serves the page and a JSON snapshot that
  the page polls every 1.5 s. The mission flow is read-only. The toolbar (top right) has a
  **List / Graph** switch — List shows the checklist, Graph shows a flow from Start through each
  step to Mission complete, with arrows colored by progress — and the ⚙ settings button. The
  toolbar switch is local to the open canvas. Settings include a **Default view** selector
  (List or Graph) and a **Default flow** selector (Current Mission or Full Session); both
  apply to newly opened canvases and are remembered across sessions.
  Settings are saved through a per-server-token POST.

Use **Current Mission / Full Session** to switch between the current checklist and the session
overview. Full Session shows archived missions in order, followed by the current mission and a
timeline of user requests. Its header shows the automatic tracking setting, the current mission,
and combined step progress across saved missions. Only the current mission can have an active
step; chat requests without a saved plan are not counted as steps.
Both scopes support List and Graph. When the user starts a distinct
goal, `mission_flow_set_plan` with `newMission: true` archives the preceding plan with its
step statuses; revisions within one goal keep updating the current checklist. Existing sessions
show earlier requests from the chat, but plans replaced before archiving was available aren't
reconstructed.

Open it with `open_canvas` (`canvasId: "session-factory"`) or ask Copilot to show mission progress.

## Automatic mission flow

A global setting, **on by default**, toggled from the canvas ⚙ settings button and stored in
`$COPILOT_HOME/extensions/session-factory/artifacts/settings.json` (default `~/.copilot`).
Automatic mission flow is on by default. **Default view** starts at List and can be changed to
Graph in settings. **Default flow** starts at Current Mission and can be changed to Full Session
in settings. Choosing a flow or List/Graph from the toolbar affects only the open canvas; new
canvas instances use the selected defaults. Existing `view` preferences are migrated to
`defaultView` when settings are loaded. When automatic mission flow is on:

- **Every session shows the canvas.** At extension start (new or resumed session) the Mission
  Flow canvas opens if it is not already open.
- **Missing file → draft from the session.** If the session has no mission-flow file, the
  extension reads the session's user prompts (`session.getEvents()`) and writes a draft: the
  mission is taken from the first prompt and the last few prompts go into the activity trail. A
  brand-new session gets its draft on the first prompt.
- **Kept current every turn.** Each prompt injects context telling the agent to build the plan
  from the conversation if it is still a draft, and otherwise to revise it and update step
  statuses within the same turn, before its final answer.
- **One follow-up if no plan.** If a turn ends while the plan is still a draft, `onAgentStop`
  blocks once per session with a `[Session Factory] …` request to create the steps.

When off, the extension behaves as before: nothing opens automatically, no draft is created, and
tracking starts only once the agent sets a plan.

## Development

```powershell
node --test .github/extensions/session-factory/test/
```

After editing extension files, run `extensions_reload` in Copilot and check
`extensions_manage inspect session-factory`.

## Limitations (MVP)

- **No automatic step completion.** By design, nothing infers completion from a reply. If the
  agent does not call the tools, the checklist does not move; the skill and the per-prompt
  reminder are guidance, not enforcement.
- **No hidden planner.** The SDK gives extensions no background model call, so plan steps are
  written by the session's agent during a turn. A draft shows only the mission from the first
  prompt until the agent's next turn builds the steps.
- **Follow-up turn.** In automatic mode the extension may send at most one `[Session Factory]`
  follow-up per session (via `onAgentStop`) when a turn ends with only a draft. Otherwise it never
  sends its own prompt, so plan updates happen inside the user's turn.
- **Turn tracking is best-effort.** Outcomes come from in-process event observers. Events emitted
  while the extension is not running (e.g. during `/clear` or a reload, when extensions restart)
  are missed. A mission created mid-turn starts tracking turns from the next prompt.
- **Event mapping.** `abort` → interrupted, `session.error` → error, `session.idle` with
  `aborted: true` → interrupted, otherwise completed. Sub-agent events (with `agentId`) are ignored.
  A turn that ends normally but leaves the active step unfinished is reported as "step N still active".
- **Eager start.** `extension.json` deliberately omits `"initialization": "module"`: hooks and
  event observers must not rely on request-driven activation, so the extension starts with the
  session instead of on first canvas open.
- **Requires a session workspace.** If `session.workspacePath` is undefined, the tools return a
  failure and nothing is tracked.
- **Scope.** One linear checklist per session; no branching, no cross-session dashboard.
