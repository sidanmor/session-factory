# Session Factory

A project-scoped GitHub Copilot extension that gives each Copilot session a persistent
**mission flow**: one ordered checklist (mission, steps with optional sub-steps, active step, blocker, progress)
plus a short activity trail, shown in a **Session Flow** canvas. With automatic mission flow (on by
default) it appears in every session and Copilot keeps it updated on each prompt and answer.

## What's here

| Path | Purpose |
| --- | --- |
| `.github/extensions/session-factory/extension.mjs` | Extension entry (scaffolded with `extensions_manage scaffold kind=canvas`): tools, hook, session-event observers, canvas. |
| `.github/extensions/session-factory/extension.json` | Canvas declaration (`session-factory`) and its read-only `get_mission_flow` action. |
| `.github/extensions/session-factory/store.mjs` | Pure state transitions and JSON persistence. |
| `.github/extensions/session-factory/schema.mjs` | `mission-flow.json` schema version, migration chain and structural validation. |
| `.github/extensions/session-factory/settings.mjs` | Global user settings, including notification preferences. |
| `.github/extensions/session-factory/notifications.mjs` | Detects new alert conditions and delivers desktop or webhook notifications. |
| `.github/extensions/session-factory/verify.mjs` | Extension-side verify commands: shell runner (working directory, timeout, output tail) and one-time approvals for repository-sourced commands. |
| `.github/extensions/session-factory/decisions.mjs` | Validates and submits explicit default choices for eligible agent-initiated forms. |
| `.github/extensions/session-factory/activity.mjs` | Extracts files, commands, commits and GitHub links from tool events, and detects completion signals (tests passed, push, PR opened/merged). |
| `.github/extensions/session-factory/github-status.mjs` | Reads and caches live PR and issue status through `gh`. |
| `.github/extensions/session-factory/templates.mjs` | Built-in and user mission templates. |
| `.github/extensions/session-factory/template-history.mjs` | Deterministic template suggestions from saved mission plans. |
| `.github/extensions/session-factory/configurations.mjs` | Stage configurations: per repository (`.github/session-factory.json`), personal, and the built-in default. |
| `.github/extensions/session-factory/export.mjs` | Mission and session exports: Markdown, Mermaid, PR descriptions, status updates, and postmortems. |
| `.github/extensions/session-factory/dashboard.mjs` | Read-only scan of all sessions with a mission flow. |
| `.github/extensions/session-factory/analytics.mjs` | Pure cross-session analytics over cached dashboard data. |
| `.github/extensions/session-factory/team-dashboard.mjs` | Opt-in publishing and reading of Team summaries via GitHub. |
| `.github/extensions/session-factory/nesting.mjs` | Parent/child session links and live child summaries for nested sessions. |
| `.github/extensions/session-factory/workitems.mjs` | Opt-in work-item sync with GitHub issues (`gh`) and Azure DevOps work items (`az boards`). |
| `.github/extensions/session-factory/canvas-page.mjs` | Canvas page entry: `renderPage(token)` assembles the HTML from the `canvas-page/` modules below. |
| `.github/extensions/session-factory/canvas-page/styles.mjs` | Canvas page styles. |
| `.github/extensions/session-factory/canvas-page/markup.mjs` | Canvas page body markup: toolbar, ⚙ settings panel, step details drawer and dialog shell. |
| `.github/extensions/session-factory/canvas-page/client/` | Browser script fragments, concatenated in order by `client/index.mjs` into one inline script: `core` (helpers, API), `views` (list, graph, timeline, nested sessions), `render` (Current Mission, Session Factory, Full Session), `dashboard`, `state` (DOM references, paint, view and scope), `drawer`, `dialogs-*` (modal, configurations, templates, export), `settings` and `poll`. |
| `.github/extensions/session-factory/test/` | `node:test` suite for the state, schema and settings logic, plus zero-dependency canvas UI tests (`canvas-page.test.mjs` runs the page script in `node:vm` against a fake DOM). |
| `.github/skills/mission-flow/SKILL.md` | Skill telling the agent how to read/update the plan each turn. |

## How it works

- **Storage.** State lives in the session workspace (`session.workspacePath`) at
  `files/session-factory/mission-flow.json`, so it is per session and survives resume. It is
  written atomically (temp file + rename) and all writes are serialized in-process.
- **Schema versioning.** The file carries two fields. `version` is the file format and stays `1`,
  so releases up to v0.8.0 (which only accept `version === 1` and otherwise start a fresh flow
  over the file) keep reading upgraded files instead of overwriting them. `schemaVersion`
  (currently `2`, defined in `schema.mjs`) drives migrations.
  On load an ordered migration chain upgrades older files (`0→1` stamps unversioned legacy
  files, `1→2` fills fields added since v1 such as `pastMissions`, `turn`, archived mission
  progress and configured-run history arrays), then structural validation repairs fixable
  problems (untitled steps, unknown statuses, several active steps, out-of-range blockers,
  malformed activity, child links or runs). Plain reads (tools, canvas, dashboard) only migrate
  and repair in memory; the serialized write path persists the result and keeps the original as
  `mission-flow.json.schema<N>.bak` (migration) or `mission-flow.json.repaired-<time>.bak` (repair).
  Files that cannot be repaired (invalid JSON, non-object root, unusable `version` or
  `schemaVersion`, non-array `steps`) are moved to `mission-flow.json.corrupt-<time>.bak` and the
  session starts fresh. A file with a **newer** `schemaVersion` (or a newer `version` alongside a
  `schemaVersion`) is shown read-only with a warning and is never overwritten: writes fail with a
  "read-only" error until Session Factory is updated. Each warning is logged once per session.
