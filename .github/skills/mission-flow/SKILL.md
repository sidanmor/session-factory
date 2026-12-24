---
name: mission-flow
description: Keep this session's Session Factory mission flow (a persistent, linear checklist shown in the Session Flow canvas) in sync with real progress. Use when the user states a multi-step goal for the session, when a "[Session Factory mission flow]" reminder appears in context, or when asked about mission/plan progress.
---

# Mission flow

The `session-factory` project extension (`.github/extensions/session-factory/`) stores a
current checklist and archives previous missions in the session workspace
(`<session workspace>/files/session-factory/mission-flow.json`) and shows it in the
**Session Flow** canvas (`canvasId: session-factory`).

Tools:

| Tool | Use |
| --- | --- |
| `mission_flow_get` | Read mission, steps, active step, blocker and progress. |
| `mission_flow_set_plan` | Create or revise the plan (`mission` + ordered `steps`, each a title string or `{title, subSteps, verify, verifyTimeoutSeconds}` with an array of sub-step title strings). Set `newMission: true` for a distinct goal to archive the previous plan. `verify` attaches a check command to the step (timeout 1–900 s, default 120). |
| `mission_flow_update_step` | Set a step or optional 1-based `subStep` within that step to `pending`, `active`, `done` (needs `evidence`), `blocked` (needs `note`) or `skipped` (excluded from progress). If the step has a `verify` command, Session Factory runs it when the step itself is marked `done` and rejects `done` on a non-zero exit; fix the cause and retry. |
| `mission_flow_set_blocker` | Record a blocker (optionally on a step) or clear it with an empty `reason`. |
| `mission_flow_complete_configured_stage` | Complete the active configured stage using its exact stage/attempt IDs and concrete evidence. A stage verify command is run first and must exit 0; a repository command the user has not approved yet is recorded as not run and does not block. |
| `mission_flow_fail_configured_stage` | Report a failed configured stage using its exact stage/attempt IDs and concrete evidence. |
| `mission_flow_suggest_configured_run_edit` | Propose (but never apply) an edit to a configured run; the user approves or rejects it in the canvas. |
| `mission_flow_link_work_item` | Only when the user asks: link the mission (or, after that, a step) to a GitHub issue or Azure DevOps work item, or `unlink`. |
| `mission_flow_sync_work_items` | Sync linked work items now (also runs automatically at turn end, rate-limited). |

**External work-item hints.** When a linked issue or work item is closed (or a checklist box is
ticked) outside the session, the reminder shows an "External work-item hint". It is non-binding:
verify the real state or ask the user before changing any step; never mark a step done from a hint alone.

`mission_flow_set_plan` accepts plain step titles and `{ "title": "Build", "estimateMinutes": 30 }`
objects in the same `steps` array. Estimates are optional whole minutes (1–525600). On a
revision, a matching title keeps its estimate when omitted; set `estimateMinutes` to `null`
to clear it. The step drawer can also edit estimates on the current mission.

The **Session Flow** canvas has per-canvas Current Mission/Full Session and List/Graph/Timeline switches.
The **Default flow** and **Default view** settings control the initial selection for newly opened
canvases; toolbar switches affect only the open canvas.
Switch between **Current Mission** and **Full Session** to see either the current plan or
all saved missions and the session's user requests.

The canvas also records, per step, its timing, the prompt that started it, the latest reply
excerpt and the files, commits, links and commands from tool calls while it is active, so keep
the right step `active` while you work. Ask Copilot actions send `[Session Flow] …` requests such
as "Continue/Verify/Explain step N"; treat those as normal user requests and re-read the plan
with `mission_flow_get` first.

Use optional sub-steps for a short checklist within a parent, not to add another level or branch.
For example, `{ "title": "Build", "subSteps": ["Compile", "Package"] }` can appear alongside
plain step titles. Update item `2.1` with `step: 2, subStep: 1`. Sub-steps roll up separately
(excluding skipped items) and never set the parent status, active parent step, or mission blocker.
Mark the parent done explicitly after verifying its outcome. On revision, matching titles retain
status and evidence case-insensitively; sub-step titles match only within the same parent. Omit
`subSteps` (including by using a plain title) to keep the checklist, or pass `[]` to clear it.

