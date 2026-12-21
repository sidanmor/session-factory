# Session Factory

A project-scoped GitHub Copilot extension that gives each Copilot session a persistent
**mission flow**: one linear checklist (mission, ordered steps, active step, blocker, progress)
plus a short activity trail, shown in a read-only **Mission Flow** canvas.

## What's here

| Path | Purpose |
| --- | --- |
| `.github/extensions/session-factory/extension.mjs` | Extension entry (scaffolded with `extensions_manage scaffold kind=canvas`): tools, hook, session-event observers, canvas. |
| `.github/extensions/session-factory/extension.json` | Canvas declaration (`session-factory`) and its read-only `get_mission_flow` action. |
| `.github/extensions/session-factory/store.mjs` | Pure state transitions and JSON persistence. |
| `.github/extensions/session-factory/canvas-page.mjs` | Read-only HTML page served to the canvas. |
| `.github/extensions/session-factory/test/` | `node:test` suite for the state logic. |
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
- **Canvas.** Read-only; a loopback HTTP server per canvas instance serves the page and a JSON
  snapshot that the page polls every 1.5 s. No controls write state.

Open it with `open_canvas` (`canvasId: "session-factory"`) or ask Copilot to show mission progress.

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
- **No follow-up model turn.** The extension never sends its own prompt after a reply
  (no `session.send`, no `onAgentStop` block), so plan updates happen only inside the user's turn.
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