- **Agent tools.** `mission_flow_get`, `mission_flow_set_plan`, `mission_flow_update_step`,
  `mission_flow_set_blocker`. Marking a step `done` is rejected without `evidence`; `blocked`
  requires a `note`; `skipped` removes a step from progress totals. Only one step can be `active`.
  `mission_flow_link_work_item` and `mission_flow_sync_work_items` manage
  [work-item sync](#work-item-sync).
  Step objects can include `estimateMinutes` alongside `subSteps`. Estimates are optional
  whole minutes (1–525600). An unchanged title keeps its estimate unless you supply a new
  value or `estimateMinutes: null` to clear it.
- **Sub-steps.** In `mission_flow_set_plan`, mix plain titles with objects such as
  `{ "title": "Build", "subSteps": ["Compile", "Package"] }`. Set a sub-step's status with
  `mission_flow_update_step` by passing the 1-based `step` and `subStep` (e.g. `2` and `1`).
  Sub-steps use the same statuses, evidence, and note rules. List, Graph, Timeline, and
  Markdown/Mermaid exports show them under their parent, with a separate completion count
  excluding skipped sub-steps. They do not change the parent's status, the mission blocker,
  or overall step totals. Revisions match titles case-insensitively within the same parent;
  omit `subSteps` to keep the existing checklist or pass `[]` to clear it. Existing saved
  missions and flat plans still work.
- **Verify checks.** A step can carry an optional `verify` shell command: pass steps to
  `mission_flow_set_plan` as `{ "title": "Tests pass", "verify": "npm test", "verifyTimeoutSeconds": 300 }`
  (a plain title keeps the existing settings), or set them with `mission_flow_update_step`'s
  `verify` (empty string clears it) and `verifyTimeoutSeconds` arguments. When such a step is
  marked `done`, the extension itself runs the command through the platform shell in the session's
  working directory with a timeout of `verifyTimeoutSeconds` (1–900, default 120). Exit code 0
  records the exit code, duration and the last 20 lines (≤2,000 characters) of combined output as
  verified evidence; `evidence` then defaults to the verify result. A non-zero exit, timeout or
  launch failure rejects `done`, keeps the step's status, and stores the failed result. Changing
  the command discards the previous result. The step details drawer shows the command, timeout,
  pass/fail, exit code, duration and output tail.
  - **Working directory.** The extension asks the runtime for the session's current directory
    (`session.rpc.metadata.snapshot()`: `executionWorkingDirectory`, then `workingDirectory`),
    then uses the `workingDirectory` reported with the latest prompt or agent-stop hook, then the
    one the canvas host reported. It never falls back to the extension process's directory. If none
    is an existing directory, the command is recorded as *not run — no working directory*, and
    `done` proceeds with the agent's own `evidence`.
  - **Agent-supplied commands** (from `mission_flow_set_plan`, `mission_flow_update_step`, live run
    edits, or approved edit suggestions) run in the agent's own session context without extra
    approval.
  - **Sub-steps and estimates.** `verify` belongs to the parent step and combines with `subSteps`
    and `estimateMinutes` in the same step object. Marking a sub-step `done` never runs it; passing
    `verify` or `verifyTimeoutSeconds` together with `subStep` is rejected.
  - **Conditional and parallel stages.** A stage skipped by its `when` condition never runs its
    verify command and keeps no result. Each parallel branch runs its own pinned command when it
    reports `completed`, in that branch session's working directory (the `cwd` recorded in its
    session `workspace.yaml`, never the parent's). The repository-approval rule still applies. A
    branch cannot be told that its report was rejected, so a failing verify fails that branch,
    with the verify result as evidence, and follows the usual branch-failure route.
  - **Saved state.** Schema validation checks `verify`, `verifyTimeoutSeconds`, `verifySource`
    and recorded results on steps, stages, dispatch snapshots, pinned stages and attempt history,
    and drops malformed values. A malformed repository source drops the command itself, so it can
    never skip approval. `verify-approvals.json` entries count only if their hash matches their
    exact command and source file.
- **Per-turn guidance.** The `onUserPromptSubmitted` hook records a ≤120-character prompt excerpt
  in the activity trail and, while a mission exists, injects a short `additionalContext` reminder
  (mission, progress, active step, blocker, previous-turn outcome) that points to the skill.
- **Turn outcomes.** `session.idle`, `abort` and `session.error` events (root agent only) record a
  turn-end entry: `completed`, `interrupted` or `error`, whether the plan changed, and whether
  the active step was left incomplete. Turn ends **never** change step status.
- **Canvas.** A loopback HTTP server per canvas instance serves the page and a JSON snapshot that
  the page polls every 1.5 s. The toolbar (top right) has a
  **List / Graph / Timeline** switch — List shows the checklist, Graph shows a flow from Start
  through each step to Mission complete, and Timeline shows when work happened — and the ⚙ settings button. The
  toolbar switch is local to the open canvas. Settings include a **Default view** selector
  (List, Graph or Timeline) and a **Default flow** selector (Current Mission, Full Session, Session Factory, All Sessions or Team); both
  apply to newly opened canvases and are remembered across sessions. **Auto-answer recommended
  choices** is enabled by default with a **Decision timeout** of 60 seconds. At expiry, Session
  Factory submits defaults only for agent-initiated structured forms where every field has an
  explicit default that matches an allowed choice; it shows the countdown in the canvas. Legacy
  choice prompts, forms without complete valid defaults, MCP-originated prompts, and approval or
  permission requests are excluded from this form setting. Disabling it cancels active form countdowns.
  Settings are saved through a per-server-token POST.

### Notifications

In **Session Factory settings → Notifications**, turn on **Desktop notifications**,
**Webhook notifications**, or both. Both are off by default and apply across sessions.
Notifications fire when a step first stalls, a blocker is set or changed, a configured run
enters an approval wait, or a configured stage reports failure (including failures that
route to a retry). Ongoing conditions do not repeat or replay after restart. A later stall,
new approval wait, or failed retry can notify again.

Desktop delivery uses Windows PowerShell to show a toast, `osascript` on macOS, and
`notify-send` on Linux. It needs a graphical desktop on the extension host, enabled OS
notifications, and the corresponding command available on that host.

For webhook delivery, save an **HTTPS webhook URL** and enable the webhook toggle.
The endpoint receives a JSON POST with a Teams-compatible Adaptive Card containing only a
generic event message, not mission titles, blocker reasons, or failure evidence. Treat the
URL as a secret: it is stored in local user settings, not shown after saving, and can be
replaced or removed in the dialog. Disabling delivery preserves the saved URL.

Delivery is best-effort: each enabled channel gets one attempt per event. Failures are logged
without credentials and never stop or delay mission or run updates.

### Session Supervisor

The supervisor defaults to **Suggest**. After a completed interactive user request, it
uses the current mission, completed steps, blockers, and turn history to identify
the next pending step, call out incomplete validation, or flag a stalled step.
Recommendations are shown in **Current Mission**. Not every turn needs a recommendation.
When an open PR linked to the active step has failing checks, the supervisor panel flags it
without sending a chat follow-up. The alert clears when the failure or active step changes.

In the canvas settings, choose **Guide in chat** to let Session Factory send the current
agent one clearly labeled, read-only follow-up per eligible user request. It asks the
agent to compare the checklist with the conversation and recommend one next step
without executing it. This choice is saved only for the current session. **Off**
disables recommendations and follow-ups. Changing modes does not replay prior turns.

Guide does not run after interrupted or failed turns, on supervisor-generated turns,
or while the session is busy or has a pending user decision or permission. A configured
run retains control of its stage order, retries, and approvals. If the runtime cannot
confirm that guidance was sent, Session Factory records the uncertainty rather than retrying.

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

### Work-item sync

Off by default and **opt-in per mission**: ask Copilot to link the current mission, and it calls
`mission_flow_link_work_item`. A new mission (`newMission: true`) starts unlinked; revisions keep the links.

- **Link the mission** to a GitHub issue (`provider: "github"`, an issue `url` or `repo` + `number`)
  and/or an Azure DevOps work item (`provider: "ado"`, a work item `url` or `id`, optional `org`).
  Then optionally link individual **steps** to their own GitHub issues or ADO child items with
  `step`. `unlink: true` removes a link; removing the last mission link turns sync off.
- **Push (session → work item).** The checklist is mirrored to GitHub in one of two modes:
  - `comment` (default): one Session Factory comment, edited in place.
  - `checklist`: a task list between `<!-- session-factory:mission-flow:start/end -->` markers in
    the issue body. The rest of the body is untouched.

  Linked step issues appear as `#N` and ADO items as `AB#N`. Sub-steps are mirrored as nested
  task-list items under their step. They cannot be linked to work items, and they do not affect
  ADO states. The ADO item's state follows the
  mission: `New` until a step starts, `Active` while work is in progress, and `Closed` when every
  step is done. Linked ADO child items follow their step the same way. These are Agile process
  names; the process template is not detected, so override them with
  `states: { pending, active, done }`, for example `Done` for Scrum or Basic.
- **Pull (work item → session), never binding.** A closed mission issue or ADO item, a closed
  step issue or child item, or a checklist box someone ticked on GitHub becomes an **external hint**.
  Hints appear in the canvas, in `mission_flow_get`, and in the per-prompt reminder. They never
  change step status: the agent must verify the work or ask the user. Sync never closes or reopens
  GitHub issues, and never reopens an ADO item someone closed. A box ticked on GitHub is kept
  ticked rather than reverted.
- **When.** Automatically at the end of each completed turn, and on demand with
  `mission_flow_sync_work_items`. Automatic syncs run at most once per `minIntervalSeconds`
  (default 60). Manual syncs wait at least 10 s. One sync runs at a time. Unchanged checklists
  and states are not rewritten.
- **CLIs.** GitHub uses `gh api` (run `gh auth login`); Azure DevOps uses `az boards work-item`
  (Azure CLI with the `azure-devops` extension; `org` defaults to `az devops configure`). A
  missing CLI or failed call is recorded as the last sync error and shown in the canvas.
  It never fails the turn or changes the mission.
- **Stored state.** Links and sync state live in `mission-flow.json` as `workItems` (mission) and
  `steps[].workItem`. Schema validation drops any link that doesn't match the expected shape:
  repository `owner/name`, positive integer IDs, an `https://dev.azure.com/<org>` or
  `*.visualstudio.com` organization, and plain state names. Dropped links are never passed to a
  CLI. If no valid mission link remains, sync is turned off.

## Step details and more

- **Step details.** Click any step (List, Graph or Timeline) to open a drawer with its status,
  start/finish time, estimated and actual duration, the prompt that started it, the latest reply excerpt, evidence,
  and the files changed, commits, GitHub links and shell commands recorded while it was active.
  Files come from built-in edit tools (`fileEdits`), commits and links are parsed from tool
  output, and the extension ignores its own `mission_flow_*` tools.
- **Live GitHub status.** GitHub.com PR and issue links show state badges on steps and next to
  the links in the drawer. PR badges also show check status and review decision when available.
  Session Flow reads status using the local `gh` CLI and your existing GitHub authentication.
  The canvas refreshes in the background and caches each result for 60 seconds. If `gh` is
  missing, unauthenticated, or can't read a link, the link remains usable and shows
  **Status unavailable**.
- **Effort and ETA.** Save or clear an estimate in the current step's drawer (archived missions
  are read-only). The Timeline flags steps that have run longer than their estimate. The mission
  summary projects a finish time by adding the remaining estimates to the current time. For
  steps without an estimate, it uses the average of timed, completed steps in this session,
  including archived missions. Elapsed wall-clock time on active or blocked steps counts toward
  their budget, with remaining time floored at zero. Done and skipped steps contribute no
  remaining time. If any remaining step has neither an estimate nor timing history, no ETA is shown.
  Plan history includes estimate changes, so restoring a revision restores its estimates too.
