# Document automations Specification

Status: accepted (2026-12-03)

Scope: automations a document holds: WHEN a trigger fires, IF every
condition holds, THEN write. What an automation is and how it is stored,
what can be known of it without running it, how a member's device runs the
ones its own changes trigger (offline too), how the server runs scheduled
ones, and the panel and visual editor where members build them. A proof of
concept: a handle names a property of the automation's own document.

Implemented by: `crates/planrs-automation/`, `src/crdt.rs` (the register,
the device's runs, the scheduled run), the server's projection, scheduler,
and status endpoint (`src/controller/automations.rs`,
`migrations/202612030003_document_automations.sql`), and
`web/src/lib/models/automations.ts`, `web/src/lib/app/automations.svelte.ts`,
`web/src/lib/app/automationRuns.ts`,
`web/src/lib/components/automations/`. Related specs:
[`product.spec.md`](../../docs/specs/product.spec.md) (`FR-ACCESS`,
`FR-COLLAB`, `FR-SYNC`), [`properties.spec.md`](../../web/src/lib/models/properties.spec.md)
(typed property values).

## Context

Members want a page to react to itself, as home automation reacts to
sensors: when a value changes, check something, then change another value;
or on a schedule, add an entry. Why automations are data with Rhai
expressions, run by the device that makes a change, and scheduled on the
server as their author, is
[DR-0062](../../docs/design/0062-document-automations.md).

## Actors

- **Writer** — a member who may write the document: adds, changes,
  enables, disables, and removes its automations, and runs the ones their
  own changes trigger.
- **Reader** — a member who may only read the document: sees its
  automations, read-only.
- **Server** — runs scheduled automations, each with the access of its
  author.

## Definitions

- **Automation** — a name, whether it is enabled, a context, WHEN triggers,
  IF conditions, and THEN actions, stored under an id.
- **Context** (handle) — the values an automation reads and writes, each a
  name its expressions use for a property of the document.
- **Trigger** — `changed` (a change a device makes to a handle's value) or
  `schedule` (every so many minutes, on the server).
- **Condition** — a Rhai expression that must be `true`.
- **Action** — `set` a handle to an expression's value, or `append` an
  expression's value to the list a handle holds.
- **Run** — evaluating an automation once: it ran (with the properties it
  changed), skipped at a condition that did not hold, or failed (with why).
- **Author** — the member whose stored update last changed an automation.

## Functional requirements

### What an automation is

- **FR-AUTO-001** The system shall keep a document's automations in the
  document itself, each under an id, so they are cached, edited offline,
  and merged with the document, and two writers changing two automations
  both keep their change; only a member who may write the document shall
  change them, and a document shall hold at most 64.
- **FR-AUTO-002** The system shall run an automation only when it is
  enabled and fully understood: one disabled is kept and never runs, and
  one holding a trigger, action, or value kind, or a field, the device does
  not know is not run at all.
- **FR-AUTO-003** The system shall accept conditions and written values
  only as Rhai expressions, with no statements, assignments, loops,
  functions of the script's own, modules, clock, sleeping, exiting, `eval`,
  or printing, and
  shall stop any evaluation past 10,000 operations, 32 levels of nesting,
  16 KiB strings, 1,000-item arrays, or 256-key maps, so every run ends.

### What is known without running it

- **FR-AUTO-004** The system shall tell, without running an automation,
  which properties a change to which runs it, which it reads, and which it
  writes.
- **FR-AUTO-005** The system shall mark an automation whose triggers are
  all changes as running offline, and one with a schedule as needing the
  server.
- **FR-AUTO-006** The system shall accept a schedule of 1 to 525,600
  minutes: at most once a minute, at least once a year.
- **FR-AUTO-007** When an automation that cannot run is written (no name,
  no trigger, no action, a handle name that is no identifier or is
  reserved, a structural property, a trigger or action naming a handle the
  context lacks, an expression that does not compile against the context,
  a NUL character in any text, or a limit exceeded), the system shall
  refuse it and name every problem, each with the part it is about.
- **FR-AUTO-008** The system shall show an automation as one Rhai listing
  of its context, triggers, conditions, and actions.

### Running on the device that makes a change

- **FR-AUTO-010** When a member's device changes the value of a property,
  the system shall run on that device each enabled automation of the
  document that watches the property, once however many of its watched
  properties the change touched, in ascending order of id, each reading the
  document as the ones before it left it: when every condition holds its
  actions write, and otherwise nothing is written. Writing the value a
  property already holds shall run nothing.
- **FR-AUTO-011** When a condition is not `true` or `false`, an expression
  fails or gives a number that is not finite, or a write fails, the system
  shall fail that run and write nothing of it.
- **FR-AUTO-012** When a device receives an update from another device or
  from the server, the system shall run no automation for it on the
  receiving device.
- **FR-AUTO-013** The system shall run no automation for what an
  automation writes, so automations never trigger each other.
- **FR-AUTO-014** The system shall carry what the triggered automations
  write in the same update as the change that triggered them, stored, sent,
  queued offline, and refused together with it.
- **FR-AUTO-015** The system shall report every run to the device that
  made the change: the automation, and that it ran with the properties it
  changed, skipped at a condition, or failed with why.
- **FR-AUTO-016** When two devices each change a document offline and run
  its automations, the system shall bring both to the same document once
  each holds the other's updates, running nothing again on the merge.
- **FR-AUTO-017** The system shall give every expression of a run each
  context value as the property's bare value (`()` when absent), `now`
  (milliseconds since the Unix epoch), `today` (the UTC date,
  `YYYY-MM-DD`), and `trigger` (`#{ kind: "changed", handle }` or
  `#{ kind: "schedule" }`), as they were when the run started.
- **FR-AUTO-018** When an action sets a property, the system shall keep the
  property's type when the value fits it and otherwise store the value's
  own type, and remove the property for `()`, except the page's title,
  which only text may set; when an action appends, it shall add the value
  at the end of the property's list, as the list's item type, making a list
  when there is none, and fail the run when the property holds something
  else or the value is not of the list's item type.

### Running on a schedule

- **FR-AUTO-020** The system shall run an enabled automation that has a
  schedule every so many minutes (the shortest of its schedules) after it
  was last run or saved, on the server, with the access of its author,
  writing its actions to the document as one stored update sent to every
  subscriber.
- **FR-AUTO-021** The system shall learn a document's scheduled automations
  from the stored update that changes them, give an automation whose
  definition changed that update's member as author and a next run a
  schedule away, keep the author and next run of one unchanged, forget one
  removed, disabled, invalid, or without a schedule, and run none of a
  document in the trash.
- **FR-AUTO-022** When the author of a due automation can no longer write
  the document, the system shall write nothing, record the run as failed
  with why, and try again at the next due time.
- **FR-AUTO-023** When the server was down past one or more due times, the
  system shall run each missed automation once when it is back, not once
  per missed time.
- **FR-AUTO-024** The system shall never run one due automation twice for
  one due time, also with several servers.
- **FR-AUTO-025** The system shall answer a reader of a document with its
  scheduled automations: how often each runs, when it runs next, and when
  it last ran with what result.

### Panel and editor

- **FR-AUTO-030** When a signed-in member chooses Automations on a page
  that is not in the trash, the system shall list the page's automations,
  each with its name, whether it runs offline or needs the server and how
  often, what it watches and writes, whether it is enabled, and its last
  server run when there is one.
- **FR-AUTO-031** The system shall let a writer build an automation from
  blocks: the values it uses (a property and the name expressions call it),
  WHEN (a value changes, or every so many minutes), IF (a value compared
  with text, a number, yes or no, or today's date, or any Rhai expression),
  and THEN (set a value, or add to the list in a value, to such a value,
  nothing, or a Rhai expression), and show where it runs and its Rhai
  listing as it is built.
- **FR-AUTO-032** When a writer saves an automation that cannot run (a
  name two values share included), the system shall keep it unsaved, name
  each problem next to the part it is about, mark that part invalid, and
  move focus to a summary listing each problem with its part, which keeps
  what the save found until the next save.
- **FR-AUTO-033** The system shall show a reader the page's automations and
  each one's blocks without a way to change them.
- **FR-AUTO-034** When the automations a member's change triggered changed
  something or failed, the system shall tell the member in a notice,
  whichever document the change was made to; a run that skipped or changed
  nothing says nothing.
- **FR-AUTO-035** When a writer closes the panel while the editor holds
  unsaved changes, the system shall ask before discarding them.
- **FR-AUTO-036** The system shall show and write the automations of the
  page the panel was opened on only, and hide the panel when another page
  is opened.

## Non-functional requirements

- **NFR-AUTO-001** The server shall look for due automations every
  `PLANRS_AUTOMATION_TICK_SECS` seconds (15 by default; an invalid value
  stops startup), take at most 64 at a time, and keep looking after a tick
  fails.

## Out of scope

- Table cells and checklist entries as handles, and adding rows and
  entries: they follow DR-0060 stages 2–3, which make them fields and
  blocks of the page.
- Handles in other documents, online-only actions (web requests,
  notifications), cron expressions and time zones, and a run history beyond
  the last server run (DR-0062 follow-up).

## Acceptance criteria

- `FR-AUTO-002`–`FR-AUTO-008`, `FR-AUTO-011`, `FR-AUTO-017`, `FR-AUTO-018` —
  the tests of `crates/planrs-automation` (`src/lib.rs`, `src/values.rs`):
  what an automation watches, reads, writes, and where it runs; every
  problem named with its part; statements, loops, functions, closures,
  `eval`, `print`, and unknown names refused; `sleep`, `exit`, and
  `parse_json` not there, also named as a string, without any wait; runs
  bounded in operations and size, a chain of calls as long as an
  expression may be included; a condition that is no truth value and a
  value that is no finite number fail; an unknown trigger or field is not
  understood; Rhai's reserved words are no names; the trigger and the time;
  types kept or inferred, the title text only, strict dates, appends of the
  list's item type, unsafe integers refused; the listing.
- `FR-AUTO-001`, `FR-AUTO-007`, `FR-AUTO-010`, `FR-AUTO-012`–`FR-AUTO-014`,
  `FR-AUTO-016`, `FR-AUTO-020` — the automation tests of `src/crdt.rs`:
  `a_change_the_device_makes_runs_the_automations_that_watch_it`,
  `only_a_change_that_meets_the_conditions_writes`,
  `an_update_from_elsewhere_runs_no_automation`,
  `automations_run_offline_on_two_devices_converge`,
  `an_automation_that_cannot_run_is_refused`,
  `two_writers_change_two_automations_and_both_stay` (and at most 64),
  `a_failed_run_writes_nothing`,
  `a_scheduled_run_writes_and_triggers_nothing`.
- `FR-AUTO-010`, `FR-AUTO-014`, `FR-AUTO-015`, `FR-AUTO-031`,
  `FR-AUTO-032` — `web/src/lib/models/automations.test.ts`: blocks write
  Rhai and read back, analysed by the core, run on the replica in the
  update of the change and reported once, refused with problems, a value's
  problem on its row and a name used twice, an empty number refused.
- `FR-AUTO-030`–`FR-AUTO-033`, `FR-AUTO-035` —
  `web/src/lib/components/automations/AutomationsDialog.test.ts` (the
  summary, invalid parts and their descriptions, and telling whether the
  editor holds unsaved changes).
- `FR-AUTO-034`, `FR-AUTO-036` — running app: a notice after a change runs
  an automation; the panel's page guard is `automationsShown` and the guard
  in `write` of `automations.svelte.ts`.
- `FR-AUTO-020`–`FR-AUTO-025` — `src/controller/automations_tests.rs`:
  `a_saved_schedule_runs_when_due_as_its_author` (projected from a member's
  update, run once when due with the author as actor, stored and sent to a
  subscriber, not run again before the next due time, the status answered),
  `missed_intervals_run_once`, `what_runs_follows_the_register` (disabled,
  removed, trashed and restored, a new author when another member saves it),
  `an_author_without_write_access_writes_nothing`,
  `the_status_of_scheduled_automations_needs_read_access`,
  `an_unchanged_definition_keeps_its_author_and_next_run`,
  `one_failed_run_leaves_the_others_of_the_tick`;
  `scheduled_automations_are_stored_only_when_they_changed` and
  `no_more_automations_are_scheduled_than_a_document_holds` (64 by id, also
  when two devices together hold more) in `src/adapters/document_cache.rs`;
  `scheduled_automations_are_projected_and_claimed_once` in
  `tests/postgres_repository.rs` (PostgreSQL only: projection, a claim that
  skips a locked row instead of waiting, two concurrent claims returning one
  row).
- `NFR-AUTO-001` —
  `the_automation_tick_comes_from_the_environment_or_the_default` in
  `src/main.rs`; `a_panicking_run_leaves_the_others_of_the_tick` (recorded
  as failed, the others still run) and `a_stopped_scheduler_ends` in
  `src/controller/automations_tests.rs`.
- Running app (2026-12-03): a property changed on the page runs its
  automation in the same update, the notice says what it changed, and a
  second session shows the change and its effect; a one-minute schedule
  appends to a list property on two open pages without a reload, the
  status endpoint reports its last run, and disabling it makes the server
  forget it. Offline was not simulated in the browser; the device's run
  happens in the WASM write before anything is sent (core tests).

## Implementation notes

- The register is `map:automations` (an automation's id to its definition,
  a plain value). The core's `set_property` and `remove_property` note the
  properties a device's own write changed; `WasmCrdtDocument`'s every write
  ends with `run_triggered_automations` before its update is taken, and
  `takeAutomationRuns` hands the runs to `sendPageUpdate`, which announces
  them (`automationRuns.ts`); the writers of other documents
  (`withDocumentSocket`, replicas) report through
  `api/automationReports.ts`. A replica keeps at most 64 unreported runs.
- The engine is `Engine::new_raw` with the arithmetic, logic, string, maths,
  array, map, bit-field, and iterator packages: Rhai's language core
  (`sleep`, `exit`, `parse_json`) is left out, since those are functions
  `disable_symbol` cannot reach.
- The server projects scheduled automations into `document_automations`
  in the `APPEND_UPDATE` statement that stores an update, when
  `take_automations_changed` says it changed the register (a clone copies
  the source's, keeping their authors; a batch document projects its final
  state with the batch's member as author). A definition change keeps the
  last run and its result. The scheduler (`src/controller/automations.rs`)
  claims due rows with `FOR UPDATE SKIP LOCKED`, moving the next run in the
  same statement, checks the author's write access with the same access
  model as a member's write, runs the automation through the document
  cache as a server edit (`DocumentCache::run_automation`,
  `run_scheduled_automation`), relays the outcome like a command's, and
  records the result; a panicking run is recorded as failed and the tick
  goes on, and the scheduler is stopped before the shutdown flush.
  `GET /api/documents/{id}/automations` answers `404`
  to a caller who may not read the document. `PLANRS_AUTOMATION_TICK_SECS`
  takes 1 to 86,400.

## Open questions

- Should a scheduled automation keep running after its author leaves the
  workspace, under another member, or under the page's owner? Today it
  fails (`FR-AUTO-022`) until a writer changes its definition, or turns it
  off and on again, which makes them its author (`FR-AUTO-021`): saving
  the same definition again writes nothing and changes no author.
