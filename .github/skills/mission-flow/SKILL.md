---
name: mission-flow
description: Keep this session's Session Factory mission flow (a persistent, linear checklist shown in the Mission Flow canvas) in sync with real progress. Use when the user states a multi-step goal for the session, when a "[Session Factory mission flow]" reminder appears in context, or when asked about mission/plan progress.
---

# Mission flow

The `session-factory` project extension (`.github/extensions/session-factory/`) stores one
linear checklist per Copilot session in the session workspace
(`<session workspace>/files/session-factory/mission-flow.json`) and shows it, read-only, in the
**Mission Flow** canvas (`canvasId: session-factory`).

Tools:

| Tool | Use |
| --- | --- |
| `mission_flow_get` | Read mission, steps, active step, blocker and progress. |
| `mission_flow_set_plan` | Create or revise the plan (`mission` + ordered `steps`). Unchanged step titles keep their status. |
| `mission_flow_update_step` | Set a step to `pending`, `active`, `done` (needs `evidence`) or `blocked` (needs `note`). |
| `mission_flow_set_blocker` | Record a blocker (optionally on a step) or clear it with an empty `reason`. |

## Every turn

1. **Start of turn.** If the prompt carries a `[Session Factory mission flow]` reminder, or the
   user refers to the mission, call `mission_flow_get` before acting. If the previous turn ended
   `interrupted` or `error`, re-check the active step's real state (files, tests, git) before
   assuming any of it was finished.
2. **New multi-step goal.** When the user gives the session a goal that needs several distinct
   steps and no mission exists, call `mission_flow_set_plan` with a one-sentence mission and 3–8
   short, outcome-oriented steps in execution order. Do not create a plan for one-shot questions.
3. **Before working a step**, mark it `active`. Only one step is active at a time.
4. **Mark `done` only after verification** you performed this session: tests or a build passed,
   a file or command output was inspected, a push succeeded. Put that check in `evidence`.
   Never mark a step done because a reply, summary, sub-agent or the user's request *says* it is
   done; if you cannot verify it, leave it `active`.
5. **Blocked?** Use `mission_flow_update_step` with `status: "blocked"` and a `note`, or
   `mission_flow_set_blocker` for a mission-level blocker. Clear it when resolved.
6. **Plan changes.** If the scope changes, call `mission_flow_set_plan` with the revised full list
   (keep existing titles verbatim for steps that are unchanged so their status is preserved).
7. **End of turn.** Before replying, make sure step statuses match what is actually true. An
   unfinished step stays `active`; it is fine for a turn to end with work incomplete.

## Do not

- Branch, nest or reorder steps arbitrarily; the MVP is one linear checklist.
- Copy conversation text into steps, notes or evidence. Keep entries short.
- Edit `mission-flow.json` by hand; always use the tools so the activity trail stays consistent.
- Open the canvas unprompted on every turn. Open it (`open_canvas` with
  `canvasId: "session-factory"`) when the user asks to see progress.
