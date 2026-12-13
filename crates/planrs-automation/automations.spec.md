# Document automations Specification

Status: accepted (2026-12-10)

Scope: automations a document holds: WHEN a trigger fires, IF every
condition holds, THEN write. What an automation is and how it is stored,
what can be known of it without running it, how a member's device runs the
ones its own changes trigger (offline too), how the server runs scheduled
and plugin-triggered ones, the CRDT-projected execution trace ledger and
last-run status, the variables an automation may use (a page's properties, its
tables' cells and rows, its checklists' entries), the typed expression
language of its conditions and values, and the page, visual editor, and
execution timeline where members build and inspect them. A proof of concept.

Implemented by: `crates/planrs-automation/` (`src/dsl/`, `src/dsl/{check,document,times}/`, `src/rules.rs`, `src/rules/{check,exec,rewrite}.rs`, `src/model.rs`, `src/model/{flow,rules_storage}.rs`, `src/trace.rs`), `crates/planrs-crdt/src/{automations,traces}.rs` (the register,
the device's runs, the scheduled run, `map:automation-traces` ledger & projection), `crates/planrs-wasm/src/{crdt,automations,expression}.rs`, the server's projection, scheduler,
status endpoint, and plugin runner (`src/controller/automations.rs`, `src/services/{planning,plugins}.rs`,
`src/adapters/{document_cache.rs,postgres/documents.rs,memory/documents.rs}`,
`migrations/202612030003_document_automations.sql`), and
`web/src/lib/models/automations/` (`automations.ts`, `automationTypes.ts`,
`automationTraces.ts`, `automationDraft.ts`, `automationSchedule.ts`,
`valueTree.ts`, `flowCatalog.ts`, `flowGraph.ts` + submodules,
`flowTraceOverlay.ts`, `flowLayout.ts` / `flowGeometry.ts` /
`flowAutoLayout.ts`, `flowCompile.ts` / `flowCompileCodec.ts` /
`flowDagCompiler.ts`, `flowDecompile.ts` / `flowDecompileCodec.ts` /
`flowLegacyHydrator.ts` / `flowSlotDecoder.ts`, `rulesDraft.ts`,
`expressionDocument.ts`, `expressionValues.ts`),
`web/src/lib/app/automations/` (`automations.svelte.ts`, `automationRuns.ts`,
`automationValues.ts`, `automationRunner.ts`, `automationHandles.ts`),
`web/src/lib/collab/deepClone.ts`,
`web/src/lib/api/automationReports.ts`,
`web/src/lib/components/page/PageMeta.svelte`,
`web/src/lib/components/app/PageView.svelte`,
`web/src/styles/page.css`,
`web/src/lib/components/app/automations/` (`AutomationsPage.svelte`,
`AutomationEditor.svelte`, and `flow/` —
`AutomationFlowEditor.svelte`, `flowUndoHistory.svelte.ts`,
`flowGraphActions.ts`, `FlowCanvas.svelte`, `FlowEdgeSvg.svelte`,
`flowCanvasGestures.ts`, `flowCanvasPresentation.ts`, `FlowToolbar.svelte`,
`FlowValuePickerPopover.svelte`, `FlowNodeCard.svelte`, `FlowPort.svelte`,
`FlowTracePanel.svelte`, `FlowTraceStepDetail.svelte`,
`flowCardTypes.ts`, `TransformNodeForm.svelte` + per-category subforms
`Transform{List,Object,Math,Text,Date,Plugin,Conditional}Form.svelte`,
`TransformWiredPortPill.svelte`, `transformFormHelpers.ts`,
`ValueSourceNodeForm.svelte`, `TemplatePillInput.svelte`,
`templateRichEditor.ts`),
`web/src/styles/automation-flow.css` (barrel importing
`web/src/styles/automation-flow/{canvas,edges,nodes,inspector,trace}.css`),
and `web/src/lib/editor/userMentionNode.ts` (the expression field's
document and mention, DR-0069), and, for what the picker draws, a
view's block preview (`web/src/lib/components/app/view/ViewBlockPreview.svelte`,
`viewPreviews.ts`) and the property table's value display
(`web/src/lib/components/properties/PropertyValueDisplay.svelte`). Related specs:
[`product.spec.md`](../../docs/specs/product.spec.md) (`FR-ACCESS`,
`FR-COLLAB`, `FR-SYNC`), [`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md)
(typed property values).

## Context

Members want a page to react to itself, as home automation reacts to
sensors: when a value changes, check something, then change another value;
or on a schedule, add an entry. Why automations are data with Rhai
expressions, run by the device that makes a change, and scheduled on the
server as their author, is
[DR-0062](../../docs/design/0062-document-automations.md). Why a variable
may be a cell, a row, or an entry, why expressions are a typed language
with one checker and completer in the core, and why an automation that
uses other documents runs beside the write, is
[DR-0063](../../docs/design/0063-automation-dsl-and-variables.md). Why an
entry of the page is a field of a block of the page and a checklist of the
page a list of its blocks, both read and written inside the page's own
update, and why a list fires on what it reads and on the entries it gets
and loses, is
[DR-0066](../../docs/design/0066-automations-read-the-pages-own-blocks.md).
Why an expression names a user by their id, `user("<id>")`, shown in the
expression field as the mention a page shows, is
[DR-0069](../../docs/design/0069-users-in-expressions.md). Why an
automation would be rules, each starting with an `on` header of events on
the page's own values or of schedules, or one formula of assignments, with
the change's values in scope only under a header on that value, is
[DR-0071](../../docs/design/0071-automation-rules-and-scopes.md)
(accepted; its requirements land with its packages). Why an automation's
expressions would be stored as documents of planrs's own expression
format, Rhai text beside nodes for values and users, from which the Rhai
to run is generated with a map of where each part came from, is
[DR-0074](../../docs/design/0074-automation-expressions-are-documents.md)
(proposed). Why each automation keeps a CRDT-projected ledger of its 10
most recent executions (client and server) with last-run timestamp and error
projection, per-block timing and input/output traces, and taken-path
visualization on the flow canvas is
[DR-0096](../../docs/design/0096-automation-trace-ledger.md).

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
- **Variable** (context, handle) — what an automation reads and writes by
  a name its expressions use: one value, or an object with named values (a
  checklist entry's `checked` and `label`, a table row's cells).
- **Value** (slot) — a property of the page or of another document (a
  table row's, a page a checklist entry points at), or a field of a block
  of the page (an entry's `checked`, `indent`), or an entry's label in the
  page's labels root (`text:labels`), with its type.
  *With `FR-CHECK-091` (DR-0068), no entry points at a page.*
- **Checklist of the page** — a checklist block of the page whose entries
  are blocks inside it (DR-0060 stage 2); an entry either holds its tick
  and label as fields of its block or points at a page whose properties
  hold them.
  *With `FR-CHECK-091` (DR-0068), every entry holds its tick and label.*
- **Path** — how a trigger or an action names a value: a variable
  (`status`), or a field of an object (`task.checked`).
- **Trigger** — `changed` (a change a device makes to the value a path
  names) or `schedule` (every so many minutes, on the server).
- **Expression** — Rhai, read as the automation language: literals, names,
  fields, functions and operators, each with the types it takes and gives.
- **Condition** — an expression that must be true.
- **Action** — `set` the value a path names to an expression's value, or
  `append` an expression's value to the list it holds.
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
  *Package T1 refuses, in a header, an event its value's kind does not
  have (`FR-AUTO-156`); an automation whose stored header holds one (a
  list property turned into text) is one that cannot run, told when it is
  listed, with package P2 (DR-0074's E4a), which stores rules.*
- **FR-AUTO-003** The system shall accept conditions and written values
  only as Rhai expressions, with no statements, assignments, loops,
  functions of the script's own but lambdas given to list functions
  (`FR-AUTO-073`), modules, clock, sleeping, exiting, `eval`, or printing,
  and shall stop any evaluation past 100,000 operations (its lambdas'
  included), 32 levels of nesting, 16 KiB strings, 1,000-item arrays, or
  256-key maps, and any run past 1,000,000 operations over all its
  expressions, so every run ends, and soon.

### What is known without running it

- **FR-AUTO-004** The system shall tell, without running an automation,
  which properties a change to which runs it, which it reads, and which it
  writes.
  *On acceptance of DR-0071's package T2, said of its rules' headers.*
- **FR-AUTO-005** The system shall mark an automation whose triggers are
  all changes as running offline, and one with a schedule as needing the
  server.
  *On acceptance of DR-0071's package T2, an automation may be both, rule
  by rule; of T3b, a formula with a midnight check or a wake-up needs the
  server.*
- **FR-AUTO-006** The system shall accept a schedule of 1 to 525,600
  minutes: at most once a minute, at least once a year.
- **FR-AUTO-007** When an automation that cannot run is written (no name,
  no trigger, no action, a handle name that is no identifier or is
  reserved, a structural property, a trigger or action naming a handle the
  context lacks, an expression that does not compile against the context,
  a NUL character in any text, or a limit exceeded), the system shall
  refuse it and name every problem, each with the part it is about.
  *On acceptance of DR-0071's package T2, with the refusals of
  `FR-AUTO-151`–`FR-AUTO-157` (no rule, no event, an event refused).*
- **FR-AUTO-008** The system shall show an automation as one Rhai listing
  of its context, triggers, conditions, and actions.
  *On acceptance of DR-0071's package T2, `on … { … }` a rule, or a
  formula's assignments.*

### Running on the device that makes a change

- **FR-AUTO-010** When a member's device changes a value of the page (a
  property, a field of one of its blocks, or the entries a checklist of
  the page holds; DR-0066), the system shall run on that device each
  enabled automation of the document that watches it, once however many
  of its watched values the change touched, in ascending order of id, each
  reading the document as the ones before it left it: when every condition
  holds its actions write, and otherwise nothing is written. Writing the
  value a property or a field already holds shall run nothing.
  *On acceptance of DR-0071's package T2 (`FR-AUTO-171`, `FR-AUTO-199`), a
  change runs each rule of an automation whose header it makes true, once,
  in the rules' order.*
- **FR-AUTO-011** When an expression fails or gives a number that is not
  finite, or a write fails, the system shall fail that run and write
  nothing of it.
  *Changed with DR-0071's package L1 (`FR-AUTO-189`): a condition that is
  not `true` or `false` no longer fails a run; a condition reads any
  value.*
  *Amended by DR-0096 (`FR-AUTO-286`, `FR-AUTO-287`): a failed run still
  writes no document content (properties, blocks, or labels), while
  recording its failed execution trace in the automation's trace ledger.*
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
  *On acceptance of DR-0071's package T2 (`FR-AUTO-202`), the report is
  told rule by rule.*
- **FR-AUTO-016** When two devices each change a document offline and run
  its automations, the system shall bring both to the same document once
  each holds the other's updates, running nothing again on the merge.
  *On acceptance of DR-0071's package T3b (`FR-AUTO-204`), a formula is
  recomputed by the server when it stores each device's update; the merge
  on a device still runs nothing.*
- **FR-AUTO-017** The system shall give every expression of a run each
  context value as the property's bare value (`()` when absent), `now`
  (milliseconds since the Unix epoch), `today` (the UTC date,
  `YYYY-MM-DD`), and `trigger` (`#{ kind: "changed", handle }` or
  `#{ kind: "schedule" }`), as they were when the run started.
  *On acceptance of DR-0071's package L2, `today` is a date that prints
  as `YYYY-MM-DD` only if DR-0071's open question 14 is answered as it
  recommends; otherwise it prints with its time (question 6).*
  *On acceptance of DR-0071's package T5, its `trigger` is withdrawn: the
  change is read through `old`, `added`, `removed`, and `edited`
  (`FR-AUTO-162`).*
- **FR-AUTO-018** When an action sets a property, the system shall keep the
  property's type when the value fits it and otherwise store the value's
  own type, and remove the property for `()`, except the page's title,
  which only text may set; when an action appends, it shall add the value
  at the end of the property's list, as the list's item type, making a list
  when there is none, and fail the run when the property holds something
  else or the value is not of the list's item type.

### Running on a schedule

- **FR-AUTO-020** The system shall run an enabled automation that has a
  schedule when the earliest of its schedules is due, on the server,
  whether or not anyone has the document open, with the access of its
  author, writing its actions to the document as one stored update sent to
  every subscriber.
  *On acceptance of DR-0071's package T3 (`FR-AUTO-171`), the server runs
  the rules whose schedules are due; of T3b (`FR-AUTO-184`, `FR-AUTO-185`),
  a formula at its midnight check and its wake-ups.*
- **FR-AUTO-021** The system shall learn a document's scheduled automations
  from the stored update that changes them, give an automation whose
  definition changed that update's member as author and a next run a
  schedule away, keep the author and next run of one unchanged, forget one
  removed, disabled, invalid, or without a schedule, and run none of a
  document in the trash.
  *On acceptance of DR-0071's package T3, a next run from the clock of
  each schedule; of T3b, a formula's watched values and wake-ups learnt
  from the stored update.*
- **FR-AUTO-022** When the author of a due automation can no longer write
  the document, the system shall write nothing, record the run as failed
  with why, and try again at the next due time.
  *On acceptance of DR-0071's package T3b, a formula's midnight check,
  wake-ups, and recomputation on a stored update (`FR-AUTO-204`) too.*
- **FR-AUTO-023** When the server was down past one or more due times, the
  system shall run each missed automation once when it is back, not once
  per missed time.
  *On acceptance of DR-0071's package T3 (`FR-AUTO-179`), the run holds
  each rule whose schedule was missed.*
- **FR-AUTO-024** The system shall never run one due automation twice for
  one due time, also with several servers.
- **FR-AUTO-025** The system shall answer a reader of a document with its
  scheduled automations: how often each runs, when it runs next (none for
  a schedule with no time left), and when it last ran with what result.
  *On acceptance of DR-0071's package T3 (`FR-AUTO-181`), a next run for
  each distinct schedule.*
- **FR-AUTO-065** The system shall run an automation whose schedule is a
  cron pattern (minute, hour, day of the month, month, day of the week;
  `L` for the last day of the month, `#` for the nth weekday) at each time
  the pattern names in the schedule's time zone.
- **FR-AUTO-066** The system shall run an automation whose schedule is one
  date and time once, at that date and time in the schedule's time zone,
  and not again; one whose time had passed when the server learnt it
  shall not run, and its status shall say so.
- **FR-AUTO-067** When the clocks change in a schedule's time zone, the
  system shall run a pattern with one time of day once that day: at the
  first minute after a skipped time, and at the first of two repeated
  times; a pattern with every minute or every so many minutes or hours of
  a day shall run at each such time that exists that day; a date and time
  the clocks skip shall run moved on by the gap (02:30 on a day that jumps
  from 02:00 to 03:00 runs at 03:30), and one they repeat at the first.
- **FR-AUTO-068** The system shall run an interval schedule a whole number
  of intervals after the server learnt it, however late a run started and
  whatever other schedules the automation has.
  *Replaced on acceptance of DR-0071's package T3 by `FR-AUTO-177`:
  `every` runs on the clock of its time zone.*
- **FR-AUTO-069** The system shall refuse to save a schedule that is not
  exactly one of an interval, a cron pattern with a time zone, or a date
  and time with a time zone, or whose pattern, date, or time zone cannot
  be read, and name the trigger; a stored schedule the server cannot read
  shall not be run, its status shall say why, and the server shall read it
  again when it starts.

### Lists and their functions (DR-0065)

- **FR-AUTO-072** The system shall let an expression give a list function
  (`filter`, `map`, `reduce`, `all`, `any`, `count`, `find`, those of
  `FR-AUTO-101` and `FR-AUTO-103`, and `sort_by`) a function
  written there (`|item| …`, `|total, item| …`), and type its parameters
  from the list's items (and `reduce`'s initial value), its body (any
  value for `filter`, `all`, `any`, `count`, `find`, read as `FR-AUTO-189`
  says), and what the call gives.
  *Changed with DR-0071's package L1 (`FR-AUTO-189`): the body given to
  `filter`, `all`, `any`, `count`, and `find`, a boolean before, is any
  value.*
- **FR-AUTO-073** The system shall refuse to save an expression that writes
  a function anywhere other than as what a list function is given, that
  reads, inside the function, what the list function goes through or the
  value that list is read from (`old` for `old.tags`), or that holds a
  function where the checker cannot follow it, and say why at the
  function.
- **FR-AUTO-074** Every expression shall end: one that would take more
  than the engine's operations, depth, or sizes shall fail with why rather
  than run on; a list function the engine runs natively (`FR-AUTO-101`–
  `FR-AUTO-106`, `FR-AUTO-139`–`FR-AUTO-141`) shall count one operation for
  each item of the lists it goes through, a stored list longer than the
  engine's own cap included.
- **FR-AUTO-075** The system shall offer, while a writer writes the body of
  a function given to a list function, its parameters and their fields.
- **FR-AUTO-101** The system shall give an expression `sum`, `avg`, `min`,
  and `max` of a list of numbers, times, or durations, each over the list
  itself (`scores.avg()`, `dates.min()`) or over what a function gives for
  each item (`tasks.sum(|t| t.points)`, `tasks.min(|t| t.due)`, which gives
  the earliest due date, not the task): `sum` adds numbers or durations,
  `avg` gives their mean (a number, or a duration to the millisecond toward
  zero), and `min` and `max` the smallest and largest number, time, or
  duration, the first of equals. A sum, a smallest, or a largest of whole
  numbers is a whole number, and a number with a fraction when any item has
  one. The checker shall type each from the list's items or the function's
  body, and refuse a list or a body of another kind with what is needed;
  `min(a, b)` and `max(a, b)` of two numbers shall stay as they were.
- **FR-AUTO-102** When `sum`, `avg`, `min`, or `max` reads a list, the
  system shall read only the items of the kind of the first item it reads
  (numbers, whole or not, being one kind) and skip the rest: values that
  are not there, text, and items of another kind; with no item left (an
  empty list, or one that is not there), `sum` shall give the zero of the
  type the checker gives it (no time for a sum of durations, directly or
  by a function, so `tasks.sum(|t| t.end - t.start).hours()` gives 0; 0.0
  for a number; 0 otherwise) and the others nothing; and a result too large
  for a whole number, a number, or a duration to hold shall be nothing
  rather than a failure of the run.
- **FR-AUTO-103** The system shall give an expression `median` and
  `percentile` of a list's numbers or durations, over the list itself
  (`scores.median()`, `scores.percentile(90)`) or over what a function
  gives for each item, `p` coming second in both forms
  (`tasks.percentile(90, |t| t.points)`): a number for numbers, a duration
  (to the millisecond toward zero) for durations; the median of an even
  count shall be the mean of its two middle values, and a percentile, `p`
  from 0 to 100, shall lie between the two values it falls between as a
  spreadsheet's PERCENTILE.INC does, `p` beyond 0–100 counting as the
  nearer end and a `p` that is no finite number giving nothing; items are
  read, skipped, and an empty list gives nothing as `FR-AUTO-102` says.
- **FR-AUTO-104** The system shall give an expression `floor(x)` and
  `ceil(x)` (a whole number; nothing for a number no whole number holds),
  `abs(x)` of a number (a whole number staying whole; nothing for the
  smallest whole number; a duration's `abs` as before), `clamp(x, low,
  high)` (the bounds in either order meaning the range between them),
  `round(x, digits)` (a number rounded to that many decimals of how it is
  written, halves away from zero, negative digits rounding to tens and
  hundreds, digits held to −15…15), and `mod(a, b)` (what is left with the
  divisor's sign: `mod(-1, 7)` is 6; nothing for a divisor of 0); a whole
  number shall stay whole where all the arguments are whole (`clamp`,
  `mod`), a number not there shall count as 0 (except in `abs`, which
  gives nothing for it, as a duration's `abs` does), and a result no whole
  or finite number holds shall be nothing rather than a failure of the
  run.
- **FR-AUTO-105** The system shall give an expression `sort()`,
  `sort_by(|item| key)`, `reverse()`, `unique()`, `take(n)`, and
  `skip(n)` of a list, each giving a new list of that list's items, of its
  type, and changing no list it reads: sorted as `FR-AUTO-106` says, by the
  items or by what the function gives for each; in the opposite order;
  with each value once, the first kept (two items being the same when of
  one kind and equal: numbers by value, text by its characters, times,
  durations, booleans, objects by their fields, lists by their items); the
  first `n`; or those after the first `n` (a negative `n`, or one not
  there, counting as 0, and an `n` past the end taking or skipping them
  all); a list that is not there giving an empty list. Rhai's own `sort`,
  `sort_by`, and `reverse`, which change a list in place, shall not be
  reached by those names.
- **FR-AUTO-106** When the system sorts a list, it shall order its items
  (or the keys the function gives for them) ascending and stably by the
  kind of the first one that has an order: numbers by value, whole and not
  together; text (a character being one-character text) by its
  characters' code points, the same on the server
  and in the browser; times earliest first; durations shortest first;
  false before true; items of another kind, values that are not there, and
  a number that is no number shall follow, in their original order.
- **FR-AUTO-139** The system shall give an expression `append(item, …)` of
  a list: a new list of that list's items followed by the items it is
  given, in the order written, changing no list it reads, so a write
  stores what it gives (`row.#Tags = row.#Tags.append("blocked")`); a list
  that is not there giving a list of the items.
  *A list given as an item is one item (`[[1]].append([2])` gives
  `[[1], [2]]`); `append_all` (`FR-AUTO-140`) adds a list's items. Decided
  as DR-0071's question 7, as the engine already does (implementation
  notes).*
- **FR-AUTO-140** The system shall give an expression `append_all(other)`
  of a list: a new list of that list's items followed by every item of
  `other`, in order, changing neither list; a list that is not there, on
  either side, reading as an empty one.
- **FR-AUTO-141** The system shall give an expression `join(separator)` of
  a list of text: one text of its items in order, the separator between
  each two; an empty list, or one that is not there, giving empty text,
  and a separator that is not there reading as empty text.
- **FR-AUTO-142** The checker shall type what `append` and `append_all`
  give as a list whose item type is the list's with each added item's, as
  the two branches of an `if` give one (the same type staying, a whole
  number and a number giving a number, two values held as text giving
  text, an item that is not there or not known changing nothing, and a
  list whose items are not known yet taking the added ones'), a list whose
  type is not known giving one not known; and shall refuse an item, or
  another list's items, that gives no such type.
- **FR-AUTO-143** When an expression adds text to a list of times with
  `append` or `append_all`, even text that reads as a time, the checker
  shall refuse it and say to read the time from the text with
  `time.parse`.
- **FR-AUTO-144** The checker shall refuse an `append` given no item, or
  more than four, and say how many it takes.
- **FR-AUTO-145** When an expression joins a list whose items are not text,
  the checker shall refuse it and say to write each as text first
  (`.map(|x| text(x)).join(", ")`).
- **FR-AUTO-146** When `join` runs on a list whose items' type was not
  known when it was checked, the system shall write each item as `text`
  writes it.
- **FR-AUTO-147** When `append` is given an item that is not there, the
  system shall add nothing for it, as the action that adds to a list
  stores nothing and `append_all` of a list that is not there adds
  nothing.

### The automations page and editor

- **FR-AUTO-030** When a signed-in member chooses Automations on a page
  that is not in the trash, the system shall list the page's automations,
  each with its name, whether it runs offline or needs the server and how
  often, what it watches and writes, whether it is enabled, and its last
  server run when there is one.
  *On acceptance of DR-0071's package T3b, a formula's midnight check and
  wake-ups; of T4, when each runs in words, rule by rule (`FR-AUTO-195`).*
- **FR-AUTO-031** The system shall let a writer build an automation from
  its parts: WHAT it works with (values picked from the page, each with
  the name expressions call it and its type), WHEN (a value or one of its
  fields, named first, changes, or on a schedule), IF (expressions that
  give a boolean), and THEN (set a value, or add to the list in a value,
  to what an expression gives), and show where it runs and its Rhai
  listing as it is built.
  *On acceptance of DR-0071's package T4, rules or a formula
  (`FR-AUTO-192`–`FR-AUTO-196`).*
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
- **FR-AUTO-035** When a writer leaves an editor that holds unsaved
  changes (another place of the app, back, or another automation), the
  system shall keep those changes while the app is open, start the editor
  from them when the writer returns, and mark the automation, or the new
  automation, as holding them in the list; Cancel, a save, and the
  automation's removal discard them, and closing or reloading the app asks
  first, unless the app reloads itself (signing out, another account, a new
  version).
- **FR-AUTO-036** The system shall show and write the automations of the
  page whose automations page is open only, and leave that page when
  another page is opened.
- **FR-AUTO-070** The system shall let a writer schedule an automation
  every so many minutes, hours, or days; every day, on chosen days of the
  week, or on a day of the month or its last day, at a time; once on a
  date at a time; or by a cron pattern; in a time zone that starts as the
  writer's, and show, as the writer builds it and offline too, the next
  times the server will run it, or why it cannot run.
  *On acceptance of DR-0071's package T4, a schedule is built as an event
  of a rule's header, in the zone it names.*
- **FR-AUTO-071** While a page's automations are listed, the system shall
  keep each scheduled one's next run and last run current as time passes,
  without a reload: once its next run is due, it shall show the one after
  it, as the server computes it, and its last run once the server has
  recorded it.
  *On acceptance of DR-0071's package T3, for each distinct schedule.*
- **FR-AUTO-060** The system shall show a page's automations as a place of
  their own in the page column, in place of the page, with the page's
  trail and "Automations" in the top bar and one heading: "Automations"
  over the list, with a way back to the page, and the automation's name
  (or "New automation") over the editor, with a way back to the list that
  keeps its changes; the focus goes to that heading, or to the editor's
  first field for a writer, and back to the Automations button on leaving.
- **FR-AUTO-063** When a writer saves an enabled automation one of whose
  triggers watches a value the automation writes (the value itself or an
  object holding it), the system shall refuse it and name the trigger; one
  stored before keeps running (what it writes runs nothing, FR-AUTO-013)
  and can be turned off.
  *On acceptance of DR-0071's package T2 (`FR-AUTO-175`), said of a
  header's events and what the automation's rules write. Amended by
  DR-0079 (`FR-AUTO-248`): same-rule in-place modification is allowed
  (running once per user edit under `FR-AUTO-013`), while cross-rule and
  cross-automation watch/write overlaps remain refused.*
- **FR-AUTO-064** When a writer saves an enabled automation that watches a
  value another enabled automation of the page writes, or writes a value
  another enabled automation of the page watches, the system shall refuse
  it, name the trigger or action, the other automation, and the value, and
  show it next to that part while the writer builds it; a disabled
  automation is kept, and turning it on is refused while the other is on,
  the list showing it still off. Reading a value another automation writes
  is allowed.
  *On acceptance of DR-0071's package T2, said of headers' events and a
  formula's watched values.*

### Variables of the page

- **FR-AUTO-040** The system shall offer as variables of an automation the
  open page's properties, every cell and every row of its tables (a row an
  object with a field a column), and every entry of its checklists (an
  object with `checked` and `label`), each with its type: an entry's tick
  and indent as fields of its block, and its label in the page's labels root
  (`text:labels`, `FR-CHECK-079`). Automations read an entry's label from
  its stored rich-text tree as the plain text it shows (tags dropped,
  mentions and references as their visible text, empty when the root holds
  no label, never HTML), so a change of formatting alone changes nothing
  they read, and write plain text over that label in `text:labels` (keeping
  marks and elements outside the changed range, `FR-COLLAB-049`); writing
  the text the label already shows writes nothing (DR-0066, amended with
  DR-0068 package 5 step 5d-2).
  *Its clause on an entry that points at a page is withdrawn with
  `FR-CHECK-091` (DR-0068), and its clause on one of a checklist of other
  documents with `FR-CHECK-089` (DR-0068).*
  *Amended with DR-0060 stage 3 (`FR-AUTO-223`, `FR-AUTO-224`): a table's
  columns and rows are blocks of the page, each cell a typed field of its
  `row` block keyed by its `column` block's id.*