- **Ask Copilot.** *Continue this step*, *Verify this step*, *Explain status* and *Start in nested
  session* send a `[Session Flow] …` message to the chat as you (`session.send` on the joined
  session). *Start in nested session* asks Copilot to mark the step active, open a coordinated
  nested session (`create_session`) with the mission and step list to carry out that step, then
  verify its report, mark the step done and continue the flow.
- **Nested sessions.** Child sessions are linked from both sides:
  - **In the parent:** when `create_session`, `open_pr_session`, `open_issue_session` or `fork_session` returns `(id: <uuid>)`,
    the child is recorded on the active step, or in a session-level *Nested sessions* strip when no step is active. A
    later message whose source is `agent-<childId>` marks that child as *reported*.
  - **In the child:** its first message (the kickoff) comes from `agent-<parentId>`, so it records its parent.

  The canvas reads each child's own mission-flow file from its session folder:
  - **List and Graph:** a `↳ name · done/total · status · reported · Open ↗` line under the step.
  - **Timeline:** an indented bar for the child.
  - **Step details:** the child's mission and checklist.
  - **Waiting label:** a step that isn't done shows *waiting on child* while a child is running.
  - **Children without a flow here:** they show *no flow here*, for example cloud sessions or sessions in other repos.

  A child's progress never changes the parent step's status; the parent still verifies it. All Sessions nests children
  under their parent card (one level; deeper levels show as a count).