**Stalled steps.** If the reminder says the active step is stalled (several turns without a plan
update), finish it and mark it done with evidence, mark it `blocked` with a note, or revise the
plan. Don't just re-mark it active to silence the alert.
**Completion signals.** If the reminder lists completion signals for the active step (tests
passed, push, PR opened/merged), treat them as a hint only: check the step's actual outcome and
mark it done with evidence if verified; otherwise keep working. Never mark done on signals alone.

## Automatic mode

When **automatic mission flow** is on (the default; toggled from the canvas ⚙ settings button),
the extension opens the canvas in every session and drafts a mission from the chat's prompts
when no plan exists. Each prompt then carries a reminder telling you to act **within this turn,
before your final answer**:

- **Draft or no steps:** call `mission_flow_set_plan` with a refined one-sentence mission and 3–7
  ordered steps derived from the whole conversation, then mark the current step `active`.
- **Plan exists:** revise it when the scope changes within the same goal. For a distinct
  goal, use `newMission: true`. Keep the active step current and mark verified steps `done`.

If a turn ends while the plan is still a draft, the extension sends one
`[Session Factory] …` follow-up asking for the steps; do only that and stop, without repeating
the previous answer. Rules below still apply: never mark a step done without verification.

## Configured runs

When the reminder says a **configured run** is active, Session Factory owns the ordered stages and
dispatches one stage at a time unless consecutive stages share a parallel group. In the parent,
follow the launch prompt to start each coordinated child once without waiting for its result;
do not perform or report branch work yourself. In a child, follow the supplied branch prompt
and report verified evidence to the parent using its exact message format.
For a regular stage, carry out only the current stage, verify its completion criterion,
and call `mission_flow_complete_configured_stage` with the exact IDs and evidence in the stage
prompt. Do not start the next stage yourself. The run is separate from your mission checklist: keep
using `mission_flow_set_plan` and `mission_flow_update_step` as usual to plan and track your own
work inside the current stage (the user sees the run in the **Session Factory** view and your
checklist in **Current Mission**). If the stage flow needs to change, use
`mission_flow_suggest_configured_run_edit`; it remains a proposal until the user approves it in
Session Flow. When the stage prompt says the run is starting, first show the user the listed flow
in chat. When it says the stage needs user input, ask that question with `ask_user` (unless the
conversation already answers it) and use the answer; never invent it, and do not fail a stage just
because input was missing. If a stage cannot meet its criterion, call `mission_flow_fail_configured_stage` with
the exact stage/attempt IDs and concrete failure evidence; Session Factory will follow the
configured retry route or pause for the user. For catalog flows, respect the selected prerequisite
order. A stage marked as an approval gate is manual: never proceed past it before the user approves
it. A rollback action records evidence of a rollback the user has already completed; it
does not execute a rollback. Normal manual mission flows continue to follow the rules below.

## Every turn

1. **Start of turn.** If the prompt carries a `[Session Factory mission flow]` reminder, or the
   user refers to the mission, call `mission_flow_get` before acting. If the previous turn ended
   `interrupted` or `error`, re-check the active step's real state (files, tests, git) before
   assuming any of it was finished.
2. **New multi-step goal.** When the user gives the session a goal that needs several distinct
   steps and no mission exists, call `mission_flow_set_plan` with a one-sentence mission and 3–8
   short, outcome-oriented steps in execution order. Without automatic mode, do not create a plan
   for one-shot questions.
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

- Branch the plan or nest sub-steps more than one level deep.
- Copy conversation text into steps, notes or evidence. Keep entries short.
- Edit `mission-flow.json` by hand; always use the tools so the activity trail stays consistent.
- Open the canvas unprompted on every turn. Automatic mode opens it once per session; otherwise
  open it (`open_canvas` with `canvasId: "session-factory"`) when the user asks to see progress.