- **FR-AUTO-041** The system shall read and write a value where it is
  stored: a property of the page, and an entry of a checklist of the page
  (its tick and indent as fields of the entry's block, and its label in the
  page's labels root `text:labels`), in the page,
  by the page's own update (DR-0066, amended with DR-0068 package 5 step 5d-2); a cell in its row's document, and
  the tick and label of an entry that points at a page in that page, each
  other document written by an update of its own.
  *Its clause on the tick and label of an entry that points at a page is
  withdrawn with `FR-CHECK-091` (DR-0068).*
  *Amended with DR-0060 stage 3 (`FR-AUTO-223`, `FR-AUTO-224`): a table's
  cells are fields of its `row` blocks inside the page and are read and
  written inside the page's own update.*
- **FR-AUTO-042** When an automation with a schedule uses a value of
  another document (a table's cell or row), the system shall refuse it: a schedule uses the page's own values, its
  properties and its blocks' fields, a checklist of the page whole
  included (DR-0066).
  *Its clause on a list of other documents is withdrawn with
  `FR-CHECK-089` (DR-0068).*
  *Amended with DR-0060 stage 3 (`FR-AUTO-223`): an own-page table's columns,
  rows, and cells are blocks and fields of the page itself, so a scheduled
  automation may read and write them on the server; only values of another
  document are refused.*
  *On acceptance of DR-0071's package T3, said of a rule with a schedule;
  of T3b, of a formula the server runs (`FR-AUTO-184`, `FR-AUTO-185`).*
- **FR-AUTO-043** The system shall keep with an automation what the editor
  picked each variable as (its label, its block, its fields' labels), and
  nothing that checks or runs the automation shall depend on it.
- **FR-AUTO-044** When a member's device changes a value that an automation
  of the open page watches, and the automation uses a value of another
  document (a cell), the system shall
  run it on that device right after the change, once a change, one run
  after another, offline too, reading and writing each document through a
  copy of its own, and only when the member may read and write what it
  reads and writes, a checklist of the page read with the entries it held
  before the change as well as those it holds; an automation that uses
  only the page (its properties, its blocks' fields, a checklist of the
  page) runs inside the change
  (`FR-AUTO-010`, `FR-AUTO-014`, DR-0066), and never again on the device.
  *Its clause on a checklist one of whose entries points at a page is
  withdrawn with `FR-CHECK-091` (DR-0068), and its clause on a list of
  other documents with `FR-CHECK-089` (DR-0068).*
  *Amended with DR-0060 stage 3 (`FR-AUTO-223`): an automation that uses only
  the page's own properties, checklists, and tables runs inside the change
  (`FR-AUTO-010`, `FR-AUTO-014`).*
  *On acceptance of DR-0071's package T2 (`FR-AUTO-155`, `FR-AUTO-158`,
  `FR-AUTO-199`), only a change of a value of the automation's own page
  starts a run, values of other documents being read and written beside
  it, and a run any of whose rules uses another document runs beside the
  write whole.*
- **FR-AUTO-045** The system shall let expressions read an object
  variable's values by field (`task.checked`), let a trigger name the
  object (a change to any field) or one field, and let an action name one
  value by its path, refusing an action that names an object whole or a
  field it lacks.

- **FR-AUTO-051** The system shall let a writer pick a variable in a modal
  dialog from a tree of the page's values: under "This page", its
  properties (a dictionary's entries nested under it, at any depth), each
  of its checklists (its entries, then each entry's fields), and each of
  its tables (its rows, then each row's cells).

- **FR-AUTO-052** When a writer renames a variable in the editor, the
  system shall rename it in the automation's triggers, conditions, and
  actions too, leaving text, comments, fields, and functions of the same
  name as they are; a name that is no identifier, is reserved, or names
  another variable shall change nothing, and the writer shall be told why.

- **FR-AUTO-053** The system shall give every expression `old`, an object
  with each variable as it was before the change that runs the automation
  (`old.status`, `old.task.checked`): the value the change replaced for a
  value it changed (nothing when there was none), and the value itself for
  one it left alone and for a run on a schedule; the variable by its own
  name is the new value.
  *Changed with DR-0071's package T1 (`FR-AUTO-162`) for a rule's
  expressions: `old(#X)` is read only in a rule whose events are all on X.
  That it gives nothing for a value left alone or a run on a schedule
  comes with package P2 (DR-0074's E4a, `FR-AUTO-163`); an automation
  stored before rules reads `old` as above until it is reset.*
- **FR-AUTO-054** The system shall name a value in the editor's fields by
  its path alone, call a row and an entry by their place ("Row 3", "Entry
  2") and never by what they hold, and show what one holds only as a look
  of at most 40 characters while it is picked.

- **FR-AUTO-055** The system shall make a run's result depend only on the
  automation, the values it read, and the moment the change that fired it
  was made (`now`, `today`, and everything of `time` are that moment, the
  same throughout the run; nothing is random), and shall store what it
  wrote as part of the document: reading or replaying a document's stored
  updates, at any time and in any order, shall run no automation and give
  the same document.
  *On acceptance of DR-0071's package T3b, for a formula recomputed on a
  stored update (`FR-AUTO-204`), `now` is the moment the server stores
  the update; it matters only to the formula's wake-ups (`FR-AUTO-185`),
  since a formula the server recomputes reads no time.*

- **FR-AUTO-056** The system shall let a trigger fire, besides on any
  change to a value, when a change a device makes leaves a list with an
  item it did not hold or without one it held (counting an item as often
  as it is there), or a dictionary with a key it did not have or without
  one it had; give expressions what was added and removed
  (`trigger.added`, `trigger.removed`, with `trigger.kind` and
  `trigger.handle`); and refuse such a trigger on a value that is neither
  and is no checklist of the page (`FR-AUTO-086`).
  *Replaced on acceptance of DR-0071's package T5 by `FR-AUTO-160` and
  `FR-AUTO-164`: `#X.added` and `#X.removed` in a header, `added(#X)` and
  `removed(#X)` in its rule.*
- **FR-AUTO-057** The system shall let a writer pick another value of the
  page for a variable the automation already has, keeping its name and
  what names it.

#### Picking a value from the tree

- **FR-AUTO-093** The system shall show beside the picker's tree, for the
  node in focus, its name, its type in words (`[]{ checked: boolean,
  label: text }`, `FR-AUTO-100`), and what it holds now: a single value's value,
  or, for a node that holds more, each node inside it with its value; each
  value as a look of at most 40 characters (`FR-AUTO-054`).
- **FR-AUTO-094** The system shall let a writer move through the picker's
  tree by keyboard: Up and Down to the node shown above or below, Right to
  expand a node or, when it is expanded, to the first node inside it, Left
  to collapse a node or, when it is collapsed, to the node holding it,
  Home and End to the first and last node shown, Enter to pick the node in
  focus (a node that cannot be picked expands or collapses), and typed
  characters to the next node whose name starts with them.
- **FR-AUTO-095** When a writer searches the picker, the system shall show
  only the nodes whose name, look, or description matches, each with every
  node holding it, expanded, so where it lies stays visible; clearing the
  search shall show the nodes expanded as they were before it.
- **FR-AUTO-096** When a writer changes the value of a variable the
  automation already has (`FR-AUTO-057`), the system shall open the picker
  with that value's node in focus and every node holding it expanded.
- **FR-AUTO-097** When a writer closes the picker without picking (Escape,
  its Close button, or a press outside it), the system shall change
  nothing and return the focus to the control that opened it.
- **FR-AUTO-098** When the node in focus in the picker's tree is a
  checklist or a table of the page, or lies inside one (an entry, an
  entry's tick or label, a row, a cell), the system shall also show in the
  preview, under what `FR-AUTO-093` shows, that block as a view's preview
  draws it ([`FR-SECTION-078`](../../web/src/lib/components/page/PageSections.spec.md)),
  with the part in focus marked (the entry, its tick, its label, the row,
  the cell) and scrolled into sight within the preview, and nothing in it
  that takes the focus or a press.
- **FR-AUTO-099** When the node in focus in the picker's tree is a property
  of the page, a table cell, or a value inside a dictionary, the system
  shall also show in the preview, under what `FR-AUTO-093` shows, its
  value as the page's property table draws values
  ([`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md)): a
  list as its items, a dictionary as its keys and values, a reference as
  the page it names, a member, a link, a date, a place, or a colour; for a
  value inside a dictionary, the dictionary holding it with that value's
  key marked and scrolled into sight; and nothing in it that takes the
  focus or a press.

#### Values inside values (DR-0065)

- **FR-AUTO-076** The system shall offer as a variable, besides those of
  `FR-AUTO-040`, every value inside a dictionary at any depth (an entry of
  a dictionary property or cell, an entry of that entry) and each field of
  a checklist entry, and read, watch, and write each where it is: a write
  replaces the value there and keeps the dictionary's other entries, and,
  where a value on the way is no dictionary, fails and writes nothing of
  the run; removing a value that is not there writes nothing.
  *Changed with DR-0071's package T1 (`FR-AUTO-153`): a header names a
  value inside a dictionary property by its keys after the property's
  chip (`on #Meta.owner.changed`); it starts a run with package T2
  (`FR-AUTO-205`).*
- **FR-AUTO-077** When a change to a property leaves the value at a watched
  place inside it as it was, the system shall not run an automation for
  that trigger.
  *On acceptance of DR-0071's package T2, said of a header's event on a
  value inside a dictionary (`#Meta.owner.changed`, `FR-AUTO-153`,
  `FR-AUTO-205`).*
- **FR-AUTO-078** The system shall give expressions a dictionary's entries
  as their values, at any depth (`meta.owner.email`), not as they are
  stored.
- **FR-AUTO-079** For the loop rule (`FR-AUTO-063`, `FR-AUTO-064`), the
  system shall hold a value inside a property to overlap the property and
  every value inside that value; values side by side in one dictionary do
  not overlap. A field of a block of the page overlaps that field of that
  block and the same field of every list, whose members are not known
  before it runs; the entries a checklist gets and loses overlap nothing an
  automation writes (DR-0066).
  *On acceptance of DR-0071's package T2 (`FR-AUTO-175`), `.added` and
  `.removed` of a list or a dictionary property overlap every write to
  that property; a checklist's entries and a table's rows overlap
  nothing.*
- **FR-AUTO-080** The system shall let a writer pick a node of the
  picker's tree that holds more (a checklist, a table, a row, an entry, a
  dictionary) itself or expand it to show what lies in it, each by a
  control of its own.

#### Whole checklists and tables (DR-0065)

- **FR-AUTO-081** The system shall offer a whole checklist or table as a
  variable: a list of objects, one an entry (`checked` and, when every
  entry's label is a property, `label`) or a row (a field a column), whose
  members are the block's as they are when the automation runs, each with
  the fields the list was saved with (a field's column, or, once its
  column is gone, the member's own property of that name; for a checklist
  of the page, the entry blocks inside it in their order, each field a
  field of the entry's block, or the property of the page an entry points
  at; DR-0066); and shall refuse an action that writes a list or one of
  its fields whole, a schedule with a list of other documents, and members
  that are not the list's or more than 1,000, writing nothing of the run.
  A list whose block the page no longer holds shall fail the run, which
  says why.
- **FR-AUTO-082** When a member's device changes a field of an entry or a
  row of a list an automation watches (the list, or that field of it), the
  system shall run the automation on that device: inside the change for a
  checklist of the page whose entries are all the page's (`FR-AUTO-010`),
  and otherwise as for a value of another document (`FR-AUTO-044`),
  reading `old` as each member was and as the members the list held
  (`FR-AUTO-085`).
  *On acceptance of DR-0071's package T2, by a header's events.*
- **FR-AUTO-083** The system shall let a writer write in each item of a
  list with For each: it goes through a list variable or what `filter`
  keeps of it, names the item, and sets or adds to the item's fields or the
  automation's single values, its values reading the item; each item it
  keeps is written where its fields are, in the list's order: an entry of
  the page in the page's own update with the change that ran it, a row or
  an entry that points at a page in that document. A run with a
  write that cannot be made of its values writes nothing; when writing one
  document fails after others were written, the member is told what was
  changed. A For each that goes through
  anything else (a `map` gives values, not the list's items), holds
  another, or calls its item by a name the automation has, shall be
  refused.
  *Its clause on an entry that points at a page is withdrawn with
  `FR-CHECK-091` (DR-0068).*
  *On acceptance of DR-0071's package T2, a For each also goes through
  `added(#X)`, `removed(#X)`, and `edited(#X)` (`FR-AUTO-169`).*

#### The page's own blocks (DR-0066)

- **FR-AUTO-084** When an action writes a field of a block of the page (an
  entry's tick, label, or indent), the system shall keep the kind the
  block's type declares for the field, or else the one the editor saw it
  as: a value of another kind, `()`, and a write to a block the page no
  longer shows fail the run, which writes nothing and says why; an
  addition to such a field is refused when the automation is saved. The
  document itself accepts any kind in a field (`FR-COLLAB-038`, DR-0067):
  this check belongs to the automation alone.
  *Amended with DR-0060 stage 3 (`FR-AUTO-224`): applies as written to bare
  checklist entry fields; a table `row` block's typed cell fields accept
  clearing (`()`) and list appending (`+=` / Add to list).*
- **FR-AUTO-085** The system shall fire a "changed" trigger on a value of
  the page's blocks when what it reads is different after the change: a
  checklist of the page whole when a field of an entry it holds changes,
  an entry is added to it or removed from it, or its entries are
  reordered; one field of the list (`tasks.checked`) when that field of
  any entry changes, an entry added or removed counting with the value it
  has or had; one entry when any of its fields changes or it is removed.
  A field the variable does not hold (an entry's indent, for a list or an
  entry of tick and label) fires nothing.
  *On acceptance of DR-0071's package T2 (`FR-AUTO-159`, `FR-AUTO-161`),
  said of a header's events, a table's included.*
- **FR-AUTO-086** The system shall fire an "added" or "removed" trigger on
  a checklist of the page when a change leaves it holding an entry it did
  not hold, or without one it held, and give expressions each such entry
  as an object of the list's fields (`trigger.added`, `trigger.removed`):
  one removed as it was just before the change. An entry moved to another
  checklist is removed from the one and added to the other; entries
  reordered within one are neither. Such a trigger on a list of other
  documents shall be refused.
  *On acceptance of DR-0071's package T2 (`FR-AUTO-160`, `FR-AUTO-164`),
  said of a header's `.added` and `.removed` and of `added(#X)` and
  `removed(#X)`, a table's rows included, so its refusal of such a trigger
  on a list of other documents is withdrawn for a table; of T5,
  `trigger.added` and `trigger.removed` are withdrawn.*
- **FR-AUTO-087** The system shall run an automation for a change of the
  page's blocks (a field changed; an entry added, removed with its fields,
  moved to another checklist, or reordered) only on the device whose own
  change made it: a write of the app, or a change of the page's editor,
  its undo and redo included; an update received from another device or
  from the server runs nothing (`FR-AUTO-012`). Undoing a change an
  automation wrote is the member's own change, and runs what watches it
  (DR-0067).
- **FR-AUTO-088** When a scheduled automation runs and a checklist of the
  page it uses holds an entry that points at a page, the system shall fail
  the run, writing nothing, and say why: the server runs a schedule on the
  page alone (`FR-AUTO-042`).
  *Withdrawn with `FR-CHECK-091` (DR-0068): no entry points at a page.*
- **FR-AUTO-089** When an automation that names a field of a block of the
  page is written, the system shall refuse it, naming the variable, when
  the field names a document beside the block, a block with no id, a value
  inside the field, or a name a block holds besides its fields (`id`,
  `type`, `parent`, `page`), and a list of the page's blocks whose field
  names a document, a block, or a value inside the field.
- **FR-AUTO-090** The system shall never take a view as a value of the
  page: a view only points at a block of another page, so the page's
  values offered for an automation hold none, and when an automation runs,
  on a change or on a schedule, with a list of the page that names a block
  other than a checklist the page shows, or an entry that names a block
  other than an entry inside such a checklist (a view, a block of another
  type, or one the page no longer shows), the run shall fail, writing
  nothing, and say why (DR-0066).
  *Extended with DR-0060 stage 3 (`FR-AUTO-223`, `FR-AUTO-224`): equally
  accepts a shown `table` block as a list of its shown `row` blocks (ignoring
  `column` blocks as list members) and a shown `row` inside a shown `table`
  whose field names a shown `column` of that same table, refusing anything
  else.*
- **FR-AUTO-091** When a run reads a field a block's type declares (a
  field of a block, or the value of a list's member) and the field holds a
  value of another type, the system shall read it as not there
  (`FR-AUTO-046`: false for a tick, nothing otherwise), so one malformed
  member never fails a run over its list; a block inside a checklist that
  is no entry shall be no member of the list (DR-0067).
  *Extended with DR-0060 stage 3 (`FR-AUTO-223`): a block inside a `table`
  that is no `row` (`column` or foreign block) is no member of the table's
  row list.*
- **FR-AUTO-092** The system shall tell the members a list gained and lost
  in a time bounded by the list's size, and when a list holds more than
  1,000 members, a trigger on it shall fail with the run's reason without
  comparing its members (DR-0067).
  *On acceptance of DR-0071's package T2, said of a header's event.*

### The expression language

- **FR-AUTO-046** The system shall hold one catalog of the language's
  functions and operators, each with the types it takes and the type it
  gives, used by the browser and the server alike, and every function in
  it shall give an answer for a value that is not there instead of failing
  the run: a comparison with nothing is false, nothing counts as zero in
  arithmetic and as empty text.
- **FR-AUTO-047** The system shall tell, for an expression and the types of
  the names it may use, the type it gives and each problem with where it
  is: a name or a field that is not there, a function given types it does
  not take, a written value that does not fit the type of what it is
  written to; a call given a value of
  a type not known, which several forms of a function take that give
  different types (`abs` of a dictionary's value), shall give a type not
  known; Rhai the checker does not read shall run unchecked, with a
  warning.
  *Changed with DR-0071's package L1 (`FR-AUTO-189`): a condition that
  does not give a boolean is no longer a problem; a value written to a
  boolean still is one when it does not give a boolean.*
- **FR-AUTO-048** The system shall tell what can be written at a place in
  an expression: the names, the fields of an object after a `.`, and the
  functions that take the type before a `.`, each with its types, those
  that give the type needed there first.
  *Changed with DR-0071's package L1 (`FR-AUTO-189`): in a condition,
  which needs no type, those that give a boolean come first.*
- **FR-AUTO-049** While a writer types a word of an expression or a `.`,
  or asks with Ctrl+Space, the system shall list
  what can be written (moved through with the arrow keys, written with
  Enter or Tab, closed with Escape without closing the panel), and, once
  the writer pauses or leaves the field, mark each problem where it is,
  and say it below the field; a sound expression is told nothing.
- **FR-AUTO-050** When an automation whose expression has a problem of
  `FR-AUTO-047` is written, the system shall refuse it as one that cannot
  run (`FR-AUTO-007`).
- **FR-AUTO-058** The system shall treat a date as a time and give the
  language times and durations as Go's `time` package does: `now` and
  `today` are times; `time` holds the durations (`time.hour`,
  `time.minute`, `time.second`, `time.day`, `time.week`) and makes times
  and durations (`time.now()`, `time.since(t)`, `time.till(t)`,
  `time.date(…)`, `time.parse(text)`, `time.duration("1h30m")`); a time
  has `add`, `sub`, `before`, `after`, `equal`, its parts (`year`, `month`,
  `day`, `weekday`, `hour`, `minute`), `add_date`, `truncate`, and `format`
  with Go's reference layout; a duration has `hours`, `minutes`,
  `seconds`, and arithmetic; all in UTC. A time written to a date shall
  keep its day and written to text be its date or RFC 3339 form; a
  duration shall not be stored, and writing one shall be refused with what
  to write instead.
  *On acceptance of DR-0071's package L2 (its question 6), a time written
  to text, by `text()`, a template, or a write to text, is always its RFC
  3339 form, at midnight too (`2026-12-05T00:00:00Z`); a time written to a
  date still keeps its day; how a date (`today`, a date property, a date
  read with `time.parse`) is written to text waits for DR-0071's open
  question 14, which recommends its date alone.*
- **FR-AUTO-059** The system shall type a value chosen by a condition
  (`if c { a } else { b }`, `choose(c, a, b)`: the condition any value,
  read as `FR-AUTO-189` says, the result the type the branches share), a
  value with a fallback
  (`a ?? b`), and an object built in an expression (`#{ name: value }`,
  merged with `+`), which fits where an object is needed when every field
  it names is one of that object's, of that field's type.
  *Changed with DR-0071's package L1 (`FR-AUTO-189`): the condition of
  `if` and of `choose`, a boolean before, is any value.*
- **FR-AUTO-100** Wherever the system names a type to a writer (a problem
  the checker finds, a completion's detail, a run's failure, the picker's
  type of a node, a variable's description), it shall name a list's type
  as `[]` followed by its item's type with no article (`[]text`,
  `[]whole number`, `[][]text`, `[]{ checked: boolean, label: text }`),
  and `[]anything` when its item's type is not known; every other type
  keeps its words (`a whole number`, `text`, `a user`, `an object`).
- **FR-AUTO-107** The system shall give an expression `user("<id>")`, a
  user of the workspace written by their id, as a user: of the type a
  user variable has, fitting wherever one fits. The checker shall refuse
  an id not written there as text in the form of a user's id (a UUID in
  lower case), and say so at the argument, with how to write a user: by
  picking one; a run given anything else (text that is no such id,
  nothing) shall give nothing rather than fail. A value of the automation
  named `user` stays a name (DR-0069).
  *On acceptance of DR-0074's package E3 (`FR-AUTO-109`), a user picked in
  the field is a `user` node of its document, which generates
  `user("<id>")`; from package E4, a stored expression holds a user as a
  `user` node (`FR-AUTO-206`), and `user("<id>")` written as text is
  refused (`FR-AUTO-213`) and lifted into the node as it is typed
  (`FR-AUTO-214`).*
- **FR-AUTO-108** The system shall compare users by their id (`==`,
  `!=`, a list's `has`), and give every list `contains`, meaning `has`
  (`assignees.contains(user("<id>"))`, `!tags.contains("x")`); a value
  that is not there contains nothing (DR-0069).
- **FR-AUTO-119** The system shall read a template
  (`` `done at ${progress}%` ``) as text, each `${…}` in it an expression
  checked and typed as any other, one giving a number, a boolean, a time,
  a duration, text, or nothing written as `text()` writes it (nothing as no
  text) (DR-0070).
  *On acceptance of DR-0071's package L2 (`FR-AUTO-058`), a time with its
  time always, at midnight too; a date as DR-0071's open question 14
  decides.*
- **FR-AUTO-125** When a template's `${…}` gives a user or a page, the
  system shall warn there that it writes the id (DR-0070).
- **FR-AUTO-126** When a template's `${…}` gives a list, a dictionary, an
  object, or a place, the system shall refuse it there (DR-0070).
- **FR-AUTO-127** The system shall read ```` `` ```` in a template as a
  backtick and `\${` as the text `${`, and `${` in a string literal as
  text (DR-0070).
- **FR-AUTO-128** The system shall offer, at a place inside a template's
  `${…}`, what it offers at that place of an expression (`FR-AUTO-048`),
  with the parameters of the functions around the template, and nothing in
  a template's text or in a comment (DR-0070).
- **FR-AUTO-124** When an automation is written with an expression of more
  than 2,048 bytes as written, a value written in place counting its own
  bytes, the system shall refuse it as one that cannot run (`FR-AUTO-007`)
  and name the part, before reading anything else of it (DR-0070).
  *On acceptance of DR-0074's package E4, replaced by `FR-AUTO-211`: the
  length is counted on the document, a node counting none of the bytes.*

### Users in the expression field (DR-0069)

The expression field is an editor of the expression's text in which each
`user("<id>")` is shown as the mention a page shows; what is stored stays
the text (`FR-AUTO-107`).

- **FR-AUTO-109** When a writer types `@` in an
  expression, outside text and a comment, or picks the suggestion
  `user(`, the system shall list the workspace's users, the writer first,
  narrowed by the names that hold what is typed after the `@`; picking one
  shall show the user as a mention, as a page shows one, and write
  `user("<id>")` in the expression, in place of a `user(` written just
  before the `@` and of a `)` just after what is typed.
  *On acceptance of DR-0074's package E3, picking one inserts a `user`
  node of the expression's document in their place.*
- **FR-AUTO-110** The system shall show each
  `user("<id>")` of an expression, to a writer and a reader, as a mention
  with the user's current name, or `@unknown user` for an id no user has:
  a user's rename changes the mention and never the expression, copying and pasting a mention carries its id, and the
  problems marked (`FR-AUTO-049`) and the suggestions offered land on the
  same text across a mention as without one.
  *On acceptance of DR-0074's package E3, each `user` node of the
  expression's document, copied and pasted as a node (`FR-AUTO-209`), the
  problems and suggestions on positions of the document (`FR-AUTO-210`).*
- **FR-AUTO-111** When a writer's expression field cannot load its
  editor, the system shall say so below the field, which keeps showing
  the expression, with a way to try again, and try again when the device
  is back online; when trying again fails too, it shall say to reload the
  page and offer to reload it.

### Values in place (proposed, DR-0070)

These requirements are proposed; each is accepted with the package of
DR-0070 that delivers it (`FR-AUTO-119` and `FR-AUTO-124`–`FR-AUTO-128`,
templates and an expression's length, were accepted with the language and
lie under it). When they are accepted, `FR-AUTO-052` (renaming a
variable), `FR-AUTO-053` (`old` read by a variable's name), `FR-AUTO-057`
(another value for a variable), and `FR-AUTO-096` (the picker opened on a
variable's value) are superseded, and `FR-AUTO-002`, `FR-AUTO-004`,
`FR-AUTO-007`, `FR-AUTO-008`, `FR-AUTO-017`, `FR-AUTO-031`,
`FR-AUTO-032`, `FR-AUTO-040`, `FR-AUTO-043`, `FR-AUTO-045`,
`FR-AUTO-051`, `FR-AUTO-054`, `FR-AUTO-056`, `FR-AUTO-076`,
`FR-AUTO-080`–`FR-AUTO-083`, `FR-AUTO-085`, `FR-AUTO-086`,
`FR-AUTO-089`, `FR-AUTO-093`–`FR-AUTO-100`, `FR-AUTO-107`, and
`FR-AUTO-110` are reworded to speak of values written in place rather than
of variables and their names: "a variable" becomes "a value", a handle's
name a chip of the value's ids, and the editor's "What" is gone. Until
then they stand as written.

- **FR-AUTO-112** (proposed, DR-0070) The system shall let an expression
  name a value of a document in place by a chip, a Rhai name built from
  the value's ids alone (its document's, and its property's, block's,
  block's field's, table row's, or cell's; a row's field by its column's id
  after a `.`), of the type the documents give that value, fitting wherever
  that type fits; the name the value has shall never be part of what is
  stored, checked, or run.
  *On acceptance of DR-0074's package E4, the chip is a `value` or
  `column` node of the expression's document holding those ids
  (`FR-AUTO-206`), read as the value it names (`FR-AUTO-207`); the Rhai
  name is only in the Rhai generated from it, and such a name written as
  text is refused (`FR-AUTO-213`).*
- **FR-AUTO-113** (proposed, DR-0070) The system shall give an expression
  `old(<chip>)`, the value the chip names as it was before the change that
  runs the automation (the value the change replaced for a value it
  changed, nothing when there was none, and the value itself for one it
  left alone and for a run on a schedule), of the chip's type, refusing
  anything else in its brackets there; the completer shall offer `old(`.
  *Changed with DR-0071's package T1 (`FR-AUTO-162`, `FR-AUTO-168`) for a
  rule's expressions: `old(#X)` only in a rule whose events are all on X,
  and `old(<item>.<field>)` read on the checker's tree, refused as
  `FR-AUTO-168` says. Offered only there with package P3 (`FR-AUTO-170`);
  the values given with package P2 (`FR-AUTO-163`, `FR-AUTO-167`). An
  automation stored before rules reads `old(<chip>)` as above until it is
  reset.*
  *On acceptance of DR-0074's package E4, an old value is a `value` node
  with `of="old"`, which generates `old(<chip>)`.*
- **FR-AUTO-114** (proposed, DR-0070) The system shall take an
  automation's values from what names them, each value once however often
  it is named: the chips of its expressions (none in text or a comment),
  the values its triggers watch, and the values its actions write, with no
  list of values kept beside them; it shall refuse a call of `old` not
  written `old(<chip>)` exactly, and a function's parameter or a For each's
  item named as a chip.
  *Changed with DR-0071's package T1 for a rule's expressions:
  `old(<item>.<field>)`, `added(`, `removed(`, and `edited(` accepted as
  `FR-AUTO-162`, `FR-AUTO-166`, and `FR-AUTO-168` say, and a lambda's
  item read as it was, `old(r.<field>)`, is text that spells no node
  (DR-0071, "Settled with package T1"). Of T2, values derived from
  headers' chips too.*
  *On acceptance of DR-0074's package E4 (`FR-AUTO-218`), the values are
  the `value` nodes of its documents and its targets, taken with no scan of
  text; a node in text or a comment is refused (`FR-AUTO-212`), and so is
  text spelling a node (`FR-AUTO-213`).*
- **FR-AUTO-115** (proposed, DR-0070) When the system reads an automation
  stored with a list of named values (before DR-0070), it shall not run
  it, on the device or on the server, and the automations page shall list
  it as needing to be redone, with Redo (a new automation of its name in
  its place) and Remove.
- **FR-AUTO-116** (proposed, DR-0070) When a writer types `#` in an
  expression, outside text and a comment, or accepts the suggestion
  `old(`, the system shall list the page's values (inside a For each, the
  item's fields first), narrowed by the names and paths that hold what is
  typed after the `#`, at most 8, then "Browse all values…", which opens
  the picker's tree (`FR-AUTO-051`) and gives the focus and the caret back
  to the field; picking one shall show it as a chip, as a page shows a
  reference, and write its chip in the expression, as `old(<chip>)` in
  place of an `old(` written just before the `#`.
  *Package T1's completer offers `old(` and the change's parts only in a
  rule scoped to their value (`complete_rule_document`); the field does
  with the rules editor, package P3 (DR-0074's E4b, `FR-AUTO-170`).*
  *With DR-0074, DR-0070's package 3 comes after DR-0074's package E4,
  and picking one inserts a `value` node, with `of="old"` in place of an
  `old(` written before the `#`.*
  *DR-0070 package 3 landed dark on the document field (DR-0074 "Settled
  with DR-0070 package 3's `#`"): `#` in code and a text value's text lists
  the values (`expressionValues.ts`), a For each's item fields as `item`
  nodes, columns after a `.` as `column` nodes, and "Browse all values…";
  a pick is one undo step. Stays proposed until the field is mounted;
  accepting `old(` opening the list comes with the rules editor, and the
  page's title is not listed (no property id). Tests:
  `ExpressionDocumentField.test.ts`, `expressionValues.test.ts`,
  `ExpressionDocumentField.browser.test.ts`.*
- **FR-AUTO-117** (proposed, DR-0070) The system shall show each chip of
  an expression, to a writer and a reader, with the value's current name
  from the documents (an old value marked as one, a row's field as `.` and
  its column's chip), and a value the documents no longer hold as missing:
  a rename changes the chip and never the expression, copying and pasting a
  chip carries its ids (pasted into another page's automation, it still
  names its first page's value), and the problems marked (`FR-AUTO-049`)
  and the suggestions offered, after a `.` past a chip too, land on the
  same text across a chip as without one.
  *Package T1 refuses the change's parts out of scope (`FR-AUTO-162`);
  showing them as an old value is shown, and only in scope, comes with the
  field's nodes and the rules editor (DR-0074's E3, package P3).*
  *With DR-0074, DR-0070's package 3 comes after DR-0074's package E4,
  and shows each `value` and `column` node,
  copied and pasted as a node with its ids (`FR-AUTO-209`), the problems
  and suggestions on positions of the document (`FR-AUTO-210`).*
  *DR-0070 package 3 (dark): the nodes `#` writes are drawn by the names
  the field is handed, as the field's other nodes are; stays proposed
  until the field is mounted with the page's names.*
- **FR-AUTO-118** (proposed, DR-0070) The system shall let a writer pick
  the value a trigger watches and the value an action writes from the
  picker's tree directly, each shown as a chip button that opens the tree
  with that value in focus: an action offered single values only, a
  trigger only the values of the automation's own page (its properties and
  blocks, its checklists and tables included: triggers come only from the
  automation's own page, as a later record on triggers holds), and a
  trigger on a list the choice of any field or one field.
  *On acceptance of DR-0071's package T4 (`FR-AUTO-193`), its trigger
  clause is withdrawn: a rule's events are picked in its card.*
- **FR-AUTO-120** (proposed, DR-0070) When an action sets a text or a
  link value, or adds to a list of text, the system shall let the writer
  type its value as text, without quotes, `#` inserting a chip of a value,
  an old value, or a field of the For each's item, and `@` being text; it
  shall store the text as a text literal with no chip and as a template
  with one, open a value as text only when it is empty or written exactly
  so, and never rewrite it on loading; a value never edited stays empty,
  and one edited and cleared is `""`.
  *On acceptance of DR-0071's package T4, an old value's chip only in a
  rule scoped to it (`FR-AUTO-170`).*
  *With DR-0074, DR-0070's package 5 comes after DR-0074's package E4,
  and stores the text as a document holding one template (`FR-AUTO-216`),
  its escapes written only when Rhai is generated; the field opens a value
  as text when its document is a template.*
- **FR-AUTO-121** (proposed, DR-0070) The system shall let a writer turn a
  text value's field (`FR-AUTO-120`) into an expression and back with an
  "Expression" checkbox: into an expression keeping the stored text as it
  is, and back into text only when the expression is written as the text
  field writes it, the checkbox otherwise saying why it cannot be cleared.
  *With DR-0074, DR-0070's package 5 comes after DR-0074's package E4:
  into an expression the template's Rhai with its nodes kept, and back
  into text when the expression is one string literal or one template,
  read as `FR-AUTO-209` reads a paste.*
- **FR-AUTO-122** (proposed, DR-0070) When an automation is written that
  uses more than 32 values, the system shall refuse it as one that cannot
  run (`FR-AUTO-007`) and name the part.
  *On acceptance of DR-0074's package E4, the values counted are those of
  its documents' value nodes and its targets (`FR-AUTO-218`).*
- **FR-AUTO-123** (proposed, DR-0070) When an expression's chip names a
  value the documents do not hold, or a row's field names a column its
  table lacks, the system shall say at the chip that the value is missing,
  and how to pick it again.
  *On acceptance of DR-0074's package E4, at its node (`FR-AUTO-210`).*
- **FR-AUTO-129** (proposed, DR-0070) When a page is duplicated, the
  system shall rewrite the chips of the copy's automations that name the
  page or its blocks to name the copy and its copied blocks, and leave a
  chip naming another page as it is.
  *On acceptance of DR-0071's package T2, the chips of its headers too.*

### Rules and their headers (proposed, DR-0071)

These requirements are proposed; each is accepted with the package of
DR-0071 that delivers it (L1, L2, T1–T5); L1 accepted `FR-AUTO-189`–
`FR-AUTO-191`, and T1 accepted `FR-AUTO-153`–`FR-AUTO-157`,
`FR-AUTO-162`, `FR-AUTO-166`, `FR-AUTO-168`, `FR-AUTO-178`,
`FR-AUTO-180`, `FR-AUTO-200`, and `FR-AUTO-201`, leaving `FR-AUTO-163`–
`FR-AUTO-165`, `FR-AUTO-167`, `FR-AUTO-169`, and `FR-AUTO-170` proposed,
each with a note on what it landed. The record is accepted: the
user confirmed its choices 1–9 and decided its questions 1–13 (DR-0071,
"Decided after review"), and the requirements below state those
decisions; choice 10 (`FR-AUTO-204`) and open question 14 (package L2)
wait for the user, and say so. An
automation
is a list of **rules**; a rule's **header** (`on …`) is its **events**,
separated by commas, each a change of a value of the page or a schedule;
an automation whose rules all have a header runs them as **handlers**, and
one rule with no header, of assignments only, is a **formula**. `#X` is a
value written in place as a chip (DR-0070).

When a package is accepted, the requirements it changes change with it;
each carries a note naming that package, and until then stands as written:

- L1 (any value as a condition, `FR-AUTO-189`), accepted: `FR-AUTO-011`,
  `FR-AUTO-047`, `FR-AUTO-059`, `FR-AUTO-072`.
- L2 (a time written as text always with its time; waits for DR-0071's
  open question 14, how a date prints): `FR-AUTO-017`, `FR-AUTO-058`,
  `FR-AUTO-119`.
- T1 (headers and scope), landed (its notes say what of each changed
  now, and what comes with DR-0074's packages P2 and P3): `FR-AUTO-002`
  (an event its value's kind no longer has makes the automation one that
  cannot run); `FR-AUTO-053` and
  `FR-AUTO-113` (`old` only in its value's scope, `FR-AUTO-162`,
  `FR-AUTO-163`, and no longer the value itself for a value left alone or
  a schedule); `FR-AUTO-114` (`old(<item>.<field>)`, `added(`, `removed(`,
  and `edited(` accepted as `FR-AUTO-162`–`FR-AUTO-168` say);
  `FR-AUTO-076` (a header names a value inside a dictionary by its keys,
  `FR-AUTO-153`); `FR-AUTO-116` and `FR-AUTO-117` (`old(` and the
  change's parts offered, and shown as an old value is, only in scope,
  `FR-AUTO-170`).
- T2 (rules and runs): `FR-AUTO-004`, `FR-AUTO-005`, `FR-AUTO-007`,
  `FR-AUTO-008` (what is known; where it runs, offline for its value
  events and on the server for its schedules, both in one automation; what
  is refused; the listing, `on … { … }` a rule); `FR-AUTO-010`,
  `FR-AUTO-015` (each matching rule once, in order; a report by rule,
  `FR-AUTO-202`); `FR-AUTO-044` (only a change of a value of the
  automation's own page starts a run; where a run of several rules
  happens, `FR-AUTO-199`); `FR-AUTO-045`, `FR-AUTO-082`, `FR-AUTO-085`,
  `FR-AUTO-086`, `FR-AUTO-092` (what they say of triggers they say of a
  header's events, a table's rows added and removed included, so
  `FR-AUTO-086` no longer refuses them on a table); `FR-AUTO-077` (an
  event on a value inside a dictionary); `FR-AUTO-063`, `FR-AUTO-064`,
  `FR-AUTO-079` (the loop rules over headers' events and a formula's
  watched values; `.added` and `.removed` of a list or a dictionary
  property overlap every write to it,
  `FR-AUTO-175`); `FR-AUTO-083` (a For each goes through the change's parts
  too); `FR-AUTO-114` (values derived from headers' chips too);
  `FR-AUTO-129` (a copy's headers' chips rewritten too).
- T3 (schedules): `FR-AUTO-020`, `FR-AUTO-021`, `FR-AUTO-023`,
  `FR-AUTO-025`, `FR-AUTO-042`, `FR-AUTO-065`–`FR-AUTO-067`,
  `FR-AUTO-069`, `FR-AUTO-071` (the rules whose schedules are due, several
  schedules, a catch-up of each missed one, a status and a next run per
  schedule, each in its own zone or UTC: `FR-AUTO-171`, `FR-AUTO-176`,
  `FR-AUTO-179`, `FR-AUTO-181`); `FR-AUTO-068` is replaced by
  `FR-AUTO-177`.
- T3b (time in formulas): `FR-AUTO-005`, `FR-AUTO-020`, `FR-AUTO-021`,
  `FR-AUTO-022`, `FR-AUTO-030`, `FR-AUTO-042` (a formula's midnight check
  and wake-ups need and run on the server, `FR-AUTO-184`, `FR-AUTO-185`);
  `FR-AUTO-016`, `FR-AUTO-055`, `FR-AUTO-172`, and `FR-AUTO-183` (the
  server recomputes a formula that reads neither its own targets nor the
  time on a stored update, reading the stored document after it,
  `FR-AUTO-204`).
- T4 (the editor): `FR-AUTO-030`, `FR-AUTO-031`, `FR-AUTO-070`,
  `FR-AUTO-120` (rule cards, a formula, a schedule built as an event, an
  old value in text only in scope); the trigger clause of `FR-AUTO-118` is
  withdrawn (`FR-AUTO-193`).
- T5 (the old triggers removed): `FR-AUTO-056` is replaced by
  `FR-AUTO-160` and `FR-AUTO-164`; the `trigger` of `FR-AUTO-017`, and
  `trigger.added` and `trigger.removed` of `FR-AUTO-086`, are withdrawn.

- **FR-AUTO-150** (proposed, DR-0071) The system shall keep an automation
  as a list of rules, each an optional header, conditions, and actions, and
  run it as handlers when every rule has a header, or as a formula when it
  is one rule with none.
  *On acceptance of DR-0074's package E4 (`FR-AUTO-206`), a rule's header,
  conditions, and values are expression documents.*
- **FR-AUTO-151** (DR-0071) When an automation is written with
  no rule, with rules with a header beside rules without one, or with more
  than one rule without a header, the system shall refuse it as one that
  cannot run (`FR-AUTO-007`) and name the rule.
- **FR-AUTO-152** (proposed, DR-0071) When an automation is written with
  more than 16 rules, a header of more than 8 events or of more than 2,048
  bytes as written, or more than 8 distinct schedules over its headers, the
  system shall refuse it as one that cannot run and name the part.
  *Until DR-0071's package T3 lands, package T2 refuses more than one
  distinct schedule over an automation's headers, and a zone on `every`,
  and runs the one schedule as `FR-AUTO-020`–`FR-AUTO-025` and
  `FR-AUTO-065`–`FR-AUTO-069` say (an interval from DR-0064's anchor), a
  `schedule(…)` or an `at(…)` that names no zone read in UTC.*
  *On acceptance of DR-0074's package E4, a header's 2,048 bytes are its
  document's text, counted as `FR-AUTO-211` counts an expression's.*
- **FR-AUTO-153** (DR-0071) The system shall read a header as
  events separated by commas, each `#X.changed`, `#X.<field>.changed` (a
  checklist's `checked` or `label`, or a table's column chip),
  `#X.<key>….changed` (a value inside a dictionary property, named by its
  keys at any depth, an event on X), `#X.added`, `#X.removed`,
  `schedule("<pattern>"[, "<zone>"])`, `every(<interval>[, "<zone>"])`,
  or `at("<date> <time>"[, "<zone>"])`, each argument a literal, and
  refuse a header with no event, and anything else in one, at the header
  or the event, with the forms an event takes.
- **FR-AUTO-154** (DR-0071) When a header names one event twice,
  the system shall count it once and warn at the second.
- **FR-AUTO-155** (DR-0071) When a header names a value of
  another page, a chip pasted from another page included, the system shall
  refuse it at the value's node and say that the value may be read inside
  the rule, never watched.
- **FR-AUTO-156** (DR-0071) When a header names `.added` or
  `.removed` of a value that gains and loses nothing (a single value, a
  field, a value inside a dictionary), or a field of a value that is no
  checklist or table, or one its entries lack, the system shall refuse it
  at the part of the event naming what the value lacks (the field, or
  `.added` or `.removed`) and say which events that value has. A value
  whose type is not known has every part, and none of it is refused.
- **FR-AUTO-157** (DR-0071) When `schedule`, `every`, or `at` is
  written anywhere but a header, the system shall refuse it there.
- **FR-AUTO-158** (proposed, DR-0071) When a member's device changes a
  value of the page (a table's row when the device has the page open, as
  `FR-AUTO-044` says), the system shall run the rules whose header holds an
  event the change makes true, and no other: a value read inside a rule,
  and not named in its header, starts nothing.
- **FR-AUTO-159** (proposed, DR-0071) The system shall make `#X.changed`
  true for any change of what X reads: a property's new value, and, for a
  checklist of the page or a table, a field of an entry or a row, an entry
  or a row added or removed, or their order.
- **FR-AUTO-160** (proposed, DR-0071) The system shall make `#X.added` and
  `#X.removed` true when a change leaves X holding an entry, a row, an
  item, or a key it did not hold, or without one it held (an item counted
  as often as it is there; an entry moved to another checklist removed
  from the one and added to the other; a reorder neither); a table's rows
  are told from those the device holds for it before and after the change.
- **FR-AUTO-161** (proposed, DR-0071) The system shall make
  `#X.<field>.changed` true when that field of any entry or row of X reads
  otherwise after a change; an entry or a row added or removed counts when
  it holds a value in that field (false and empty text included, so an
  entry added unticked counts for `checked`), and not when the field is
  not there.
- **FR-AUTO-205** (proposed, DR-0071) The system shall make
  `#X.<key>….changed` true when the value inside the dictionary property X
  at the place its keys name reads otherwise after a change: a value there
  replaced, given where there was none, or removed, and not a change that
  leaves the value at that place as it was, a change beside it in the
  dictionary included (`FR-AUTO-077`).
- **FR-AUTO-162** (DR-0071) The system shall accept `old(#X)`,
  `added(#X)`, `removed(#X)`, and `edited(#X)` in a rule only when every
  event of its header is an event on X, and refuse each anywhere else (in a
  rule whose header names another value or a schedule, in a formula, and
  as a member, `#X.added`, after a checklist or a table) at the call, saying
  which header would allow it.
  *The change's parts are functions while list functions are methods
  (`#Tasks.count(…)`): they are about the change, not the value, and
  member access after a chip is a dictionary's key. The help of `old`,
  `added`, `removed`, and `edited` says so (DR-0071's question 8).*
- **FR-AUTO-163** (DR-0071) The system shall give `old(#X)` the
  value X held before the change that started the rule, of X's type:
  nothing when it held none, and a checklist's entries or a table's rows as
  they were.
  *Package T1 types `old(#X)` as X's type and reads it only in X's scope
  (`FR-AUTO-162`); the value the run gives comes with package P2
  (DR-0074's E4a, with T2), which runs rules.*
- **FR-AUTO-164** (DR-0071) The system shall give `added(#X)` and
  `removed(#X)` a value of X's kind holding only what the change added to X
  or removed from it (entries, items as often as they were added or
  removed, rows, or keys with their values), a removed one as it was, and
  an empty one when there is none.
  *Package T1 types `added(#X)` and `removed(#X)` as X's type, a table's
  included (DR-0071's question 1), refused where X gains and loses nothing
  (`FR-AUTO-166`); the values the run gives come with package P2
  (DR-0074's E4a, with T2).*
- **FR-AUTO-165** (DR-0071) The system shall give `edited(#X)`,
  for a checklist or a table, the entries or rows X held before and after
  the change whose fields read otherwise, in their order, and no entry or
  row the change added, removed, or only moved.
  *A rule that must also catch an entry or a row added goes through `#X`,
  where `old(item.field)` of one added is nothing (`FR-AUTO-167`); both
  forms are documented, and there is no `changed_rows(#X)` (DR-0071's
  question 2).*
  *Package T1 types `edited(#X)` as X's type, only for a checklist or a
  table (`FR-AUTO-166`), and its help names the other form; the value the
  run gives comes with package P2 (DR-0074's E4a, with T2).*
- **FR-AUTO-166** (DR-0071) When `added` or `removed` is given a
  single value, or `edited` anything but a checklist or a table, the
  system shall refuse it at the call.
- **FR-AUTO-167** (DR-0071) The system shall give
  `old(item.field)`, for an item of `#X` in a rule whose events are all on
  X or an item of `edited(#X)` (or of what a list function that keeps its
  items gives of either), the field as it was before the change, and
  nothing for an entry or a row the change added.
  *Package T1 reads `old(item.field)` on the checker's tree, for an item
  of a lambda or of the For each whose list comes from `#X` or
  `edited(#X)` (kept by a list function that keeps its items), types it as
  the field, and runs it as `__old_of(item).field`; the run keeps what
  each item was beside the item, nothing for an entry the change added,
  with package P2 (DR-0074's E4a, with T2), each item naming it by a tag
  no expression reads (package P2c, `FR-AUTO-221`).*
- **FR-AUTO-221** (DR-0071, DR-0074) When an expression compares, looks
  for, keeps one of equal, or writes as text an item whose fields
  `old(item.field)` reads as they were (`FR-AUTO-167`), the system shall
  read the item by its fields as they are, as it reads an item that
  carries nothing of what it was.
  *Package P2c keeps what an item was out of the item: `==`, `!=`, `has`,
  `contains`, `unique`, and `text` see its fields alone, and
  `old(item.field)` reads the field as its type (a date as a time).*
- **FR-AUTO-168** (DR-0071) When `old(item.field)` reads an item
  of `added(#X)`, of `removed(#X)`, or of any other list, the system shall
  refuse it at the call.
- **FR-AUTO-169** (proposed, DR-0071) When a For each goes through
  `removed(#X)` and writes a field of its item, the system shall refuse
  that write.
  *Package T1 tells, from a For each's list, whether its items come from
  `removed(#X)` (`scope::origin_of`, `Rule::item_write`); the refusal of
  the write comes with package P2 (DR-0074's E4a), which checks a rule's
  actions.*
- **FR-AUTO-170** (proposed, DR-0071) The system shall offer `old(`,
  `added(`, `removed(`, and `edited(` only in a rule where they are in
  scope, and each only for a value that has that part.
  *Package T1's completer offers them by the rule's scope and the parts
  its value has (`complete_rule_document`); the field offers them to a
  writer with the rules editor, package P3 (DR-0074's E4b).*

### Runs of several rules (proposed, DR-0071)

- **FR-AUTO-171** (DR-0071) When one change, or one minute on the
  server, makes events of several rules of an automation true, the system
  shall run the automation once, each such rule once however many of its
  events are true, in the order of its rules.
- **FR-AUTO-172** (DR-0071) The system shall give every rule of a
  run the same values: the page's values as the change left them, after
  the automations before it (`FR-AUTO-010`), or, for a run beside the
  write, as the device's copy of the page holds them when the run starts;
  another document's values as the device's copy of it holds them then;
  and, on the server, the stored document's at the due minute.
  *On acceptance of DR-0071's package T3b, a formula recomputed on a
  stored update (`FR-AUTO-204`) reads the stored document after that
  update.*
- **FR-AUTO-197** (DR-0071) The system shall make the writes of
  a run's rules in the order of the rules, each on what the earlier ones
  wrote, so two rules that add to one list both add.
- **FR-AUTO-198** (DR-0071) When two rules of an automation write
  one value, or values that overlap (`FR-AUTO-079`), and either sets it,
  the system shall refuse the automation as one that cannot run
  (`FR-AUTO-007`), naming both rules and the value, and say to write it in
  one rule.
- **FR-AUTO-173** (DR-0071) When any rule of a run fails before
  anything is written (a condition or a value that fails, a write that
  cannot be made of its values), the system shall write nothing of the
  run, and report the rule that failed and why; a failure while writing
  several documents is told as `FR-AUTO-083` says.
- **FR-AUTO-202** (DR-0071) The system shall report a run rule by
  rule: each matching rule, and whether it ran with what it wrote, skipped
  at a condition, or failed with why.
- **FR-AUTO-199** (proposed, DR-0071) When any rule a change runs uses a
  value of another document, the system shall run all of the run's rules
  together beside the write on the device (`FR-AUTO-044`), their writes to
  the page in an update of their own, and otherwise inside the change, in
  its update (`FR-AUTO-010`, `FR-AUTO-014`).
- **FR-AUTO-174** (proposed, DR-0071) When a run fails, the system shall
  say why at the place of the written text it comes from (the rule, the
  part, and the range in it), naming each value by its current name, never
  by a name the run gives it.
  *On acceptance of DR-0074's package E4, the range is in positions of the
  part's document, on the node or the text the failure comes from
  (`FR-AUTO-210`).*
- **FR-AUTO-175** (proposed, DR-0071; amended by DR-0079, `FR-AUTO-248`) When
  a writer saves an enabled automation one of whose rule headers overlaps a
  value written by a different rule of that automation (`FR-AUTO-079`;
  `.added` and `.removed` of a list or a dictionary property overlapping every
  write to that property, those of a checklist overlapping checklist appends
  and whole-checklist replacements), the system shall refuse it and name the
  conflicting header and writing rule; same-rule in-place input updates are
  governed by `FR-AUTO-248`.

### Schedules in headers (proposed, DR-0071)

- **FR-AUTO-176** (proposed, DR-0071) The system shall read each schedule
  of a header in the time zone it names, and in UTC when it names none.
- **FR-AUTO-177** (proposed, DR-0071) The system shall run
  `every(<interval>)` on the clock of its zone: an interval shorter than a
  day, which divides a day (`FR-AUTO-178`), at the times of each day whose
  minutes since midnight are a multiple of it; a whole number of weeks at
  midnight on the Mondays whose count of weeks since Monday 1970-01-05 is
  a multiple of it; and another whole number of days at midnight on the
  days whose count since 1970-01-01 is a multiple of it; days and
  midnights read in the zone, and the days the clocks change as
  `FR-AUTO-067` says of a pattern with those times.
- **FR-AUTO-178** (DR-0071) When `every` is written with an
  interval shorter than a day that does not divide a day, or longer than a
  day and no whole number of days, the system shall refuse it at the event
  and offer a cron pattern instead (`schedule("<pattern>")`).
- **FR-AUTO-179** (proposed, DR-0071) When the server was down past due
  times of an automation's schedules, the system shall run it once when it
  is back, with each rule whose schedule it missed.
- **FR-AUTO-180** (DR-0071) When a header's `at` names a date and
  time already past, the system shall warn at the event that it will not
  run.
- **FR-AUTO-181** (proposed, DR-0071) The system shall answer a reader of a
  document with each distinct schedule of its automations: when it runs
  next (none for one with no time left, a past `at` saying so), beside the
  automation's last run and its result.

### Formulas and time (proposed, DR-0071)

- **FR-AUTO-182** (proposed, DR-0071) The system shall hold a formula as
  assignments only, each setting a value to what an expression gives, and
  refuse in a formula a condition, an addition to a list, a For each, or
  an assignment that reads what another of its assignments writes (a value
  overlapping that target, `FR-AUTO-079`), saying how to write it: for the
  last, the other's expression written in its place (`#C = #B * 2 + 1`
  for `#A = #B * 2` beside `#C = #A + 1`).
- **FR-AUTO-183** (proposed, DR-0071) When a member's device changes a
  value of the page that a formula reads and does not write, the system
  shall run it, at the grain of what it reads (`#Tasks.count(|t|
  t.checked)` on a tick or an entry added or removed, not on a label),
  each assignment writing what its expression gives, so a member's edit of
  a target lasts until a run gives another value, and one reading its own
  target reading it as it was before the run (`else { #Priority }` keeps
  it); a value of another page it reads starts nothing.
  *A formula owns its targets; "when X changes, set Y" is a rule
  (DR-0071's question 4). On acceptance of DR-0071's package T3b, the
  server also runs it when it stores a device's update (`FR-AUTO-204`).*
- **FR-AUTO-204** (proposed, DR-0071) When the server stores an update
  from a member's device that changes a value of the page a formula
  watches (`FR-AUTO-183`), and the formula uses the page's values alone
  and no assignment of it reads its own target or the time (`now`,
  `today`, or a function of `time` that reads the clock: `time.now()`,
  `time.since`, `time.till`), the system shall run the formula on the
  stored document as the automation's author, writing only the values
  that differ from those the document holds, as one stored update sent to
  every subscriber.
  *Such a formula's result depends only on the page's watched values, so
  the server's run writes nothing after the device's own. Another formula
  catches up at its next local change; its midnight check and wake-ups
  stay as `FR-AUTO-184` and `FR-AUTO-185` say. An author who can no longer
  write: `FR-AUTO-022`'s note for package T3b. The condition is choice 10
  of DR-0071, the lead's, for the user to confirm.*
- **FR-AUTO-184** (proposed, DR-0071) When a formula reads `today`, the
  system shall also run it on the server at midnight UTC.
- **FR-AUTO-185** (proposed, DR-0071) When a formula compares `now` with a
  value (`now` with X, `X - now` or `time.till(X)` with D, or `now - X` or
  `time.since(X)` with D, by `<`, `<=`, `>`, or `>=`, either way round, X
  and D reading the page's values and not `now`), the system shall run it
  on the server once at the first whole minute at which that comparison is
  true, computed again whenever a value X or D reads changes, never twice
  for one instant, and not at all while X or D gives nothing.
- **FR-AUTO-203** (proposed, DR-0071) When a formula is written with more
  than 8 comparisons of `now` with a value, the system shall refuse it as
  one that cannot run and name the part.
- **FR-AUTO-186** (proposed, DR-0071) When a formula reads `now` other than
  in a comparison `FR-AUTO-185` reads, the system shall warn there that it
  is computed only when a value the formula watches changes.
- **FR-AUTO-200** (DR-0071) When a rule whose header holds no
  schedule compares a time with `now` or `today`, the system shall warn
  there that it is checked only when its header's values change.
- **FR-AUTO-201** (DR-0071) When a rule whose header holds a
  schedule in a time zone other than UTC reads `today`, the system shall
  warn there that `today` is the date in UTC.
- **FR-AUTO-187** (proposed, DR-0071) When a formula's assignment adds to
  the list it writes (`#Log = #Log.append(…)`), the system shall warn there
  that it adds again at every run.
- **FR-AUTO-188** (proposed, DR-0071) When a formula watches no value and
  reads no time, the system shall warn that it never runs.

### Any value as a condition (DR-0071, package L1)

- **FR-AUTO-189** (DR-0071) Where a boolean is needed (a
  condition, the condition of `if` and of `choose(c, a, b)`, an operand of
  `&&`, `||`, or `!`, and the body of the function `filter`, `all`, `any`,
  `count`, or `find` is given), the system shall read any value as true
  unless it is its zero value: false, 0, 0.0, empty text, an empty list, an
  empty dictionary or object, a duration of no time, or nothing.
- **FR-AUTO-190** (DR-0071) The system shall give an expression
  `truthy(x)`, the boolean `x` counts as where a boolean is needed, typed,
  offered, and run as every function of the catalog is.
- **FR-AUTO-191** (DR-0071) When a condition is Rhai the checker
  does not read, the system shall read the value it gives as `FR-AUTO-189`
  says, rather than fail the run when it is no boolean.

### Rules and formulas in the editor (proposed, DR-0071)

- **FR-AUTO-192** (proposed, DR-0071) When a writer creates an automation,
  the system shall let them choose rules or a formula.
- **FR-AUTO-193** (proposed, DR-0071; superseded on acceptance of DR-0076 by
  `FR-AUTO-229`–`FR-AUTO-234`) The system shall show each rule of an
  automation of rules as a group named "On" holding its events, each a
  button showing its value and event that opens the picker's tree on that
  value with the event to pick (changed, added, removed; any field or one
  field), a way to add an event (a value of the page or a schedule), and
  then its conditions and actions.
- **FR-AUTO-194** (proposed, DR-0071; superseded on acceptance of DR-0076 by
  `FR-AUTO-229` and `FR-AUTO-234`, which present Triggers directly on one
  unified Flow canvas without numbered rule lanes) The system shall let a
  writer move a rule up and down by buttons that, at the first and the last
  rule, say why they do nothing, keeping the focus on the button pressed and
  saying the new order once.
- **FR-AUTO-195** (proposed, DR-0071) The system shall show a formula as
  its assignments, each a value picked as its target and an expression,
  with, read-only, when it runs in words: the values it watches, its
  midnight check, and its wake-ups.
- **FR-AUTO-196** (proposed, DR-0071) When a writer turns a formula into
  rules, the system shall put its assignments in one rule with an empty
  header, which is refused on saving until it has an event.

### Expressions as documents (proposed, DR-0074)

These requirements are proposed; each is accepted with the package that
delivers it: DR-0074's E3, or its E4, which first stores shape 2 together
with DR-0070's package 2 and DR-0071's T2, or DR-0070's package 5 (text
values, after E4). An **expression document** is an expression stored in
planrs's expression format (`<expression v="1">`): Rhai text beside
**nodes** (a value of a document by its ids, a row's field by its column's
id, a For each item's field, a user by their id), or one **template** of a
text value typed as text. The Rhai the system checks and runs is
**generated** from it. When a package is accepted, the requirements it
changes change with it, each carrying a note naming that package; until
then they stand as written.

- **FR-AUTO-206** (proposed, DR-0074; amended by DR-0095) The system shall store each
  expression of an automation (a rule's header, each condition, each
  written value, a For each's list, a Call action's value) as an
  expression document of Rhai text and nodes (values by their ids, with
  `old`, `added`, `removed`, or `edited` of one; a row's fields; a For each
  item's fields; users; and plugin installations by their immutable UUID
  `<plugin id="…"/>`), never a value's, a user's, or a plugin installation's
  mutable display name, nor the Rhai generated from it.
- **FR-AUTO-207** (proposed, DR-0074) The system shall check and run an
  expression document as the Rhai it stands for, each node read as the
  value, the field, the user, or the change's value it names, with the
  same problems and the same result on every device and on the server.
- **FR-AUTO-208** (proposed, DR-0074) When an automation holds an
  expression document of another version, or with an element or an
  attribute the format does not list, the system shall keep it as stored,
  not run the automation, and list it as written by a newer version of the
  app.
- **FR-AUTO-209** (proposed, DR-0074) When a writer pastes plain text into
  an expression field, the system shall read it as Rhai once: each value
  named by its ids, each row's field after a `.`, each `user("<id>")`, and
  each `old(…)`, `added(…)`, `removed(…)`, or `edited(…)` of a value alone,
  written in code, becoming its node, and the rest staying text.
- **FR-AUTO-210** (proposed, DR-0074) The system shall mark each problem
  the checker finds in an expression, and say a run's failure, where it
  comes from in the document: on a node whole when it comes from the node,
  and on the characters of the text it comes from otherwise.
- **FR-AUTO-211** (proposed, DR-0074) When an automation is written with
  an expression whose document holds more than 2,048 bytes of text or more
  than 64 nodes, or is given as more than 32 KiB, the system shall refuse
  it as one that cannot run (`FR-AUTO-007`) and name the part, before
  reading anything else of it; a node shall count none of the bytes.
- **FR-AUTO-212** (proposed, DR-0074) When a node of an expression lies
  inside a string, a template's text, or a comment of the Rhai around it,
  or is joined to a name written beside it, the system shall say at the
  node that nothing is read there, and refuse the automation as one that
  cannot run (`FR-AUTO-007`).
- **FR-AUTO-213** (proposed, DR-0074) When an expression's Rhai text, in
  code, spells a node without being one (a value's or a column's name of
  ids, `user("<id>")`, or a call of `old`, `added`, `removed`, `edited`,
  or `user` that is not exactly one node), the system shall say there to
  pick the value or the user instead, and refuse the automation as one
  that cannot run (`FR-AUTO-007`).
- **FR-AUTO-214** (proposed, DR-0074) When a writer completes, in an
  expression field, text that spells a node (the closing bracket of
  `user("<id>")`, or of `old(`, `added(`, `removed(`, or `edited(` around
  a value alone, or the last character of a value's name of ids), the
  system shall replace that text with the node, in the same undo step as
  the character typed.
- **FR-AUTO-215** (proposed, DR-0074) When an automation stored with
  rules holds an expression that is no expression document of this
  version fitting the format (malformed, a plain string, an element where
  the format does not allow it, or an attribute missing or wrong), the
  system shall keep it as stored, not run the automation, and list it as
  damaged.
- **FR-AUTO-216** (proposed, DR-0074) When a writer types a text value as
  text (`FR-AUTO-120`), the system shall store it as an expression
  document holding one template of literal text, values, a For each
  item's fields, and code.
- **FR-AUTO-217** (proposed, DR-0074) The system shall store an action's
  target as its value's ids, or, for a field of a For each's item, as the
  field's name or its column's id.
- **FR-AUTO-218** (DR-0074) The system shall take an
  automation's values from the value nodes of its expression documents
  and from its targets, each once however often it is named.
- **FR-AUTO-222** (DR-0074) When a rule of an automation reads or writes a
  property of another page (`FR-AUTO-218`), the system shall store it on
  its own page without holding that other page, refuse it in a rule with a
  schedule (`FR-AUTO-042`), count it toward the automation's value limit
  (`FR-AUTO-122`), and leave its runs to the device (`FR-AUTO-044`,
  `FR-AUTO-199`), where the device resolves that property from the other
  page's own document when the member may read it, reports it as missing
  once that page has been read and lacks it (`FR-AUTO-123`), and leaves
  the automation alone without a word when the member may not read or
  write what a run uses.
  *Package P2d: properties of another page only (another page's blocks and
  entries are refused as missing, as `FR-AUTO-044` holds, and headers
  watch only the page's own values, `FR-AUTO-155`). Two rules setting the
  same property of another page are still refused (`FR-AUTO-198`). On the
  device, each readable other page is read once while showing or checking
  automations (kept up to 64 pages, dropping the one read longest ago, and
  hidden when read access is revoked) and read again as it is now when a
  run starts, reporting a failed read during a run as a failure of that
  run.*
- **FR-AUTO-219** (proposed, DR-0074) When a writer pastes into an
  expression field what was copied from one, the system shall insert its
  nodes as they were copied, a value of another page still naming that
  page.
- **FR-AUTO-220** (proposed, DR-0074) When a writer pastes text holding a
  character XML 1.0 forbids into an expression field, the system shall
  refuse the paste, say why, and change nothing.

### Tables as page blocks, column triggers, and column projection (DR-0060 stage 3)

- **FR-AUTO-223** (DR-0060 stage 3, DR-0066) When an automation names a table,
  a row, or a cell of its own page, the system shall resolve the table's
  columns and rows directly from the page's own blocks without storing a
  separate table map (ignoring `column` blocks as rows and never resolving
  another page's table blocks), run change-triggered automations that use only
  the page's own properties, checklists, and tables inside the change
  (`FR-AUTO-010`, `FR-AUTO-014`), and accept own-page tables in scheduled
  automations (`FR-AUTO-042`).
  *Previously stored automations carrying a `tables` map remain readable, with
  that map ignored once resolved from the page's blocks.*
- **FR-AUTO-224** (DR-0060 stage 3, DR-0066) When an automation reads or
  writes a cell of a table's `row` block, the system shall read and store the
  cell's typed property value (`FR-AUTO-041`), accept clearing a cell by
  writing nothing (`()`), accept appending items to a list-typed cell, and
  fail the run with nothing written if the target block is not a shown `row`
  inside a shown `table` or the target field does not name a shown `column` of
  that row's table (`FR-AUTO-090`); checklist entry fields shall remain bare
  and non-nullable (`FR-AUTO-084`).
- **FR-AUTO-225** (DR-0060 stage 3, DR-0071) When a change adds, removes, or
  edits rows of an own-page table, the system shall fire `.added` and
  `.removed` events on that table (ignoring column reorders and row reorders),
  provide `added(#Table)`, `removed(#Table)`, `edited(#Table)`, and
  `old(row.<column>)` during the run (`FR-AUTO-160`, `FR-AUTO-164`,
  `FR-AUTO-165`, `FR-AUTO-167`), and identify rows by their 1-based place
  (`Row N`) and columns by their current display name rather than by column id
  (`FR-AUTO-054`).
- **FR-AUTO-226** (DR-0060 stage 3, DR-0071) When a rule header watches a
  table column (`#Table.<Column>.changed`), the system shall fire the rule
  whenever any row's cell in that column changes or a row holding a non-null
  cell in that column is added or removed, ignore changes to other columns and
  column reorders (`FR-AUTO-161`), and offer `.changed` on dot-completion
  immediately after `#Table.<Column>.` in a rule header.
- **FR-AUTO-227** (DR-0060 stage 3, DR-0071) When an expression reads a column
  or field directly on a list of records (such as `#Table.<Column>`,
  `#Table.filter(…).<Column>`, `added(#Table).<Column>`, `old(#Table).<Column>`,
  or `#Tasks.checked`), the system shall type the projection as a list of that
  field's type (`[]<type>`), project each record's value in order (yielding
  nothing for missing cells and counting one engine operation per item,
  `FR-AUTO-074`), support all list and aggregation operations (`sum`, `avg`,
  `median`, `percentile`, `min`, `max`, `count`, `unique`, `join`, and the
  rest of `FR-AUTO-101`–`106`, `FR-AUTO-139`–`141`, skipping missing cells and
  returning the type's zero for `sum` on an empty list per `FR-AUTO-102`), and
  map any checker or runtime error back to the exact written expression span
  (`FR-AUTO-210`).
- **FR-AUTO-228** (DR-0060 stage 3, DR-0071) When a formula reads a projected
  column or field on a list of records (including through `filter` or chained
  aggregations such as `#Table.<Column>.sum()`), the system shall watch that
  list's entries and that field automatically (`FR-AUTO-183`), and
  dot-completion in expressions shall offer a table's columns after `#Table.`
  and type-matched list and aggregation operations after `#Table.<Column>.`.

### Visual automation flow canvas (DR-0076)

- **FR-AUTO-229** (DR-0076) When a member opens a shape-2 automation (or
  creates one in the visual Flow or Formula editor), the system shall present
  it on a unified left-to-right pan-and-zoom flow canvas (without numbered
  rule-lane chrome) of typed blocks with explicit named left input ports and
  right output ports — Trigger or Formula Source, Value Source blocks (page
  values, constants, structured objects / checklist entries with wireable
  `field:<key>` ports, templates, Clear `()`, and expressions), 2-output
  atomic Condition blocks (`Match` and `Not match`, supporting list/checklist
  `contains`, `any`, and `all` predicates), explicit Logic Gate blocks
  (`Match All / AND`, `Match Any / OR`, `NOT`), Data Transform / Column
  Operation blocks (Filter Rows, Column Aggregate, Get List Item, Object
  Transform, Math including `clamp`, Date, and Text operations), For-Each
  Loop containers, strictly left-wired `Set Value` (`When`, `Target`, `Value`)
  and `Add to List` (`When`, `List`, `Item`) action blocks, and Plugin Call —
  connected by unified `When` (`bool`) flow-control wires and typed data-flow
  wires (with no separate `Run`/`exec` arrow type; any legacy persisted `exec`
  edges are migrated seamlessly to `bool` on load), replacing the card-list
  rules editor.
- **FR-AUTO-230** (DR-0076) While authoring blocks on the flow canvas, the
  system shall prevent syntactically invalid automations by construction:
  filtering trigger events by the watched value's kind (including table
  columns and structured schedules), filtering condition operators and
  column/math/date/text transforms strictly by operand type (never offering
  `is_empty` or `is_set` on non-emptyable types such as integers, floats,
  booleans, times, users, or references), offering trigger-specific outputs
  (`old`, `added`, `removed`, `edited`, `old(item.*)`) only on an exclusive
  single-trigger branch watching that value, locking `removed` loop item
  targets read-only, preventing nested For-Each loops, cycles, and
  incompatible trigger/plugin combinations, keeping each action block singular
  (offering a visual template builder on text values while omitting inline
  If/Else branching controls inside `Set Value` and `Add to List` so branching
  is authored via `Condition` and `Logic Gate` blocks, while preserving any
  pre-existing loaded conditional value losslessly with a one-click simplify
  action), and providing a per-field Expression escape hatch alongside a
  collapsible read-only Rhai listing and diagnostics drawer.
- **FR-AUTO-231** (DR-0076, DR-0077) When a member drags blocks on the flow
  canvas, the system shall magnetically snap dragged blocks to the 20px
  canvas dot grid matching `CanvasBlock` (with `Alt` bypassing snap for
  freeform placement), persist optional bounded node coordinates beside the
  stored shape-2 rules (finite coordinates within `[-100000, 100000]`,
  non-empty keys up to 128 UTF-8 bytes, at most 256 nodes), ignore those
  coordinates during checking, analysis, listing, and execution
  (`FR-AUTO-043`), preserve them when duplicating the page (`FR-AUTO-129`),
  refuse out-of-bounds layout metadata as damaged and unknown layout fields
  as written by a newer app, fall back to deterministic topological
  left-to-right layered DAG auto-layout (aligning far-left Value Source
  blocks, atomic Conditions, Logic Gates, Transforms, and Actions with exact
  port coordinates) for unpositioned nodes, preserve every existing block's
  canvas coordinates when adding blocks or connecting, disconnecting, or
  splicing wires (placing newly added blocks cleanly without overlapping
  existing cards), route steep and shallow wires with a horizontal lead-in
  stub so arrowheads always seat cleanly on target port dots without lines
  bleeding through port rings, and provide a Tidy action that re-applies
  deterministic 20px-grid auto-layout placing each trigger and input in the
  column immediately before its first use on the exact row of its first use
  (or the next unoccupied row when taken).
- **FR-AUTO-232** (DR-0076, DR-0077) When saving or opening a shape-2
  automation on the flow canvas, the system shall compile the explicit visual
  flow graph one-way into canonical `<expression v="1">` shape-2 rules
  (covering exclusive and converging multi-trigger headers, fan-out branches,
  converging fork-join branches from the same trigger through distinct
  conditions to the same action merged into one rule with ORed branch guards,
  complementary `Match`/`Not match` branches writing the same target merged
  into one rule with conditional value selection, spliced actions, Value
  Source blocks including constants and structured objects, 2-output atomic
  Conditions including list/checklist `contains`/`any`/`all`, nested
  `AND`/`OR`/`NOT` Logic Gate trees, Filter Rows, Column Aggregates, Get List
  Item, Object Transform, math/clamp, date and text transforms, Plugin Query
  data blocks with typed argument ports and record field extraction per
  `FR-AUTO-130`–`138`, For-Each loops, Set/Template/If-Else/Clear/Append
  writes including own-page checklists, Plugin Call commands, and Formulas)
  and perform a one-time import into explicit nodes and edges when opening a
  legacy shape-2 automation that has no persisted `flow` graph (materializing
  wired `Target`/`List` and `Value`/`Item` `Value` blocks for `Set Value` and
  `Add to List`), preserving any unrecognized hand-written Rhai losslessly in
  Expression mode.
- **FR-AUTO-233** (DR-0076, DR-0077) When a member selects a node on the flow
  canvas, the system shall open a slide-over inspector showing that node's
  structured configuration without an `Available Data` pill wall; every data
  input port on the canvas (whether unwired or already wired) shall open a
  searchable, type-filtered `Connect a value` popover on click or pull-to-empty-space
  (also reachable via each data slot's `Connect` button in the inspector) that
  lists page values before clock values, omits `today`/`now` on writable
  target/list ports and on non-date `Set Value`/`Add to List` value ports,
  offers only type-compatible existing values and type-compatible inline block
  creation options (`FR-AUTO-251`), and spawns and wires the chosen block on
  selection; `Set Value` and `Add to List`
  receive both their target/list and value/item strictly via left input ports
  (with writable target wires disallowing transform splicing); pulling a wire
  from any other output or input port and releasing it in empty canvas space
  opens a contextual type-filtered block creation menu that spawns and wires
  the chosen block at the drop point; `Value` blocks shall support switching
  between Page value, Constant, Object/Checklist entry (with wireable field
  ports), Template, Clear `()`, and Expression modes; `Filter Rows` shall pick
  row fields directly from a compact selector, and `Template` fields shall
  offer an inline value-insert selector.
- **FR-AUTO-234** (DR-0076, DR-0077) The flow canvas shall remain fully
  operable by keyboard and assistive technology with no drag-only controls
  (roving focus in topological order, Canvas-aligned single-key keyboard
  shortcuts with corner keycap badges mirroring `FR-CANVAS-169` for adding
  blocks `1`–`8`, Fit `F`, Tidy `T`, Zoom `+`/`-`/`0`, `Space`-pan, and
  `Delete`/`Backspace` removal when focus is outside text inputs, keyboard
  action reordering, keyboard-accessible port wiring, input-port Value block
  spawning, and wire splicing, per-wire `+` insert, `×` disconnect controls,
  and elevated data-shape tooltips (`z-index` above cards) hidden at rest and
  while dragging a wire and revealed only when hovering that wire, touching
  it—dismissed on outside tap or `Escape`—or focusing it by keyboard, calm
  new-flow onboarding opening the Trigger inspector with the Name input
  focused only on creation (opening an existing automation focuses the view
  heading rather than the Name input so canvas shortcuts work immediately),
  incomplete notices deferred until Save is attempted (pressing `Enter` in the
  automation Name input or other editor text inputs renames/commits the draft
  calmly without submitting or surfacing premature errors), keeping the flow
  editor open after a successful Save (transitioning a newly created
  automation into edit mode) while showing clear non-color-only Save button
  confirmation feedback (`Saved` with check icon, resetting immediately on
  edit, or `Fix N issues` with alert icon on validation failure while
  preserving its stable accessible name), omitting floating trailing `+ Add
  step` canvas buttons since wire-pull block creation and the bottom Block Add
  Bar replace them (while `For-Each` containers retain their inner `Add step`
  header control), live semantic errors surfacing immediately with per-node
  validation badges, reserving red color strictly for errors (using non-red
  accents for `time` values and `Logic Gate` blocks), turning the blocks and
  arrows related to each active error red (and highlighting a specific error's
  exact blocks and arrows when hovered, focused, or selected in the validation
  banner, diagnostics drawer, or inspector), distinct WCAG-verified
  color-coding per wire and data type paired with explicit type labels across
  Value cards, ports, wires, and arrowheads with flow-control arrows (`When`,
  `Match`, `Not match`, `Then`) rendered at higher visual contrast and solid
  weight than secondary dashed data input/output arrows, uniform vertical
  alignment across topbar and toolbar icons/labels, read-only inspection per
  `FR-AUTO-033`, unsaved draft retention per `FR-AUTO-035`, and light, dark,
  forced-colors, and reduced-motion styling).
- **FR-AUTO-235** (DR-0076) While a member views or edits an automation on
  the flow canvas, the system shall publish their flow pointer in flow
  coordinates (cleared on leave), selected node ids, and viewport centre
  and zoom keyed by automation id over the page's ephemeral awareness
  channel (`FR-PRESENCE-001`, mirroring `FR-CANVAS-060`–`FR-CANVAS-066`),
  validate and deduplicate remote payloads per collaborator while ignoring
  malformed, non-finite, out-of-range, or control-character payloads, draw
  remote collaborator pointers and multi-collaborator node selection rings
  with member name chips alongside any validation badges, show teammates
  viewing the automation with follow/jump-to-view controls that stop
  following on manual pan, zoom, Fit, Tidy, or teammate departure, and
  clear local flow awareness when leaving, closing, or switching
  automations (including for read-only viewers per `FR-AUTO-033` without
  mutating the automation).
- **FR-AUTO-236** (DR-0076, DR-0077) When a member inserts a function,
  operator, transform, action, or logic gate on a wire between two connected
  blocks on the flow canvas, the system shall offer only steps whose input
  accepts the upstream block's output type and whose resulting output type is
  compatible with the downstream port (splicing the chosen step strictly on
  that one wire `A -> New -> B` without moving existing cards or altering any
  other card's edges); each Trigger block shall hold at most one structured
  trigger event (watching a single value or running on a schedule, with no raw
  Expression trigger option in the Trigger inspector while preserving any
  pre-existing unrecognized hand-written header expression losslessly per
  `FR-AUTO-232`, and composing multi-trigger headers by connecting multiple
  Trigger blocks to downstream actions), and when two or more Trigger blocks with differing
  watched values, schedules, or unconfigured events reach a block via explicit
  `When` (`bool`) flow edges, the system shall withhold and refuse trigger-specific
  outputs (`old`, `added`, `removed`, `edited`, `old(item.*)`) across
  `Connect a value`, port connections, and live node diagnostics while blocks whose
  reaching Trigger block(s) watch a single shared value retain full access to
  that trigger's outputs.
- **FR-AUTO-237** (DR-0077) When a member authors an automation on the visual
  flow canvas, the system shall maintain an explicit graph of immutable
  stable node IDs (each carrying its own canvas coordinates and node
  configuration) and explicit port-to-port edges (`bool`, `data`; migrating any
  legacy stored `exec` edges seamlessly to `bool` on load while keeping wire
  compatibility for `exec`, `bool`, and `data` in `StoredRules.flow`) as
  the authoring source of truth, persist that bounded graph in
  `StoredRules.flow` (schema `v: 1`, at most 256 nodes, 512 edges, 256 KiB
  serialized JSON, finite coordinates in `[-100000, 100000]`, non-empty keys
  up to 128 UTF-8 bytes without NUL, refusing unknown fields or unknown
  versions as `Newer` and out-of-bounds payloads as `Damaged`), compile
  executable shape-2 `rules` one-way from the graph relations, ignore `flow`
  during checking, analysis, listing, and execution (`FR-AUTO-043`), rewrite
  page and row UUIDs inside `flow` when duplicating a page (`FR-AUTO-129`),
  and preserve unconnected draft blocks and custom graph topologies
  losslessly across save and reload without mutating unrelated cards or
  edges during editing.
- **FR-AUTO-238** When an `append` (`Add to List`) action targets an own-page
  checklist block, the system shall require the appended item expression to
  have the exact checklist entry record shape `{ checked: boolean, label:
  string }` (refusing plain text, missing fields, extra fields, wrong field
  types, views of another page's checklist, and self-watching checklist write
  cycles during checking and analysis), create a new `checklist_entry` block
  inside that checklist with the evaluated `checked` and `label` values in
  both local CRDT execution and server scheduled execution, and record the
  append in the automation's write summary.
- **FR-AUTO-239** The expression language and flow canvas shall provide
  zero-based `nth(list, index)` alongside `first(list)` and `last(list)` via a
  `Get List Item` transform block, and an `Object Transform` block supporting
  building a new object, updating/merging fields onto an object, and picking a
  field from an object (automatically mapping over every element with
  `list.map(|entry| …)` when wired from a list).
- **FR-AUTO-240** (DR-0078) Shape-2 automation rules shall support structured
  conditional control-flow actions (`if <condition> { <then> } else { <else> }`,
  bounded to nesting depth 16) inside triggered rules, helper functions, and
  `For-Each` loops (disallowed in formulas), so every path following yellow
  flow-control wires from the same trigger compiles under one `on … { … }`
  block with mutually exclusive `then` and `else` branches permitted to write
  the same target.
- **FR-AUTO-241** (DR-0078) Shape-2 automations shall support optional bounded
  top-level helper functions (`functions[]`, at most 16 functions per
  automation, unique valid identifier names) invoked via structured `invoke`
  actions from triggered rules or other helper functions, statically refusing
  direct self-recursion, indirect/mutual call cycles, unknown function names,
  invocations inside `For-Each` loops or formulas, and call graphs whose total
  expanded action count exceeds 256 (`NFR-AUTO-002`).
- **FR-AUTO-242** (DR-0078) The checker, analyzer, and executor shall derive
  each helper function's effective trigger scope from all rules that
  transitively invoke it (enforcing `FR-AUTO-042` own-page limits when any
  caller is scheduled, `FR-AUTO-133` schedule-only plugin limits when any
  caller is a change trigger, `FR-AUTO-175` cycle checks, and `FR-AUTO-236`
  shared-trigger gating on `old`/`added`/`removed`/`edited`), execute each
  invoked helper function at most once per snapshot during a run so converged
  diamonds and multi-trigger shared branches neither duplicate writes nor
  falsely collide under `FR-AUTO-198`, and rewrite all page/block/row/column
  UUIDs inside helper functions and `if` actions during page duplication
  (`FR-AUTO-129`).
- **FR-AUTO-243** (DR-0078) When compiling a visual flow graph into shape-2
  rules and rendering its Rhai listing, the system shall walk yellow
  flow-control wires directly from each Trigger entry point into one `on … { … }`
  block, compile `Condition` `Match`/`Not match` branches into structured
  `if`/`else` actions, extract any downstream branch reached by differing
  trigger sets or converged multi-step paths into a non-recursive `fn <name>() { … }`
  helper reused via `<name>();` calls, and preserve lossless import of `if`
  actions and helper functions when opening a legacy shape-2 automation without
  persisted `flow`.
- **FR-AUTO-244** *(amended by `FR-AUTO-309`)* When rendering the visual flow editor header and cards, the
  system shall omit the `Flow` mode chip next to the `Enabled` toggle in rules
  mode (keeping the `Formula` chip only in formula mode), omit permanent delete
  buttons from card headers (consolidating deletion into the inspector header
  action and `Delete`/`Backspace` shortcut per `FR-AUTO-309`), and display
  explicit comparison operator wording (`equals`, `does not equal`, `contains`,
  `greater than`, `greater or equal`, `less than`, `less or equal`, `after`,
  `on or after`, `before`, `on or before`, `is empty`, `is not empty`,
  `equals true`, `equals false`) on condition cards and pickers.
- **FR-AUTO-245** When rendering ports and wires on the visual flow canvas, the
  system shall render every flow-control port circle filled, every data input
  port circle unfilled (hollow with an opaque interior rendered above incoming
  wires across all cards and loop containers via a single shared port component
  so wire strokes never leak inside hollow rings), every data output port circle
  filled in its data-type accent, and every connecting wire with a subtle
  progress-bar-style
  luminosity gradient moving continuously along the wire from source toward its
  arrowhead to indicate flow direction, with a keyboard-accessible canvas
  control to pause or resume wire motion and falling back to a static
  source-to-target luminosity gradient when `prefers-reduced-motion: reduce` is
  active.
- **FR-AUTO-246** When shaping structured data on the visual flow canvas,
  transform blocks producing a record or list of records shall expose individual
  right-hand output ports for each field or column alongside their whole output
  (compiling field wires directly to record field access or list map/column
  projection), and the compose transform block (supporting object, list, and
  object-update outputs) shall maintain a persistent topmost drop-in input port
  that creates a newly linked, inline-nameable input port below it whenever any
  data output is connected while leaving the topmost input port unchanged, and
  removes any such input port whose field/item has no inline value or source
  fallback when its wire is unplugged or its upstream block is deleted.
- **FR-AUTO-247** When tidying a visual flow graph into columns and rows, the
  system shall keep every trigger in the leftmost column on its own row
  shared only with its connected control-flow counterpart(s) (conditions,
  logic gates, actions, or loop actions along its branch), reserving that row
  exclusively so no other trigger, unrelated branch, or pure
  data/value/transform node occupies any column on a trigger's row (even in an
  empty intermediate column between a trigger and its downstream action,
  placing data pipelines on rows below while pulling pure data inputs to the
  column immediately before their first use), and group rows per logical branch
  so inputs exclusive to a branch appear before inputs shared with later
  branches, followed by the next logical branch.
- **FR-AUTO-248** (DR-0079) When no cross-rule watch/write overlap,
  cross-automation conflict (`FR-AUTO-064`), helper-function recursion
  (`FR-AUTO-241`), or flow-graph cycle is created, the system shall allow a
  triggered rule to modify an input and save back to that same input
  (including a value watched by the rule's own header, executing once per user
  change with no re-triggering under `FR-AUTO-013`), and when a `set` (`Set
  Value`) action targets an own-page checklist block, the system shall accept
  a list of checklist entry records (`[]{ checked: boolean, label: string }`,
  or `()` to clear, capped at `MAX_MEMBERS` = 1,000, refusing wrong shapes and
  views of another page's checklist) and apply the replacement atomically in
  both local CRDT execution and server scheduled execution by updating existing
  entries in place (preserving block IDs and indent), appending additional
  entries, and removing surplus entries.
- **FR-AUTO-249** When a member creates a new automation in any build
  (development or production), the system shall open the visual flow editor
  by default with no preview opt-in toggle, always offer Edit/View for every
  readable shape-2/flow automation in the automations list, and continue
  opening existing legacy shape-1 (WHEN-IF-THEN) automations cleanly in the
  legacy editor.
- **FR-AUTO-250** When rendering visual flow cards, inspector panels, and the
  Save control, the system shall display `#` value references as inline
  reference chips (using checklist/table icons instead of verbose kind prefixes)
  with compact type labels (`checklist`, `object`, `[]object`) so card headers
  and port rows avoid clipping while preserving full type schemas and text in
  accessible names and tooltips; keep inspector panels concise by using the
  shared select control with its chevron indicator (including single pickers
  for 6+ mode choices) and omitting redundant canvas-wiring lists and filler
  prose; label the primary save button concisely as `Save`; and upon Save,
  smoothly transition the Save button's background, border, text color, and
  width over `1s` (respecting `prefers-reduced-motion`) to a green `Saved`
  state on success (holding long enough to remain visible and surviving
  post-save CRDT snapshot refreshes without resetting prematurely) or a red
  `Fix N issues` state when validation blocks Save, before smoothly
  transitioning back to idle.
- **FR-AUTO-251** When a member opens `Connect a value` for a data input port
  on the flow canvas (by dragging a wire into empty canvas space, clicking the
  port, or clicking `Connect` in the inspector), the system shall filter
  existing value recommendations strictly to values whose type fits that port
  (structurally matching any typed record shape, including built-in `place`
  (`coordinates`) shapes `{ lat, lng }` and dictionaries, and objects or lists
  of objects for `Update Object` and `Unpack Fields` source ports) and offer
  only inline block creation options whose output fits that port — dynamically
  seeding a structured object block from the port's expected record shape
  (including `{ lat, lng }` for `place`, checklist entries, or any plugin or
  nested record schema, with matching typed inline inputs, wireable
  `field:<key>` ports, and an unlockable `Customize fields` option), an
  unlocked custom object block for open/dictionary/object-source ports (and
  when switching a `Value` block to `Object` mode) modeled like the property
  dictionary editor with add/rename/remove identifier-validated fields,
  per-field type selection (`string`, `int`, `float`, `bool`, `date`, `user`,
  and nested `object`), matching typed inputs, and wireable `field:<key>`
  ports, a `Compose List` block for eligible list ports, and the matching typed
  constant or template block for primitive ports (`string`, `int`, `float`,
  `bool`, `date`, `user`), never falling back to a `string` constant for
  non-string types; and when recommending wire-splice or wire-drop transforms
  from a list output, the system shall offer `Object Transform` / `Unpack
  Fields` / `Update Object` only when the source or downstream list type accepts
  object/record items (never recommending an object transform for a primitive
  list like `[]string`, and never seeding phantom hardcoded fields such as
  `label`), while immediately surfacing wired data-edge type mismatches as live
  diagnostics even when an upstream block is partially unfilled and listing
  remaining draft items inside the open `Rhai & Diagnostics` drawer.
- **FR-AUTO-252** When rendering visual flow cards, edge tooltips, wire-splice
  palettes, `Connect a value` popovers, and inspector controls, the system
  shall use concise technical type nomenclature (`string`, `int`, `float`,
  `bool`, `date`, `duration`, `user`, `url`, `page`, `place`, `color`, `dict`,
  `object`, `entry`, `checklist`, `[]<item>`, `any`, `null`) rather than
  verbose English prose (`whole number`, `Decimal number`, `Yes / No`, `text`,
  `anything`, `dictionary`, `colour`), omit redundant output-type chips from
  multi-port card headers whose right-hand output ports already show their
  types (retaining compact type badges only on compact single-row `Value` cards
  and schedule triggers), display only the target name (never redundant/clipped
  upstream transform summaries like `= Map → { … }`) on wired `Set Value` and
  `Add to List` cards, maintain clear spacing between header type chips and `#`
  reference chips, display compact type labels (`place`, `entry`, `checklist`,
  `object`, `[]object`) in every remaining type chip and port label while
  preserving full type schemas (using the same concise type names) in tooltips
  and accessible names, and avoid mid-character clipping or script-side string
  slicing so overflowing single-line labels truncate cleanly with an ellipsis.
- **FR-AUTO-253** (superseded on the visual flow canvas by `FR-AUTO-265`,
  DR-0087) Previously governed inline `For Each` loop containers on the visual
  flow canvas; visual list iteration now uses pure `Map List` (`FR-AUTO-261`,
  `FR-AUTO-262`) paired with `Set Value` (`FR-AUTO-248`, `FR-AUTO-264`).
- **FR-AUTO-254** (amended by `FR-AUTO-261`, `FR-AUTO-262`, DR-0087) When
  authoring list transformations on the visual flow canvas, the system shall
  provide a first-class `Map List` transform block (`map_list`) with an outer
  `List` (`[]any`) input and a dynamically typed outer `Result` (`[]T`) output
  containing anchored, non-deletable `Each item` (`loop_start`, providing the
  current item and dynamically typed per-field or per-column outputs derived
  from the wired list's item schema) and `Mapped item` (`loop_end`, providing
  an `Output` data input) nodes, supporting pure values, transforms, and nested
  `Map List` blocks wired between `Each item` and `Mapped item` (including an
  initial direct `Each item` → `Mapped item` identity wire and `+` wire
  splicing), compiling to canonical `<list>.map(|<item>| <body>)`
  (`FR-AUTO-072`), and persisting in `StoredFlowGraph`.
- **FR-AUTO-255** When validation problems exist on the visual flow canvas,
  the system shall show each problem in context on the offending node or port
  and inside that node's inspector, keep a single deduplicated list inside
  the `Rhai & Diagnostics` drawer, and render no separate save-blocking
  banner repeating the issues; when a member activates `Fix N issues` on the
  Save control, the system shall focus and select the first affected node
  (or open `Rhai & Diagnostics` when no node owns the issue).
- **FR-AUTO-256** When navigating or editing the visual flow canvas, the
  system shall align viewport navigation and controls with the workspace
  `Canvas` block (pan and zoom gestures, floating zoom and fit controls, and
  consistent interaction polish) and provide Undo and Redo history for flow
  graph edits via toolbar controls and keyboard shortcuts (`Ctrl/Cmd+Z`,
  `Ctrl/Cmd+Shift+Z`, `Ctrl+Y`) without intercepting Undo or Redo while
  focus is inside text inputs or editable fields.
- **FR-AUTO-257** (amended by `FR-AUTO-267`, DR-0089) When a top-level
  `Plugin Query` block is placed on a rules-mode visual flow canvas, the system
  shall expose a `When` (`gate`) boolean control-flow input port above its
  argument ports and a `Then` (`then`) boolean control-flow output port above
  its data outputs (omitting `When`/`Then` inside `Map List` to keep mapping
  pure under `FR-AUTO-254`), accept `When` wires from triggers, conditions,
  logic gates, upstream transforms, `Map List`, and actions while enforcing
  schedule-only triggers (`FR-AUTO-133`), offer `Plugin Query` wired to `When`
  on canvas wire-drops from boolean outputs when query plugins exist, honor
  triggers and boolean guards wired into `Plugin Query.When` during compilation
  and reachability so a guarded plugin query does not run when its `When` guard
  is false, forward causality strictly through its `Then` output port (with no
  implicit data-wire execution propagation), keep auto-layout tidy along its
  `When` → `Then` spine, and round-trip `When`/`Then` wires losslessly through
  persisted flow graphs.
- **FR-AUTO-258** When authoring a `Text template` value block on the visual
  flow canvas, the system shall render it as a multi-port card with a persistent
  topmost `+ Drop input` drop-in port that creates a newly linked,
  inline-nameable input port below it whenever any data output is connected
  while leaving the topmost port unchanged, allow referencing attached inputs
  by stable ID so renaming an attached input updates all `#name` references
  live without breaking bindings, auto-prune unwired unreferenced inputs when
  disconnected or when their upstream block is deleted while flagging unwired
  inputs that remain referenced in the template, compile plugged-input
  references directly into canonical `<template>` XML and Rhai backtick
  templates, and persist and round-trip attached inputs and segments losslessly
  in `StoredFlowGraph`.
- **FR-AUTO-259** When editing a string template in the flow inspector (both on
  a `Text template` value block and inline inside a slot field), the system
  shall provide a single continuous rich-text editor with atomic inline
  `#Reference` chips rather than split text inputs and a separate dropdown;
  typing `#` shall open a keyboard-accessible, IME-safe autocomplete popover
  filtered as the author types over the block's plugged inputs (or available
  value pills when edited inline), live-updating chip labels on input rename,
  supporting Backspace/Delete and chip removal buttons, preserving legacy
  `ref` and `expr` segments, and operating cleanly in read-only mode.
- **FR-AUTO-260** (amended by `FR-AUTO-262`, DR-0087) When connecting ports on
  the visual flow canvas, if an output `(fromNodeId, fromPortId)` is already
  wired to any dynamic input port on a `Compose` block (`field:*`), a
  `Text template` block (`input:*`), a `Map List` block (`pass:*`), a
  `Logic Gate` (`in:*`), or a multi-arity `When` (`gate`) port, dropping or
  connecting that same output onto the dynamic add port (`field:__add__`,
  `input:__add__`, `pass:__add__`, `in:add`), onto `gate`, or onto the exact
  same `(toNodeId, toPortId)` shall perform a silent no-op without creating a
  duplicate port or edge, displaying an error notice, or pushing an undo
  history entry, while preserving explicit connections of the same output to
  distinct already-existing named ports.
- **FR-AUTO-261** (DR-0087) When rendering and navigating a `Map List` block on
  the visual flow canvas, the system shall display it on its parent canvas as a
  compact single-width card (with no inline expanded container box and no
  picture-in-picture window) showing its input `List`, optional pass-through
  inputs, inferred `Result` type, a concise summary of its inner steps,
  aggregated validation badges, and remote teammate avatars when editing
  inside; expansion shall remain user-initiated and disabled
  (`aria-disabled="true"` with a tooltip on the disabled top-right expand button
  and no top error banner) while an empty map's `List` item shape is unknown,
  and once the item shape is known (or when steps already exist), activating the
  top-right expand button, double-clicking the card, or pressing `Enter`
  shall run a shared-element Hero view transition (respecting
  `prefers-reduced-motion: reduce` with immediate fallback and explicit focus
  routing) expanding the map into the full canvas stage beside `FlowInspector`;
  pressing `Escape` (dismissing an open inspector panel first before closing the
  map scope on the next press), activating `Back` or `Close`, or activating an
  ancestor item in an accessible breadcrumb trail (`<nav aria-label="Map scope">`
  or the synchronized application topbar breadcrumb per `FR-NAV-011`)
  shall step back to the target parent canvas while restoring its saved pan and
  zoom and keeping the deep hash path (`FR-NAV-010`) synchronized;
  `Map List` blocks may nest recursively inside `Map List` up to depth 6 with
  cycle rejection in `StoredFlowGraph` and automatic non-colliding item aliases
  during compilation.
- **FR-AUTO-262** (DR-0087) Inside an expanded `Map List` canvas, the system
  shall render `Each item` (`loop_start`, acting as a non-deletable Trigger-like
  entry card exposing `item` and its dynamically typed fields or columns) and
  `Mapped item` (`loop_end`, non-deletable terminal sink card) on an
  independent local-coordinate canvas decoupled from the parent card's
  position, starting compactly side-by-side with `Each item` wired directly to
  `Mapped item` and automatically expanding left and right neighboring nodes
  outward to make non-overlapping space whenever an author splices a step via
  the `+` control on an inner wire; the parent `Map List` card shall provide a
  persistent
  `+ Drop input` (`pass:__add__`) port that attaches inline-nameable
  `pass:<id>` pass-through input ports (deduplicated per `FR-AUTO-260`,
  auto-pruned when unwired and unreferenced inside, and flagged when unwired
  while still wired inside), spawning a separate, compact, non-deletable
  `Input` block (`map_input`) inside the map canvas for each attached input
  that authors may freely position and wire into inner transforms (compiling in
  the parent map's enclosing expression scope, including outer nested map
  items).
- **FR-AUTO-263** (DR-0087; amended by `FR-AUTO-267`, DR-0089) The visual flow
  canvas shall provide a first-class `If / Else` (`conditional`) transform card
  with a boolean test input (`when`, labeled `Condition` on the root canvas so
  it stays distinct from the causality `When` (`gate`) port, and `When` inside
  `Map List`), `Then` (`T`), and `Else` (`T`) data input ports, and a
  dynamically typed `Result` (`T`) output port (plus topmost `When` → `Then`
  causality ports on the root canvas per `FR-AUTO-267`), usable both on the root
  canvas and inside `Map List`, compiling to canonical
  `if <cond> { <then> } else { <else> }` Rhai so authors can conditionally
  update matching items in place without filtering away unmatched items.
- **FR-AUTO-264** (DR-0087) When a `Set` (`Set Value`) action targets an
  own-page table block (`Handle::is_table_in_page()`), the system shall
  typecheck the value expression against that table's row record list type
  (also accepting `[]` and `()` to clear all rows, while refusing views of
  another page's table or incompatible columns/types), record writes on all
  column field locations and table membership for conflict analysis, validate
  each row object up to `MAX_MEMBERS` (1,000), emit `Write::replace_table`, and
  apply the replacement atomically in `CrdtDocument::write_automation_properties`
  by updating existing rows `0..min(existing, new)` in place (preserving row
  IDs and display order), appending new `row` blocks for `existing..new`, and
  removing surplus rows `new..existing`; `Set Value` on the visual flow canvas
  shall accept own-page table blocks as targets.
- **FR-AUTO-265** (DR-0087) The visual flow editor shall omit `For Each` from
  its node palette, toolbar, wire-drop menus, and canvas rendering (retiring
  inline loop containers in favor of pure `Map List` → `Set Value` replacement),
  hydrate legacy rule-only `ForEach` automations into `Map List` → `Set Value`
  flows when opened, preserve scope-aware `Undo`/`Redo` (`FR-AUTO-256`,
  navigating to the mutated scope on undo/redo), scope-aware `Fix N issues`
  navigation (`FR-AUTO-255`), and scope-aware multiplayer presence
  (`FR-AUTO-235`, filtering pointers by active map scope and marking collapsed
  `Map List` cards when teammates edit inside).
- **FR-AUTO-266** On the visual flow canvas, every field or item input port of
  an `Update Object`, `Compose Object`, or `Compose List` (`object_transform`)
  block that does not project a field directly from a wired `Base` source shall
  be visibly wired from a canvas block (such as a typed constant, template,
  record, or upstream value block) rather than holding a hidden inline value
  behind an unwired input port; the inspector shall connect or create canvas
  value blocks for unwired fields, live validation shall flag unwired
  non-source fields as incomplete, and deserializing or hydrating any flow with
  legacy inline field values (including seeded demo flows) shall materialize
  those values into visible wired `ValueSourceNode` blocks plugged into their
  field ports.
- **FR-AUTO-267** (DR-0089; amended by `FR-AUTO-268` and `FR-AUTO-269`,
  DR-0090) On the root visual flow canvas (both rules and
  formula modes), every non-value operation block — `Plugin Query`, every
  `Transform` block (`Math`, `Date / Time`, `Text Transform`, `Filter Rows`,
  `Column Aggregate`, `Get List Item`, `Unpack Fields`, `Compose Object`,
  `Update Object`, `Compose List`, `If / Else`, and `Expression`), and
  `Map List` — shall expose topmost `When` (`gate`, `bool` input) and `Then`
  (`then`, `bool` output) causality ports matching `Plugin Call` and active
  reference write gates (`FR-AUTO-268`), while exempting unwired `Value` blocks
  (`value_source`: pure reads, clock values, constants, Clear `()`, inline
  records, and `Text Template`) and keeping `Map List` interiors pure data-flow
  (no `When`/`Then` inside `Map List`); on a root-canvas `If / Else` card, its
  boolean test port (`when`) shall be labeled `Condition` and excluded from
  control-flow causality traversal; the compiler shall follow explicit `bool`
  causality wires exclusively (removing implicit data-wire execution from
  `Plugin Query`, compiling common-anchor `Condition` → `Logic Gate` trees as
  single compound guards, and threading causality through root-canvas transforms
  and `Map List` in both rules and formula modes); live diagnostics shall
  enforce strict root-canvas causality by flagging any active root-canvas
  causal block lacking an upstream `Trigger` / `Formula Inputs` along
  causality wires and any active root-canvas block consuming data from an
  upstream root-canvas causal producer (`Transform`, `Map List`, `Plugin Query`,
  `Plugin Call`, or active reference write gate) that does not causally precede
  it via `Then` →* `When`; wire drops, `+` wire splicing, and Tidy auto-layout
  shall support and preserve `When` → `Then` causality across all root-canvas
  operations; and `hydrateFlowGraph`, `deserializeFlowGraph`, and seeded gallery
  flows (`FR-SEED-025`) shall migrate legacy non-causal flows into explicit
  `When` → `Then` chains without altering already-causal graphs or unconnected
  draft blocks.
- **FR-AUTO-268** (DR-0090) On the root visual flow canvas, every writable page
  reference block (an own-page property, own-page checklist, own-page table,
  table cell, or checklist entry field, excluding read-only cross-page values,
  trigger-specific `old`/`added`/`removed`/`edited` outputs, clock values,
  constants, records, templates, Clear `()`, and blocks inside `Map List`) shall
  always expose `When` (boolean input), `Then` (boolean output), and `Set`
  (typed data input, plus `Add item` on appendable lists and checklists in rules
  mode) alongside its `Value` output port; while its write and causality ports
  remain unwired, the reference block shall behave as a pure data source with no
  `When` requirement, and once `Set`, `Add item`, `When`, or `Then` is wired, it
  shall act as an atomic causal write or append gate (`Set` and `Add item`
  mutually exclusive per card) compiling to a canonical `Set` or `Append` action
  at its causal position; standalone `Set Value` and `Add to List` blocks shall
  be omitted from block-creation menus, and opening or hydrating legacy flows
  containing `Set Value` or `Add to List` cards shall migrate them cleanly onto
  writable reference blocks without changing runtime behavior.
- **FR-AUTO-269** (DR-0090) When an author connects a data wire on the root
  visual flow canvas from an actively causal producer block to a causal consumer
  block (including wiring into a writable reference block's `Set` or `Add item`
  port), drops a wire to create a causal block, or splices a causal block onto
  an arrow between two causal blocks, the system shall automatically connect
  `Then` → `When` causality whenever acyclic and valid; the flow canvas shall
  allow `When` causality wires to fork and merge along forward paths while
  strictly refusing any `When` connection (direct, reverse-dragged, bridged, or
  auto-wired) that travels backward to form a loop, reporting why the loop is
  not allowed.
- **FR-AUTO-270** (DR-0090) On the visual flow canvas, pressing `Enter` on a
  focused block card (other than an openable `Map List`, which opens its inner
  canvas per `FR-AUTO-261`) shall select the block and move keyboard focus
  directly to the first interactive control in the node inspector so authors can
  edit any block with the keyboard alone; pressing `Escape` inside the inspector
  (when no nested dialog, popover, or autocomplete popup is open) shall return
  keyboard focus to the selected block card on the canvas so spatial arrow-key
  navigation continues uninterrupted; and sequential `Tab` stops across card
  ports shall remain scoped to the active card (plus compatible target ports
  while a keyboard wire connection is in progress).
- **FR-AUTO-271** (DR-0090; amended by `FR-AUTO-281`, DR-0093) When an author opens a block-creation menu from the
  flow canvas toolbar (`+ Trigger`, `+ Value`, `+ Transform`, `+ Action`) or a node/wire `+`
  trigger, the system shall present blocks sorted within clear categories
  (`Inputs & Logic`, `Lists & Tables`, `Objects & Composition`,
  `Math & Branching`, `Text & Dates`, `Write Page Value`, and per-plugin
  sections) and list installed plugin triggers, queries, and commands directly
  so selecting one adds a pre-configured block immediately.
- **FR-AUTO-272** (DR-0091) On the visual flow canvas, `Map List` and
  `Filter List` cards shall display the target list label (or `Pick a list` when
  unwired) beneath the `Map List` / `Filter List` eyebrow without repeating the
  words `Map` or `Filter`, and non-template read-mode `Value` cards shall
  display the eyebrow `Read Value` mirroring `Set Value` and `Add to List`.
- **FR-AUTO-273** (DR-0091) The visual flow editor shall represent list
  filtering as a first-class `Filter List` (`filter_list`) sub-canvas block
  matching `Map List` (`FR-AUTO-261`, `FR-AUTO-262`, `FR-AUTO-267`) — with root
  `When` → `Then` causality, `List`, `+ Drop input` pass-through inputs,
  list-type-preserving `Result`, shape-gated full-canvas Hero entry, breadcrumb
  and URL navigation, recursive nesting with `Map List` up to depth 6, an
  anchored `Each item` entry node (exposing an `Always` boolean output wired by
  default to `Keep` so newly created `Filter List` blocks start connected
  end-to-end as a valid identity filter `<list>.filter(|<item>| true)` with
  1-click `+` `Condition` splicing), and a single anchored `Keep or Discard`
  exit node exposing mutually-exclusive `Keep` and `Discard` boolean input ports
  that compile to `<list>.filter(|<item>| <pred>)` or
  `<list>.filter(|<item>| !(<pred>))` (and `true` / `false` for `Always`) —
  while losslessly migrating legacy `filter_rows` transforms into `Filter List`
  sub-canvas blocks on load.
- **FR-AUTO-274** (DR-0091) Each automation shall support a persisted
  `concurrency` policy (`single` by default, `parallel`, or `abort_previous`)
  configurable in the flow editor and enforced identically across server
  scheduled runs and client async runs: `single` shall run at most one execution
  of that automation at a time and queue overlapping runs FIFO sequentially;
  `parallel` shall allow overlapping executions of that automation to run
  concurrently; and `abort_previous` shall cancel any in-flight execution of
  that automation before running the new one so stale writes never land.

### Plugins (DR-0073, proof of concept)

The functions of the plugins an administrator installed
([`plugins.spec.md`](../../src/controller/plugins.spec.md), DR-0072), called
by their installation's immutable UUID (`DR-0095`).

- **FR-AUTO-130** (DR-0073; amended by DR-0095) The system shall read
  `<plugin id="<uuid>"/>.<function>(<arguments>)` as a call of that
  installation's function, checked and typed by the catalog (`FR-PLUGIN-070`)
  as any other function: a missing or turned-off installation id, a function
  the catalog lacks, or an argument of a type its parameter does not take is a
  problem where it is written (naming the installation by its live display
  name, or as a missing plugin when absent), and the completer offers installed
  plugins by display name, a plugin's functions after its `.`, and a result's
  fields after a call's `.`.
- **FR-AUTO-131** (DR-0073) The system shall accept a plugin's
  command only as the whole value of a Call action, and elsewhere say at the
  call that it acts and belongs in a Call action.
- **FR-AUTO-132** (DR-0073) The system shall run a Call action's
  value once its turn comes and give the actions after it its answer under the
  action's `as` name, typed as the command's result.
- **FR-AUTO-133** (DR-0073; amended by DR-0093) The system shall mark an
  automation that calls a plugin as needing the server, and refuse one that
  also has a value-change trigger, allowing plugin calls on rules triggered by
  a schedule or a plugin trigger.
- **FR-AUTO-134** (DR-0073) The system shall give a device the current
  catalog when it loads, reconnects, opens a page's automations or an
  automation, and after an administrator changes a plugin in it, and keep the
  last one it received, so expressions that call plugins are checked and
  completed offline too.
- **FR-AUTO-135** (DR-0073) When a scheduled run reaches a plugin call
  it has no answer for, the system shall make the call without holding the
  document, then run the automation again with every answer so far, writing
  only from the run that needs no call it lacks.
- **FR-AUTO-136** (DR-0073) The system shall make at most 8 distinct
  plugin calls in one run, failing it past that, and make a call with the same
  arguments once, so a command is made at most once a run.
- **FR-AUTO-137** (DR-0073; amended by DR-0095) When a plugin call fails or its
  installation is off or gone, the system shall fail the run naming the
  installation's current display name (or `"a missing plugin"` when absent),
  the function, and why, and write nothing of it.
- **FR-AUTO-138** (DR-0073) When a run made a command and a later
  round finds a condition no longer holds, the system shall skip the run and
  say in its result which commands were made.
- **FR-AUTO-275** (DR-0093; amended by DR-0095) The system shall accept
  `<plugin id="<uuid>"/>.<trigger>` in a shape-2 rule header as a server-only
  plugin trigger (`Trigger::Plugin`), checking the installation UUID and
  `<trigger>` against the active `PluginCatalog` when editing (and accepting
  valid plugin UUID/trigger pairs leniently when reading stored automations so
  disabled or uninstalled plugins never corrupt stored definitions) and
  enforcing own-page value restrictions (`FR-AUTO-042`).
- **FR-AUTO-276** (DR-0093) Inside a rule or shared helper function triggered
  by a plugin trigger, the system shall type the `trigger` variable as that
  trigger's catalog payload record (or the common field intersection across
  converging plugin triggers, and a dictionary in lenient mode), providing DSL
  type checking, field completion, and typed Rhai runtime values for conditions
  and actions.
- **FR-AUTO-277** (DR-0093; amended by DR-0095) The server shall project each
  enabled plugin-triggered automation's `<installation_id>.<trigger>` keys into
  `document_automations.plugin_triggers` alongside scheduled automations on
  document writes and clones; when a plugin's background activity emits an
  event, the server shall run every subscribed live document's automation with
  `Fired::Plugin` through the author-access, `concurrency` policy
  (`FR-AUTO-274`), multi-round plugin call (`FR-AUTO-135`), WebSocket relay,
  and `last_run_at`/`last_result` recording pipeline.
- **FR-AUTO-278** (DR-0093; amended by DR-0095) On the visual flow canvas, the
  system shall support plugin triggers on Trigger nodes (`plugin_trigger`,
  keyed by immutable `pluginInstallationId` and selectable from the Trigger
  inspector and `+ Trigger` palette), exposing the trigger's typed payload
  output ports alongside `Then` so authors can wire payload fields directly
  into Condition, Transform, Set Value, and Plugin Call/Query blocks
  (`Healthiness change -> condition -> action`) with lossless shape-2
  compilation and decompilation.
- **FR-AUTO-279** (DR-0093) On the visual flow canvas and automation checker,
  branches triggered by a plugin trigger shall be treated as server-run
  branches eligible to connect downstream `Plugin Query` and `Plugin Call`
  nodes while refusing cross-page value references (`FR-AUTO-042`) and
  restricting `trigger_payload` data wires to downstream nodes of that trigger.
- **FR-AUTO-280** (DR-0093; amended by DR-0095) When a plugin trigger declares
  typed input parameters (`FR-PLUGIN-090`, `FR-PLUGIN-099`), the system shall
  accept `<plugin id="<uuid>"/>.<trigger>(<arg>, …)` in shape-2 rule headers,
  type-checking each argument as a pure own-page expression (allowing literals
  and own-page values, and refusing `old`/`added`/`removed`/`edited`,
  `trigger`, other-page values, and plugin calls), exposing typed left-hand
  data input ports (`arg:0..N`) on the visual flow Trigger block so authors can
  wire literal or page Value blocks directly into the trigger
  (`Value -> Trigger -> Condition -> Action`), projecting evaluated canonical
  subscriptions keyed by immutable `installation_id` into
  `document_automations.plugin_trigger_subscriptions` whenever automations or
  referenced page values change (preserving author and schedule metadata when
  only page values change), and executing only rules whose live evaluated
  trigger arguments match the emitted event's inputs.
- **FR-AUTO-281** (DR-0093) In the visual flow editor toolbar and block
  palettes, the system shall omit a standalone `+ Plugin` toolbar button and
  integrate installed plugin blocks by concept—offering plugin triggers under
  `+ Trigger`, plugin queries under `+ Value`, and plugin commands under
  `+ Action`—each separated into dedicated per-plugin sections.
- **FR-AUTO-282** (DR-0095) When an administrator renames an installed plugin
  (`FR-PLUGIN-102`), every existing automation referencing that installation's
  UUID (in expressions, rule headers, visual flow triggers/queries/calls,
  trigger subscriptions, and listings) shall immediately reflect the updated
  display name in the UI, diagnostics, and listings while continuing to check,
  subscribe, and execute identically with zero document rewrites.
- **FR-AUTO-283** (DR-0095) When an automation references a plugin installation
  UUID that is disabled or no longer installed, the system shall keep the
  stored automation intact and unreadable-free, render a clear missing-plugin
  indicator in expression chips, listings, and visual flow cards/inspectors,
  and report a clear missing-plugin diagnostic at the reference node during
  checking without exposing raw internal identifiers (`v_plugin_…`).

### Execution trace ledger, last-run projection, and timeline visualization (DR-0096)

- **FR-AUTO-284** (DR-0096) The system shall maintain and project from each
  document's CRDT a trace ledger of up to the 10 most recent executions for
  each automation, ordered newest first, so run history syncs across devices
  and remains inspectable offline; concurrent runs executed on different
  devices and on the server shall merge without overwriting one another, and
  recording a new run past 10 shall prune the oldest entries so at most 10
  recent executions remain projected per automation.
- **FR-AUTO-285** (DR-0096) When an automation is removed from a document, the
  system shall remove its trace ledger entries from that document; when a
  document is cloned, the system shall start the cloned document with an empty
  automation trace ledger.
- **FR-AUTO-286** (DR-0096) When a member's device runs an automation triggered
  by a change (whether using only the page or other documents, online or
  offline, and whether the run succeeded, skipped, or failed), the system shall
  record its execution trace in the owning document's trace ledger (carried in
  the same document update as the triggering change for page-only runs, and
  sent as an update to the owning document for cross-document runs); a run
  aborted because a newer trigger superseded it (`FR-AUTO-274`) shall record
  no trace.
- **FR-AUTO-287** (DR-0096) When the server runs a scheduled or
  plugin-triggered automation whose author is authorized to write the document,
  the system shall record its execution trace in the document's trace ledger
  and relay the update to subscribers—including when the run skipped, changed
  no values, or failed (at an expression, plugin call, write, or caught
  defect); when the author may no longer write the document (`FR-AUTO-022`),
  or when a run is aborted as superseded (`FR-AUTO-274`), the server shall
  write nothing to the document's trace ledger.
- **FR-AUTO-288** (DR-0096) Clients shall project from each automation's CRDT
  trace ledger when it was last run and whether its last run errored, updating
  live without reload as local or remote trace updates arrive, and displaying
  each automation's last-run time and error indicator in the page's automations
  list, an error indicator on the page's Automations action button when any
  automation's last run errored, and the last-run status in the automation editor
  header (while continuing to show server schedule next-run times and
  authorization errors when present).
- **FR-AUTO-289** (DR-0096; extended by `FR-AUTO-296`, `FR-AUTO-298`, `FR-AUTO-299`) Each recorded execution trace shall capture its
  origin (client or server), trigger kind, overall outcome (ran, skipped, or
  failed), start timestamp, total duration, error message when failed, and an
  ordered timeline of every executed block (triggers, reference reads, conditions, logic gates,
  transforms, plugin queries, list map and filter blocks, writes, plugin
  commands, loops, and branches) with each block's kind, display label, status,
  branch taken when applicable, start offset relative to the run start,
  duration (incorporating measured external plugin call durations across
  multi-round executions), input values, output value, and error message,
  without exposing internal bindings or metadata in the user-visible Rhai
  listing (`FR-AUTO-008`) and while continuing to trace stored automations that
  predate visual block metadata.
- **FR-AUTO-290** (DR-0096; extended by `FR-AUTO-299`) When a member selects a recorded execution from an
  automation's trace ledger in the visual flow editor, the system shall
  highlight the visited blocks and taken paths on the canvas (distinguishing
  succeeded and failed paths and showing per-block status and duration), dim
  untaken branches and unvisited blocks, synchronize block selection
  bidirectionally between the timeline and the canvas (opening nested list
  sub-canvases when needed), and display a clear notice when the flow graph
  has changed since that run without preventing inspection of the recorded
  steps.
- **FR-AUTO-291** (DR-0096; amended by `FR-AUTO-292`) The visual flow editor
  shall provide a collapsible, resizable bottom dock housing a **Runs &
  Timeline** panel, displaying a selector of up to the 10 most recent runs
  (with status, origin, relative and exact timestamp, and total duration), a
  chronological block-by-block timeline waterfall (proportional start offset
  and duration bars with block kind, display label, and outcome or branch),
  and a detail inspector presenting the selected block's formatted input,
  output, and error payload; the legacy automation editor shall display a
  compact collapsible history of recent runs when traces exist.
- **FR-AUTO-292** *(amended by `FR-AUTO-297`)* In the visual flow editor, the system shall omit the
  **Rhai & Diagnostics** dock tab (keeping the bottom dock focused on **Runs &
  Timeline**), structure the top header with a right-aligned **Back** button on
  the top row (directly above **Cancel** / **Save**, matching other sub-pages),
  a full-width stretching automation Name field alongside collaboration,
  unsaved-changes, **Cancel**, and **Save** on the main row below it, and
  **Enabled**, the Parallelism selector, and the concise neutral **Offline**
  (with tooltip explaining it runs on device) / **Runs on server** pill on the
  row below that, float the fullscreen expand/collapse button at the top-right
  corner inside the flow canvas matching the diagram canvas, keep the node
  inspector closed by default when loading or refreshing an existing automation
  (opening it only when creating a brand-new automation or selecting a block),
  omit the topbar last-run chip
  (keeping run status and history in the bottom **Runs & Timeline** dock), reuse
  the shared **Zoom** (`−`, reset `%`, `+`) and **Undo / Redo** components from
  the diagram canvas (`FR-CANVAS-233`) with **Undo / Redo** stacked directly
  above the zoom controls in the bottom-left floating controls, wrap the full
  block-creation bar cleanly onto a second row below the zoom/view toolbar on
  desktop when horizontal canvas width is tight and collapse it into a single
  expandable `+ Add` button menu (with `A` keyboard shortcut and edge-to-edge
  hover fill) only on narrow/mobile canvas widths where the full bar would not
  fit on one row, omit outer `.main` scrollbar gutters while the full-bleed
  flow editor is open on mobile viewports, render the selected block's
  connected arrows strictly above all other arrows, reveal wire `+` insert and
  `×` disconnect controls only when the wire is clicked or one of its connected
  blocks is selected or focused (never on passive hover), and display a
  reactive unsaved-changes indicator in the editor header whenever the graph
  differs from its saved state.
- **FR-AUTO-293** In the visual flow editor, picking a plugin trigger shall not
  pre-select an unconfigured parameterized trigger or surface immediate
  missing-argument errors while newly added blocks remain in a draft state
  before Save; plugin triggers and plugin queries returning objects shall expose
  a single typed object output port (`trigger` / `Result`) rather than
  duplicating every property as an extra output port (fields are decomposed via
  `Unpack Fields` when needed), and the trigger inspector shall display event
  payload outputs using the same formatted schema block as the plugin page.
- **FR-AUTO-294** On the root rules flow canvas, when a writable `Read Value`
  block has nothing wired on its input side (`When`, `Set`, `Add item`), its
  top-right boolean output port shall read `When`, and pulling or connecting it
  to a downstream block (directly or via wire-drop) shall convert that `Read
  Value` block into a `Trigger` watching that page value for changes (preserving
  any already-connected `Value` output wires via a companion `Read Value` block
  when needed).
- **FR-AUTO-295** In the visual flow editor, the system shall omit the **Add
  converging trigger** action, disallow hidden inline input values and hidden
  inline expression modes in node inspectors (requiring visible canvas blocks
  wired into data input ports, extending `FR-AUTO-266` across all inputs),
  disallow changing a configured card's type or plugin call from the inspector
  sidebar (requiring a new card to be created), omit native `title` tooltips on
  input and output gates while preserving accessible `aria-label` names, and
  highlight errored input/output gate label text in red (`var(--bad)`) in place
  of the card header `N issue` chip.
- **FR-AUTO-296** While an execution trace is active in the visual flow editor,
  the system shall prevent clicking or hovering canvas blocks from opening the
  node editor inspector or the block delete tray (synchronizing only trace step
  selection), render a timer icon (rather than a
  checkmark) on succeeded per-block duration badges, smoothly center the canvas
  viewport on the selected block when a timeline step is chosen (honoring
  reduced-motion preferences), omit boolean `True`/`False` branch chips on
  condition timeline rows, warm the Rhai execution engine before anchoring
  run-start timing so the first expression step does not absorb cold-start
  overhead, use concise human-readable default labels for math and date
  transforms (e.g. `Multiply`, `Round`, `Add days` instead of `Math (mul)`),
  display step inputs and outputs keyed by each block's actual flow-editor
  input and output gate names with per-gate value rendering (inline primitives
  and formatted object/array previews instead of a single synthetic JSON wrapper),
  and record timed `read` trace steps for flow reference reads so read reference
  blocks render green with their measured read duration while unread references
  stay dimmed; intermediate time-scale axis ticks shall adapt to the ruler's
  inline width so labels never overlap, the trace dock toggle shall span the
  entire Runs & Timeline header bar (including its animated down/up chevron
  with unified full-width hover fill) and expand/collapse the dock smoothly
  without auto-entering a trace until a run is selected, and clicking **Exit
  trace** shall clear the execution overlay and minimize the trace dock panel.
- **FR-AUTO-297** *(amends `FR-AUTO-292`)* In the visual flow editor, the
  shared **Undo / Redo** controls (`HistoryControls`) shall be omitted while
  both undo and redo stacks are empty (`!canUndo && !canRedo`) and shall appear
  stacked directly above the zoom controls whenever at least one undo or redo
  step is available.
- **FR-AUTO-298** *(extends `FR-AUTO-289`)* When an automation records a
  non-empty execution trace (on the server or on a member's device, whether it
  succeeded, skipped, or failed), the system shall attribute all step
  evaluation, binding, write-validation, and document-write time monotonically
  to the executed steps (recording an explicit write-commit step only when
  multiple write steps or a trailing non-write step precede a non-zero
  document-write commit) without unattributed mid-run bookkeeping gaps or
  trailing post-final-step voids, so the first step begins at offset zero and
  the latest step completion reaches the trace's total duration.
- **FR-AUTO-299** *(extends `FR-AUTO-289`, `FR-AUTO-290`)* When a recorded
  execution trace is active and a member opens a `Map List` or `Filter List`
  inner flow canvas (including nested list sub-canvases), the system shall
  display per-block execution timing badges, visited/errored/skipped visual
  signaling, taken-path wire highlighting, and bidirectional timeline-to-canvas
  step selection and I/O inspection for the inner anchors (`Each item`,
  pass-through inputs, `Mapped item`, `Keep or Discard`) and inner blocks
  (aggregating at most one trace step per executed inner block per invocation
  within the parent step's span while honoring `NFR-AUTO-003` budgets and
  falling back cleanly to parent-derived visited/errored highlighting for
  historical traces recorded without inner steps).
- **FR-AUTO-300** (DR-0102) When a page contains a `comments` block,
  automations on that page shall resolve the block as an own-page list of its
  active comments (each carrying `id`, `author`, plain-text `body`,
  `created_at`, `edited_at`, `resolved`, `reply_to`, `likes`, `dislikes`,
  `like_count`, `dislike_count`, `reactions`, and `reaction_count`), expose it
  in the value picker and expressions, accept `Append` writes of a non-empty
  plain-text body or `{ body, reply_to? }` object (posting a top-level comment
  or 1-level reply attributed to the acting member on device runs or the
  automation's author on server runs and updating `map:commenters`), and accept
  `For each` `Set` writes to `resolved`, while refusing wholesale `Set`
  replacement of the comments list and writes to read-only comment fields.
- **FR-AUTO-301** (DR-0102) When a member adds a top-level comment to a watched
  `comments` block on their device, automations listening for
  `#Comments.comment_added` shall run once on that device with a typed `trigger`
  payload `{ kind, block_id, comment_id, thread_id, reply_to, author, body,
  created_at, resolved }`; when a member adds a reply comment with a parent
  reference, automations listening for `#Comments.reply_added` shall run once on
  that device with the same typed payload schema (`kind = "reply_added"`,
  `reply_to` set to the parent thread ID) without firing `comment_added`.
- **FR-AUTO-302** (DR-0102) When a member adds or removes a like, dislike, or
  emoji reaction on an existing comment in a watched `comments` block on their
  device, automations listening for `reaction_added`/`reaction_removed` (any
  like, dislike, or emoji reaction), `like_added`/`like_removed`, or
  `dislike_added`/`dislike_removed` shall run once per matching rule on that
  device with a typed `trigger` payload `{ kind, action, emoji, user, block_id,
  comment_id, thread_id, reply_to, comment_author, comment_body, like_count,
  dislike_count, reaction_count }`; switching between like and dislike in one
  action shall fire both the removal and addition triggers for their respective
  rules, and deleting a comment shall not fire reaction, like, or dislike
  removal triggers.
- **FR-AUTO-303** (DR-0102) When a page contains a `poll` block, automations on
  that page shall resolve the block as an own-page object carrying `{ question,
  multiple, deadline, closed, total_votes, voter_count, voters, options }` and
  expose both the poll block and its individual fields in the value picker and
  expressions; when a poll uses `deadlineRef`, edits to the referenced property
  (same-page in the core/WASM and cross-page on readable documents in the client
  runner) shall propagate to `#Poll › Deadline` values and change triggers;
  `Set` writes to `Poll › Closed` shall close (`true`) or reopen (`false`) the
  poll atomically without re-triggering automations (`FR-AUTO-013`), while
  writes to read-only poll fields and `Append` writes to poll fields shall be
  refused.
- **FR-AUTO-304** (DR-0102) When a member casts or withdraws a vote on a poll
  option of a watched `poll` block on their device, automations listening for
  `#Poll.vote_added` or `#Poll.vote_removed` shall run once per matching rule on
  that device with a typed `trigger` payload `{ kind, action, block_id,
  question, option_id, option_label, voter, option_votes, total_votes,
  voter_count }`; changing a vote in a single-choice poll shall fire both the
  removal trigger for the previous option and the addition trigger for the newly
  chosen option, and deleting a poll option shall not fire `vote_removed`.
- **FR-AUTO-305** (DR-0102) When a member manually closes a watched `poll`
  block (`closed` transitioning from false or absent to true) on their device,
  automations listening for `#Poll.closed` shall run once on that device with a
  typed `trigger` payload `{ kind = "closed", block_id, question, closed,
  deadline, total_votes, voter_count, voters, options }`; reopening a closed
  poll shall not fire `#Poll.closed`.
- **FR-AUTO-306** (DR-0102) When an enabled automation listens for
  `#Poll.deadline` on a `poll` block of its page, the server shall project the
  poll's effective UTC expiry instant from `deadlineRef` (same-page or
  cross-page, taking strict precedence over static `deadline`, interpreting
  date-only `YYYY-MM-DD` as `(date + 1 day)T00:00:00.000Z` and timezone-naive
  datetimes as UTC) or static `deadline`, re-projecting immediately whenever the
  poll block, automation, or referenced source document changes (via CRDT
  updates, property renames/deletions, REST/GraphQL property updates, batch or
  document creation, or trash/restore), and shall execute the automation once on
  the server when the deadline arrives (`deadline_ms <= now`) with the same
  typed `trigger` payload schema as `#Poll.closed` (`kind = "deadline"`).
  Shortening an already-armed unfired deadline (static or referenced) to a time
  at or before `now` shall fire once on the next scheduler tick, whereas
  deadlines already past when first learnt, when a manually closed poll is
  reopened, when a trashed source is restored, or when an already-fired deadline
  is edited to another past time shall not fire retroactively; extending a
  deadline to a future time shall arm or re-arm it; clearing, renaming away, or
  trashing the referenced source shall disarm it; manually closing a poll before
  its deadline shall suppress the deadline run unless reopened before a future
  deadline; and `#Poll.deadline` rules may invoke server plugins (`FR-AUTO-133`)
  when no device-only trigger shares the automation.
- **FR-AUTO-307** (DR-0102) For a `#Poll.deadline` trigger whose poll uses a
  cross-page `deadlineRef`, the server shall verify before executing that the
  automation's author retains both write access to the automation's document and
  read access to the referenced deadline document (recording a failure without
  exposing the referenced value if either is revoked), and
  `GET /api/documents/{id}/automations` shall withhold any deadline-derived
  `next_run_at` when the requester cannot read the referenced document.
- **FR-AUTO-308** (DR-0102) In the visual flow editor, selecting a `comments` or
  `poll` block on a `When` trigger block shall present its domain-specific
  trigger events, expose the typed `payload` output port and schema preview for
  `Unpack Fields` wiring, preserve shared typed payloads when combining
  compatible block triggers (`#Poll.closed` + `#Poll.deadline`,
  `#Comments.comment_added` + `#Comments.reply_added`, or reaction/like/dislike
  triggers), expose the `Add item` write gate on `comments` reference cards and
  the `Set` write gate on `Poll › Closed` reference cards, and display server
  poll-deadline executions clearly in the execution trace timeline.
- **FR-AUTO-309** *(amends `FR-AUTO-244`)* In the visual flow editor, the
  node inspector (`.flow-inspector`) shall render as a floating popover card
  anchored near the selected canvas node card using smart four-quadrant
  placement (preferring the right side of the card, flipping left near the
  right viewport edge, growing upward near the bottom, staying clamped within
  the viewport, tracking pan/zoom without squeezing the canvas column, and
  dismissing on blur or outside press) styled with shared popover/card theme
  tokens (`--popover-bg`, `--popover-border`, `--popover-backdrop`,
  `--popover-shadow`, and rounded corners matching
  `max(--radius-card, --sidebar-radius)`), flow node cards shall omit the
  pop-under floating delete trail (consolidating block deletion into the
  top-right trash icon in the inspector header and the `Delete`/`Backspace`
  keyboard shortcut), the flow canvas background shall render the same faint
  linear grid as the Diagram Canvas, and the flow canvas surface shall not draw
  an outer focus border when keyboard shortcuts like `0` are pressed.
- **FR-AUTO-310** Flow toolbar buttons that render visible corner shortcut
  keycaps (**Fit**, **Tidy**, **Add**, and block-add controls `1`–`6`) shall
  omit redundant shortcut suffixes from their `title` tooltips while exposing
  matching `aria-keyshortcuts` for assistive technology.
- **FR-AUTO-311** *(DR-0111)* Document scheduled automation statuses
  (`FR-AUTO-025`, `FR-AUTO-307`) shall be served exclusively via GraphQL
  `Query.documentAutomations(id)` and `WorkspaceClient` backed by
  `WorkspaceCore` (retiring legacy `GET /api/documents/{id}/automations`),
  caching the last-known statuses per document so scheduled run status remains
  visible offline.

## Non-functional requirements

- **NFR-AUTO-001** The server shall look for due automations every
  `PLANRS_AUTOMATION_TICK_SECS` seconds (15 by default; an invalid value
  stops startup), take at most 64 at a time, and keep looking after a tick
  fails.
- **NFR-AUTO-002** Nothing a member writes into an automation (its
  definition, an expression, a schedule) shall stop the server or the
  app's core: every check, analysis, listing, schedule computation, and run
  of it shall end with a result or a stated error, and a defect that would
  stop the server shall instead fail that one automation, leaving its
  document as it was.
- **NFR-AUTO-003** (DR-0096) Every recorded execution trace shall be strictly
  bounded in step count (at most 128 steps), value preview nesting depth,
  collection length, string length, and total serialized size (at most 32 KiB,
  marking truncated traces explicitly), using only values safely representable
  across Rust and JavaScript; readers shall skip malformed or unrecognized
  trace entries tolerantly so damaged trace data never prevents opening a
  document or running its automations.
- **NFR-AUTO-004** (DR-0096) Recording, merging, or pruning execution trace
  entries in a document shall never trigger any automation (`FR-AUTO-013`),
  never register member mentions (`FR-COLLAB-032`), never re-project scheduled
  automation definitions or alter automation authorship (`FR-AUTO-021`), and
  never force full structural document snapshot validation on the server.

## Out of scope

- Adding rows to a table (an action), and a variable for "the row that
  changed".
- Running an automation that uses other documents on a device that does
  not have its page open, online-only actions other than plugin calls
  on a schedule (`FR-AUTO-130`–`FR-AUTO-138`; web requests,
  notifications), and cron expressions and time zones.

## Acceptance criteria

- `FR-AUTO-284`–`FR-AUTO-291`, `NFR-AUTO-003`–`NFR-AUTO-004` (DR-0096) —
  `crates/planrs-automation/src/tests/traces.rs` (and `src/tests/plugins.rs`)
  covering the trace collector, `RuleAction::Let`, short-circuit boolean
  `ConditionExpr` trees, multi-round `PluginAnswers` latency waterfall,
  clean `listing.rs` substitution, payload truncation, and legacy shape-1 /
  non-flow shape-2 fallback;
  `crates/planrs-crdt/src/tests/traces.rs` and
  `crates/planrs-crdt/src/tests/automations.rs` covering
  `map:automation-traces` 10-run retention and pruning, concurrent offline
  client/server merge without LWW loss, `last_run_at`/`last_run_errored`
  projection, cleanup on `remove_automation`, stripping on clone, exclusion
  from `mentioned_members()`, `structure_changed`, `automations_changed`, and
  `tracked`, and tolerant reading of malformed trace entries;
  `src/adapters/document_cache/tests.rs`,
  `src/controller/automations_tests.rs`, and
  `tests/postgres_repository/automations_mentions.rs` verifying server
  scheduled and plugin-triggered traces (ran, skipped, no-op, multi-round
  plugin call measured latencies, authorized out-of-CRDT and guarded-write
  failures, `FR-AUTO-022` unauthorized author writing nothing, `FR-AUTO-274`
  aborted runs writing nothing, clone stripping, orphan rejection, and
  WebSocket relay); `web/src/lib/models/automations/` compiler and trace tests
  (`flowTraceOverlay.test.ts`, `flowRoundTrip.test.ts`, `rulesDraft.test.ts`,
  `flowGraph.test.ts`, `automations.test.ts`),
  `web/src/lib/app/automations/automationRunner.test.ts` and
  `automations.svelte.test.ts` (own-page + cross-doc client traces, offline
  recording, reactive last-run projection),
  `web/src/lib/collab/deepClone.test.ts` (trace stripping on local clone),
  `web/src/lib/components/page/PageBlocks.test.ts`,
  `web/src/lib/components/app/automations/AutomationsPage.test.ts`,
  `flow/FlowTracePanel.test.ts`, `flow/AutomationFlowEditor.test.ts`,
  `flow/AutomationFlowEditor.usability.test.ts`, `flow/FlowCanvas.test.ts`,
  and `flow/FlowCanvas.browser.test.ts`
  (list/page-header/editor last-run and error indicators, collapsible/resizable
  `Runs & Timeline` dock, 10-run selector, Gantt waterfall, I/O & error
  inspector, canvas taken-path highlighting, untaken-branch dimming,
  bidirectional selection, 0px port drift, and stale-graph notice); plus wire
  v8 verification (`make wire-check`, `web/src/lib/api/wire.test.ts`,
  `web/src/lib/editor/schemaFingerprint.test.ts`) and a live running-app
  browser check across light/dark themes and desktop/mobile viewports.
- `FR-AUTO-292`–`FR-AUTO-297` — `crates/planrs-automation/src/tests/traces.rs`,
  `web/src/lib/models/automations/flowGraph.test.ts`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/models/automations/flowTraceOverlay.test.ts`,
  `web/src/lib/components/common/HistoryControls.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.usability.test.ts`,
  and `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (bottom dock Runs-only layout, bottom Undo/Redo, compact zoom, narrow `+`
  block-picker menu, unsaved indicator, plugin trigger draft state without
  premature errors, single object output port on plugin triggers/queries,
  formatted schema payload preview, `Read Value` → `Trigger` conversion on
  `When` output pull, visible-blocks-only inputs, immutable configured card
  types in sidebar, no port `title` tooltips, red errored port label text
  replacing header issue chips, active-trace hiding of the topbar last-run
  chip, trace-mode suppression of editor inspector and block delete tray,
  timer icon on succeeded trace duration badges, and timed `read` trace steps
  coloring read reference blocks green).

- `FR-AUTO-298`–`FR-AUTO-299` — `crates/planrs-automation/src/tests/traces.rs`,
  `crates/planrs-crdt/src/tests/traces.rs`,
  `web/src/lib/models/automations/flowTraceOverlay.test.ts`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowTracePanel.test.ts`, and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  plus a live running-app browser check inspecting both the root waterfall
  timeline and an expanded `Map List` inner flow canvas (monotonic zero-void
  step attribution without mid-run `Let` gaps or trailing write voids, verified
  aggregated per-block inner `Map List` / `Filter List` timing and error
  attribution, short-circuiting inner gates, nested list scopes, historical
  trace overlay fallback, and WASM parity).
- `FR-AUTO-309` — `FlowCanvas.test.ts` and `AutomationFlowEditor.test.ts` verify
  that flow node cards render no pop-under `.flow-node-floating-trail` /
  `.flow-node-floating-delete` button while deletable blocks expose the top-right
  trash icon in `FlowInspector`'s header and `FlowCanvas.browser.test.ts` verifies
  the card-anchored floating `.flow-inspector` sits beside its selected card with
  zero card overlap and flips left for right-edge cards.
- `FR-AUTO-310` — `FlowCanvas.test.ts` verifies that keycap-bearing
  `FlowToolbar` buttons expose `aria-keyshortcuts` and omit redundant shortcut
  suffixes from `title` tooltips.
- `FR-AUTO-300`–`FR-AUTO-308` (DR-0102) —
  `crates/planrs-automation/src/tests/blocks.rs` (comments/poll handles,
  header parsing, typed `trigger` payloads, static read-only/append validation,
  poll-deadline parser matching `DR-0099` UTC expiry rules, conflict analysis,
  and pure execution/tracing);
  `crates/planrs-crdt/src/tests/automations.rs` (`LocalChanges::blocks`,
  comments/reply/reaction/like/dislike/vote/closed device triggers, posting
  comments and flattened replies with `map:commenters` sync, resolving comments,
  closing/reopening polls without re-triggering, and server poll-deadline runs);
  `src/controller/automations_tests.rs` and
  `tests/postgres_repository/automations_mentions.rs` (static, same-page, and
  cross-page `deadlineRef` server projection, fire-once claiming, past-deadline
  suppression, manual-closure suppression and reopen re-arming, cross-document
  property refresh, author `can_read` revocation failure, status endpoint
  redaction, and server plugin call execution on `#Poll.deadline`);
  `web/src/lib/app/automations/automationValues.svelte.test.ts`,
  `web/src/lib/app/automations/automationHandles.svelte.test.ts`,
  `web/src/lib/app/automations/automationRunner.test.ts`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  and `web/src/lib/components/app/automations/flow/FlowTracePanel.test.ts`,
  plus a live running-app browser verification of authoring and running
  Comments and Poll automations with zero console errors or Svelte warnings.

- `FR-AUTO-130`–`FR-AUTO-138`, `FR-AUTO-275`–`FR-AUTO-283` (DR-0073, DR-0093, DR-0095) — the plugin tests of
  `crates/planrs-automation` (`src/lib.rs`, `src/dsl/check.rs`,
  `src/dsl/complete.rs`, `src/dsl/header.rs`, `src/dsl/document/tests.rs`),
  `crates/planrs-richtext/tests/expression.rs` and `expression_fixtures.rs`
  (`<plugin id="…"/>` nodes), `a_scheduled_run_stops_at_a_plugin_call_then_writes_with_its_answer`
  in `crates/planrs-crdt/src/tests/automations.rs`, the scheduled-run and
  rename-invariance rounds in `src/controller/automations_tests.rs`,
  `pluginCatalog.svelte.test.ts`, `plugins.svelte.test.ts`, `flowGraph.test.ts`,
  `flowRoundTrip.test.ts`, `AutomationsPage.test.ts`, and
  `automationCalls.test.ts`; running-app
  check in [`plugins.spec.md`](../../src/controller/plugins.spec.md).
- `FR-AUTO-002`–`FR-AUTO-008`, `FR-AUTO-011`, `FR-AUTO-017`, `FR-AUTO-018` —
  the tests of `crates/planrs-automation` (`src/lib.rs`, `src/values.rs`):
  what an automation watches, reads, writes, and where it runs; every
  problem named with its part; statements, loops, functions, closures,
  `eval`, `print`, and unknown names refused; `sleep`, `exit`, and
  `parse_json` not there, also named as a string, without any wait; runs
  bounded in operations and size, a chain of calls as long as an
  expression may be included; a condition that fails or gives no finite
  number fails, and one of any other value is read as true or false
  (`a_condition_is_any_value_and_one_that_fails_fails_the_run`, DR-0071
  package L1); an unknown trigger or field is not
  understood; Rhai's reserved words are no names; the trigger and the time;
  types kept or inferred, the title text only, strict dates, appends of the
  list's item type, unsafe integers refused; the listing.
- `FR-AUTO-001`, `FR-AUTO-007`, `FR-AUTO-010`, `FR-AUTO-012`–`FR-AUTO-014`,
  `FR-AUTO-016`, `FR-AUTO-020` — the automation tests of `crates/planrs-crdt/src/tests/automations.rs`:
  `a_change_the_device_makes_runs_the_automations_that_watch_it`,
  `only_a_change_that_meets_the_conditions_writes`,
  `an_update_from_elsewhere_runs_no_automation`,
  `automations_run_offline_on_two_devices_converge`,
  `an_automation_that_cannot_run_is_refused`,
  `two_writers_change_two_automations_and_both_stay` (and at most 64),
  `a_failed_run_writes_nothing`,
  `a_scheduled_run_writes_and_triggers_nothing`.
- `FR-AUTO-010`, `FR-AUTO-014`, `FR-AUTO-015`, `FR-AUTO-031`,
  `FR-AUTO-032` — `web/src/lib/models/automations/automations.test.ts`: blocks write
  Rhai and read back, analysed by the core, run on the replica in the
  update of the change and reported once, refused with problems, a value's
  problem on its row and a name used twice, an empty number refused.
- `FR-AUTO-030`–`FR-AUTO-033`, `FR-AUTO-035`, `FR-AUTO-060` —
  `web/src/lib/components/app/automations/AutomationsPage.test.ts` and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts` (the
  summary, invalid parts and their descriptions, the changes the editor
  holds handed on every change and restored, a fresh editor dropping
  nothing kept and never marking an untouched existing or new flow automation as
  unsaved, saving clearing unsaved state even after post-save snapshot refresh,
  the list marking unsaved drafts reactively, a refused toggle shown still off,
  and the one heading taking the focus with a way back); `unloadGuard.ts`
  released before the reloads of `session.svelte.ts` and `socket.ts`.
  Running app ("Feature tour"): a draft left for another page, or for
  Settings, is there after back; the list offers "Continue the new
  automation" and marks an automation left with changes; a reload with
  unsaved changes asks first; the editor's heading is the automation's
  name.
- `FR-AUTO-063`, `FR-AUTO-064` — the crate's
  `an_automation_never_watches_what_it_writes` and
  `no_automation_watches_what_another_writes`,
  `an_automation_that_would_run_another_is_refused` and
  `a_stored_automation_that_watches_what_it_writes_still_runs` in
  `crates/planrs-crdt/src/tests/automations.rs`, and `says at once what would make one automation run
  another` in `AutomationsPage.test.ts`; the
  fixture of `crates/planrs-crdt/src/tests/automations.rs` saves two such automations on two devices, so
  what they merge still runs no automation from another's write
  (`FR-AUTO-013`). Running app: a trigger on Title, which another writes,
  and an action on Status, which another watches, are each named in place.
- `FR-AUTO-034`, `FR-AUTO-036` — running app: a notice after a change runs
  an automation; the page's guard is `automationsShown` and the guard
  in `write` of `automations.svelte.ts`.
- `FR-AUTO-040`–`FR-AUTO-045`, `FR-AUTO-050` — the crate's
  `values_of_other_documents_are_read_and_written_where_they_are`,
  `a_schedule_uses_only_its_own_documents_values`,
  `the_editors_source_is_kept_and_read_by_nothing_else`, and
  `an_object_variable_is_read_by_field_and_written_by_path`;
  `automations.test.ts` (variables, types, and paths; a draft stored and
  read back; a page-only automation run inside the write and one across
  documents run beside it through `runAutomation`, `takeLocalChanges`, and
  `applyAutomationWrites`, with nothing chaining; a type error refused).
- `FR-AUTO-046`–`FR-AUTO-048` — the tests of
  `crates/planrs-automation/src/dsl/` (the catalog's shape, every rule for
  a value that is not there with Rhai's own behaviour unchanged, types of
  literals, names, fields, and calls, each problem with its span in UTF-16
  units, Rhai beyond the checker, completion after a `.` and at the top)
  and "the expression language" in `automations.test.ts`, through WASM.
- `FR-AUTO-049` — `ExpressionField.test.ts` (the list, the arrow keys,
  Enter, Escape kept from the dialog, no list on an empty place, problems
  marked and said after a pause or on leaving, nothing for a sound one) and
  `ExpressionField.browser.test.ts` (a problem marked only by its underline,
  within its line, on text and on a user chip, never hiding a neighbouring
  line).
- `FR-AUTO-107` — `users_are_written_by_their_id` in
  `src/dsl/check.rs` (a user's type and value, where a user and a
  list of users are needed, a value named `user` beside the function; an
  id that is no UUID, one in upper case, a name, nothing, and text built
  there each refused at the argument; no argument and a number refused at
  the call; each giving nothing when run anyway);
  `every_entry_gives_what_the_catalog_says` and
  `every_entry_takes_a_value_that_is_not_there` (refused, and nothing at
  run time); `a_user_is_offered_by_their_id_first_where_one_is_expected`
  in `src/dsl/complete.rs` (`user(` first where a user is
  expected, never after a `.`).
- `FR-AUTO-108` — `users_compare_by_id_and_lists_contain_them` in
  `src/dsl/check.rs` (`==`, `!=`, `has`, and `contains` on users,
  on text, times (one of the list and one parsed), numbers (a whole
  number and the same as a decimal, both ways), and a mapped list, `!`, nothing containing
  nothing, typed and run; a list given an item of another type refused);
  `a_call_nothing_fits_is_an_error_on_the_call` (both forms of `contains`
  named); `after_a_chain_its_type` and
  `a_user_is_offered_by_their_id_first_where_one_is_expected` in
  `src/dsl/complete.rs` (`contains` after a list).
- `FR-AUTO-107`, `FR-AUTO-108` — through WASM, "names a user by their id
  and finds them in a list" in `web/src/lib/models/automations/automations.test.ts`
  (both catalog entries, a user's type named `a user`, the comparisons and
  `contains`, a malformed id refused at its text, `user(` offered first);
  `[]user` in "names a list's type as [] and its item's" (`FR-AUTO-100`).
- `FR-AUTO-109`, `FR-AUTO-110` (DR-0069) —
  `web/src/lib/models/automations/expressionDocument.test.ts` (an expression read
  into mentions and back unchanged; `user(` inside text, a comment, after
  a name character, or after a `.` kept as text; places before, inside,
  and after a mention, measured by the call it writes; the `@` being
  typed); `users.test.ts` (`userMentionOptions`: the writer first, names
  only when asked); `ExpressionField.test.ts` (the behaviours of
  `FR-AUTO-049` kept; `@` listing the users, the writer first, narrowed by
  name and not by id, nothing said while one is picked, and Enter writing
  `user("<id>")`; the suggestion `user(` and a typed `user(@` picking a
  user; `user(@)` written as `user("<id>")`, and `myuser(@` and
  `x.user(@` keeping their call; the arrows left to the caret when no user is found; a mention
  from a stored expression, in the static line too, a rename changing the
  mention and not the expression, `@unknown user` to a reader and a
  writer, a problem marked on a mention and after it; a value the owner
  hands it shown and not told back; the editor dropped when disabled and
  loaded when enabled); `AutomationsPage.test.ts` (expressions written
  through the field's editor, a reader's static line, a removed condition's
  field showing the next one); and `ExpressionField.browser.test.ts` in
  Chromium (`@`, a filter, the arrows, and Enter giving a mention and
  `user("<id>")`; Backspace removing a mention whole and the arrows
  stepping over it; a suggestion and a problem after a mention on the
  right text; Escape closing the list only; a new line at the end; a
  pasted `user("<id>")` becoming a mention and a copied one its id; a
  pasted HTML mention one only with a user's id; pasted and dropped line
  breaks kept; a mention dragged inside the field moved once; undo and
  redo, and undo of a pick written over `user(`). Running app: a condition
  `assignees.contains(@user)` written by picking, saved, and shown with
  the user's new name after a rename.
- `FR-AUTO-111` (DR-0069) — `ExpressionField.test.ts`: the expression
  kept shown and Retry loading the editor, which takes the focus; a retry
  that fails too offering Reload on the same, still focused, button; a
  load again when back online; nothing said for a disabled field, which
  loads its editor once enabled.
- `FR-AUTO-119`, `FR-AUTO-125`, `FR-AUTO-126` (DR-0070) —
  `templates_are_text_and_their_parts_are_checked` and
  `an_interpolation_writes_what_text_writes` in `src/dsl/check.rs`
  (each scalar type written as `text()` writes it, `()` as no text, a
  template where text is and is not needed, a problem inside at its place
  past emoji; a user's and a page's warning; a list's, a dictionary's, an
  object's, and a place's error at its `${…}`), with a `sum` inside a
  `${…}` given its zero in `a_typed_sum_of_nothing_is_the_zero_of_its_type`;
  `reads_templates_with_their_parts` in `src/dsl/parser.rs`; and,
  through WASM, "reads a template as text and the code in it as code" in
  `web/src/lib/models/automations/automations.test.ts`.
- `FR-AUTO-127` (DR-0070) — `reads_templates` and
  `template_positions_are_utf16` in `src/dsl/tokens.rs`
  (```` `` ````, `\${`, a lone `$`, a line break after the opening
  backtick, nested templates and braces, too deep, offsets past emoji
  across interpolations), and a `${` inside a string literal kept text in
  `templates_are_text_and_their_parts_are_checked`.
- `FR-AUTO-128` (DR-0070) — `inside_an_interpolation_code_is_completed`
  and `inside_a_string_nothing` (nothing in a template's text, a
  character, or a comment) in `src/dsl/complete.rs`, with
  `the_end_is_in_code_in_text_or_in_a_templates_code` in
  `src/dsl/scan.rs`, and the completion in "reads a template as
  text and the code in it as code" in `automations.test.ts`.
- `FR-AUTO-124` (DR-0070) — `a_chip_counts_as_written` in the crate's
  `src/lib.rs` (a chip counted as written, one byte past the limit refused,
  a text far past it refused before it is scanned, and an action's value
  and a For each's list alike, told once).
- `FR-AUTO-112`–`FR-AUTO-118`, `FR-AUTO-120`–`FR-AUTO-123`, `FR-AUTO-129`
  (proposed, DR-0070) — tests to come with the record's packages. The
  language (package 1): `chips_name_their_ids` in
  `src/dsl/scan.rs` (every form of the grammar read back into its
  ids; a near miss of the prefix naming nothing);
  `values_are_typed_from_the_document` in `src/dsl/check.rs` (a
  property's, a block's, and a table's chips and a row's column chip typed
  from the documents, `old(<chip>)` alike, where each fits; a chip and a
  column the documents lack told missing; a chip of another document
  typed; `v_status` no chip; anything but a chip right inside `old(…)`
  (`old( <chip> )`, `old (<chip>)`, `old()`, `old(<chip>, 1)`), and `old`
  after a `.`, refused, `old(<missing chip>)` told missing; a parameter, a
  key, and a function named as a chip refused, and no message showing a
  chip's ids; nothing at run time), `every_entry_gives_what_the_catalog_says`
  and `every_entry_takes_a_value_that_is_not_there` (`old` given a chip,
  and refused nothing, with nothing at run time), and
  `old_is_offered_and_value_never` (`old(` only behind `OFFER_OLD_CALL`,
  off until package 3; neither `old` nor a chip offered after a `.` or by
  its ids, nor a row's column after a `.` or as a key; `old.<name>` still
  completed) and `after_a_chip_its_type` in
  `src/dsl/complete.rs` (`FR-AUTO-112`, `FR-AUTO-113`,
  `FR-AUTO-123`); `chips_are_found_where_code_is` (the cases of
  `crates/planrs-automation/tests/scan-vectors.json`, which the field's
  scanner will read, package 3) and `the_scanner_never_panics` in
  `src/dsl/scan.rs`, `the_scanner_reads_chips_as_rhai_does` in
  `tests/robustness.rs` (the chips and calls of `old` the scanner finds,
  each line's, are those Rhai's own syntax tree holds, over the shared
  cases and fuzzed Rhai), and `values_in_place_are_refused_until_they_are_derived`
  in the crate's `src/lib.rs` (`FR-AUTO-114`). Then: runs, `fired`,
  conflicts, `old`, and the 32 values with chips in `src/lib.rs`, and the
  derived values in `automations.test.ts` and `automationRunner.test.ts`
  (package 2: `FR-AUTO-113`, `FR-AUTO-114`, `FR-AUTO-122`,
  `FR-AUTO-123`); `expressionDocument.test.ts` (the shared cases, round
  trip, offsets, paste), `ExpressionField.test.ts` (the list, keys,
  Escape, a value not loaded, a missing value), and
  `ExpressionField.browser.test.ts` (the caret past a chip, a problem on a
  chip, a `.` after a list's chip) (package 3: `FR-AUTO-116`,
  `FR-AUTO-117`); `AutomationsPage.test.ts` and
  `ValueTreePicker.browser.test.ts` (package 4: `FR-AUTO-118`); the
  checker's template cases, encoding and decoding text (a backslash before
  a chip, what is written as the text field writes it), the checkbox in
  `ExpressionField.test.ts`, and typing `"`, `` ` ``, and `${` in Chromium
  (package 5: `FR-AUTO-120`, `FR-AUTO-121`); an automation stored with a
  list of named values never run and listed to redo in `crates/planrs-crdt/src/tests/automations.rs`,
  `AutomationsPage.test.ts`, and `tests/postgres_repository.rs`, and a
  duplicated page's automations naming the copy (package 6: `FR-AUTO-115`,
  `FR-AUTO-129`).
- `FR-AUTO-189`–`FR-AUTO-191` (DR-0071, package L1) —
  `every_value_is_true_but_its_zero` in `src/dsl/check.rs` (each
  zero value and each other kind as `truthy` reads it, and through the
  checker, `to_run`, and the engine as the condition of `if` and of
  `choose`, an operand of `!`, `&&`, and `||`, and `truthy(…)` itself; a
  test's body of any value; a template's `${…}`; a value typed a boolean
  that may give nothing wrapped, one made a boolean left as written;
  places past wide characters and beside a `sum` given its zero), and
  `a_run_error_lands_on_the_written_text` there (DR-0071 decision 11: an
  error past an inserted `truthy(` placed on the expression as written,
  each place of a test's failing body too);
  `wrapping_counts_against_the_engines_depth` and
  `many_edits_are_written_in_one_pass` there (what the wrapping takes of
  the engine's depth refused when written; thousands of wraps in one
  pass); `a_plugin_call_read_for_truth_is_wrapped` there (a plugin's
  answer read through `truthy`);
  `truthy` in `every_entry_gives_what_the_catalog_says` and
  `every_entry_takes_a_value_that_is_not_there` (each entry run as `to_run`
  writes it; `&&` and `||` given nothing); `conditional_values` in
  `src/dsl/functions.rs` (`choose` of any value);
  `after_a_record_its_fields_then_the_functions_that_take_it` in
  `src/dsl/complete.rs` (`choose` and `truthy` offered after any
  value); `a_condition_is_any_value_and_one_that_fails_fails_the_run`
  (a duration and the `time` package at a condition's root too),
  `a_condition_the_checker_cannot_read_is_read_by_its_value`, and
  `a_refusal_on_saving_names_its_place_as_written` in `src/lib.rs`;
  "saves a condition that is any value" in `AutomationsPage.test.ts` (the
  If field asks for no boolean); and "ranks by the preferred type without
  asking for it" in `ExpressionField.test.ts` (`FR-AUTO-048`: a
  condition's suggestions giving a boolean first, its check asking for
  none).
- `FR-AUTO-153`–`FR-AUTO-157`, `FR-AUTO-162`, `FR-AUTO-166`,
  `FR-AUTO-168`, `FR-AUTO-178`, `FR-AUTO-180`, `FR-AUTO-200`,
  `FR-AUTO-201` (DR-0071, package T1; landed dark: a rule's header and
  expressions are checked as documents, `check_header` and
  `check_rule_document`, each problem in the document's positions, and
  nothing stores a rule until package P2) — in
  `src/dsl/header.rs`: `headers_read_their_events` (`FR-AUTO-153`:
  every form with chips, a field by its name and by a column chip, a value
  inside a dictionary by its keys, a table's `.added` and `.removed`,
  schedules with and without zones and durations of each form; anything
  else refused at the event with the forms an event takes; an empty
  header, an event left empty between commas, and nine events refused at
  the header; a header's scope and its rule), `a_header_is_code` (a
  template is no header),
  `an_event_written_twice_counts_once` (`FR-AUTO-154`, warned at the
  second), `a_header_names_its_own_pages_values_only` (`FR-AUTO-155`, at
  the chip; a chip the documents no longer hold missing,
  `FR-AUTO-123`), `an_event_the_value_lacks_is_refused` (`FR-AUTO-156`:
  `.added` and `.removed` of a single value, of a field, and of a value
  inside a dictionary; a field of a list property and of a single value;
  a field the entries lack, and a missing column; each at its part,
  saying the value's events), `every_takes_intervals_on_the_clock`
  (`FR-AUTO-178`: an interval dividing a day, whole days, and whole weeks
  accepted, `7 * time.minute`, `50m`, `25 * time.hour`, and
  `36 * time.hour` refused at the interval with `schedule("<pattern>")`
  offered; a zone no tz database knows refused), and
  `an_at_already_past_is_warned` (`FR-AUTO-180`: against the clock handed
  to the checker, in the `at`'s zone); in `src/dsl/scope.rs`:
  `the_change_is_read_only_in_its_scope` (`FR-AUTO-162`: in scope clean;
  out of it refused at the call naming the header that allows it, in a
  rule on another value, a formula, a schedule's rule, and a rule on two
  values; `#Tasks.added` as a member refused naming the function and the
  header, `#Meta.added` a key; in Rhai the checker does not read, at the
  `value` node; the catalog's help of the four says why they are
  functions, DR-0071's question 8), `a_part_the_value_lacks_is_refused`
  (`FR-AUTO-166`, at the call, also unread),
  `an_item_with_no_before_has_no_old_field` (`FR-AUTO-168`: items of
  `added(#X)`, `removed(#X)`, `old(#X)`, and another list refused at the
  call; a For each's item from `added(#X)` at its `item` node, also
  unread), `a_schedule_is_written_only_in_a_header` (`FR-AUTO-157`: at the
  name, in Rhai the checker reads and in Rhai it does not; a method of
  the name is none), and `rules_are_warned_of_the_clock` (`FR-AUTO-200`:
  `now`, `today`, and `time.since` compared in a rule without a schedule,
  none with one or in a formula; `FR-AUTO-201`: `today` in a rule with a
  schedule in a zone other than UTC). For those left proposed:
  `the_changes_parts_have_their_values_types` (`FR-AUTO-163`–
  `FR-AUTO-165` typed, a table's `added` and `removed` included),
  `an_items_field_is_read_as_it_was` (`FR-AUTO-167` read on the checker's
  tree through lambdas, `edited(#X)`, list functions that keep their
  items, and the For each's `item` node; run as `__old_of(item).field`
  through the engine, an old date read as a time and an item that carries
  nothing read as nothing; `item._old`, `item.__old`, and `__old_of`
  written by hand refused; the For each's item
  spelled `old(t.checked)` in text refused, `FR-AUTO-213`),
  `a_removed_item_is_never_written` (`FR-AUTO-169`: what `Rule::item_write`
  tells), and `the_change_is_offered_only_in_scope` (`FR-AUTO-170`: the
  completer's offers by scope and part, none in a formula, a schedule's
  rule, or outside a rule). `reads_are_told_at_the_grain_of_fields` in
  `src/dsl/reads.rs` (reads of entries, fields, and keys, for T2's
  `FR-AUTO-183`). Shared cases: `tests/document-vectors.json` (a lambda's
  item read as it was spelling no node, the For each's item spelled in
  text, a header). Never a panic (`NFR-AUTO-002`):
  `headers_and_rules_never_stop_the_checker` in `tests/robustness.rs`
  (seeded headers as Rhai and as documents, and documents checked,
  completed, and read in any rule).
- DR-0074's package P2 (E4a, with DR-0071's T2 and DR-0070's package 2;
  landed dark, 2026-12-06: the core and the web model read, check, run, and
  store stored shape 2, and no client writes it yet) accepts, its whole
  text evidenced while dark: `FR-AUTO-151` (`rules_are_refused_by_rule_and_part`),
  `FR-AUTO-163`–`FR-AUTO-165` and `FR-AUTO-167` (the change's values and an
  item as it was, `the_worked_examples_come_to_what_the_design_says`:
  examples 2, 4, and 8b, an entry the change added reading `old` as
  nothing), `FR-AUTO-221` (the same table test, with package P2c: examples
  8c and 8d, the items of a rule scoped to a checklist and a For each's
  item compared with `==`, found with `has`, made unique, and written as
  text by their fields alone;
  `past_the_most_items_that_carry_what_they_were_one_was_nothing` in
  `src/dsl/scope.rs`: 32,767 items carry what they were, on the
  server as in the browser, one more reads it as nothing, and unbinding
  frees their room), `FR-AUTO-171`–`FR-AUTO-173`, `FR-AUTO-197`, and `FR-AUTO-202`
  (the same table test: matching rules once, in order, one snapshot, all
  or nothing, two additions to one list, reports by rule;
  `rules_run_on_a_change_and_on_a_schedule` in `crates/planrs-crdt/src/tests/automations.rs`),
  `FR-AUTO-198` (`rules_are_refused_by_rule_and_part`), `FR-AUTO-218`
  (`values_and_when_are_derived_from_the_nodes_each_once`,
  `a_tables_values_come_from_the_stored_handles_or_ask_for_a_save`), and,
  with package P2d, `FR-AUTO-222`
  (`other_page_properties_are_unloaded_reads_and_writes_and_checked_when_gone`
  in `crates/planrs-automation/src/lib.rs`: unloaded other-page properties
  read and written, `FR-AUTO-042` schedule refusal, `FR-AUTO-122` value
  limit, `FR-AUTO-198` duplicate-write refusal, other-page blocks refused,
  and missing properties reported once checked per `FR-AUTO-123`;
  `an_automations_other_pages_are_listed_with_their_values` in
  `crates/planrs-wasm/src/expression/tests.rs`;
  `a_rule_reading_another_pages_value_is_left_to_the_device`,
  `a_rule_writing_another_pages_property_is_saved_and_left_to_the_device`,
  and `automation_handles_for_another_page_returns_only_its_properties` in
  `crates/planrs-crdt/src/tests/automations.rs`; in
  [`automationRunner.test.ts`](../../web/src/lib/app/automations/automationRunner.test.ts):
  `runs a rule reading another page’s value from that page`,
  `runs a rule writing another page’s property to that page`,
  `leaves a rule naming an unreadable or unwritable page alone without a word`,
  `reports a failed read of another page during a run and retries next time`,
  `reads each page once and keeps what it found`,
  `hides cached handles when read access is revoked and never reads unreadable pages`,
  `caches a missing property on a loaded page, reports it on analysis, and refreshes when asked again`,
  `retries a failed other-page read on the next explicit request`,
  `serializes concurrent reads of the same page without duplicate fetches`,
  and `drops the page read longest ago past the most it keeps`; and in
  [`automationHandles.svelte.test.ts`](../../web/src/lib/app/automations/automationHandles.svelte.test.ts):
  `resolves reactively inside $derived without unsafe state mutation or no-op churn`,
  `resolves sibling properties from two rules reading the same other page inside $derived`,
  `does not enter an LRU thrashing loop when a page references more than OTHER_PAGES_KEPT pages`,
  and `backs off failed background reads inside $derived instead of storming on re-renders`). The
  others it landed stay proposed until DR-0074's package P4 stores shape 2
  from the editor, each evidenced so far by: `FR-AUTO-150`, `FR-AUTO-152`
  (one schedule and no zone on `every` until T3), `FR-AUTO-182`, and
  `FR-AUTO-175` (`rules_are_refused_by_rule_and_part`,
  `missing_values_loops_and_other_pages_are_refused`,
  `the_proof_of_concepts_refusals_are_refused`); `FR-AUTO-158`–`FR-AUTO-161`,
  `FR-AUTO-183` (a formula's watched values, a value read for its truth
  watching a list's entries), and `FR-AUTO-205` (`a_formula_watches_what_it_reads_and_a_key_is_watched_inside_its_value`);
  `FR-AUTO-174` (`Problem.positions`, `RunDoc` through `run_generated`'s
  steps); `FR-AUTO-169` (a For each's item's write refused through
  `removed`); `FR-AUTO-129` (`a_copy_names_the_copy_and_its_rows`,
  `rewriteAutomationIds` from `planDeepClone`); `FR-AUTO-206`,
  `FR-AUTO-207`, `FR-AUTO-211`–`FR-AUTO-213`, and `FR-AUTO-217`
  (`rules_are_read_as_documents_and_listed_as_written`); `FR-AUTO-208` and
  `FR-AUTO-215` (`a_rule_not_understood_is_newer_or_damaged_and_never_read`,
  and the list's rows in `AutomationsPage.test.ts`); the server's schedule
  (`a_rule_on_a_schedule_runs_on_the_page_the_server_loaded` in
  `src/controller/automations_tests.rs`, `a_rule_on_a_schedule_is_projected`
  in `tests/postgres_repository.rs`); an automation of rules read only on
  the page its loader declares
  (`an_automation_of_rules_reads_only_the_page_its_loader_declared`).
- `FR-AUTO-150`–`FR-AUTO-188`, `FR-AUTO-192`–`FR-AUTO-205` (proposed,
  DR-0071, except those packages T1 and P2 accepted, above) — tests to come
  with the record's packages. The table test: `the_worked_examples_come_to_what_the_design_says`
  in the crate's `src/lib.rs` (`mod worked_examples`, with package P2:
  examples 1–5, 7, 8b–8d, and 11, a For each, all or nothing, and the
  refusals the model holds; 6 waits for T3b, and 8 with refusals R8 and
  R11 for DR-0060 stage 3), the proof of concept's worked examples (1–9,
  8b, 10a, 10b, and 11–15) and refusals (each automation, its changes and
  firings, the rules each run ran, skipped, or failed, what it wrote, and
  the problems and warnings told), carried over from branch
  `planrs-poc-scopes` (T2). A time as text (L2, `FR-AUTO-017`, `FR-AUTO-058`,
  `FR-AUTO-119`): `times_are_written_as_dates_at_midnight_else_rfc_3339`
  in `src/dsl/times.rs`, renamed `times_are_written_with_their_time`
  (`now` at midnight written `2026-12-05T00:00:00Z`; a time written to a
  date keeping its day; and, as open question 14 decides, `today`, a date
  read with `time.parse`, a date moved by whole days, and a date moved by
  an hour), and in `src/lib.rs` a template's `${now}` and `${today}` at
  midnight, `text(today)`, and a date property written into a template
  and to a text property. Package T1's evidence for the requirements it left proposed
  (`FR-AUTO-163`–`FR-AUTO-165`, `FR-AUTO-167`, `FR-AUTO-169`,
  `FR-AUTO-170`) is listed with those it accepted, below; each gains its
  run's or its field's evidence with package P2 or P3. Rules and runs (T2:
  `FR-AUTO-150`–`FR-AUTO-152`, `FR-AUTO-158`–`FR-AUTO-161`, `FR-AUTO-205`,
  `FR-AUTO-171`–`FR-AUTO-175`, `FR-AUTO-182`, `FR-AUTO-183`,
  `FR-AUTO-186`–`FR-AUTO-188`, `FR-AUTO-197`–`FR-AUTO-199`,
  `FR-AUTO-202`): `rules_are_data`,
  `a_run_reads_one_snapshot_and_writes_all_or_nothing`,
  `two_rules_setting_one_value_are_refused` (`FR-AUTO-197`,
  `FR-AUTO-198`: two rules setting one value, or a value and a value
  inside it, refused naming both; a set beside an addition refused; two
  additions to one list both kept),
  `a_run_is_reported_rule_by_rule`, and
  `a_run_error_lands_on_the_written_text` in `src/lib.rs`;
  `a_header_event_on_what_its_rules_write_is_refused` in `src/lib.rs`
  (`FR-AUTO-175`: a whole table beside a write to its rows' Tags refused,
  its Status field not; a list property's `.added` beside a write to that
  property refused; a checklist's or a table's `.added` beside a write to
  its ticks or cells allowed; `#Meta.owner.changed` beside a write to
  `#Meta.status` allowed; the narrower event suggested);
  `a_formulas_warnings_are_told_at_their_place` in `src/lib.rs`
  (`FR-AUTO-182`, `FR-AUTO-186`–`FR-AUTO-188`: an assignment reading
  another's target refused with the inlined form, its own target read as
  it was; `now` read outside a comparison, an assignment adding to the
  list it writes, a formula watching nothing);
  `a_change_runs_each_matching_rule_once`,
  `only_the_pages_own_values_start_a_run` (a table's rows added and
  removed), `a_value_inside_a_dictionary_starts_its_rule` (`FR-AUTO-205`:
  `on #Meta.owner.changed` run when the owner is replaced, given where
  there was none, or removed, and not when `#Meta.status` changes beside
  it or the owner is written with the value it holds; `old(#Meta)` in
  scope), and
  `a_merge_leaves_a_formula_as_each_device_wrote_it` (two devices ticking
  one task each offline; the merge on a device runs nothing,
  `FR-AUTO-016`) in `crates/planrs-crdt/src/tests/automations.rs`; through WASM, `automations.test.ts`
  and `automationRunner.test.ts`, the latter with `a_run_beside_the_write_reads_an_update_merged_before_it`
  (an update from elsewhere merged between a change and its run beside the
  write is read by the run, `FR-AUTO-172`, `FR-AUTO-199`). Schedules (T3:
  `FR-AUTO-176`, `FR-AUTO-177`, `FR-AUTO-179`–`FR-AUTO-181`):
  `intervals_are_aligned_to_the_clock` and
  `rules_due_tells_which_schedules_are_due` in `src/schedule.rs` (on the
  hour, at midnight, every 90 minutes from midnight, weeks on Mondays,
  every two days from 1970-01-01, a zone's midnight in winter and summer,
  the days the clocks change); until T3 (T2, `FR-AUTO-152`'s note), one
  schedule only and no zone on `every` in `rules_are_data`, and
  `a_schedule_with_no_zone_runs_in_utc` in
  `src/controller/automations_tests.rs` (`schedule("0 9 * * *")` and
  `at("2026-12-07 09:00")` naming no zone run at 09:00 UTC; an interval
  on DR-0064's anchor);
  `schedules_due_in_one_minute_make_one_run`,
  `missed_schedules_run_each_of_their_rules_once`, and
  `the_status_tells_each_schedule` in `src/controller/automations_tests.rs`;
  `several_schedules_are_projected_once` in `tests/postgres_repository.rs`.
  Time in formulas (T3b: `FR-AUTO-184`, `FR-AUTO-185`, `FR-AUTO-203`,
  `FR-AUTO-204`): `a_stored_update_recomputes_a_formula` in
  `src/controller/automations_tests.rs` (`FR-AUTO-204`: two devices'
  offline updates each writing Progress 50, stored one after the other,
  leaving 100; a formula that reads neither its own target nor the time
  recomputed, writing nothing after the device's own run; a formula
  reading its own target (`else { #Priority }`), one reading `now` or
  `today`, and one reading another document not recomputed; the
  recomputation reading the stored document after the update; the
  server's write running nothing; an author who can no longer write
  recorded as failed);
  `a_formula_reading_today_runs_at_midnight_utc` and
  `a_wake_up_fires_once_at_its_minute` in
  `src/controller/automations_tests.rs` (each comparison shape; the minute
  after for a strict comparison; an instant inside a minute, 10:00:30,
  firing at 10:01 for `<=` and `<` alike; computed again when a value
  changes, not again for the same instant; none while a value gives
  nothing); `wake_ups_are_kept_and_claimed_once` in
  `tests/postgres_repository.rs`; nine comparisons refused in
  `a_formulas_warnings_are_told_at_their_place`. The editor (T4:
  `FR-AUTO-192`–`FR-AUTO-196`): `AutomationsPage.test.ts` (the mode chosen
  at creation, a rule's group and its events, moving rules with the focus
  kept and the order said once, a formula's "Runs when", a formula turned
  into rules) and `ValueTreePicker.browser.test.ts` in Chromium (an event
  picked with its kind and field); running app ("Feature tour"): a rule on
  a checklist's ticks and a formula of progress built, saved, and run.
- `FR-AUTO-206`–`FR-AUTO-220` (proposed, DR-0074) — evidence with the
  record's packages. Package E1 (evidence, no requirement; landed dark):
  in `planrs-richtext`, the expression format's fixtures
  (`fixtures/expression/v1/`: each input read as a document, newer, or
  damaged, its tree, its canonical XML, and its ProseMirror JSON) in
  `crates/planrs-richtext/tests/expression_fixtures.rs`, and in `crates/planrs-richtext/tests/expression.rs` input past
  32 KiB refused unread, deep input on a 64 KiB stack, linear reading,
  never-panic, and the field's JSON read as the canonical document; in
  `crates/planrs-automation`, the shared vectors
  (`tests/document-vectors.json`: one document, one Rhai; every span and
  node's position; the exact-range problems of `FR-AUTO-212` and
  `FR-AUTO-213`; each paste's import, `FR-AUTO-220`'s refusal included)
  and `document.rs`'s tests (`generated_rhai_is_checked_and_run`,
  `problems_and_errors_land_on_the_document`,
  `nodes_and_code_agree_exactly`, `import_gives_the_document_back`,
  `the_limits_count_the_document`), the scanner's new kinds in
  `tests/scan-vectors.json` and `the_scanner_reads_chips_as_rhai_does`,
  and in `tests/robustness.rs`
  `documents_and_pastes_round_trip_without_stopping_anything` and
  `import_and_the_check_walk_their_text_once`. Package E2 (evidence, no requirement; landed dark): in
  `document.rs`'s tests, `a_document_is_checked_in_positions` (the
  limits first, a problem in text and at a node, a missing value at its
  node, a two-way problem told once, the values from nodes),
  `a_document_is_completed_at_a_caret` (the caret's place, offers in
  positions, in a text value's `code` too),
  `run_errors_land_on_the_document` (decision 9's four steps: over
  several lines, after a character of two UTF-16 units, after the
  `truthy(…)` the run writes, after a carriage return that ends a `//`
  comment, after a template's `\${`, inside a text value's `code`; a
  document whose nodes and Rhai disagree not run),
  `a_templates_code_keeps_to_its_interpolation`,
  `an_item_name_is_an_ascii_name_or_refused`, and
  `import_is_bounded_before_it_reads`; `places.rs`'s
  `rhai_places_past_its_quirks`; in `tests/robustness.rs`,
  `rhai_places_characters_as_its_tokenizer_does` (Rhai's syntax tree)
  and `import_and_the_check_cost_a_bounded_multiple_of_their_text`; in
  `planrs-richtext`'s `crates/planrs-richtext/tests/expression.rs`,
  `many_attributes_cost_their_bytes`,
  `the_fields_json_is_bounded_before_it_is_read`, and
  `a_code_of_a_characters_escape_is_the_character`; the WASM exports in
  `crates/planrs-wasm/src/expression/tests.rs` (the canonical document returned when it
  differs) and `web/src/lib/api/expressionDocuments.test.ts` (each
  export called once). Package E3a (evidence for `FR-AUTO-209`,
  `FR-AUTO-210`, `FR-AUTO-214`, `FR-AUTO-219`, `FR-AUTO-220`, which stay
  proposed until the flip mounts the field; landed dark; no shape-1
  interim, as legacy data is reseeded): in `document.rs`'s tests
  `compile_refusals_land_on_the_document`,
  `run_errors_land_at_the_edges`, `a_caret_at_edges_is_placed`,
  `the_overlap_rule_keeps_other_problems`,
  `an_edge_with_no_code_before_it_faults_the_template`,
  `messages_name_values_by_their_labels`, and
  `a_completion_counts_the_limits_first`; `places.rs`'s
  `rhai_line_column_inverts_rhai_index`; in `tests/robustness.rs`,
  `rhai_places_characters_as_its_tokenizer_does` with every quirk case
  compiled; `crates/planrs-wasm/src/expression/tests.rs` (labels, limits, canonical,
  `expressionRhai`); in `web/src/lib/components/app/automations/`,
  `expressionSchema.test.ts` (every vector's document held at the core's
  positions, each paste's import), `expressionDocumentEditor.test.ts` (one
  check a change, the canonical document in the same undo step, problems
  on a node, on text, at the end, and on the whole field, `FR-AUTO-210`;
  `@` in code only; `user("<id>")`, a value's name, and `old(` around a
  value lifted as typed and undone in one step, never while composing,
  `FR-AUTO-214`; paste of Rhai, `FR-AUTO-209`; of a copied fragment,
  `FR-AUTO-219`; of text holding a character XML forbids, `FR-AUTO-220`),
  `ExpressionDocumentField.test.ts` (findings after a pause in one polite
  region, a refused paste said, Enter never picking while composing), and
  `ExpressionDocumentField.browser.test.ts` (in Chromium: the vectors'
  nodes at the core's positions, lifting undone, real paste and copy
  events, marks as lines); `web/src/lib/api/expressionDocuments.test.ts`. Package E4 (`FR-AUTO-206`–
  `FR-AUTO-208`, `FR-AUTO-211`–`FR-AUTO-213`, `FR-AUTO-215`,
  `FR-AUTO-217`, `FR-AUTO-218`, with DR-0070's package 2 and DR-0071's
  T2): shape 2 stored, derived, and run, targets by ids, a document not
  understood kept and never run as newer or damaged, the limits on the
  document, a node in text and text spelling a node refused, in the
  crate's `src/lib.rs`, `crates/planrs-crdt/src/tests/automations.rs`, and `automations.test.ts` through
  WASM. DR-0070's package 5 (`FR-AUTO-216`): a text value stored as a
  template, in `ExpressionField.test.ts` and the crate's `src/lib.rs`.
  The spike's evidence, before E1: a Rust spike (a document generated,
  checked, and run; a problem in text and at a node, and a run error
  after a `truthy(…)`, mapped to positions; a node in a string found;
  import giving the document back), which E1 deleted, its cases taken
  over by `document.rs`'s tests, and
  `expressionDocument.spike.test.ts`
  (the field's ProseMirror JSON to the document and back, through a
  Tiptap editor, with the positions the Rust spike computes), which E3
  deletes.
- `FR-AUTO-229`–`FR-AUTO-237` (DR-0076, DR-0077) — `rules_ui_layout_is_bounded_and_ignored_by_check_and_run`,
  `rules_flow_graph_is_bounded_rewritten_and_ignored_by_check_and_run`,
  and `rules_call_action_checks_plugin_command_and_binds_answer`
  in `crates/planrs-automation/src/lib.rs` (bounded `ui` and `flow`
  validation, unknown version/subfield refused as `Newer`, out-of-bounds/
  empty/overlong/excess/oversize refused as `Damaged`, identical analysis/
  listing/run with or without `ui`/`flow`, `doc`/`row` UUIDs inside `flow`
  rewritten by `rewrite_ids`; shape-2 `RuleAction::Call` checking
  plugin commands with call-action scope, binding `as` per rule, and
  lenient `analyze_stored`); `web/src/lib/models/automations/flowGraph.test.ts`
  (Graph-First explicit nodes & edges with immutable IDs, 0px movement and
  0 unrelated edge changes on add/connect/disconnect/splice, type-filtered
  operators excluding `is_empty`/`is_set` from non-emptyable types,
  math/`clamp`/string/aggregation/Plugin Query catalogs, `spawnValueForPort`,
  atomic `ConditionNode` and `AND`/`OR`/`NOT` `LogicGateNode` wiring,
  `canConnectPorts`/`connectPorts`/`disconnectEdge` cycle & port checks,
  `FR-AUTO-236` bidirectional type-constrained `insertableStepsBetween`/
  `insertableStepsForTypes`/`insertStepOnEdge` across unified `When` (`bool`),
  data, and plugin-query wires, legacy `exec`-to-`bool` migration, exclusive vs
  shared multi-trigger reachability gating,
  read-only `removed` loops, 20px `FLOW_GRID_SIZE` snapping & non-overlapping
  layout with 0px port drift, loop container sizing, bezier paths,
  `graphProblems` completeness checks, and `ruleNodeMap` problem mapping);
  `web/src/lib/models/automations/flowRoundTrip.test.ts` (real Rust WASM canonical XML,
  one-way `compileFlowToRules`, lossless `StoredRules.flow` persistence via
  `WasmCrdtDocument` preserving unconnected draft blocks, unified `When`
  (`bool`) topologies including `Trigger -> Condition -> Set`, `AND(Trigger,
  Condition) -> Set`, `OR(Trigger 1, Trigger 2) -> Set`, `Trigger -> Condition
  -> NOT -> Action`, and custom fan-out without code-to-graph reconstruction,
  one-time legacy shape-2 import, Cron + Value Source + atomic Condition +
  Match All `AND` gate + Set Value, nested boolean trees `(A && B) || C` /
  `!(A || B)` / `!(A)`, spliced bidirectional `string_op`/`math`/`clamp`
  transforms, converging shared multi-trigger and independent exclusive
  branches, calm new-flow `visibleFlowProblems` onboarding, value/column/
  dict/schedule triggers, Filter Rows + all 16 column aggregations, For-Each,
  Templates, lossless pre-existing If/Else Value, Clear `()`, scheduled Plugin
  Queries with typed argument ports & record field extraction + Plugin Calls
  with `as` bindings, Formula mode, lossless multi-statement Rhai fallback, and
  Tidy);
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts` (palette
  context filtering + Plugins group, zero `Rule 1`/`Rule 2`/`+ Add rule`
  chrome, zero floating `.flow-add-step-btn` buttons, `removed()` read-only
  loop badge, roving-tabindex spatial arrow navigation, Canvas single-key
  shortcuts `1`–`8`/`F`/`T`/`+`/`-`/`0`/`Delete` & corner `.flow-tool-key`
  keycaps, interactive port wiring, input-port pull-to-spawn `Connect a value`
  popover, bidirectional `+` wire splicing, 20px magnetic grid snap with `Alt`
  bypass, single non-redundant `Tidy` control, and `FR-AUTO-235` remote
  pointers, selection rings, local pointer/view publishing, and unfollow on
  manual pan/zoom/arrow navigation);
  `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts` (real
  Chromium verification of `<= 1.5px` multi-port wire & `+` splice alignment,
  `<= 1.5px` pixel vertical center alignment across topbar buttons, inspector
  `.secondary.small` icon buttons, and bottom Block Add Bar icons+labels,
  amber/yellow computed RGB stroke on active `Condition` / `When` (`bool`)
  wires, hover/touch/focus-only `.flow-edge-actions` visibility (`opacity: 0`
  and `pointer-events: none` at rest), zero floating `.flow-add-step-btn` and
  zero `.flow-edge-exec` paths, distinct computed RGB colors between `text` and
  `number` Value cards & wires with per-type SVG markers, strictly 1 `Tidy
  layout` button, zero `Rule 1` chrome, zero `Available Data` / `If / Else`
  authoring on `Set Value`, zero accidental text selection during pointer drag,
  and calm new-flow onboarding);
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (WASM-checked save with persisted `flow`, wire-first `Connect a value…` and
  inline template value insertion into `TemplatePillInput`, lossless
  pre-existing If/Else Value display + `Simplify to single value`, collapsible
  Rhai & Diagnostics drawer, Tidy, failed Save validation summary, Formula to
  Rules conversion, `FR-AUTO-033` read-only mode, Stage 3 Column Aggregate +
  scheduled Plugin Query & Plugin Call, and `FR-AUTO-235` presence strip,
  Follow/Stop following, and cleanup);
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.usability.test.ts`
  (56 end-to-end real-DOM + real-WASM adversarial usability scenarios
  covering type-mismatch guardrails, wire-first `Connect a value` strictly
  filtering recommendations to compatible values and omitting `Available Data`
  and `If / Else` authoring on `Set Value` / `Add to List`, target-switch literal
  reconciliation, `FR-AUTO-162`–`168` out-of-scope change functions,
  `FR-AUTO-169` read-only `removed()` loops, nested `For-Each` and in-loop
  Plugin Call refusals, `FR-AUTO-198` cross-rule target collisions,
  `FR-AUTO-175` circular self-loop conflict diagnostics via
  `crdt.automationConflicts`, `FR-AUTO-133` Plugin Call/Query value-trigger
  refusal & scheduled save, `FR-AUTO-042` schedule cross-page refusal,
  empty/partial Condition / Filter Rows / Plugin Call save guards with
  jump-to-node focus, hostile & arbitrary Rhai lossless round-trip,
  `MAX_EVENTS`/`MAX_RULES` limits, multi-step Filter + Aggregate + Template
  pipelines, `For-Each` over `edited()` with `old()` + lossless pre-existing
  `If / Else` + `Append`, live Formula auto-watch updates & conversion, 20px
  grid snap pointer drag keeping Inspector open + Tidy, keyboard-only
  navigation + narrow viewport dialog + `FR-AUTO-033` read-only immutability,
  upstream Transform deletion, `FR-AUTO-235` adversarial awareness scenarios
  `3a`–`3e` (malformed/hostile payloads, multi-collaborator node selection with
  error badges, switch/close/departure cleanup, Follow/unfollow on manual
  gestures, and read-only awareness), `FR-AUTO-236` bidirectional
  type-constrained wire insertion `4a`–`4f`, live Cron + Value Source / atomic
  Condition / nested `AND`/`OR`/`NOT` round-trips `5a`–`5b` over unified `When`
  wires, multi-trigger shared-vs-exclusive branch gating & zero Rule chrome
  `6a`–`6d`, `FR-AUTO-234` calm new-automation onboarding `7a`–`7b`, and
  `FR-AUTO-231`/`FR-AUTO-233`/`FR-AUTO-234`/`FR-AUTO-237` DR-0077 Graph-First
  suite `8a`–`8m`: 0px card shift on add/connect/disconnect/splice, `+`
  splicing preserving sibling triggers and `When` wires, zero floating `+ Add
  step` canvas buttons, wire-first input creation via `Connect a value` with
  shared-branch gating, 20px grid snap + `Alt` bypass, Canvas shortcuts,
  Plugin Query + Plugin Call scheduled flow, single non-redundant `Tidy`
  button, roving-focus Delete & native `<dialog>` shortcut isolation,
  click-to-connect on any data input port plus calm `+ Plugin` empty state,
  IME-safe Name `Enter` rename without submit/errors, strictly 1 trigger per
  Trigger block, and wire-drop-to-empty-space contextual block creation);
  `web/src/lib/components/app/automations/AutomationsPage.test.ts`
  (`.automations-page.flow-open` mounting `AutomationFlowEditor`);
  `web/src/lib/collab/awareness.test.ts` and
  `web/src/lib/app/page/presence.svelte.test.ts` (`FR-AUTO-235` flow pointer,
  selection, and viewport awareness validation, deduplication, throttling,
  and automation-scoped cleanup).
- `FR-AUTO-238`, `FR-AUTO-239` — checklist entry append checking, cycle
  detection, and execution in `crates/planrs-automation/src/lib.rs` and
  `crates/planrs-crdt/src/tests/automations.rs` (`automation_appends_entry_to_page_checklist`),
  `nth(list, index)` catalog & runtime tests in
  `crates/planrs-automation/src/dsl/catalog.rs`,
  `crates/planrs-automation/src/dsl/functions.rs`, and
  `crates/planrs-automation/src/dsl/check.rs`; end-to-end flow graph
  compilation, real Rust WASM analysis, and live `WasmCrdtDocument` execution
  in `web/src/lib/models/automations/flowRoundTrip.test.ts` (`FR-AUTO-238` checklist
  append with `{ label, checked }` record block & wrong-shape rejection,
  `FR-AUTO-239` `Get List Item` `nth(0)` + `Object Transform` `list.map` &
  `extract`, 2-output Condition `Match`/`Not match` merge, converging
  trigger-fork diamond OR merge in 1 schedule, and list/checklist
  `contains`/`any`/`all`); `web/src/lib/models/automations/flowGraph.test.ts` (first-use
  Tidy column/row placement, steep-wire 18px horizontal lead-in stub, and
  `errorHighlightsForGraph` red block/arrow targeting); and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (Save confirmation feedback, hover-only wire data tooltips, and red
  error-specific block & arrow focus).
- `FR-AUTO-240`–`FR-AUTO-243` (DR-0078) — Rust unit tests in
  `crates/planrs-automation/src/lib.rs` (structured `If`/`else` actions,
  acyclic `RuleFunction` + `Invoke`, static refusal of direct & mutual
  recursion, unknown functions, excess expansion, and `Invoke` in formulas or
  `For-Each`, transitive schedule/plugin/shared-trigger scope enforcement,
  run-once-per-snapshot execution on diamonds & multi-trigger calls, refined
  `FR-AUTO-198` conflict checks, `rewrite_ids` inside `functions` & `If`, and
  Rhai `listing_with` emitting `fn` + `on` + `if`/`else`); end-to-end Graph-First
  flow compilation, real WASM analysis, and `WasmCrdtDocument` execution in
  `web/src/lib/models/automations/flowRoundTrip.test.ts` (single trigger forked into two
  conditions & two actions under ONE `on` rule, 2-out `Condition` `Match`/`Not
  match` writing different targets as `if`/`else`, two triggers with differing
  conditions converging on one shared `Set`/`Append` branch extracted as
  `fn branch_1()` passing `FR-AUTO-198` and running once per snapshot, and
  legacy decompilation of `If` & `functions`).
- `FR-AUTO-244`–`FR-AUTO-247` — `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (omitted `Flow` chip next to `Enabled`), `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`
  (floating hover/touch-hold card delete pill above cards, animated directional
  progress-bar SVG wire gradients with pause/play control and
  `prefers-reduced-motion: reduce` static fallback, filled flow-control/output
  vs hollow data-input port classes,
  and inline field-name editing on Compose cards), `web/src/lib/models/automations/flowGraph.test.ts`
  (explicit condition operator labels, per-field Transform output ports,
  persistent topmost Compose drop-in port creating linked fields below, and
  branch-grouped exclusive-then-shared Tidy row ordering with each trigger in
  column 0 sharing its row only with its connected control-flow counterpart(s)
  and keeping every column on a trigger's row clear of other triggers,
  unrelated branches, and data/value/transform nodes across single- and
  multi-trigger graphs), and `web/src/lib/models/automations/flowRoundTrip.test.ts` (real WASM
  typechecking and compilation of multi-field Transform outputs and Compose
  Object / List blocks).
- `FR-AUTO-248` (DR-0079) — Rust unit and CRDT execution tests in
  `crates/planrs-automation/src/lib.rs` and `crates/planrs-crdt/src/tests/automations.rs` (allowing same-rule
  in-place updates on properties and checklists without re-triggering under
  `FR-AUTO-013`, refusing cross-rule watch/write cycles inside one automation
  and cross-automation conflicts `FR-AUTO-064`, and whole-checklist `Set`
  replacement updating entries in place, growing, shrinking, clearing, and
  refusing wrong shapes/foreign views); end-to-end flow graph & WASM tests in
  `web/src/lib/models/automations/flowRoundTrip.test.ts` and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.usability.test.ts`
  (checking all checklist entries via `#Checklist -> Update Object (checked:
  true) -> Set Value (#Checklist)` and via `For Each`, plus cross-rule conflict
  blocking Save).
- `FR-AUTO-249` — `web/src/lib/components/app/automations/AutomationsPage.test.ts`
  (Edit/View button always rendered for shape-2 flow automations and no
  dev-only preview toggle rendered) and
  `web/src/lib/app/automations/automations.svelte.test.ts` (new automations always create
  a `rules` draft for the visual flow editor regardless of build mode, while
  existing legacy shape-1 automations open in `draft`).
- `FR-AUTO-250` — `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (single persistent Save `<button>` smoothly transitioning background, border,
  text color, and width over `1s` respecting `prefers-reduced-motion`, turning
  green with `Saved`, surviving snapshot refresh without premature reset, and
  reverting to idle; inline `.flow-ref-chip` reference rendering for `#` tokens
  and compact `checklist` badges on cards; simplified inspector panels omit
  `Outgoing Wires` clutter and use the shared `Select` control with
  `.select-chevron`).
- `FR-AUTO-251`, `FR-AUTO-252` — `web/src/lib/models/automations/flowGraph.test.ts`
  (`isTypeCompatible` accepting `{ lat, lng }` records and dictionaries for
  `coordinates`/`place` while rejecting wrong shapes, `compatibleDataPillsForPort`
  and `valueCreateOptionsForPort` strictly filtering recommendations and
  creation options for `place`, `record`, `dict`, `list`, `object_transform`
  source, primitive types, and non-literal types without falling back to
  `string`, and `flowTypeLabel` / `compactTypeLabel` rendering concise
  technical type names (`string`, `int`, `float`, `bool`, `date`, `user`,
  `url`, `page`, `place`, `color`, `dict`, `object`, `entry`, `checklist`,
  `[]<item>`, `any`, `null`));
  `web/src/lib/models/automations/flowRoundTrip.test.ts` (real WASM check passing for a
  spawned `{ lat, lng }` Place block wired into a `weather.current(at: place)`
  Plugin Query); `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`
  and `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (dragging from `at place` and primitive ports recommends only compatible
  values and creates a `{ lat, lng }` Place block with `lat`/`lng` ports and
  decimal inputs, multi-port Transform / Plugin Query / Record cards omit
  redundant header type chips, and popovers/palettes use compact type chips
  without verbose clipped `{ code: … }` labels); and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.usability.test.ts`
  (type-filtered `Connect a value` scenarios excluding incompatible pills).
- `FR-AUTO-253`, `FR-AUTO-254` — Rust unit tests in
  `crates/planrs-automation/src/lib.rs`
  (`rules_flow_graph_accepts_map_list_and_rejects_nested_loop_containers`,
  validating `StoredFlowGraph` persistence and JSON round-trip for top-level
  `map_list` containers with `loop_start`, transform, and `loop_end` child
  nodes referencing `parentLoopId`, and rejecting nested `for_each`/`map_list`
  containers and non-loop `parentLoopId` references in
  `crates/planrs-automation/src/model.rs` `validate_flow` and
  `web/src/lib/models/automations/rulesDraft.ts` `sanitizeFlowGraph`); frontend graph and
  WASM round-trip tests in `web/src/lib/models/automations/flowGraph.test.ts` and
  `web/src/lib/models/automations/flowRoundTrip.test.ts` (anchored non-deletable
  `Loop Start`/`Loop End` creation, legacy `For Each` hydration synthesis and
  execution chain wiring, dynamic item field/column outputs derived from the
  wired list schema without hardcoded shapes, `Map List` identity wire and `+`
  wire splicing, dynamic `Result` typing, canonical `.map(|<item>| <body>)`
  compilation, and real WASM analysis round-trip); and UI tests in
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts` and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`.
- `FR-AUTO-255` — `web/src/lib/models/automations/flowGraph.test.ts` (deduplicated
  `graphProblems` per `(nodeId, message)`) and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (no redundant save-blocking banner, contextual errors on offending nodes/ports
  and their inspector, single deduplicated list in `Rhai & Diagnostics`, and
  activating `Fix N issues` focusing/selecting the first affected node or
  opening `Rhai & Diagnostics` when unanchored).
- `FR-AUTO-256` —
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts` and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (workspace-`Canvas`-aligned pan/zoom gestures and floating zoom/fit controls;
  Undo/Redo toolbar controls and `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`, `Ctrl+Y`
  history over graph edits with drag-move coalescing and input-focus guards).
- `FR-AUTO-257` —
  `web/src/lib/models/automations/flowGraph.test.ts` (top-level `plugin_query`
  exposing `When` (`gate`) above `arg:0..N` while `map_list`-scoped
  `plugin_query` omits `gate`, `canConnectPorts` enforcing `FR-AUTO-133`
  schedule-only triggers on `plugin_query.gate`, `droppableStepsForPort`
  offering `Plugin Query` on `bool` wire-drops, `upstreamTriggerIds`,
  `compileFlowWithMap` inheriting/merging `When` guards and routing
  `Trigger -> Plugin Query -> downstream` execution, `computeTidyPositions`,
  and lossless `serializeFlowGraph`/`deserializeFlowGraph`),
  `web/src/lib/models/automations/flowRoundTrip.test.ts` (real WASM check and
  round-trip of guarded `When -> Plugin Query -> Set Value` flows), and
  `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (Chromium canvas verification of `Plugin Query` `When` port wiring).
- `FR-AUTO-258`, `FR-AUTO-259` —
  `web/src/lib/models/automations/flowGraph.test.ts` and
  `web/src/lib/models/automations/flowRoundTrip.test.ts` (Text template block
  persistent topmost `+ Drop input` (`input:__add__`) creating inline-nameable
  `input:<id>` ports, live rename propagation, unused input auto-pruning vs
  referenced-unwired diagnostics, canonical `<template>` XML and Rhai backtick
  compilation with real WASM check, and lossless `StoredFlowGraph` round-trip);
  `web/src/lib/components/app/automations/flow/TemplatePillInput.test.ts`
  (single continuous ProseMirror rich-text editor, atomic inline `#Reference`
  chips, `#` filter-as-you-type autocomplete with keyboard Arrow/Enter/Tab/Escape
  and IME safety, live rename redraw, Backspace/remove button, legacy `ref`/`expr`
  compatibility, inline `pills` mode, and read-only mode); and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  and `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (end-to-end canvas wire-drop to `+ Drop input`, inline rename, and `#Reference`
  rich-text editing in Chromium).
- `FR-AUTO-260` —
  `web/src/lib/models/automations/flowGraph.test.ts` (`canConnectPorts`
  returning `{ ok: true, noop: true }` and `connectPorts` returning the exact
  unchanged graph on duplicate connections to `Compose` `field:__add__`,
  `Text template` `input:__add__`, `Map List` `pass:__add__`, `Logic Gate`
  `in:*`/`in:add`, `When` `gate`, and exact existing port pairs while
  preserving explicit wiring to distinct named ports like `Math.left` +
  `Math.right` or `Compose.field:f2`);
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  and `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (verifying zero duplicate ports/arrows, zero rejection notice banner, and zero
  redundant undo history entries on duplicate wire drops).
- `FR-AUTO-261`–`FR-AUTO-265` (DR-0087) —
  - Rust unit and CRDT tests in
    `crates/planrs-automation/src/tests/worked_examples.rs` (recursive
    `map_list` nesting with `map_input` nodes up to `MAX_FLOW_NESTING_DEPTH`,
    cycle and depth-overflow rejection, `for_each` flow-node rejection, and
    whole-table `Set` checking, conflict analysis, and `Write::replace_table`
    execution) and `crates/planrs-crdt/src/tests/tables.rs` (atomic in-place
    whole-table replacement preserving row IDs, appending new rows, removing
    surplus rows, clearing with `[]`/`null`, and refusing unknown columns or
    over-limit rows).
  - Frontend pure model & round-trip tests in
    `web/src/lib/models/automations/flowGraph.test.ts` and
    `web/src/lib/models/automations/flowRoundTrip.test.ts` (compact `Map List`
    card geometry, shape-gated expand predicate, recursive `Map inside Map`
    compilation with unique lambda aliases, `+ Drop input` / `map_input`
    pass-through compilation/deduplication/pruning/diagnostics, pure
    `If / Else` (`conditional`) transform typing & compilation, whole-table
    `Set Value` targeting, retiring `for_each` from addable kinds, and legacy
    `ForEach` hydration to `Map List` → `Set Value`).
  - Component & Chromium browser tests in
    `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`,
    `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
    `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`,
    and `web/src/lib/app/workspace/demoWorkspace.test.ts` (Hero expand/collapse,
    accessible `<nav aria-label="Map scope">` breadcrumbs, `Escape`/`Back` stack
    pop with camera restore, shape-gated `aria-disabled` Open control, separate
    pass-through Input blocks, pure `If / Else` wiring, scope-aware
    Undo/Diagnostics/Presence, and reseeded gallery automations).
- `FR-AUTO-266` —
  `web/src/lib/models/automations/flowGraph.test.ts`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  and `web/src/lib/app/workspace/demoWorkspace.test.ts` (verifying that
  `Update Object` / `Compose Object` / `Compose List` fields cannot hold hidden
  inline values behind unwired ports, that `deserializeFlowGraph` and
  `flowLegacyHydrator` materialize legacy inline literals/refs into visible
  wired `ValueSourceNode` blocks inside both root and `Map List` scopes, that
  `TransformObjectForm` connects/creates canvas blocks instead of inline
  values, and that Automation 3's seeded `Update { checked }` visibly wires a
  `true` value block into `checked`).
- `FR-AUTO-267` (DR-0089) —
  `web/src/lib/models/automations/flowGraph.test.ts`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`, and
  `web/src/lib/app/workspace/demoWorkspace.test.ts` (root-canvas `When`/`Then`
  ports on `Plugin Query`, all `Transform` kinds, `Map List`, and `If / Else`
  with its predicate port labeled `Condition` while unwired `Value` blocks and
  `Map List` interiors stay exempt; strict `When` → `Then` DAG compilation with
  common-anchor `Condition` → `AND`/`OR`/`NOT` gates, pure-transform diamond
  inlining, formula-mode transform chaining, and removal of implicit
  `Plugin Query` data-wire execution; live diagnostics for missing `When`
  ancestry and out-of-order producer-to-consumer data reads; wire-drop,
  `+` splice, and Tidy spine alignment; legacy `hydrateFlowGraph` /
  `deserializeFlowGraph` causality migration with lossless round-trip; and
  strictly causal seeded gallery automations).
- `FR-AUTO-268` (DR-0090) —
  `web/src/lib/models/automations/flowGraph.test.ts`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.usability.test.ts`,
  and `web/src/lib/app/workspace/demoWorkspace.test.ts` (writable root-canvas
  page reference blocks exposing `When`/`Set`/`Then` plus `Add item` on
  appendable lists and checklists in rules mode, staying pure reads when unwired
  and compiling as atomic causal `Set`/`Append` actions when wired, omitting
  standalone `Set Value`/`Add to List` from creation menus, and migrating legacy
  `Set Value`/`Add to List` flows cleanly onto reference blocks).
- `FR-AUTO-269` (DR-0090) —
  `web/src/lib/models/automations/flowGraph.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`, and
  `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (automatic `Then` → `When` causality connection on data wires, wire drops, and
  wire splices between causal blocks including reference write gates; permitting
  `When` forks and merges while strictly refusing backward `When` loop wires in
  direct, reverse-drag, bridged, and auto-connect paths).
- `FR-AUTO-270` (DR-0090) —
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`, and
  `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (keyboard-only editing: `Enter` on a focused block focuses `FlowInspector`'s
  first interactive control, `Escape` inside `FlowInspector` returns focus to
  the selected canvas block card for continued Arrow navigation, and active-card
  port tabbing keeps keyboard traversal focused).
- `FR-AUTO-271` (DR-0090) —
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts` and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (categorized, sorted toolbar and `+` block-creation menus with direct
  installed plugin queries, plugin calls, and writable page references).
- `FR-AUTO-272` (DR-0091) —
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts` and
  `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (`Map List` and `Filter List` card titles omitting duplicate `Map`/`Filter`
  prefixes and read-mode value cards displaying the `Read Value` eyebrow).
- `FR-AUTO-273` (DR-0091) —
  `crates/planrs-automation/src/tests.rs` (persisted `filter_list` sub-canvas
  validation and depth enforcement),
  `web/src/lib/models/automations/flowGraph.test.ts`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`,
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`,
  and `web/src/lib/components/app/automations/flow/FlowCanvas.browser.test.ts`
  (`Filter List` Hero sub-canvas, `Each item` entry, mutually-exclusive `Keep`
  and `Discard` exit ports compiling to `.filter(|item| pred)` /
  `.filter(|item| !(pred))`, pass-through inputs, recursive nesting with
  `Map List`, and lossless migration from legacy `filter_rows`).
- `FR-AUTO-274` (DR-0091) —
  `crates/planrs-automation/src/tests.rs` (`concurrency` serialization, default,
  and unknown-value rejection), `src/controller/automations_tests.rs` (server
  scheduled `single` FIFO queuing, `parallel` concurrent runs, and
  `abort_previous` cancellation without stale writes),
  `web/src/lib/app/automations/automationRunner.test.ts` (client async runner
  `single` FIFO queue, `parallel`, and `abort_previous`), and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`
  (editor control and round-trip persistence).
- `FR-AUTO-275`–`FR-AUTO-281` (DR-0093) —
  `crates/planrs-automation/src/tests/plugins.rs`,
  `crates/planrs-crdt/src/tests/automations.rs`,
  `src/controller/automations_tests.rs`,
  `tests/postgres_repository/automations_mentions.rs`,
  `web/src/lib/models/automations/flowRoundTrip.test.ts`,
  `web/src/lib/models/automations/flowGraph.test.ts`,
  `web/src/lib/components/app/automations/flow/FlowCanvas.test.ts`, and
  `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts`.
- `FR-AUTO-058`, `FR-AUTO-059` — `dates_are_times_with_durations_between_them`
  in the crate (through the real engine and the writes) and the tests of
  `crates/planrs-automation/src/dsl/` (every time and duration
  method and layout token, `??`, `if`, `choose`, object literals and
  partial fits, and each catalog entry's declared types against what the
  engine gives).
- `FR-AUTO-056` — `a_list_and_a_dictionary_fire_on_what_they_get_and_lose`
  in the crate; `changeKinds` in `automations.test.ts`.
- `FR-AUTO-057` — changing a value in `AutomationsPage.test.ts`.
- `FR-AUTO-051`, `FR-AUTO-080`, `FR-AUTO-093`, `FR-AUTO-095`,
  `FR-AUTO-096` — `web/src/lib/models/automations/valueTree.test.ts` (the tree under
  "This page", a value that holds more picked and expanded, two values of
  one name, each node's type and value, the nodes shown and their place,
  a search keeping each match's holders expanded, the path to a value) and
  `automationValues.svelte.test.ts` (a dictionary's entries, a row's cells,
  a checklist's entries and their fields in the tree, with what each holds
  now). `FR-AUTO-051`, `FR-AUTO-057`, `FR-AUTO-080`, `FR-AUTO-090`,
  `FR-AUTO-093`–`FR-AUTO-097` —
  `web/src/lib/components/app/automations/ValueTreePicker.browser.test.ts` in
  Chromium (`bun run test:browser`): a modal dialog with the page inert
  and not scrolled under it; the preview of the node in focus; Up, Down,
  Right, Left, Home, End, Enter, and type-ahead; a search showing a
  match's holders and its clearing restoring the expansion; the Pick
  button and Enter picking; Escape and Close picking nothing and focusing
  the opener; a variable's own node in focus when it is changed; nothing
  of a view of another page's checklist in the tree. Picking through the
  tree in `AutomationsPage.test.ts`.
- `FR-AUTO-098` — `web/src/lib/components/app/view/ViewBlockPreview.test.ts`
  (an entry, its tick, its label, a row, and a cell marked, changing the
  mark reading nothing again; no mark draws the block as before; an entry
  or a row past what is drawn marking the line of how many more, a cell of
  a column past them its row; more entries and rows when asked; the
  entries the page holds given; a held cell redrawn when its value changes,
  with no placeholder and nothing read), `ViewBlockPreview.arbitrary.test.ts`
  (arbitrary entries, limits, marks, and held values never throw),
  `viewPreviews.test.ts` (a held row drawn from what is held, an empty path
  as its title, the rest read; an entry a list names twice previewed once),
  `automationValues.svelte.test.ts` (where each value lies in its block;
  the open page's block, its entries, and its rows' values), and
  `ValueTreePicker.browser.test.ts` in Chromium (a checklist drawn with its
  entries; an entry's tick marked and scrolled into sight; moving between
  the entries of one checklist keeps one drawn block and reads it once; a
  table's row and cell marked; a cell of a wide table scrolled sideways
  into sight; Tab never lands in the drawn block; a property draws no
  block; a block removed while the picker is open drawn no more; the
  dialog's height the same whatever is drawn; Pick in sight at 390×844 for
  a table row and a checklist).
- `FR-AUTO-099` — `web/src/lib/components/properties/PropertyValueDisplay.test.ts`
  (a dictionary's key and its value marked, and none without a mark),
  `automationValues.svelte.test.ts` (the value each property, cell, and
  value inside a dictionary draws; a dictionary stored untyped drawn as a
  dictionary), and `ValueTreePicker.browser.test.ts` in Chromium (a list
  property drawn as its items, a reference drawn as the page it names, a
  value inside a dictionary drawn as the dictionary with its key marked,
  the marked key of a long dictionary scrolled into sight, a cell's value
  drawn above its table with the cell marked in it, all inert; "This page"
  and Properties draw no value).
- `FR-AUTO-100` — `a_lists_type_reads_brackets_and_its_item` in
  `crates/planrs-automation/src/dsl/check.rs` (names, nested
  lists, lists of objects, `[]anything`, and the checker's messages) and
  in `complete.rs` (a list's detail, what a list function takes and
  gives), `a_blocks_field_keeps_its_kind` and
  `an_append_follows_the_lists_item_type` in the crate's `values.rs` and
  `missing_values_give_nothing_or_no` in `times.rs` (a run's failure
  naming a list), and `automations.test.ts` ("names a list's type as []
  and its item's": `typeLabel` and, through WASM, the checker's type and
  message); the picker's type in `valueTree.test.ts`,
  `automationValues.svelte.test.ts`, and `ValueTreePicker.browser.test.ts`.
- `FR-AUTO-055` — `replaying_the_updates_gives_what_the_automation_wrote_then`
  in `crates/planrs-crdt/src/tests/automations.rs` (the stored updates read back a year later, in another
  order, and twice), with `an_update_from_elsewhere_runs_no_automation`.
- `FR-AUTO-053` — `expressions_read_the_value_before_the_change` in the
  crate, `the_core_hands_on_the_value_before_a_change` in `crates/planrs-crdt/src/tests/automations.rs`,
  and the `old` cases of `automations.test.ts`.
- `FR-AUTO-054` — `AutomationsPage.test.ts` (a select names a value by
  its path).
- `FR-AUTO-052` — `renameVariable` and `renameInExpression` in
  `automations.test.ts`; renaming through the editor in
  `AutomationsPage.test.ts`.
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
- `FR-AUTO-020`, `FR-AUTO-023`, `FR-AUTO-065`–`FR-AUTO-069` (DR-0064) —
  `crates/planrs-automation/src/schedule.rs`: a rule is one of
  three and readable, a date only as the editor writes it, in years 1 to
  9999; a pattern's times
  in its zone (weekdays in Berlin, the last day of the month); a date and
  time once; on 28 March and 31 October 2027 in Berlin a time of day runs
  once and every 30 minutes runs at each half hour; an interval keeps its
  anchor beside a pattern and a missed time runs once; a date in a skipped
  or repeated hour; an unknown zone is said.
  `a_schedule_the_server_could_not_read_is_a_problem` in the crate.
  `src/controller/automations_tests.rs`:
  `a_cron_schedule_runs_at_its_times_in_its_zone`,
  `a_date_and_time_runs_once`,
  `a_date_and_time_already_past_is_not_run_and_says_why`,
  `a_schedule_in_a_zone_the_core_does_not_know_has_no_next_run`;
  `a_scheduled_run_loads_a_document_no_one_has_open` in
  `src/adapters/document_cache.rs`;
  `cron_schedules_are_projected_and_claimed_from_their_pattern` in
  `tests/postgres_repository.rs` (PostgreSQL).
- `FR-AUTO-071` — `keeps the next run current as time passes` in
  `AutomationsPage.test.ts` (the next one shown once the time passes, the
  server asked again shortly after and every 5 seconds while it has not
  said). Running app: a schedule every minute shows its next run move on
  without a reload.
- `FR-AUTO-070`, `FR-AUTO-031` — `schedules` in
  `web/src/lib/models/automations/automations.test.ts` (each way of scheduling stored
  as the core reads it, read back, described, and accepted; another way
  keeps the time and zone; the next runs from the WASM core, an unknown
  zone, a past date); `AutomationsPage.test.ts` (days of the week, a time,
  and a zone saved as a pattern with the next runs shown; why a schedule
  cannot run; a pattern described in the list).
- `FR-AUTO-072` — `list_functions_take_typed_lambdas` in
  `src/dsl/check.rs` (each list function's lambda typed from the
  list's items, what each call gives, and what it gives when run), with a
  test's body of any value in `every_value_is_true_but_its_zero`;
  `reads_lambdas` in `src/dsl/parser.rs`; a list's item type sent
  whole (`tells what an action must give by what it writes` in
  `web/src/lib/models/automations/automations.test.ts`).
- `FR-AUTO-073` — `a_lambda_is_only_what_a_list_function_is_given` in
  `src/dsl/check.rs`: a lambda in a list, an object, or returned by
  another; a function passed by name; reading the list iterated, or what it
  is read from through fields and earlier calls; one given to a function
  that is no list function; one in an expression the checker cannot
  follow; a body of the wrong type; the wrong parameters; a parameter
  hiding a value. `a_lambda_reading_what_it_goes_through_fails_at_once` in
  `src/lib.rs`: each such shape refused when saved, and, run anyway, a
  data-race error at once (Rhai without `sync`, which would wait with
  `std::thread::sleep`, a panic in WASM).
- `FR-AUTO-074` — `every_expression_ends` in `src/lib.rs` (self-application
  refused when saved, and, run on the engine anyway, stopped within a
  second); `no_expression_sleeps_exits_or_calls_by_name` (`is_def_fn`
  disabled); `a_run_takes_at_most_its_budget_of_operations` (`FR-AUTO-003`: a For
  each over 1,000 items stops at the run's 1,000,000 operations, one
  expression with lambdas over two lists at its own 100,000, and either
  writes nothing).
- `FR-AUTO-075` — `inside_a_lambda_its_parameters_and_their_fields` in
  `src/dsl/complete.rs` (a parameter and its fields, `reduce`'s
  two, nested lambdas, none once the lambda is closed).
- `FR-AUTO-101`, `FR-AUTO-105` — through WASM, "offers the list functions
  with their types" in `web/src/lib/models/automations/automations.test.ts` (a list's
  `sum` and `take` offered with their types, `max` of mixed numbers typed
  as a number, `sum` of text refused).
- `FR-AUTO-101` — `sums_means_and_extremes` in `src/dsl/lists.rs`
  (each over numbers, times, and durations, directly and by a lambda,
  whole numbers kept whole, the two-number `min` and `max`);
  `list_aggregates_are_typed_from_the_items_or_the_lambda` in
  `src/dsl/check.rs` (types, values through the automation's own,
  a list or a body of another kind refused with what is needed);
  `list_aggregates_are_offered_with_their_types` in
  `src/dsl/complete.rs`; `numbers_compare_exactly` in
  `src/dsl/numbers.rs`; and each catalog entry's declared types
  against what the engine gives (`every_entry_gives_what_the_catalog_says`,
  `every_entry_takes_a_value_that_is_not_there`).
- `FR-AUTO-102` — `items_of_another_kind_are_skipped` in
  `src/dsl/lists.rs` (nothing, text, other kinds, and a float that
  is no number skipped; empty lists and lists that are not there; whole,
  number, and too-large results);
  `a_typed_sum_of_nothing_is_the_zero_of_its_type` in
  `src/dsl/check.rs` (what a run compiles: each `sum` typed a
  duration or a number given that zero, directly, by a lambda, nested, and
  after wide characters; empty and non-empty lists, the `.hours()` chain,
  and the whole number 0 as written failing it);
  `an_empty_sum_of_durations_is_no_time_in_a_run` in `src/lib.rs` (a
  condition and a value over an empty checklist and over one entry).
- `FR-AUTO-047` — `overloads_of_a_value_not_known_give_a_type_not_known`
  in `src/dsl/check.rs` (`abs`, `clamp`, `mod`, and `round` of a
  dictionary's value, compared and run; one form, known arguments, and
  nothing keeping the catalog's type).
- `FR-AUTO-074` — `native_list_work_is_charged_by_the_lists_length` in
  `src/lib.rs` (on the production engine under a run's budget: nested
  list work over 1,000-item lists, a lambda over budget inside `sort_by`,
  `sum`, and `percentile`, and a 5,000-item stored list through `take` and
  `max`, each stopped with too many operations within seconds; the same
  work within the limit runs; sorting past the cap fails at once).
- `FR-AUTO-102`, `FR-AUTO-103` — `aggregates_of_nothing_agree_with_their_types`
  in `src/dsl/check.rs` (avg, min, max, median, and percentile of
  empty and all-skipped lists: the checker's type, and nothing at run
  time).
- `FR-AUTO-103` — `percentiles_are_exact_and_durations_round_toward_zero`
  in `src/dsl/lists.rs` (the 7th and 29th percentile of 0 to 100
  exactly; negative durations toward zero, as `avg`).
- `FR-AUTO-105`, `FR-AUTO-106` — `characters_are_text_to_sort_and_unique`
  in `src/dsl/lists.rs`.
- `FR-AUTO-103` — `medians_and_percentiles` in `src/dsl/lists.rs`
  (odd and even counts, numbers and durations, interpolation, `p` clamped,
  not there, and not finite, by a lambda, items skipped, empty lists);
  `medians_and_percentiles_are_typed` in `src/dsl/check.rs`;
  `medians_and_percentiles_are_offered_with_their_types` in
  `src/dsl/complete.rs`.
- `FR-AUTO-104` — `number_helpers` in `src/dsl/numbers.rs` (each
  helper, whole and fraction, nothing, extremes, the halves and the
  decimals as written, digits held, Rhai's own `floor` and `abs` shadowed,
  the duration's `abs` and the one-number `round` kept);
  `number_helpers_are_typed` in `src/dsl/check.rs`;
  `number_helpers_are_offered_after_a_number` in
  `src/dsl/complete.rs`.
- `FR-AUTO-105` — `lists_are_shaped_into_new_lists` in
  `src/dsl/lists.rs` (each function, nothing, counts negative, past
  the end, and not whole, equality by kind, a bound list unchanged, Rhai's
  in-place `sort`, `sort_by`, and `reverse` unreachable);
  `list_shaping_keeps_the_lists_type` in `src/dsl/check.rs`;
  `list_shaping_is_offered_after_a_list` in `src/dsl/complete.rs`.
- `FR-AUTO-106` — `sorting_orders_one_kind_and_keeps_the_rest_last` in
  `src/dsl/lists.rs` (numbers exactly, text by code point beyond
  UTF-16's order, booleans, times, durations, mixed kinds, keys of mixed
  kinds, a number that is no number).
- `FR-AUTO-139` — `lists_are_appended_and_joined` in
  `src/dsl/lists.rs` (one and several items, a list given as one
  item, a list that is not there, a bound list and a row's list unchanged,
  the engine's own `append` reached for a list given, appending past the
  engine's array size failing, appending inside a lambda to the list it
  goes through failing at once, which `appending_and_joining_are_typed`
  shows refused as `FR-AUTO-073` says); `append_takes_one_to_four_items` in
  `src/dsl/catalog.rs`; `appending_and_joining_are_offered_after_a_list`
  in `src/dsl/complete.rs`; through WASM, "offers append,
  append_all, and join with their types" in
  `web/src/lib/models/automations/automations.test.ts`.
- `FR-AUTO-140` — the same tests: `append_all` of lists, of lists that are
  not there, a bound list unchanged, past the engine's array size failing.
- `FR-AUTO-141` — the same tests: `join` of text, of empty lists and lists
  that are not there, nothing as the separator, a joined text past the
  engine's string size failing.
- `FR-AUTO-142` — `appending_and_joining_are_typed` in
  `src/dsl/check.rs` (the list's type kept, a whole number and a
  number giving numbers both ways, values held as text giving text, a list
  whose items are not known yet taking the added ones', a list not known
  giving one not known, an item or a list of another type refused, and
  what is given refused where a list of whole numbers or of users is
  written); the catalog's samples in `every_entry_gives_what_the_catalog_says`.
- `FR-AUTO-143` — `appending_and_joining_are_typed` (text, text that reads
  as a time, and a list of text added to times refused with the hint;
  times added to times kept).
- `FR-AUTO-144` — `appending_and_joining_are_typed` (no item and too many
  refused); `append_takes_one_to_four_items`;
  `appending_is_charged_its_items_and_lookups` in
  `src/dsl/lists.rs` (each call charged its items and Rhai's 2^n
  lookups, exactly).
- `FR-AUTO-145` — `appending_and_joining_are_typed` (`join` of numbers,
  objects, and times refused with the hint; of text given another
  separator refused without it).
- `FR-AUTO-146` — `lists_are_appended_and_joined` (items of several kinds,
  and a separator, written as `text` writes them).
- `FR-AUTO-147` — `lists_are_appended_and_joined` (nothing among the items,
  alone, and after nothing, adding nothing).
- `FR-AUTO-074` — `native_list_work_is_charged_by_the_lists_length` in
  `src/lib.rs` (`append`, `append_all`, and `join` over 1,000-item lists in
  a lambda stopped with too many operations; appending to a list at the
  cap or a 5,000-item stored list fails with the engine's size error; four
  items appended in each of 1,000 calls run within the limit, within a
  second).
- `FR-AUTO-076`, `FR-AUTO-077` —
  `a_value_inside_a_dictionary_is_read_watched_and_written_there` in
  `src/lib.rs` (watched and written by its keys, not run when another
  entry changes, `old` as it was, a failed write through a value that is no
  dictionary); `a_value_inside_a_dictionary_is_read_and_replaced_by_its_keys`
  in `src/values.rs`; `web/src/lib/app/automations/automationValues.svelte.test.ts`
  (every value inside a dictionary property and a cell offered, a cell's
  path read as its property and keys); `tells a value inside a dictionary
  from the dictionary` in `web/src/lib/models/automations/automations.test.ts`.
  Running app: an automation watching `Meta › owner` sets `Meta › stage`
  when the owner is changed in the page's properties.
- `FR-AUTO-078` — the same tests: a dictionary, and one inside it, read as
  values.
- `FR-AUTO-079` — `a_value_inside_a_property_overlaps_the_property` and
  `a_blocks_field_overlaps_itself_and_its_lists` (a block's field against
  another block's, another field, a property, another document's, and a
  list's; a list's members against everything; watching a checklist of the
  page and another writing an entry's tick meet; watching entries added
  and ticking them do not) in `src/lib.rs`.
- `FR-AUTO-080` — `web/src/lib/models/automations/valueTree.test.ts` (a row picked
  itself or expanded); `automationValues.svelte.test.ts` (a dictionary, a
  row, and a cell's dictionary expanded).
- `FR-AUTO-081` — `a_whole_checklist_is_a_list_of_its_entries`,
  `a_list_is_read_whole_and_never_written_whole` in `src/lib.rs`;
  `automationValues.svelte.test.ts` (a table whole, its fields, and its
  members as the page holds them).
- `FR-AUTO-082` — `a_whole_checklist_is_a_list_of_its_entries` (a tick of
  any entry fires it, a new label does not, `old` as each was);
  `a_list_overlaps_each_of_its_entries` for the loop rule. Running app: an
  automation counting a checklist's ticked entries runs when one is ticked.
- `FR-AUTO-083` — `for_each_writes_in_each_item_it_keeps`,
  `a_for_each_goes_through_a_list_and_writes_its_items` in `src/lib.rs`
  (only kept items, each in its document, appends building on each other,
  the listing; what it goes through, its item's name, its writes' targets
  and types, no For each inside, watching what it writes refused);
  `a_for_each_writing_what_another_watches_is_named_by_its_write`;
  `For each` in `web/src/lib/models/automations/automations.test.ts` (the item's
  fields offered and typed, stored and read back, renamed, checked by the
  core). Running app: a For each over a checklist's open entries ticks
  them when a property changes; with another automation watching the
  ticks, the editor says so as it is built.
- `FR-AUTO-040`, `FR-AUTO-041`, `FR-AUTO-089` (DR-0066; DR-0068 package 5
  step 5d-2) —
  `an_entry_of_the_page_is_read_and_written_as_fields_of_its_block` (what
  it watches, reads, and writes; the same field of another block or a
  property of that name fires nothing; the write names its block and
  stores the bare value; the listing) and
  `a_blocks_field_is_named_by_its_block_alone` (each refusal at its
  variable) in `src/lib.rs`. In `crates/planrs-crdt/src/tests/automations.rs`:
  `a_field_of_another_kind_is_not_read` (`automation_field_value` filters
  declared entry fields of wrong kind while reading row/other fields as
  stored); `a_root_label_is_read_as_its_text_and_its_changes_are_tracked`
  (`automation_inputs` reads a label in `text:labels` as plain text — never
  through an HTML reader, literal markup preserved — `LocalChanges::labels`
  records the plain text shown before, and formatting alone fires nothing);
  `an_automation_writes_plain_text_over_a_rich_label`
  (`write_automation_properties` writes plain text over a rich label in
  `text:labels` via `write_label_plain`, keeping marks outside the changed
  range, writing nothing when the text matches, storing no `label` field,
  and refusing the run's write whole under `FR-CHECK-083` if the label holds
  unknown content); and `a_label_write_that_fails_part_way_is_discarded`
  (guarded write discards the run on error or panic). In
  `crates/planrs-richtext/tests/read.rs`:
  `plain_text_breaks_lines_between_blocks_and_at_br`,
  `atoms_read_as_what_they_show`, and `mentions_are_member_ids_never_labels`
  (plain text and mentions read from the stored rich-text tree rather than
  HTML). On the web / through WASM: `parseLocalChanges` in
  `web/src/lib/api/automationReports.test.ts` (`LocalChanges::labels`);
  `runs a checklist of the page on the device, with its members before` in
  `web/src/lib/models/automations/automations.test.ts`; `runs a checklist on the device
  with its members before` (reading `LocalChanges::labels` in
  `web/src/lib/app/automations/automationRunner.ts`) and `writes each entry in the page
  and names it by its place` in
  `web/src/lib/app/automations/automationRunner.test.ts`; and
  `offers a checklist of the page as fields of its entry blocks` and
  `offers an empty checklist of the page whole` in
  `web/src/lib/app/automations/automationValues.svelte.test.ts`.
- `FR-AUTO-042` — `a_schedule_uses_only_its_own_documents_values` and
  `a_schedule_uses_the_pages_own_entries` (a checklist of the page and an
  entry of the page scheduled and run; a list of other documents refused)
  in `src/lib.rs`.
- `FR-AUTO-084` — `a_write_to_a_blocks_field_keeps_its_kind` in
  `src/lib.rs` (`()`, another kind, the editor's kind before the stored
  one, nothing of the run written; an addition refused, also in each item)
  and `a_blocks_field_keeps_its_kind` in `src/values.rs`; in `crates/planrs-crdt/src/tests/automations.rs`,
  `a_write_to_an_entry_the_page_no_longer_shows_fails_the_run` and
  `an_automation_write_keeps_the_declared_kind_of_a_field` (a tick holding
  text is written as a boolean, never as text; the document accepts
  the text from a peer).
- `FR-AUTO-085`, `FR-AUTO-053` — `a_checklist_of_the_page_fires_on_what_it_reads`
  (a tick, a label, an indent, an entry added, removed, and reordered,
  each against the list whole, its ticks, and one entry) and
  `old_reads_the_members_a_list_held_before` in `src/lib.rs`.
- `FR-AUTO-086` — `a_checklist_of_the_page_gets_and_loses_entries` in
  `src/lib.rs` (the entry added as it is, the entry removed as it was and
  read by an expression, a reorder neither, a move between two checklists
  removed from one and added to the other, a list of other documents
  refused).
- `FR-AUTO-010`, `FR-AUTO-044`, `FR-AUTO-081`–`FR-AUTO-083` for the page's
  blocks, `FR-AUTO-084`, `FR-AUTO-087` — in `crates/planrs-crdt/src/tests/automations.rs`:
  `a_tick_and_what_its_automation_writes_are_one_update`;
  `for_each_writes_the_pages_entries_in_the_changes_update`;
  `a_write_to_an_entry_the_page_no_longer_shows_fails_the_run`;
  `a_change_of_the_pages_blocks_from_elsewhere_runs_nothing` (a tick, an
  entry added, and one removed by an update from elsewhere);
  `what_an_automation_writes_in_the_pages_blocks_runs_nothing`;
  `an_entry_that_pointed_at_a_page_runs_inside_the_write` (`FR-CHECK-092`:
  a checklist holding an entry stored pointing at a page runs inside the
  write and on a schedule, as the page's own);
  `a_scheduled_run_over_the_pages_checklist_writes_one_update`;
  `entries_added_removed_moved_and_reordered_fire_as_they_read` (added and
  removed with objects, a move between checklists, a reorder firing the
  list whole only); `the_editors_own_change_and_its_undo_are_the_devices_own`
  (the editor's update merged as the device's own, and its undo);
  `entries_changed_offline_on_two_devices_converge_and_replay`
  (`FR-AUTO-016`, `FR-AUTO-055`). In the browser,
  [`automations.test.ts`](../../web/src/lib/models/automations/automations.test.ts)
  (a tick, the editor's removal of an entry merged as the device's own,
  the same update from elsewhere running nothing; a checklist of the page
  run through `runAutomation` with its members before) and
  [`automationReports.test.ts`](../../web/src/lib/api/automationReports.test.ts)
  (the changes' shape read). The device's runs, `FR-AUTO-044`, in
  [`automationRunner.test.ts`](../../web/src/lib/app/automations/automationRunner.test.ts)
  over a page copy of the core: `never runs again an automation the core
  ran inside the write` (the core's run inside the tick, the one writing
  another document run once on the device, a change firing nothing left
  running nothing); `runs a checklist on the device with its members
  before` (a removed entry told as it was, its label as text, `old`
  counting the members before); `writes each entry in the page and names
  it by its place` (For each writing every entry in the page, one stored
  pointing at a page included and that page left alone, `FR-CHECK-092`,
  the notice naming `Tasks › Entry 1 › checked` and only what changed).
- `FR-AUTO-087` (DR-0067) — `undoing_an_automations_write_fires_what_watches_it`
  in `crates/planrs-crdt/src/tests/automations.rs` (an automation's write undone by the device runs what
  watches the field it restores);
  `the_cores_own_write_echoed_runs_nothing` (the core's own update merged
  back as local changes nothing, runs nothing, and keeps what was
  recorded); `a_refused_update_rebuilds_with_the_devices_pending_changes`
  (a refused update rebuilds the copy and a local add and remove still
  fire); `a_page_only_run_leaves_nothing_to_the_device`.
- `FR-AUTO-091` (DR-0067) — `a_field_of_another_kind_reads_as_not_there` in
  `src/lib.rs` (a block's field and a member's value of another type read
  as false for a tick and nothing otherwise, the run over the list going
  on); `a_malformed_entry_does_not_fail_a_run_over_its_list` in
  `crates/planrs-crdt/src/tests/automations.rs` (a tick holding text in one entry, read inside the write
  and on a schedule); arbitrary JSON in members' fields in
  `tests/robustness.rs` (typed values and arbitrary JSON in members'
  fields and in the pages pointing members name);
  `a_block_inside_a_checklist_that_is_no_entry_is_no_member` in
  `crates/planrs-crdt/src/tests/automations.rs` (the entries a list held before carry each block's type,
  adding or removing a block that is no entry fires nothing, and an entry's
  place counts entries only); `an_entry_whose_id_has_spaces_is_read_by_that_id`
  in `crates/planrs-crdt/src/tests/automations.rs`; `a_mention_in_a_root_label_is_found` and
  `mentions_are_read_only_from_the_body_and_the_labels` in `crates/planrs-crdt/src/tests/automations.rs`
  beside `plain_text_breaks_lines_between_blocks_and_at_br` and
  `mentions_are_member_ids_never_labels` in
  `crates/planrs-richtext/tests/read.rs` (a label read from the tree breaks
  lines at `<br>` and block ends, and mentions are read only from `mention`
  elements in `text:body` and `text:labels`, `FR-AUTO-040`, `FR-COLLAB-039`);
  on the device, the non-entry block
  inside a checklist is no member in
  `web/src/lib/app/automations/automationRunner.test.ts`.
- `FR-AUTO-092` (DR-0067) — `a_list_above_the_cap_fails_without_comparing_members`
  in `src/lib.rs` (`fired_in` with more than 1,000 members now or before
  fails with the run's reason) and in `crates/planrs-crdt/src/tests/automations.rs` (through
  `run_automations_for`, with an added and a removed trigger).
- `FR-AUTO-090` (DR-0066) — in `crates/planrs-crdt/src/tests/automations.rs`:
  `a_list_whose_checklist_became_a_view_fails_on_a_change_and_on_a_schedule`
  (the checklist turned back into a view of the same id fails the run with
  why, its entries still inside it on a change and none on a schedule,
  nothing written); `an_entry_naming_a_view_fails_the_run` (an entry
  naming a view, and an entry whose checklist became a view, fail on a
  change and on a schedule while an entry of a checklist runs);
  `a_write_to_an_entry_the_page_no_longer_shows_fails_the_run` (a gone
  entry fails before the run, as a gone list does). On the device,
  `fails a run whose list became a view, saying why` in
  `web/src/lib/app/automations/automationRunner.test.ts` (the core's why, nothing run
  or written). The values offered: `offers nothing for a view of a
  checklist` in `web/src/lib/app/automations/automationValues.svelte.test.ts` (a page
  with a checklist and a view of another page's checklist offers the
  checklist and nothing of the view).
- `NFR-AUTO-002` — `crates/planrs-automation/tests/robustness.rs`: seeded
  rounds of hostile and mutated expressions, lambdas among them, and definitions with values inside dictionaries (checked, completed at any
  place, run with extreme times and values) and definitions and schedules
  (read, analysed, listed, compared, scheduled at extreme times) end
  without a panic; `PLANRS_FUZZ_ITERATIONS` raises the rounds (30,000 in a
  debug build, with overflow checks, found none after the interval was
  computed in 128 bits). The rounds include fields of the page's blocks,
  checklists of the page with entries that point at pages, members before
  and after a change (reordered, one added, one taken out), and a
  definition that writes only blocks' fields (10,000 rounds found none,
  2026-12-04). The list and number functions (`FR-AUTO-101`–`FR-AUTO-106`,
  `FR-AUTO-139`–`FR-AUTO-141`)
  and `user` with ids well and badly written (`FR-AUTO-107`,
  `FR-AUTO-108`), and `value` and `old` chips well and badly written,
  templates, raw strings, and comments (DR-0070), are among the tokens
  and the sound expressions, every expression is also scanned for its
  chips, and
  `random_arguments_never_panic_and_end` in `src/dsl/lists.rs`
  runs each with seeded extreme, mixed, missing, and wrong arguments and
  lambdas (a 999-item list sorted, by a key, and without repeats among
  them), each ending within two seconds without a panic.
  `a_panic_is_contained_as_an_error` in the crate;
  the server reads and runs automations through `contained`
  (`src/services/planning.rs`, `run_automation` in `crates/planrs-crdt/src/automations.rs`).
- `NFR-AUTO-001` —
  `the_automation_tick_comes_from_the_environment_or_the_default` in
  `src/main.rs`; `a_panicking_run_leaves_the_others_of_the_tick` (recorded
  as failed, the others still run) and `a_stopped_scheduler_ends` in
  `src/controller/automations_tests.rs`.
- `FR-AUTO-223`–`FR-AUTO-228` (DR-0060 stage 3) — Stage A Rust evidence:
  - `FR-AUTO-223`: `native_table_automations_resolve_run_in_write_and_on_schedule` in `crates/planrs-crdt/src/tests/automations.rs`; `a_tables_values_resolve_natively_and_legacy_tables_field_is_tolerated` and `a_copy_names_the_copy_and_its_rows` in `crates/planrs-automation/src/lib.rs` (plus updated `FR-AUTO-042` schedule refusal message).
  - `FR-AUTO-224`: `table_row_cells_read_write_clear_append_typed_and_validate_table_membership` and `table_row_with_entry_named_columns_triggers_and_reads_untouched` in `crates/planrs-crdt/src/tests/automations.rs`; `table_cell_value_wrapping_clearing_and_list_appending` in `crates/planrs-automation/src/lib.rs`.
  - `FR-AUTO-225`: `table_added_removed_and_row_labels_never_leak_column_uuids` in `crates/planrs-crdt/src/tests/automations.rs`; PoC `8`, `8-all`, and `R11-allowed` in `the_worked_examples_come_to_what_the_design_says` and `R8` in `the_proof_of_concepts_refusals_are_refused` in `crates/planrs-automation/src/lib.rs`.
  - `FR-AUTO-226`: `table_column_changed_trigger_fires_only_for_its_column` in `crates/planrs-crdt/src/tests/automations.rs`; `header_dot_completion_offers_columns_and_column_changed` in `crates/planrs-wasm/src/expression/tests.rs`.
  - `FR-AUTO-227`: `column_projection_rewrites_evaluates_all_aggregations_and_maps_spans` in `crates/planrs-automation/src/dsl/check.rs` (also covering `FR-AUTO-074` `__column` operation charging); `hundred_by_ten_mixed_type_table_scales_with_proportional_updates_and_bounded_growth` in `crates/planrs-crdt/src/tests/tables.rs`.
  - `FR-AUTO-228`: `column_projections_watch_entries_and_projected_fields` in `crates/planrs-automation/src/dsl/reads.rs`; `formula_watching_column_projections_and_aggregations` in `crates/planrs-automation/src/lib.rs`; `expression_dot_completion_offers_table_columns_and_type_matched_aggregations` in `crates/planrs-wasm/src/expression/tests.rs`.
  - Stage B web evidence:
    - `web/src/lib/models/automations/automations.test.ts` (`FR-AUTO-223`, `FR-AUTO-225`): `maps v_col_ fields and table cells to display names, never column UUIDs`.
    - `web/src/lib/app/automations/automationValues.svelte.test.ts` (`FR-AUTO-223`, `FR-AUTO-225`, `FR-AUTO-228`, `FR-TABLE-106`): `offers a row whole above its cells, and what lies inside a cell`, `offers a 0-row table with columns whole and exposes its columns to ExpressionValues`, `ignores legacy block.table when inside holds no column blocks`.
    - `web/src/lib/app/automations/automationHandles.svelte.test.ts` (`FR-AUTO-223`, `FR-AUTO-225`): `resolves own-page table handles with table kind and column display labels, never UUIDs`.
    - `web/src/lib/app/automations/automationRunner.test.ts` (`FR-AUTO-223`–`227`): `runs an own-page table rule natively inside the write without invoking the device runner`, `runs a cross-page rule combining an own-page table with another page on the device`, `fails a device run whose table list became a view or whose row is misnamed, saying why`.
    - `web/src/lib/models/automations/expressionValues.test.ts` (`FR-AUTO-227`): `returns the block id for lists of rows/entries and filtered chains`, `returns null for column/field projections, map(), and single-row values` (`forEachListBlock` wired into `flow/AutomationFlowEditor.svelte`).
    - `web/src/lib/components/app/automations/expressionDocumentEditor.test.ts` (`FR-AUTO-226`, `FR-AUTO-228`): `accepts column dot-completion into a column chip and undoes it`.
    - `web/src/lib/components/app/automations/ExpressionDocumentField.test.ts` (`FR-AUTO-226`–`228`): `completes #Table. columns into column chips and offers .changed in a rule header`, `offers column projections and type-matched aggregations after #Table.#Col. in expressions`.
    - `web/src/lib/components/app/automations/AutomationsPage.test.ts` (`FR-AUTO-223`, `FR-AUTO-225`, `FR-AUTO-226`): `lists an own-page table rule using table and column display names`; `ValueTreePicker.browser.test.ts` previews `column`/`row` table blocks from `inside` through `loadTablePreview`.
    - `web/src/lib/models/automations/flowRoundTrip.test.ts` (`FR-AUTO-223`, `FR-AUTO-225`, `FR-AUTO-226`, `FR-AUTO-227`, `FR-AUTO-231`): `runs a Stage 3 CRDT block table #Table.#Col.changed + #Table.#Amount.sum() flow natively in WasmCrdtDocument`.
    - `web/src/lib/components/app/automations/flow/AutomationFlowEditor.test.ts` (`FR-AUTO-227`): `does not expose row item fields for a For-Each over a scalar column projection`.
- Running app (2026-12-03): a property changed on the page runs its
  automation in the same update, the notice says what it changed, and a
  second session shows the change and its effect; a one-minute schedule
  appends to a list property on two open pages without a reload, the
  status endpoint reports its last run, and disabling it makes the server
  forget it. Offline was not simulated in the browser; the device's run
  happens in the WASM write before anything is sent (core tests).

## Implementation notes

- Expressions as documents (DR-0074, package E1, dark; `FR-AUTO-206`–
  `FR-AUTO-220` stay proposed until their packages). The format is
  `planrs_richtext::expression`: `read` (32 KiB at most, then the
  canonical document, or `NotUnderstood::Newer` or `Damaged` with
  `wording()` for `FR-AUTO-208` and `FR-AUTO-215`), `write` (the
  canonical XML), `to_pm_json` and `from_pm_json` (the field's JSON,
  canonicalized), `to_tree_json` and `from_tree_json`, `names_json`; it
  reads with the XML layer the rich-text format uses (`xml_layer.rs`).
  `planrs_automation::dsl::document` holds the rest: `within_limits`
  (`MAX_TEXT_BYTES`, `MAX_NODES`, `FR-AUTO-211`), `generate` (the Rhai,
  the span map, and the nodes, read in a For each's actions or outside
  one), `Generated::positions` (a range of the Rhai to positions),
  `Generated::problems` (the two-way check, `FR-AUTO-212`,
  `FR-AUTO-213`, in positions), and `import` and `import_template`
  (`FR-AUTO-209`, refusing a character XML forbids, `FR-AUTO-220`).
  Import serves a paste and the lifting as the writer types; legacy
  automations are reseeded, not imported (DR-0074, "Settled with package
  E1"). The scanner (`scan.rs`) reports the calls of `added`, `removed`,
  `edited`, and `user` beside `old`'s; `analysis.rs` refuses only what
  it refused before.
- Expressions as documents, package E2 (dark; no requirement accepted).
  `planrs_automation::dsl::document` checks, completes, and runs a
  document: `check_document` (`within_limits` first, then
  `Generated::problems`, then `check_with` on the generated Rhai, each
  problem in positions, a checker's problem overlapping a two-way one
  left out; `values`, the derived values from `value` nodes),
  `complete_document` (`Generated::rhai_at` for the caret, `CaretPlace`,
  completions in positions), and `run_document` (refusing a document
  past its limits or with problems; `engine::compile_placed` and
  `evaluate_placed` keep `rhai::Position`, and `Generated::run_positions`
  maps it through `places::rhai_index`, `Rewrite::written_at`, `Chars`,
  and the span map). `Generated::problems` also tells a template's
  `code` that does not keep to its `${…}` (`ProblemKind::Unclosed`), by
  the edges generation wrote and the scanner read. `import` and
  `import_template` refuse text past `MAX_IMPORT_BYTES` and an item name
  that is none (`ImportError`); `is_item_name` is the rule generation
  holds to too. In `planrs-richtext`, `expression::from_pm_json` reads
  the field's JSON as text, bounded (`PmError`), and the canonical form
  makes a `code` of a character's escape the character. The browser
  reaches them through `crates/planrs-wasm/src/expression.rs` (`web/src/lib/api/wasmExpressions.ts`):
  `expressionFromPm`, `expressionToPm`, `checkExpressionDocument`,
  `completeExpressionDocument`, and `importExpression`; nothing in the
  app calls them until E3. Shape 1's text is still checked and run as
  before, only because E3 and E4 have not switched the field and the
  store.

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
  `Query.documentAutomations(id)` (`FR-AUTO-311`, verified in
  `src/controller/automations_tests.rs`, `src/controller/tests/graphql_relations.rs`,
  `crates/planrs-local-graphql/src/tests.rs`, `web/src/lib/api/workspaceCore.test.ts`,
  and `web/src/lib/api/workspaceSocket.test.ts`) answers `NOT_FOUND`
  to a caller who may not read the document. `PLANRS_AUTOMATION_TICK_SECS`
  takes 1 to 86,400.
- A run compiles each expression through `dsl::to_run`
  (`src/dsl/check.rs`): every `sum` the checker types as a duration
  or a number is given a last, hidden argument naming that type's zero
  (`"duration"`, `"number"`), which `sum` gives for an empty list
  (`FR-AUTO-102`); at run time an empty list does not say what it would
  hold. No `sum` the checker accepts is given text, so the marker cannot be
  written.
- Rhai's array package has an `append(list, other)` that adds the other's
  items to the list in place. The engine registers its own `append`
  (`src/dsl/lists.rs`) for a list or nothing followed by one to
  four values of any type, and for exactly two lists, which Rhai finds
  before the package's, so a script never reaches the in-place one by that
  name (`FR-AUTO-139`; `lists_are_appended_and_joined`), and a list given
  to `append` is one item while `append_all` adds a list's items, as
  DR-0071's question 7 decided. Rhai finds a call
  with `n` items after looking up the 2^n − 1 choices of arguments matched
  as any type before it, work it does not count, so `n` is at most four
  (`MAX_ITEMS`, `FR-AUTO-144`) and each call is charged 2^n operations
  besides its items (`FR-AUTO-074`).
- The page's own blocks (DR-0066): a slot's `block` names a block of the
  automation's document and its `name` the field; a list's `in_page` says
  its members are the blocks inside its block. A `Location` names a
  property (`document` none or another), a block's field (`block`), or the
  property or field in every member of a list (`list`, which DR-0065
  called `block`); `members_location` is a list's own place, what a
  trigger watches get and lose members, which no write reaches. `fired_in`
  and `run_in` take the members each list holds now and held before the
  change; a member is told by where its values are, so a reorder keeps it.
  A run's `Write` names a block's field by `block` and stores its bare
  value (`values::field_value`).
- Own-page tables, column triggers, and column projection (DR-0060 stage 3,
  `FR-AUTO-223`–`228`): `Automation::location_label` (`model.rs`, used by
  `analysis.rs` and `run.rs`) resolves column display names from
  `source.fields` so overlap errors and runtime failures never leak raw column
  UUIDs. Both header (`complete_header_document`) and expression
  (`complete_document_with`/`complete_rule_document_with`) dot-completions
  offer table columns by display label with `kind: "field"`, `from` at the
  `.` before the typed query, `to` at the caret, and `insert: ".v_col_<id>"`
  so `importExpressionText` lifts the completion cleanly into a `.` followed
  by a `column` node. `Checker::field` types `List<Record>.<field>` as
  `[]<field_type>`, `rewrite_in` rewrites only the `.<field>` suffix to
  `.__column("<field>")` without overlapping surrounding rewrites, and
  `lists::__column` charges one op per item (`FR-AUTO-074`) while yielding
  `()` for missing cells.

- Values in place (DR-0070), until package 2 derives an automation's
  values from its chips: `scan` (`src/dsl/scan.rs`) finds the
  chips (`value_chip`, `column_chip`, the grammar of DR-0070) and the calls
  of `old` in an expression's code; the checker types a chip from the env
  its caller hands it, as it types a variable, and tells one the env lacks
  as missing. The analysis (`check_expression` in `src/analysis.rs`)
  measures an expression as written before anything scans it, then
  refuses any chip or call of `old` ("cannot be saved yet"), since a chip
  would read nothing; package 2 replaces that refusal with the derivation
  (`FR-AUTO-114`) (`values_in_place_are_refused_until_they_are_derived`
  and `a_chip_counts_as_written` in the crate's `src/lib.rs`).

## Open questions

- Should a scheduled automation keep running after its author leaves the
  workspace, under another member, or under the page's owner? Today it
  fails (`FR-AUTO-022`) until a writer changes its definition, or turns it
  off and on again, which makes them its author (`FR-AUTO-021`): saving
  the same definition again writes nothing and changes no author.