- **Stalled-step alerts.** When the active step goes 3 completed turns without a plan update, the
  canvas shows a banner (with Continue/Verify buttons) and the per-prompt reminder asks the agent
  to finish it, mark it blocked, or revise the plan.
- **Completion suggestions.** While a step is active, the extension watches finished tool calls
  for completion signals: a test command that succeeded (`npm test`, `node --test`, `pytest`,
  `go test`, `dotnet test`, …, with exit code 0 and no failure counts), a successful `git push`,
  a PR opened (`gh pr create` or `create_pull_request` returning a pull URL), or `gh pr merge`
  (not `--auto`/`--disable-auto`, which only toggle auto-merge).
  A later failing run of the same kind withdraws that signal. The active step then shows a
  non-binding **✓ Looks done — confirm?** chip (signals are listed in step details), and the
  per-prompt reminder adds a hint that the step may be done but must be verified. Clicking the
  chip sends the `[Session Flow] Verify step N` request. The extension **never** marks a step done
  by itself; signals are cleared when the step leaves active and are not kept in archived missions.
- **Templates.** *Templates* lists built-in plans (Bug fix, Feature + PR, Investigation, Refactor)
  and your own, saved from the current plan to `artifacts/templates.json`. Applying one when a
  plan exists starts a new mission and archives the current one.
- **Suggested from history.** The Templates dialog shows up to five recurring plans from other
  local sessions and archived missions (including this session's archives). Suggestions ignore
  case, punctuation, and spacing differences in step and sub-step titles, preserve order, and
  can group plans with one extra top-level step when at least three ordered steps match. Each
  suggestion shows its occurrence count and median recorded duration for each completed step
  and sub-step. If a step has no recorded durations, its median estimate is shown when available.
  **Save as template** adds the checklist, including sub-steps, without applying it. Existing
  templates with the same normalized checklist are not suggested. History is processed locally
  without a model.
- **Plan history and undo.** Every change to the current mission's plan — `mission_flow_set_plan`,
  `mission_flow_update_step`, `mission_flow_set_blocker`, or a template applied from the canvas — is
  recorded as a numbered revision with the mission, each step's and sub-step's status, evidence and
  note, the
  blocker, a timestamp, and who made it (*Copilot (tool)*, *You (canvas)*, or *Session Factory* for
  the baseline of plans created before history existed). Identical consecutive revisions are not
  recorded, and the last 50 revisions are kept per mission; a distinct mission
  (`newMission: true`) starts a fresh history while the archived mission keeps its final steps.
  *History* in the toolbar lists revisions newest first with a diff from the previous one (mission
  change, added, removed and renamed steps and sub-steps — sub-steps shown as *Step › Sub-step* —,
  status changes, reordering, blocker changes). *Undo last
  change* restores the revision before the latest one, and *Restore this revision* restores any
  earlier one; both add a new revision instead of rewriting history, so an undo can itself be
  undone. Restoring never loses evidence: matching steps keep their files, commits, nested
  sessions and timing, evidence the restored revision would drop moves to the step's
  *Earlier evidence*, and removed steps that carried evidence are kept under *Removed steps kept
  for evidence*. Schema validation keeps `planHistory`, `planRevision`, `retiredSteps` and
  `priorEvidence` on load, dropping only malformed or out-of-order entries.
- **Configured runs (Session Factory view).** The **Session Factory** toolbar button opens a
  separate view for the whole pipeline, from planning and implementation to deployment and
  validation: the run's stage graph, retry routes, and its controls. It is independent of
  **Current Mission**, which keeps showing the agent's own checklist; during a run the agent still
  plans and tracks its work for the current stage there. *Configurations* lets you select reusable stages with checkboxes and preview
  their ordered flow graph. The catalog contains Feature plan, Plan review, Implementation and fix,
  Implementation review, Build & automated checks, Test env deployment, Test env validation,
  Prod env deployment, and Prod env validation. Prerequisites must be selected, but the test env
  stages are optional: production deployment only requires Implementation and fix, with no
  built-in Session Factory approval gate. Required approvals in the release workflow still apply.
  Saved flows that still list the removed Production approval stage skip it;
  saved custom-stage configurations remain available in the legacy editor. New runs from catalog
  configurations use the current built-in instructions; custom instructions are preserved.
  Starting a run pins its stage definitions; later changes to the catalog or saved configuration
  affect future runs only. By default, Session Factory sends one stage at a time through the
  joined session and advances only after `mission_flow_complete_configured_stage` receives the
  matching stage/attempt IDs and evidence. Consecutive selected stages with the same
  `parallelGroup` instead fan out to coordinated nested worktree sessions. The graph shows each
  branch and its child session, then joins only after every branch reports completion with
  evidence or is skipped by its condition. Conditions are evaluated in the parent before launch;
  an all-skipped group joins without starting any children. Use groups for independent work. Child worktrees start from the parent's
  checked-out Git branch (commit changes first); they are not merged automatically.
  When the first stage runs, the agent shows the whole flow
  in chat. Stages that need your input ask for it in chat with `ask_user` instead of guessing:
  Feature plan asks what feature to build, and the test and production deployment stages ask which
  target and authorized deployment workflow to use. The agent asks only for details that aren't
  already established. Each built-in stage specifies what to do, what evidence counts as
  completion, and what to leave to another stage. Reviews route blocking findings back for
  correction, required checks must pass on the change being advanced, and deployment and
  validation record the exact target and version. A failed stage with a retry route returns to its
  configured earlier stage: Plan review → Feature plan; Implementation review, Build & automated
  checks, Test env validation, Prod env deployment, and Prod env validation → Implementation and
  fix. The flow then reruns the stages after the fix. After a production failure, *Record rollback*
  records evidence of a
  rollback the user has already completed and stops the run; it does not execute deployment or
  rollback commands. The agent can propose a flow change, but it does not take effect until the user
  approves it in the canvas.
- **Per-repository configurations and the default.** *Configurations* groups configurations as
  **Built-in**, **This repository** and **Personal**. Repository configurations are saved in the
  repository's `.github/session-factory.json`; commit it to share them. The repository is found
  from the session's working directory. Personal configurations are saved in
  `$COPILOT_HOME/extensions/session-factory/artifacts/configurations.json` and are available in
  every repository. The built-in **Default flow** (every catalog stage) is the default until you
  *Set as default* a repository configuration; *Start default configuration* in the Session
  Factory view starts whichever is the default. *Custom stages* adds stages with the same options
  as the built-in ones, such as an extra dev or test environment or a sign-off gate:
  - **Title**, optional **summary**, **instructions**, and **Done when** criterion.
  - **Verify command** (optional) and **Verify timeout** (1–900 seconds, default 120): a shell
    command that Session Factory runs, as for manual steps, when the agent calls
    `mission_flow_complete_configured_stage`. A non-zero exit rejects completion, and the stage
    stays active with the failed result shown on its node. The agent can fix the cause and report
    again, or call `mission_flow_fail_configured_stage`. The command, timeout and source file are
    pinned with the stage attempt and named in the stage prompt.
  - **Repository commands need your approval.** A verify command defined in
    `.github/session-factory.json` or `.github/session-factory/<username>/stages.json` runs only
    after you click **Approve verify command** on its stage in the Session Factory view. Approval
    is one-time, keyed by a SHA-256 hash of the exact command and the absolute path of the file it
    came from, and stored in
    `$COPILOT_HOME/extensions/session-factory/artifacts/verify-approvals.json`. If the command
    changes, it needs approval again. Until you approve it, completion is not blocked, and the
    result is recorded as *not run — awaiting approval*. Editing a stage's command during a run
    makes it user-supplied, so it then runs without approval.
  - **Place after**: the stage this one comes right after.
  - **Requires**: earlier stages that must also be selected.
  - **On failure, return to**: an optional retry route to an earlier stage.
  - **Parallel group**: an optional identifier such as `checks`. Give consecutive selected stages
    the same identifier to run them together. Group members cannot require or retry a sibling,
    be approval gates, or have an initial user-input question.
  - **Approval gate**: the run waits for your explicit approval before continuing.
  - **Question to ask you first**: optional.
  - **Run when**: optional. Choose one condition in the editor, or set a `when` object in the stage JSON:

    | Run when | Example `when` object |
    | --- | --- |
    | Changed files match | `{ "type": "changedFiles", "glob": "src/**/*.ts", "base": "origin/master" }` |
    | Current branch matches | `{ "type": "branch", "glob": "release/*" }` |
    | Environment variable is set | `{ "type": "env", "name": "RUN_DEV_TESTS" }` |
    | Repository file exists | `{ "type": "file", "path": "docker-compose.yml" }` |

    Globs are case-sensitive, use `/` separators, and support `*`, `**`, and `?`. A wildcard
    does not match a leading dot in a path segment. Changed-files checks use the merge base of
    `HEAD` and the specified local Git ref or commit SHA. They include committed changes and the
    current tracked working tree, but not untracked files. No fetch is performed. A detached `HEAD`
    does not match branch conditions. An empty variable counts as set; only presence in the
    extension process environment is checked, and its value is never shown. File checks require
    a repository-relative path to a regular file, not a directory or a path outside the repository.

    Conditions are checked immediately before each dispatch, including retries. A false condition
    is recorded as **Skipped** with a reason in the graph, and the run advances without sending
    the stage to the agent. Run history and comparisons retain skip reasons; replay checks the
    original pinned conditions again. An evaluation error (for example a missing Git base) pauses the run
    instead. Prerequisites still govern stage selection and order; a skip does not implicitly
    skip dependent stages. Manual approval gates cannot have conditions. Use **Always** or omit
    `when` for normal dispatch; in the active flow's JSON editor, set `when` to `null` to remove it.

  By default a new stage is saved as **yours**, in
  `.github/session-factory/<username>/stages.json` (`{ "version": 1, "stages": [...] }`). The
  username is your GitHub login from `gh api user`, or the part of `git config user.email` before
  `@` when `gh` isn't signed in. Your stage IDs are prefixed with it (`custom-<username>-…`) so
  they never collide with teammates' stages. You can instead save a stage as **shared** in
  `.github/session-factory.json`. Commit these files to keep the stages with the repository. You
  see and edit only built-in, shared, and your own stages. Teammates' stages are hidden and
  read-only, but still load, so a shared configuration that uses them keeps working. If the shared
  file already has custom stages, *Custom stages* offers **Move shared stages to my stages**. It
  moves every shared stage into your `stages.json` with the same IDs, so configurations, the
  default, and stages that refer to them keep working. Shared configurations stay in
  `.github/session-factory.json`. If a move is interrupted, running it again finishes it.
  Configurations show stages as checkboxes. The shared file stores configurations as stage IDs:

  ```json
  {
    "version": 1,
    "defaultConfigurationId": "config-…",
    "customStages": [
      { "id": "custom-dev-env-deployment", "title": "Dev env deployment", "after": "automated-checks",
        "instructions": "…", "completionCriterion": "…", "verify": "npm run smoke:dev", "verifyTimeoutSeconds": 300, "userInput": "Which dev environment?" },
      { "id": "custom-lint", "title": "Lint", "after": "implementation", "parallelGroup": "checks",
        "instructions": "Run the repository linter.", "completionCriterion": "The linter passed.", "retryTargetId": "implementation" },
      { "id": "custom-tests", "title": "Tests", "after": "custom-lint", "parallelGroup": "checks",
        "instructions": "Run the focused tests.", "completionCriterion": "The focused tests passed.", "retryTargetId": "implementation" }
    ],
    "configurations": [
      { "id": "config-…", "name": "Release", "revision": 1,
        "stageIds": ["feature-plan", "implementation", "custom-lint", "custom-tests"] }
    ]
  }
  ```

  A repository configuration that references a missing stage is listed with the error and cannot
  start until it is fixed.
- **Live flow edits.** During a run, *Edit flow* allows changes to the active and future stages.
  Completed stages and their evidence are immutable. Changes create a run revision and apply to
  the next stage attempt; an already-sent attempt retains its original instruction snapshot.
  Stages keep their IDs when renamed or reordered, and each dispatched stage records the flow
  revision it used. *Restart stage* invalidates the current attempt at the next turn boundary
  and then sends a new attempt with the latest flow. Pausing also takes effect after the current
  sequential attempt; *Pause group* pauses flow advancement immediately without stopping children.
  Started group membership and branch retry routes cannot be changed. Stopping prevents further
  dispatch but cannot cancel agent turns already in progress.
- **Recovery.** If the extension restarts while a stage may have been sent, the run pauses rather
  than replaying uncertain work. A parallel launch that isn't fully confirmed also pauses. Before
  resuming, inspect unfinished child sessions and stop any work that should not run twice. Resume
  keeps successful branch evidence and starts new attempts for unreported branches (or retries
  failed branches if the group already finished without a retry route); old child reports cannot
  advance them. If a branch reports failure, the run waits for its siblings
  to report before taking a retry route. If several fail, the first failed branch in flow order
  determines the route. If it has no route, the flow pauses for review. If a child stops without a
  report, use *Pause group* to inspect it and resume explicitly.
  A normal manual mission flow remains unchanged and is not automatically executed.
- **Run history and replay.** In the **Session Factory** view, open **Run history** to inspect
  the latest 50 completed or stopped runs in this session, including rollbacks, flow revisions,
  and stage attempts with their evidence. Use **Compare with** to line up two runs by stable
  stage ID and compare outcomes, retries, and summed attempt durations (including approval waits).
  Parallel branches are compared separately by stage ID, with their group, attempt IDs,
  and child worktree links. Branch durations can overlap; they are not run wall-clock time.
  Where older records lack timestamps, durations are marked partial or unavailable.
  **Start again** starts a fresh run from the original pinned configuration revision, even if
  the saved configuration has since changed or been deleted. It does not reuse live flow edits,
  outcomes, or approvals, and is unavailable while a run is active. Older edited runs without an
  original snapshot can be inspected but not replayed; previously replaced runs cannot be recovered.
- **Export.** Choose **Current Mission** or **Full Session**, then preview, copy, or save to
  `files/session-factory/exports/` in the session workspace. Formats include the **Markdown**
  checklist, **Mermaid** flowchart, and three reports:
  - **PR description** (`.md`): summary, steps and sub-steps with evidence, recorded files and commits,
    and test or validation notes. A recorded check command alone does not establish a result.
  - **Status update** (`.txt`): a short, plain-text digest for Teams or Slack. Full Session
    includes overall progress and focuses the digest on the latest mission, with a sub-step
    progress line when available.
  - **Postmortem** (`.md`): a chronological timeline of recorded events, blockers, configured
    retry routes, parallel branch attempts and rollback evidence (including retained runs in Full Session), plus plan
    revisions and estimated vs. actual time for completed steps when available.

  Reports use recorded session evidence, not a live Git diff or CI query. Review the preview
  before sharing it.
- **Timeline.** A third view showing each step (or, in Full Session, each mission) as a bar from
  start to finish.
- **All Sessions.** A third scope that scans `~/.copilot/session-state/*` for mission-flow files
  (cached 15 s, *Rescan* to refresh) and shows each session's name, mission, progress, active
  step, and stalled/blocked/running flags. Each card's **Open ↗** button jumps to that session; the rest of the card is plain,
  copyable text. The extension opens the app deep link `ghapp://sessions/<id>` (on Windows by
  launching the registered `ghapp` handler directly), since the canvas iframe can't open custom
  URL schemes itself. Only sessions with a mission-flow file, or children this session recorded, can be opened. Most of the remaining
  delay is the app activating and loading the target session.
- **Analytics.** Filter by repository (the local checkout's `origin`) and mission template without
  rescanning or changing the session cards. Unknown attribution is included under **All**, but not
  under a specific filter. Template attribution is recorded when a template is applied.
  - **Duration and estimates:** average elapsed time is shown separately for completed steps and
    sub-steps with valid timestamps, so nested work isn't counted twice in one average. Actual vs.
    estimate compares only timed steps with an estimate.
  - **Blocker and completion rates:** the share of current and archived missions with any recorded
    blocker, and the share with all non-skipped top-level steps done. Drafts and missions without
    non-skipped steps are excluded. Step and sub-step rankings count retained entries that stalled
    or were blocked; older snapshots may not retain resolved incidents.
  - **Configured-run retries:** attempts after the first, by stage ID, across current and retained
    archived runs, including removed stages with retained attempts. A run present in both places
    is counted once. Runs are independent of mission templates, so this metric is unavailable
    with a mission-template filter.

All canvas endpoints other than `/state` require the per-server token, and `/state` includes child-session
summaries only when the token is sent.

### Team dashboard

**Team** is separate from **All Sessions**. It reads shared snapshots only when opened or
refreshed. Nothing is shared by default. To opt in, create
`$COPILOT_HOME/extensions/session-factory/artifacts/team-dashboard.json` (`~/.copilot` is the
default Copilot home). This is a personal file, not a repo setting. Use one GitHub.com backend:

- **Secret Gists:** `{"type":"gist","publishGist":"<your-gist-id>","readGists":["<teammate-gist-id>"]}`.
  Create a secret Gist you own before publishing. Each teammate uses a separate Gist and shares
  its ID out of band. Include your own ID in `readGists` to see your snapshot, or omit `publishGist`
  to read without publishing. The extension updates only `session-factory-summary.json`.
  Secret Gists are unlisted, **not private**: anyone with the link can read them.
- **Repository branch:** `{"type":"repository","repository":"owner/repo","branch":"team-status"}`.
  Use an existing branch and share the same setting with teammates. Publishing makes a commit
  on that branch at `.github/session-factory/team/<github-login>.json`; it does not edit your
  local checkout. Reading lists the summaries on that branch. Use a private repo for restricted
  visibility and a dedicated branch that permits authorized teammates to write.

Both backends use the existing GitHub CLI sign-in (`gh auth login --hostname github.com`).
The account needs permission to read configured sources and, for publishing, to edit the Gist
or write repo contents on the chosen branch. Do not put credentials in the config.

With a mission plan set, open **Team → Publish summary**. Enter short labels written for
teammates and optionally include GitHub PR links recorded for the current mission. The preview
shows the exact snapshot: labels, top-level done/total progress, active-step number and its separate
sub-step counts (when present), blocked/stalled flags, optional PR URLs, and snapshot time. Counts
exclude skipped items; the blocked flag includes blocked sub-steps. It does not copy prompts, command output, mission or
step text, evidence, local paths, or blocker reasons. Do not type sensitive data into the labels.
Only **Confirm and publish** sends the preview. Each publish replaces the previous snapshot
for that account/destination, but repository and Gist history may remain. Removing local
configuration stops access through the canvas; it does not delete anything previously shared.

## Automatic mission flow

A global setting, **on by default**, toggled from the canvas ⚙ settings button and stored in
`$COPILOT_HOME/extensions/session-factory/artifacts/settings.json` (default `~/.copilot`).
Automatic mission flow is on by default. **Default view** starts at List and can be changed to
Graph or Timeline in settings. **Default flow** starts at Current Mission and can be changed to
Full Session, Session Factory, All Sessions or Team in settings. Choosing a flow or view from the toolbar affects only the open canvas; new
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

### Recommended option timeout

Session Flow settings include **Recommended option timeout**, which defaults to **60 seconds**.
Set it to `0` to disable automatic selection. Changes apply to new Copilot plan prompts, not
ones already pending. The countdown is shown in Session Flow but continues while the canvas
is closed. On expiry, Session Factory selects only Copilot's explicit recommendation if the
same plan prompt is still pending. A manual response or cancellation stops the countdown.
This does not auto-approve permissions, future edits, or Session Factory workflow gates.

## Installation

Use Copilot's `install_extension` tool with the URL of the extension folder at a release tag:
`https://github.com/sidanmor/session-factory/tree/<tag>/.github/extensions/session-factory`.
The installed folder's `release.json` records its release version. The `version` in
`extension.json` is Copilot's manifest schema version, not the release version.

## Development

```powershell
node --test .github/extensions/session-factory/test/
```

After editing extension files, run `extensions_reload` in Copilot and check
`extensions_manage inspect session-factory`.

## Limitations (MVP)

- **Manual flow completion.** A normal checklist still does not infer completion from a reply;
  the agent must update it with evidence. Configured runs use a separate completion tool and only
  advance dispatched stages on a matching attempt ID plus non-empty evidence. That evidence is
  agent-reported unless the step or stage has a `verify` command, which the extension runs itself;
  the command's exit code proves only what the command checks.
- **Verify commands run with your permissions.** They run unsandboxed in the session's working
  directory, like any shell command the agent runs. Commands from repository stage files run only
  after your one-time approval; review them before approving. An unapproved or unrunnable command
  does not block completion, so a *not run* result is not verification. Commands are single-line
  and capped at 500 characters.
- **No hidden planner.** Session Factory does not invent configured workflows: their stages come
  from the selected saved, repository or built-in configuration. Normal manual plan steps are written by the session's
  agent during a turn. Configured stages use ordinary prompts sent through the joined session,
  not a separate background model.
- **Draft follow-up.** In automatic mode the extension may send at most one `[Session Factory]`
  follow-up per session (via `onAgentStop`) when a turn ends with only a draft. Configured runs
  separately send one prompt per stage and do not use that draft follow-up.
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
- **Scope.** One linear checklist per session; no branching.
- **No chat navigation.** The SDK has no API for a canvas to scroll or highlight the host chat, so a step shows its linked prompt and reply excerpts in the drawer instead of jumping to the message.
- **Step details start now.** Timing, prompts, replies and artifacts are recorded only from this version on; earlier steps show "no timing recorded".
