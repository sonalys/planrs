# DR-0071: An automation is rules, each starting with an `on` header of events on the page's own values or of schedules, or one formula of assignments; the change's values are in scope only under a header on that value; any value counts where a boolean is needed

Status: accepted (2026-12-05); proposed 2026-12-04. The user confirmed
this record's own choices 1–9 and decided its questions 1–13 as each
recommended (below, "Decided after review"); choice 10 (the lead's, after
the review) and open question 14 (how a date prints) wait for the user,
and only package T3b's recomputation and package L2 wait on them. Each
requirement is still accepted with the package that delivers it, and
stays proposed until that package lands. It amends DR-0062 (one WHEN list
of triggers, stored beside the conditions), DR-0063 (a condition must
give a boolean; `trigger` and `old` of every value),
DR-0064 (one anchor per interval, counted from when the server learnt it;
one status per automation), DR-0065 (a test function's body a boolean; a
For each through a list value only), DR-0066 ("What fires it": triggers
and `trigger.added`), and DR-0070 (decision 2, `old(<chip>)` everywhere;
decision 4, the scanner's chips and calls of `old`; decision 5, a
trigger's stored shape; decision 9, triggers picked as values). It follows
DR-0070's chips and lands inside its packages 2 and 6. DR-0074 (proposed)
would amend decision 1 (a rule's `on`, conditions, and values stored as
expression documents), decision 2 (a header's chips are nodes, its 2,048
bytes counted on the document), decision 4 (`old`, `added`, `removed`,
and `edited` of a value are one node, whose scope is checked on the node;
the scanner's kinds for the three calls land in DR-0074's package E1, for
import and to check the generated Rhai, not in T1), decision 11 (run
errors map through the document's span map too), and package T1 (after
DR-0074's E2, with no scanner kinds of its own), and place T2 inside its
package E4, which first stores shape 2. Extended with DR-0060 stage 3
(2026-12-07): native own-page table events unlock PoC Example 8, R8, R11, and
`.added`/`.removed` on tables (`FR-AUTO-223`–`225`), header dot-completion
offers `.changed` after `#Table.<Column>.` (`FR-AUTO-226`), and lists of
records support direct column/field projection (`List<Record>.<field>` →
`[]<type>`) for aggregations, formula auto-watching, and completions
(`FR-AUTO-227`–`228`).

## Context

An automation today is WHEN-IF-THEN data (DR-0062): a list of triggers,
any of which runs it, then conditions and actions. DR-0070 removes the
named variables, so every value is written in place as a chip, and the
triggers became the one part still declared on its own, apart from the
script that uses the values. The user first asked for WHEN to be inferred
from what the script reads (reads minus writes, LEVEL: run on every change
while the condition holds), then refined it twice: events as expressions in
the conditions (`#X.changed && …`, `old` valid where an event on X is known
to hold), and finally scopes: a rule starts with the events that run it,
and only the rule's own events bring the change's values into scope.

Inferring WHEN from what a script reads runs work for changes the writer
never named. The planner's edge cases and the worked examples showed it:

- **A value read only in THEN.** "When Status is Done, set Summary to
  `Shipped: ${Notes}`" reads Notes, so every edit of Notes runs it again
  and rewrites Summary while Status stays Done (worked example 9).
- **A list read whole.** `#Tasks.all(|t| t.checked)` reads ticks, but a
  rule that reads the list whole for its count also reads labels unless
  field granularity is known; a rename runs it.
- **Appends under LEVEL.** An activity log that appends while a condition
  holds appends again on every change of anything it reads.
- **Two values in one update.** One run for both, with no way to tell which
  started it; `old` of the value left alone equals the value
  (`FR-AUTO-053`), easy to misread as "unchanged".
- **A schedule.** `old` equals the value, so a condition comparing `old`
  with the value is never true on a schedule; nothing says so.
- **Another page's value.** Watched only when the device that changed it
  had this page's automation open (`FR-AUTO-044`): runs depend on which
  device held what.
- **An event on a value the automation writes, or another writes.** The
  loop rules (`FR-AUTO-063`, `FR-AUTO-064`) must be computed from reads,
  which are wider than what the writer meant to watch.
- **Deleted blocks and type changes.** A watched checklist removed, or a
  list property turned into text, silently changes what "changed" means.
- **Offline merges and other automations' writes** run nothing, as today
  (`FR-AUTO-016`, `FR-AUTO-013`); scopes do not change that (a formula is
  recomputed by the server when it stores the update, decision 7 and
  question 10).

A proof of concept (branch `planrs-poc-scopes`, never merged) built the
scopes idea in the crate behind a feature: the header grammar, the lexical
scope rule, truthiness by a rewrite, runs of several rules on one
snapshot, formula mode with time inference, and a report of the user's ten
worked examples, more of its own, and refusals, played over simulated
changes and firings. Its findings and the user's decisions after it are
below; the questions it and the review raised were decided on 2026-12-05
("Decided after review"), and the decisions below say so where one
applies.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-150`–`FR-AUTO-205`, proposed; `FR-AUTO-189`–`FR-AUTO-191`
accepted with package L1).

## Decision

### 1. Rules as data, in one of two modes

An automation is stored as data, with no free script:

```json
{
  "name": "Close when done",
  "enabled": true,
  "rules": [
    {
      "on": "v_<doc>_blk_<tasks>.changed",
      "if": ["v_<doc>_prop_<status> != \"Done\" && v_<doc>_blk_<tasks>.all(|t| t.checked)"],
      "then": [
        { "kind": "set", "target": { "value": "v_<doc>_prop_<status>" }, "value": "\"Done\"" },
        { "kind": "set", "target": { "value": "v_<doc>_prop_<completed>" }, "value": "today" }
      ]
    }
  ]
}
```

and the listing (`FR-AUTO-008`) prints it as the writer reads it:

```text
on #Tasks.changed {
  if #Status != "Done" && #Tasks.all(|t| t.checked) {
    #Status = "Done";
    #Completed = today;
  }
}
```

- **Handlers**: every rule has an `on` header; a change or a firing runs
  each rule whose header names it. **Formula**: exactly one rule with no
  `on` and no conditions, holding assignments only (decision 7). Rules with
  and without a header mixed, several rules without one, or no rule at all,
  are refused, naming the rule (`FR-AUTO-150`–`FR-AUTO-151`). The mode is
  chosen when the automation is created (decision 10).
- **A header left out and an empty one.** A rule with no `on` has no
  header; `"on": ""` is a header that names no event, refused as any
  header without one is (`FR-AUTO-153`). The editor's empty header
  (decision 10) is never stored: an automation that cannot run is not
  saved (`FR-AUTO-032`).
- Writes keep DR-0070's shape (`{ kind, target: { value: "<chip>" } |
  { item: "<field>" }, value }`, a For each with `list`, `item`, `then`).
  Stored shape 2 of DR-0070 holds `rules` in place of `when`, `if`, and
  `then`; it is introduced with this record, so no automation is ever stored
  with shape 2 and a WHEN list.
- **Limits** (this record's choice, confirmed): at most 16 rules, 8 events
  in a header, 8 distinct schedules over an automation's headers (one until
  package T3, question 12), and a header of at most 2,048 bytes as written,
  measured before it is read, as an expression is (`FR-AUTO-124`,
  `FR-AUTO-152`). The 64 automations of a document, the 32 derived values,
  and the run's operations stay as they are.
- **The engine stays expression-only.** Rhai is built without custom
  syntax and `on … { … }` is no Rhai: the header is read by a small grammar
  on the checker's own tokenizer (`dsl/service/header.rs`, UTF-16 offsets),
  the conditions and values stay expressions, and DR-0070's scanner reports
  the chips of headers too, so the derived values include them
  (`FR-AUTO-114`).

### 2. The header grammar, with identifier chips

```text
header   := event ("," event)*                     at most 8, counted once each
event    := CHIP ".changed"                         any change of the value
          | CHIP "." FIELD ".changed"               that field of any entry or row
          | CHIP ("." KEY)+ ".changed"              a value inside a dictionary (question 13)
          | CHIP ".added" | CHIP ".removed"         entries, rows, items, or keys gained or lost
          | "schedule(" STRING ("," ZONE)? ")"      a cron pattern (DR-0064)
          | "every(" DURATION ("," ZONE)? ")"       an interval on the clock (decision 6)
          | "at(" STRING ("," ZONE)? ")"            "2026-12-24 10:00", once
FIELD    := "checked" | "label" | COLUMN            a checklist's field, a table's column chip
KEY      := NAME                                    a dictionary property's key, at any depth
DURATION := (INT "*")? "time." ("minute" | "hour" | "day" | "week")
          | "time.duration(" STRING ")"             whole minutes, 1 to 525,600
ZONE     := STRING                                  an IANA name; UTC when left out
```

A chip is DR-0070's identifier of ids, shown as the value's current name:
`v_<doc>_blk_<releases>.v_col_<status>.changed` is shown
`#Releases.#Status.changed` (`FR-AUTO-153`). The zone of `every` is this
record's choice, confirmed; the user decided a zone for every schedule.

- `#X.changed` is any change of what X reads: a property's new value (a
  write of the value it holds is none, `FR-AUTO-010`); for a checklist of
  the page or a table, a field of an entry or a row, an entry or a row added
  or removed, or their order (`FR-AUTO-085`, `FR-AUTO-159`).
- `#X.<field>.changed` is that field of any entry or row reading otherwise,
  an entry or a row added or removed counting as nothing → a value or a
  value → nothing (`FR-AUTO-161`): it counts when it holds a value in that
  field, false and empty text included, so an entry added unticked counts
  for `checked`, and not when the field is not there. A header on a table's
  `#Status` starts when a row with a Status is added or removed. It is the
  reading `FR-AUTO-085` gives a checklist's field, extended to a table's
  columns.
- `#X.<key>….changed` names a value inside a dictionary property by its
  keys after X's chip, at any depth (`#Meta.owner.changed`), and is true
  when the value at that place reads otherwise after the change, as
  `FR-AUTO-077` reads a value inside a property today (question 13,
  `FR-AUTO-205`). It is
  an event on X for the scope rule (decision 4), and such a value has no
  `.added` or `.removed`. Values side by side in one dictionary do not
  overlap (`FR-AUTO-079`), so `on #Meta.owner.changed` beside a write to
  `#Meta.status` is no loop (`FR-AUTO-175`).
- `#X.added` and `#X.removed` are X gaining or losing entries (a checklist
  of the page), rows (a table), items (a list property, each as often as it
  is there), or keys (a dictionary property) (`FR-AUTO-160`; the properties
  are this record's choice, carried over from `FR-AUTO-056`, and the
  table's are question 1). A single value and a field have no such event
  (`FR-AUTO-156`). A table's rows added and removed are told from the rows
  the device holds for the table before and after the change, as a field's
  event already needs; while its rows are documents of their own (until
  DR-0060 stage 3), only a device that has the page open sees them
  (`FR-AUTO-044`, `FR-AUTO-158`).
- Schedules take literal arguments only, so the server projects them from
  the stored text without running anything (decision 6). A schedule
  anywhere but a header is refused, found by its name by the scanner
  (`FR-AUTO-157`).
- An event written twice is counted once, with a warning
  (`FR-AUTO-154`); anything else in a header is refused at the event with
  the forms it may take (`FR-AUTO-153`). A header's chip the documents no
  longer hold is a missing value (`FR-AUTO-123`), and an event the value's
  kind no longer has (a list property turned into text) makes the
  automation one that cannot run (`FR-AUTO-002`), told when it is listed.

### 3. Triggers only from the automation's own page

A header names values of the automation's own page only: its properties
and its blocks, its checklists and tables included (a table's rows count as
the page's while they are still documents of their own). A header on
another page's value, a chip pasted from another page included, is refused
at the event, saying that the value may be read inside the rule and is
never watched (`FR-AUTO-155`). A formula watches only the page's values
(decision 7). Values of other pages are read, and written where
`FR-AUTO-041` allows, beside the write on the device (`FR-AUTO-044`), but a
change to them starts nothing on this page. A value held in another
document, a table's row, is seen to change only by a device that has the
page open, as today (`FR-AUTO-044`, `FR-AUTO-158`).

### 4. The lexical scope rule, and the change's values as functions

A rule's **scope** is the value X when every event of its header is an
event on X (`.changed`, `.<field>.changed`, `.<key>….changed`, `.added`,
`.removed`); a header
naming two values, or any schedule, has no scope, and a formula has none.
Four functions read the change, and are valid only in a rule whose scope
is their value (`FR-AUTO-162`):

- `old(#X)` — X as it was before the change (nothing when it held
  nothing), of X's type; a checklist or a table as its entries or rows were
  (`FR-AUTO-163`). It replaces DR-0070's `old(<chip>)` everywhere, and the
  "value itself" that `FR-AUTO-053` gave a value left alone and a schedule
  is gone.
- `added(#X)`, `removed(#X)` — a value of X's kind holding only what the
  change added or removed, a removed one as it was; empty when there is
  none (`FR-AUTO-164`). So `if added(#Tasks)` reads as "if entries were
  added" (decision 8).
- `edited(#X)` — for a checklist or a table (this record's choice,
  confirmed), the entries or rows it held before and after whose fields
  read otherwise, in their order (`FR-AUTO-165`). `.changed` also starts on
  a change that only adds, removes, or reorders, so a rule may start with
  `edited(#X)` empty. An entry or a row the change added is not in it, so a
  rule that must catch a new row goes through `#X` instead, where `old` of
  an added row's field is nothing (examples 8 and 8b; question 2). Both
  forms are documented; there is no `changed_rows(#X)`.
- `old(item.field)` — for an item of `#X` in a rule scoped to X, or of
  `edited(#X)` (or of what a list function that keeps its items gives of
  them, `filter`, `sort_by`, `take`, …), the field as it was; an entry the
  change added, read as an item of the whole `#X`, has `old` nothing
  (`FR-AUTO-167`). It is refused on the items of `added(#X)` (they had no
  before) and of `removed(#X)` (they are already as they were)
  (`FR-AUTO-168`).

`added`, `removed`, and `edited` of a value without such parts (a single
value; `edited` of anything but a checklist or a table) are refused at the
call (`FR-AUTO-166`); `added` and `removed` of a table give its rows added
and removed (question 1). A For each may go through `#X`, `added(#X)`,
`edited(#X)`, `removed(#X)`, or a kept part of them; through `removed(#X)`
it may not write its item's fields, which are gone (`FR-AUTO-169`). Out of
scope, each is refused at the call with the header that would allow it
("`old(#Status)` needs a rule that starts only on Status: `on
#Status.changed`"). The completer offers the four only where they are in
scope, and only the parts X has (`FR-AUTO-170`).

They are functions, not members after the chip, because member access
after a chip is a dictionary's key (DR-0070): `#Meta.added` is the key
`added` of Meta. The event spelling lives only in headers, where there is
no member access. After a checklist's or a table's chip, the member forms
(`#Tasks.added`, `#Tasks.added()`) are refused with the function to write.
The change's parts stay functions while list functions are methods
(`#Tasks.count(…)`), and the language's help says why: the parts are about
the change, not the value (question 8).

**What this changes in DR-0070.** Its decision 2 gave `old(<chip>)`
everywhere and refused anything else in the brackets (`FR-AUTO-113`), and
its decision 4 made a call of `old` not written `old(<chip>)` a problem
(`FR-AUTO-114`). This record accepts `old(<item>.<field>)` as
`FR-AUTO-167` and `FR-AUTO-168` say, and `added(`, `removed(`, and
`edited(` beside `old(`. DR-0070's scanner and its shared cases
(`crates/planrs-automation/tests/scan-vectors.json`) learn the three calls
and the item form (a plain name, a `.`, and a field name or a column chip),
so the derived values and the field's chips see them (package T1).

**How an item carries its old fields.** The run gives each item of `#X` in
a rule scoped to X, and each item of `edited(#X)`, a hidden field (`_old`
in the proof of concept) holding its fields as they were, nothing for an
entry the change added; `old(item.field)` runs as `item._old.field`, as
`old(<chip>)` runs under a hidden name. The checker reads the written text,
where an item has no such field, so `item._old` written by hand is refused
as a field the item lacks. Every hidden name's places are mapped back
(decision 11).

### 5. Runs: each matching rule once, one snapshot, all or nothing

- **Which rules.** A change the device makes (one local update, as
  `FR-AUTO-087` counts it) starts each rule whose header holds an event it
  makes true, once however many of its events are, in the order of the
  rules; a value read in a rule and not named in its header starts nothing
  (`FR-AUTO-158`, `FR-AUTO-171`). On the server, a minute starts each rule
  whose header holds a schedule due in it.
- **One snapshot** (the user's decision). Every rule of a run reads the
  same values (`FR-AUTO-172`): the page's values as the change left them,
  after the automations before this one in order of id (`FR-AUTO-010`); for
  a run beside the write, as the device's copy of the page holds them when
  the run starts, right after the change, so an update from elsewhere
  merged in between is read too; another document's values as the device's
  own copy of it holds them then (`FR-AUTO-044`); on the server, the stored
  document at the due minute. `now`, `today`, and `time` are the moment of
  the change or the due minute (`FR-AUTO-055`).
- **How writes combine** (question 3). The writes apply in the order of
  the rules, each on what the earlier ones wrote, so two rules that add to
  one list (the `append` write) both add (`FR-AUTO-197`). Two rules that
  write one value, or values that overlap (`FR-AUTO-079`), where either
  sets it, are refused when the automation is saved, naming both rules and
  the value: with one snapshot, the later set would replace the earlier
  rule's write (`FR-AUTO-198`). The proof of concept's warning is now that
  error, and the snapshot (`FR-AUTO-172`) stays.
- **All or nothing, before writing.** Every rule is evaluated and every
  write checked before any is made; a failure then (a condition or a value
  that fails, a write that cannot be made of its values) fails the run,
  which writes nothing of any rule and reports the rule and why
  (`FR-AUTO-173`). A run beside the write that writes several documents
  keeps `FR-AUTO-083`'s rule: when writing one document fails after others
  were written, the member is told what was changed.
- **Reports by rule.** A run's report names each matching rule and whether
  it ran (with what it wrote), skipped at a condition, or failed with why
  (`FR-AUTO-202`, this record's choice, confirmed). Across automations
  nothing changes: ascending id, each reading what the ones before left
  (`FR-AUTO-010`).
- **Where it runs** (this record's choice, confirmed). When every matching
  rule uses only the page, the run is inside the change, in its update and
  undo step (`FR-AUTO-010`, `FR-AUTO-014`). When any matching rule uses
  another document, all of the run's matching rules run together beside
  the write on the device (`FR-AUTO-044`, `FR-AUTO-199`): their writes to
  the page leave the change's update and are an update of their own, so
  undoing the change no longer undoes them in one step. A rule with a
  schedule, and a formula the server wakes, use only the page's values
  (`FR-AUTO-042`); the server recomputes a formula on a stored update only
  when it uses the page's values alone (decision 7, question 10).
- Resolving a stored automation fills a derived WHEN, the union of its
  headers' events, so `watched`, `conflicts`, `touched_by`, and
  `scheduled_automations` keep working; `fired_in` gives the matching
  rules; `Problem` and a skipped result carry the rule's index.

### 6. Schedules: several, each in its own zone, `every` on the clock

- **Several schedules.** Every distinct schedule over an automation's
  headers (normalised by rule and zone: `every(60 * time.minute)` is
  `every(time.hour)`) is projected once, in the automation's one row, its
  `next_run_at` the earliest of them. When a minute is due,
  `schedule::rules_due(automation, last_due, due)` tells which schedules
  are; schedules due in one minute make one run (`FR-AUTO-171`). Between
  packages T2 and T3, `main` accepts at most one distinct schedule over an
  automation's headers, and no zone on `every`, and runs that schedule as
  today (an interval on DR-0064's anchor), so it never runs one schedule
  two ways (question 12).
- **Catch-up.** A server down past due times runs the automation once when
  it is back, every missed schedule counting as due, so each rule with one
  runs once (`FR-AUTO-179`, amending `FR-AUTO-023`).
- **An `at` already past never fires.** The editor warns at the event
  (`FR-AUTO-180`); the status says so for that schedule.
- **One zone per schedule, none for the workspace.** Each schedule is read
  in the zone it names, or UTC (`FR-AUTO-176`); there is no workspace time
  zone. The editor writes the writer's zone when it builds a schedule
  (`FR-AUTO-070`).
- **`every` runs on the clock of its zone, or UTC** (`FR-AUTO-177`), not
  from an anchor: `every(time.hour)` on the hour, `every(time.day)` at
  midnight, `every(n * time.minute)` at the minutes of each day whose count
  since midnight is a multiple of n. The stored schedule (DR-0064) gains a
  zone for an interval. Past that (question 5): an interval shorter than a
  day must divide a day, and one longer must be a whole number of days,
  others refused at the event with a hint to write `schedule("<cron>")`
  (`FR-AUTO-178`); a whole number of weeks runs at midnight on Mondays,
  counted from Monday 1970-01-05, and other whole numbers of days at
  midnight on days counted from 1970-01-01, both in the zone; the days the
  clocks change are read as `FR-AUTO-067` reads a pattern of the same
  times (`FR-AUTO-177`). This
  replaces the interval's anchor (`FR-AUTO-068`, DR-0064's `anchor_at`):
  every device computes the same times without knowing when the server
  learnt the schedule, and a copy or a re-save does not move them. The
  column is no longer read, and package T3 drops it.
- **A status per schedule.** The status endpoint answers each distinct
  schedule with its next run, computed on read from the definition and the
  last due time, with no new column (`FR-AUTO-181`).

### 7. Formula mode: assignments only, watched values inferred

- A formula is assignments only (`#Progress = <expression>`), stored as
  `set` writes of one rule with no `on` and no `if`; a condition, an
  addition to a list, or a For each is refused (`FR-AUTO-182`). A
  condition goes inside the value (`if #Tasks { … } else { 0 }`), so the
  value is always defined.
- **A formula owns its targets** (question 4). Each run writes what each
  assignment's expression gives, so a member's own edit of a target lasts
  until the formula's next run gives another value. An assignment that
  reads its own target reads it as it was before the run, so
  `else { #Priority }` leaves the value as it is, a member's edit included.
  "When X changes, set Y" is a rule, not a formula (`FR-AUTO-183`).
- **Watched values** are those it reads minus those it writes, at field
  granularity where the reader knows it (`#Tasks.count(|t| t.checked)`
  watches ticks and which entries there are, not labels), the value whole
  otherwise; a change of one runs it (LEVEL), and each assignment writes
  its value, the value already held writing nothing (`FR-AUTO-010`,
  `FR-AUTO-183`). Another page's values are read, never watched.
- **No assignment reads another's target** (question 11). Every assignment
  reads the run's snapshot (decision 5), so one that reads what another
  assignment of the formula writes would read it as it was; it is refused
  at the read, with the other's expression written in its place as the
  hint (`#C = #B * 2 + 1` for `#A = #B * 2` beside `#C = #A + 1`)
  (`FR-AUTO-182`).
- **The server recomputes a formula on a stored update** (question 10,
  package T3b). When the server stores an update from a member's device
  that changes a value a formula watches, it runs the formula on the stored
  document after that update as the automation's author, writing only the
  values that differ from those the document holds, as one stored update;
  its write runs nothing (`FR-AUTO-013`). So two devices that each tick one
  of two tasks offline, each writing Progress 50, leave Progress 100 once
  the server has stored both updates; the server already evaluates parts of
  formulas on stored updates for wake-ups. It recomputes only a formula
  that uses the page's values alone, as it runs a schedule (`FR-AUTO-042`),
  and (choice 10, the lead's, for the user to confirm) only one whose
  assignments read neither their own targets nor the time (`now`, `today`,
  `time.now()`, `time.since`, `time.till`): such a formula's result depends
  only on the page's watched values, so the recomputation is idempotent
  and writes nothing after a device's own run. A formula reading its own
  target (`else { #Priority }`, question 4) or the time could otherwise
  write another value than the device did for the same values. Another
  formula catches up at its next local change, and its midnight check and
  wake-ups stay as below. A recomputation reads the stored document after
  the update, and its `now` is the moment the server stores it, which
  matters only to wake-ups (`FR-AUTO-055`, `FR-AUTO-172`). One whose author
  can no longer write the document writes nothing and is recorded as
  failed (`FR-AUTO-022`). The devices' merge itself still runs nothing
  (`FR-AUTO-016`, `FR-AUTO-204`).
- **`today` → a midnight check in UTC** (`FR-AUTO-184`, this record's
  choice, confirmed). `today` is the UTC date (`FR-AUTO-017`, `FR-AUTO-058`), so it
  changes only at midnight UTC and a check at another zone's midnight would
  read the same day. A zoned day (`time.today("<zone>")`) would move the
  check to that zone's midnight; it is a follow-up.
- **A comparison of `now` with a value → a one-off wake-up**
  (`FR-AUTO-185`; its details are this record's choice, confirmed):
  - The shapes: a comparison (`<`, `<=`, `>`, `>=`) of `now` with an
    expression X; of `X - now` or `time.till(X)` with an expression D; of
    `now - X` or `time.since(X)` with D; either way round; X and D reading
    the page's values and not `now`. The instant is X, X − D, or X + D. Any
    other reading of `now` is warned (`FR-AUTO-186`).
  - The server evaluates X and D on the stored document whenever it stores
    an update that changes a value they read: unlike a schedule, whose
    literal arguments it reads without running anything, a wake-up runs
    part of the formula on the server, within the engine's limits
    (`NFR-AUTO-002`). An X or a D that gives nothing arms no wake-up (a
    comparison with nothing is false, `FR-AUTO-046`).
  - A wake-up is armed only for an instant ahead, and fires once at the
    first whole minute at which the comparison is true: the instant's own
    minute when the instant is on the minute and the comparison is not
    strict, the next minute otherwise (a strict comparison is false at the
    instant itself, and an instant inside a minute is passed only at the
    next).
  - Each wake-up's armed instant and the last instant it fired are kept
    with the automation's projection, in a new column of
    `document_automations`, so a recomputation that gives the same instant
    fires nothing and a new instant arms it again.
  - A formula holds at most 8 wake-ups (`FR-AUTO-203`).
  - Package T3b changes `FR-AUTO-005` (a formula with a midnight check or a
    wake-up needs the server), `FR-AUTO-016` (the server recomputes a
    formula after a merge, `FR-AUTO-204`), `FR-AUTO-020` (the server runs
    a formula at its midnight check and at each wake-up), `FR-AUTO-021` (it learns a formula's watched values and
    wake-ups from the stored update, their instants from the values),
    `FR-AUTO-022` (one whose author can no longer write fails and waits for
    the next), and `FR-AUTO-030` (the list shows them).
- **Warnings**: `now` read otherwise in a formula (`#Age = now -
  #Created`) is computed only when what the formula watches changes
  (`FR-AUTO-186`); a rule comparing a time with `now` or `today` under a
  header with no schedule is checked only when its header's values change
  (`FR-AUTO-200`); a rule reading `today` under a header whose schedule
  names another zone than UTC reads the UTC date, which is not that zone's
  day around its midnight (`FR-AUTO-201`, this record's choice,
  confirmed); an
  assignment adding to the list it writes (`#Log = #Log.append(…)`) adds
  again at every run (`FR-AUTO-187`); a formula that watches nothing and
  reads no time never runs (`FR-AUTO-188`).

### 8. Truthiness

- Where a boolean is needed (a rule's condition, the condition of `if` and
  of `choose(c, a, b)`, an operand of `&&`, `||`, and `!`, the body of a
  test function given to `filter`, `all`, `any`, `count`, `find`), any
  value counts: true unless it is its zero value (DR-0067): false, 0, 0.0,
  empty text, an empty list, an empty dictionary or object, a zero
  duration, and nothing. A time, a user, a page, a place, and a link are
  true (`FR-AUTO-189`).
- The checker accepts any type there; `to_run` wraps every such operand
  not known to be a boolean in `truthy(…)`, as it gives a `sum` its zero.
  `truthy` is an entry of the catalog (anything → a boolean), typed,
  offered, and written by hand too, so the catalog's tests cover it
  (`FR-AUTO-190`).
- Rhai the checker cannot read runs unchecked (`FR-AUTO-047`) and cannot
  be rewritten inside: the run reads such a condition's result through the
  same conversion in Rust, at its root, so a condition never fails for not
  being a boolean; its operands follow Rhai's own rules (`FR-AUTO-191`).
- This changes `FR-AUTO-011` (a condition that is not `true` or `false` no
  longer fails a run), `FR-AUTO-047` (no "condition does not give a
  boolean" problem), `FR-AUTO-059` (the condition of `if` and `choose` is
  any value), and `FR-AUTO-072` (a test function's body is any value).
- **A time as text, with it** (question 6). `text()` of a time always
  writes its time, in RFC 3339 form, at midnight too
  (`2026-12-05T00:00:00Z`, not `2026-12-05`), and so does a template's
  `${…}` and a time written to text; a time written to a date still keeps
  its day. Clock-aligned schedules make midnight common, and
  `` `hourly at ${now}` `` must not print a date alone. This changes
  `FR-AUTO-058` and `FR-AUTO-119`, outside this record's requirements; it is
  a small change of the language, independent of rules. Applied as written,
  it would also print a date as a time: a date is a time at midnight
  (`FR-AUTO-058`), so `${today}`, `text(today)`, a date property in a
  template, and `today` written to text would all give
  `2026-12-05T00:00:00Z`. How a date prints is open question 14, and
  package L2 carries this change once it is answered.

### 9. Loop rules computed from the scripts

- A header event that overlaps a value one of the automation's own rules
  writes is refused when it is saved enabled, naming the event and the
  write, with the narrower event suggested where there is one: `on
  #Releases.changed` beside a write to `row.#Tags` is refused, `on
  #Releases.#Status.changed` is not (`FR-AUTO-175`, the field granularity
  of `FR-AUTO-079`). A formula never watches what it writes, by
  construction.
- `.added` and `.removed` of a checklist or a table overlap nothing an
  automation writes: no action adds or removes a checklist's entries or a
  table's rows (`FR-AUTO-079`, `FR-AUTO-081`). Of a list or a dictionary
  property, which a write replaces whole, they overlap every write to that
  property and are refused beside one (`FR-AUTO-175`), as the proof of
  concept does.
- Across the page's enabled automations, a header event or a formula's
  watched value overlapping what another writes is refused, both ways, as
  `FR-AUTO-064` says of triggers; reading in a rule what another writes is
  allowed.
- Both are computed at saving from the derived WHEN (decision 5) and the
  writes, as today.

### 10. The editor

- The mode is chosen when an automation is created: rules or a formula
  (`FR-AUTO-192`).
- A rule is a card: a `fieldset` whose `legend` is "On", holding its
  events as chip buttons (`aria-haspopup="dialog"`) that open the value
  tree (DR-0070's picker) on the value, with its event (changed, added,
  removed) and, for a list, any field or one field (a value inside a
  dictionary is picked in the tree as `FR-AUTO-076` offers it, with
  changed only); "Add event" adds a
  value of the page or a schedule (`ScheduleField.svelte`'s presets); then
  today's If and Then rows (`FR-AUTO-193`). Rules move up and down by
  buttons that are `aria-disabled` with the reason at the ends; the focus
  stays on the button pressed and the new order is said once in a status
  region (`FR-AUTO-194`).
- A formula shows its assignments (a target chip and an expression field)
  and, read-only, when it runs in words: the values it watches, its
  midnight check, its wake-ups (`FR-AUTO-195`). The list says the same for
  every automation, rule by rule (`FR-AUTO-030`).
- In a text value (`FR-AUTO-120`), `#` offers an old value, and the
  change's parts, only in a rule scoped to it (`FR-AUTO-170`).
- The editor's help for a text value written as a template shows how to
  write a line only when there is something to write, `${if added(#Tasks)
  { … } else { "" }}` (question 9); it is help, and changes no
  requirement.
- Turning a formula into rules puts its assignments in one card with an
  empty header, refused on saving until it has an event (`FR-AUTO-196`).
  The reverse is not offered (this record's choice, confirmed): conditions,
  additions, For each, and the change's values do not fit assignments.
- Guides for package T4: `forms` (a `fieldset` with its `legend` first;
  helper buttons `type="button"`), `dynamic-sort` (move the existing
  nodes, keep the focus on the control, announce once in `role="status"`),
  and those DR-0070's package 4 names (`accessibility`,
  `custom-button-actions`, `dialog`, `accessible-error-announcement`),
  retrieved again when T4 starts.

### 11. Run errors land on the written text

The run compiles a rewritten text: hidden names for the change's
functions and `old`, an item's hidden old field, `truthy(…)` around
operands, DR-0070's derived names for chips. A run's error carries Rhai's
place in that text; the run maps it back through the rewrite's pieces to
the written text: the rule, the part (the header, a condition, an action,
a For each's list), and the UTF-16 range, an error inside an inserted
`truthy(…)` landing on the operand it wraps. Values are named by their
chips' current names, never by a hidden name or an id (`FR-AUTO-174`).
Problems found on saving already are on the written text, since the
checker reads it.

### Worked examples, as rules

```text
// 2. Reopen when something new comes in
on #Tasks.changed {
  if #Status == "Done" && (added(#Tasks) || !#Tasks.all(|t| t.checked)) { #Status = "In progress" }
}

// 3. A live progress value (formula)
#Progress = if #Tasks { #Tasks.count(|t| t.checked) * 100 / #Tasks.count() } else { 0 }

// 4. An activity log, as first written: one kind alone writes an empty "Added: " or "Removed: "
//    line; the editor's help shows `${if added(#Tasks) { … } else { "" }}` (question 9)
on #Tasks.added, #Tasks.removed {
  #Activity = `${#Activity}
Added: ${added(#Tasks).map(|t| t.label).join(", ")}
Removed: ${removed(#Tasks).map(|t| t.label).join(", ")}`
}

// 5. Overdue, on edits and every midnight (UTC)
on #Due.changed, every(time.day) { if #Due < today && #Status != "Done" { #Status = "Overdue" } }

// 6. Raise priority a day before the due date (formula: a wake-up the minute after #Due − 1 day;
//    `else { #Priority }` reads the target as it was, so it stays, question 4)
#Priority = if #Due - now < time.day && #Status != "Done" { "High" } else { #Priority }

// 8. Tag rows that become blocked, through the rows edited: a row added already Blocked is missed
on #Releases.#Status.changed {
  for row in edited(#Releases).filter(|r| r.#Status == "Blocked" && old(r.#Status) != "Blocked") {
    row.#Tags = row.#Tags.append("blocked")
  }
}

// 8b. The same through every row: an added row's old Status is nothing, so it is caught
//     (question 2: both forms are documented)
on #Releases.#Status.changed {
  for row in #Releases.filter(|r| r.#Status == "Blocked" && old(r.#Status) != "Blocked") {
    row.#Tags = row.#Tags.append("blocked")
  }
}

// 9. Only the change that matters runs it: editing Notes runs nothing
on #Status.changed { if #Status == "Done" { #Summary = `Shipped: ${#Notes}` } }

// 11. Two rules, three schedules, one minute: refused when saved, since both rules set
//     #Activity from the snapshot and a run of both on a Monday at 09:00 would keep only the
//     second line (question 3); and until package T3, three schedules are refused (question 12)
on schedule("0 9 * * 1-5") { #Activity = `${#Activity}
Weekday: ${#Tasks.count(|t| !t.checked)} open` }
on schedule("0 9 * * *"), at("2026-12-07 09:00") { #Activity = `${#Activity}
Daily 9:00` }
```

Example 10 (react to another page's Phase) has no form: a header on it is
refused, and a formula reading only it watches nothing and never runs.

### Packages

Each package leaves `main` working, and is accepted with its requirements
when it lands; the questions it touches are decided (below). A note on an
existing requirement names the package whose acceptance changes it.

**The order** (the user's, 2026-12-06, with DR-0074's packages): DR-0074
E2 → T1 → DR-0074 E3 and E4 (with DR-0070's package 2 and T2) →
DR-0070's package 3 with T4 (rule cards) → T3, T3b → DR-0070's packages
4 and 5 → DR-0070's package 6 with T5. Until T3 lands, T4 shows the one
schedule T2 allows (question 12); if T4's assignments need DR-0070's
package 4 (targets that pick values), that package comes with T4. L2
waits for question 14 and is independent of the rest.

- **T0** — this record and `FR-AUTO-150`–`FR-AUTO-205`, proposed; the
  record accepted with the user's decisions (2026-12-05).
- **L1 truthiness** (independent of the rest) — `truthy` in the catalog,
  the `to_run` rewrite, the root conversion, the checker no longer asking
  for a boolean. Accepts `FR-AUTO-189`–`FR-AUTO-191`; changes
  `FR-AUTO-011`, `FR-AUTO-047`, `FR-AUTO-059`, `FR-AUTO-072`.
  *Settled with package L1 (2026-12-06):* the conditions of `&&`, `||`,
  `!`, and `choose` take a condition class that fits any value; `choose`
  reads its condition by truthiness itself, so `to_run` wraps only the
  operands of `&&`, `||`, and `!`, the condition of `if`, and a test's
  body, and the checker compiles that rewritten text, since Rhai refuses
  a literal that is no boolean where it needs one (`if 0 { … }`). An IF
  condition is checked for no type on saving and in the editor, while a
  value written to a boolean is still checked as one (`FR-AUTO-047`). At a
  condition's root, a number that is not finite still fails the run
  (`FR-AUTO-011`). A run's error is placed on the written expression for
  every rewrite (decision 11), `sum`'s zero and plugin calls included,
  each place in it (a lambda's own and its call's), and so is Rhai's
  refusal on saving. A value typed a boolean is left as written only when
  it is one however it runs (a literal, a comparison, `!`, `&&`, `||`, a
  catalog call giving a boolean, a value's name or field); `if c { done }`
  may give nothing and is wrapped. Each `truthy(…)` nests what runs
  deeper against the engine's depth (`MAX_EXPRESSION_DEPTH`, 32; Rhai
  counts a call and its argument, so a wrap costs more than one level):
  since the checker compiles what runs, an expression the wrapping takes
  past it is refused when written, on the wrapped value, never at a run.
  The If field offers what gives a boolean first without asking for one
  (`FR-AUTO-048`): `ExpressionField`'s `prefer` ranks its suggestions,
  while its check is given no type.
- **L2 a time as text** (independent of the rest; waits for open
  question 14) — `text()` of a time, a template's `${…}`, and a time
  written to text always with its time (question 6), a date printing as
  question 14 decides. Changes `FR-AUTO-017`, `FR-AUTO-058`,
  `FR-AUTO-119`.
- **T1 header and scope** (after DR-0070 package 1) — the scanner and
  `scan-vectors.json` learning headers, `added(`, `removed(`, `edited(`,
  and `old(<item>.<field>)`; `dsl/service/header.rs` with a clock handed
  to the checker for a past `at`, a table's `.added` and `.removed`
  (question 1), a value inside a dictionary by its keys (question 13), and
  `every`'s refused intervals (question 5); the scope check; the four
  functions typed, a table's `added` and `removed` included, with the
  help saying why they are functions (question 8); an item's hidden old
  field; reads at field granularity (`reads.rs`); the rules' time
  warnings. Accepts `FR-AUTO-153`–`FR-AUTO-157`, `FR-AUTO-162`–
  `FR-AUTO-170`, `FR-AUTO-178`, `FR-AUTO-180`, `FR-AUTO-200`,
  `FR-AUTO-201`; changes `FR-AUTO-002`, `FR-AUTO-053`, `FR-AUTO-076`,
  `FR-AUTO-113`, `FR-AUTO-114`, `FR-AUTO-116`, `FR-AUTO-117`.
  *Landed dark (2026-12-06): see "Settled with package T1"; it accepted
  `FR-AUTO-153`–`FR-AUTO-157`, `FR-AUTO-162`, `FR-AUTO-166`,
  `FR-AUTO-168`, `FR-AUTO-178`, `FR-AUTO-180`, `FR-AUTO-200`, and
  `FR-AUTO-201`, and left the others proposed with notes.*
- **T2 rules and runs** (inside DR-0070 package 2; needs the list
  functions, `FR-AUTO-139` onward: `append`, `append_all`, `join`, which
  the examples use, now on `main`) — `rules` in
  stored shape 2, the derived WHEN, the rule loop in `fired_in` and
  `run_in`, a table's rows added and removed and a value inside a
  dictionary as events, one snapshot, how writes combine with two rules
  setting one value refused (question 3), all or nothing, reports by rule,
  where a run happens, `Problem` with a rule's index, formula mode's
  watched values, warnings, and refusals (an assignment reading another's
  target, question 11), the loop rules, run errors mapped back; the proof
  of concept's examples and refusals as one table test in `src/lib.rs`.
  Schedules in headers: at most one distinct schedule over an
  automation's headers, and no zone on `every`, until T3, that schedule
  run as today (an interval on DR-0064's anchor) (question 12). Accepts
  `FR-AUTO-150`–`FR-AUTO-152`, `FR-AUTO-158`–`FR-AUTO-161`, `FR-AUTO-205`,
  `FR-AUTO-171`–`FR-AUTO-175`, `FR-AUTO-182`, `FR-AUTO-183`,
  `FR-AUTO-186`–`FR-AUTO-188`, `FR-AUTO-197`–`FR-AUTO-199`,
  `FR-AUTO-202`; changes `FR-AUTO-004`, `FR-AUTO-005`, `FR-AUTO-007`,
  `FR-AUTO-008`, `FR-AUTO-010`, `FR-AUTO-015`, `FR-AUTO-044`,
  `FR-AUTO-045`, `FR-AUTO-063`, `FR-AUTO-064`, `FR-AUTO-077`,
  `FR-AUTO-079`, `FR-AUTO-082`, `FR-AUTO-083`, `FR-AUTO-085`,
  `FR-AUTO-086` (its events, and its refusal on a table),
  `FR-AUTO-092`, `FR-AUTO-129`.
  *Landed dark with DR-0074's package P2 (2026-12-06): see DR-0074's
  "Settled with package E4a". It accepted `FR-AUTO-151`, `FR-AUTO-163`–
  `FR-AUTO-165`, `FR-AUTO-167`, `FR-AUTO-171`–`FR-AUTO-173`,
  `FR-AUTO-197`, `FR-AUTO-198`, and `FR-AUTO-202`, and left the others
  proposed with notes until DR-0074's package P4 stores rules from the
  editor; the table test holds examples 1–5, 7, 8b, and 11 and the
  refusals the model has (6 waits for T3b, 8 for DR-0060 stage 3). The
  item's hidden old field is `__old`, and the change's values run as
  `__<call>_<value>`.*
- **T3 schedules** — several schedules (lifting T2's one), `every` on the
  clock with zones (question 5), `rules_due`, catch-up, the status per
  schedule, `anchor_at` dropped; PostgreSQL tests. Accepts `FR-AUTO-176`,
  `FR-AUTO-177`, `FR-AUTO-179`–`FR-AUTO-181`; changes `FR-AUTO-020`,
  `FR-AUTO-021`, `FR-AUTO-023`, `FR-AUTO-025`, `FR-AUTO-042`,
  `FR-AUTO-065`–`FR-AUTO-067`, `FR-AUTO-069`, `FR-AUTO-071`; replaces
  `FR-AUTO-068`.
- **T3b time in formulas** — the midnight check, wake-ups with their
  bookkeeping column, and the server's recomputation of a formula on a
  stored update that changes what it watches, for a formula that reads
  neither its own targets nor the time (question 10, choice 10). Accepts
  `FR-AUTO-184`, `FR-AUTO-185`, `FR-AUTO-203`, `FR-AUTO-204`; changes
  `FR-AUTO-005`, `FR-AUTO-016`, `FR-AUTO-020`, `FR-AUTO-021`,
  `FR-AUTO-022`, `FR-AUTO-030`, `FR-AUTO-042`, `FR-AUTO-055`,
  `FR-AUTO-172`, `FR-AUTO-183`.
- **T4 editor** (replaces DR-0070 package 4's trigger picker; targets still
  pick values there) — rule cards, the formula's assignments and "Runs
  when", the mode at creation, and the help on a line written only when
  there is something to write (question 9). Accepts
  `FR-AUTO-192`–`FR-AUTO-196`; changes `FR-AUTO-030`, `FR-AUTO-031`,
  `FR-AUTO-070`, `FR-AUTO-120`; withdraws the trigger clause of
  `FR-AUTO-118`.
- **T5 removal of the old triggers** (inside DR-0070 package 6) — WHEN,
  `trigger`, `trigger.added` and `trigger.removed`, and the trigger kinds
  removed from Rust and the web. Replaces `FR-AUTO-056` (by `FR-AUTO-160`
  and `FR-AUTO-164`); withdraws the `trigger` of `FR-AUTO-017` and
  `trigger.added` and `trigger.removed` of `FR-AUTO-086`.

## Settled with package T1

Package T1 landed dark (2026-12-06): a rule's header and its expressions
are checked as expression documents (DR-0074), every problem in the
document's positions through E2's span map, and nothing stores or runs a
rule until DR-0074's package P2 (E4a, with T2). Legacy automations are
reset (DR-0074, "Settled with package E1"), so T1 builds nothing for
shape 1. What it settled, its deviations from the record's text
included:

- **What it accepted.** `FR-AUTO-153`–`FR-AUTO-157`, `FR-AUTO-162`,
  `FR-AUTO-166`, `FR-AUTO-168`, `FR-AUTO-178`, `FR-AUTO-180`,
  `FR-AUTO-200`, and `FR-AUTO-201`, whose whole text it evidences. It
  left proposed, each with a note on what it landed, those whose text
  needs a run or the editor: `FR-AUTO-163`–`FR-AUTO-165` and
  `FR-AUTO-167` (typed now, their values given with package P2),
  `FR-AUTO-169` (`Rule::item_write` tells now, the refusal of the write
  with package P2, which checks a rule's actions), and `FR-AUTO-170` (the
  completer offers by scope now, the field with package P3, DR-0074's
  E4b). `FR-AUTO-002`'s change is half landed the same way: a header
  refuses an event its value lacks; an automation stored with one is one
  that cannot run with package P2.
- **Where it lives.** `dsl/service/header.rs` reads a header
  (`read_header` on Rhai, `check_header` on a document, with a
  `HeaderContext` of the values' types, the page, and the clock);
  `dsl/service/scope.rs` holds the rule a body is read in (`Rule`: its
  scope, whether it has a schedule, whether one is zoned, the For each's
  items' `Origin`, and whether it is a formula), what a value's kind has
  (`Parts`), and what is checked where the checker does not read the Rhai;
  the checker reads the rule (`read_rule`, `rewrite_in`), not `check.rs`
  alone as the code anchors foresaw; `document.rs` gains
  `check_rule_document` and `complete_rule_document` beside E2's entries;
  `dsl/service/reads.rs` tells what an expression reads.
- **A value's events and parts come from its type**, the one the checker
  is given for its chip: a list of objects is a checklist or a table
  (fields, `.added`, `.removed`, `edited`), another list a list property
  and a dictionary a dictionary property (`.added` and `.removed`; a
  dictionary also its keys), anything else a single value (`.changed`
  only). A value whose type is not known has every part, so nothing is
  refused of it.
- **The header's grammar, as built.** A duration is also written
  `time.unit * n` and `time.duration("…")` of whole minutes; `at` takes
  `YYYY-MM-DD HH:MM` and the stored `YYYY-MM-DDTHH:MM`; a trailing comma
  is read as Rhai reads a list's; more than 8 events are refused at the
  header (`FR-AUTO-152`, accepted with T2). A past `at` is warned against
  the clock the caller hands in (`HeaderContext::now`), in the `at`'s
  zone.
- **Time zones.** `schedule(…)`, `at(…)`, and `every(…)` each take an
  optional zone, UTC when left out, checked against the bundled tz
  database: `schedule` and `at` already run in their zone (DR-0064), so a
  rule "daily at 09:00" in the writer's zone keeps it once rules are
  stored; `every`'s zone is read now and refused by T2 until T3 runs
  `every` on the clock (question 12).
- **Messages name values by their generated names** (`old(v_…) needs a
  rule that starts only on v_…: on v_….changed`), as DR-0071's examples
  name them by chip; the core does not know names, and DR-0074's packages
  rename them (P1 in the field, P2 in runs).
- **The member forms.** `#Tasks.added` after a list's chip is refused
  naming the function and the header that allows it; `#Meta.added` after
  a dictionary's is its key. A method's call, `#Tasks.added()`, is text
  spelling the change's part in a document (`FR-AUTO-213`), so E1's
  message is the one told.
- **A lambda's item read as it was is code.** The two-way check (DR-0074)
  no longer calls `old(<name>.<field>)` a spelled node when `<name>` is
  neither the For each's item nor a chip: no node can stand for a
  lambda's item, so the checker's tree reads it, by where its list's items
  come from (`Origin`, through list functions that keep their items);
  the For each's item written so is still text that spells its `item`
  node. Where the checker does not read the Rhai, such a call is refused.
- **An item's hidden old field.** `old(t.f)` runs as `t._old.f`
  (`engine::OLD_FIELD`), and L1 reads it by truthiness where a boolean is
  needed, since it is nothing for an entry the change added. The run
  gives each item its `_old` with package P2.
- **Where the checker does not read the Rhai**, each `value` node with
  `of` is checked against the scope and the value's parts, each `item`
  node read as it was against the For each's items, and any other call of
  `old` refused; `schedule`, `every`, and `at` are refused by their name
  wherever a rule's expression calls them, a method of the name not.
- **Outside a rule** (an automation stored before rules, until it is
  reset), `added`, `removed`, and `edited` stay no function of the
  language, and `old(<chip>)` is read as DR-0070 reads it.
- **The time warnings** are told on `now`, `today`, `time.now()`,
  `time.since`, and `time.till` inside a comparison of a rule whose header
  has no schedule (`FR-AUTO-200`), and on `today` in a rule with a
  schedule in a zone other than UTC (`FR-AUTO-201`); a formula's are
  T3b's.
- **Reads** (`reads.rs`): each value whole, its entries (which there are
  and their order), the fields its entries' lambdas or the For each's
  item read, or the values at its keys; each value whole where the
  checker does not read the Rhai. Package T2 watches a formula's values
  and finds the loop rules by it.
- **No new scanner kinds**, as DR-0074 settled with E1. The shared vectors
  (`tests/document-vectors.json`) gain a lambda's item read as it was, the
  For each's item spelled in text, and a header.

## Choices of this record, confirmed by the user (2026-12-05)

The user decided the rules, headers, own-page triggers, the scope rule
and its four functions, one snapshot, several schedules each in its zone,
`every` on the clock, formulas of assignments, truthiness, and the
editor's cards. These were chosen here, to fill what the decisions left
unsaid, and the user confirmed each as written:

1. `today` is the UTC date, so a formula reading it is checked at midnight
   UTC (`FR-AUTO-184`), and a zoned schedule reading it is warned
   (`FR-AUTO-201`).
2. The limits: a header of at most 2,048 bytes as written; 16 rules, 8
   events a header, 8 distinct schedules an automation (`FR-AUTO-152`;
   one until package T3, question 12); 8 wake-ups a formula
   (`FR-AUTO-203`).
3. A zone on `every`, optional, UTC when left out (`FR-AUTO-153`,
   `FR-AUTO-176`).
4. `.added` and `.removed` on list and dictionary properties, as
   `FR-AUTO-056` allows today (`FR-AUTO-160`, `FR-AUTO-164`), overlapping
   every write to that property (`FR-AUTO-175`).
5. `edited` only on checklists and tables (`FR-AUTO-165`, `FR-AUTO-166`).
6. A formula turned into rules one way only (`FR-AUTO-196`).
7. A run whose matching rules use another document happening beside the
   write, all of them, their page writes leaving the change's update
   (`FR-AUTO-199`).
8. The wake-ups' details: the comparison shapes, nothing arming none, the
   first whole minute, and the bookkeeping column (`FR-AUTO-185`).
9. Reports by rule (`FR-AUTO-202`).

One more was chosen after the review, by the lead, as a technical choice;
the user has not yet confirmed it:

10. **For the user to confirm:** the server recomputes on a stored update
    (question 10) only a formula whose assignments read neither their own
    targets nor the time (`now`, `today`, `time.now()`, `time.since`,
    `time.till`), so its run depends only on the page's watched values and
    writes nothing after the device's own run; another formula catches up
    at its next local change, its midnight check and wake-ups unchanged
    (`FR-AUTO-204`).

## Proof of concept

Built on branch `planrs-poc-scopes`, in
`crates/planrs-automation/src/dsl/service/poc/` behind the `poc-scopes`
feature (`d92b89a` the first build, `8c03efd` the user's decisions
applied, `2e50b10` the worked examples as one table test), on the
checker's reader, the catalog, and the engine's limits; nothing in
production reads it. Its report plays every example:

```sh
scripts/cargo run -p planrs-automation --features poc-scopes --example poc_report
```

- **Confirmed**: the lexical scope rule is decidable on the checker's tree
  and its messages name the fix; a rule matched by two events runs once;
  schedules due in one minute make one run; one snapshot with all-or-
  nothing failure; the field-level loop rule with its suggested header; a
  formula's field granularity (a rename of an entry runs no progress
  formula); another page read and never watched.
- **Changed after it, by the user**: the change's parts as members
  (`#Tasks.added` in a body) became the functions `added`, `removed`,
  `edited`, and `old`, freeing member access for dictionary keys; a
  formula with conditions left its value as the last true run wrote it, so
  a formula is assignments only; `every` counted from when the schedule was
  saved surprised (a daily run at the time of saving), so it runs on the
  clock; a field header now also fires on entries and rows added and
  removed with that field.
- **Found for the implementation**: `truthy` must be an entry of the
  catalog, or the checker refuses the rewritten text it checks, and Rhai the
  checker cannot read needs the conversion at the root; a run's error
  pointed into the rewritten text; a wake-up recomputed after an unrelated
  change fired again without bookkeeping; a strict `<` against `now` is
  false at the computed instant, so the wake-up belongs a minute later;
  `old(item.field)` of an entry new under a whole-list scope has no before,
  and is nothing. Built again with every decision of this record, it
  raised the questions decided below.

## Consequences

- **Positive** — What starts a run is written where the run is: a reader
  sees `on #Status.changed` and knows that editing Notes runs nothing.
  Values read in a rule never trigger it, so appends and rewrites do not
  repeat on unrelated changes, and the loop rules are computed from what
  the writer named. `old` means one thing: the value before the change that
  started this rule. A formula covers the spreadsheet case (a value always
  derived from others) without headers, and time-based formulas wake
  themselves. Schedules are part of the script, each with its zone, so a
  page's automations read the same in every zone, and `every` previews the
  same times on every device, offline. `if added(#Tasks)` and `if
  #Tasks` read as members say them.
- **Negative** — Two modes to learn, and a formula cannot become rules
  and back freely. A rule that wants the change's values of two values
  must be split into two rules. Truthiness hides a wrong type in a
  condition (`if #Count` where a comparison was meant) that the checker
  used to refuse; the editor no longer says "needs a boolean". The
  catch-up and wake-up bookkeeping add state to the server's projection,
  and wake-ups and recomputations make the server evaluate formulas on
  stored updates. `every` moves an interval's runs to the clock: an
  existing interval's next run can come up to one interval sooner than
  before, and an interval shorter than a day that divides no day, or
  longer than a day and no whole number of days, is refused. A run that
  uses
  another document takes the page's writes out of the change's update, so
  undoing the change leaves them. A formula's value is stale on the
  devices between an offline merge and the server's recomputation (two
  devices each tick one of two tasks; each writes Progress 50, and the
  merge holds 50 until the server stores the second update and writes
  100), and a formula that reads another document, its own target
  (`else { #Priority }`), or the time (`now`, `today`) is not recomputed
  on the server at all, catching up at the next local change (question
  10, choice 10). A value derived
  from a derived value has no form: an assignment reading another's target
  is refused, so the writer writes the other's expression in its place
  (question 11); another formula may not watch what this one writes
  (`FR-AUTO-064`), and what an automation writes runs nothing
  (`FR-AUTO-013`). Two rules may not set one value, even when they never
  run together (question 3). `today` is the UTC date: a rule on
  `every(time.day, "Europe/Berlin")` runs at 23:00 UTC and reads the day
  before (`FR-AUTO-201` warns). Reacting to a change on another page has
  no form (example 10). A time written as text changes form at midnight
  (`2026-12-05T00:00:00Z` where `2026-12-05` was written), and how a date
  prints waits for question 14, so package L2 waits too.
- **Invariants** — Only a header's events start a rule, and only values
  of the automation's own page start anything; what an automation writes
  runs nothing (`FR-AUTO-013`); a run reads one snapshot and writes
  nothing when it fails before writing; `old`, `added`, `removed`, and
  `edited` are read only in their value's scope; a schedule's arguments are
  literals the server reads without running the script; every place told to
  a writer is in the written text.
- **Follow-up** — The packages, each accepting its requirements as it
  lands; choice 10 and question 14, for the user; a zoned `today`; a `changed_rows(#X)` (edited and added rows
  together), if members need it, as a new requirement (question 2);
  reacting to another page (example 10) needs a decision of its own (a
  read on the server, or a cross-page trigger with its access rules).

## Alternatives considered

- **Event predicates in conditions, with flow-sensitive `old`**
  (`if #Tasks.changed && …`, `old(#X)` valid where an event on X is known
  to hold) — the user's previous refinement. The checker must follow
  control flow through `&&`, `if`, and lambdas; a reader cannot tell at a
  glance what runs it; every value read is still watched and the
  predicates only filter, so runs happen for nothing.
- **WHEN inferred only** (reads minus writes, with an "only when…"
  narrowing stored beside) — the edge cases of the context; the narrowing
  is a second, hidden list. It is kept as formula mode, where it is what
  members want.
- **A workspace time zone** — one more setting, schedules of one page in
  different zones, and a script that does not say its own zone; dropped by
  the user for a zone per schedule.
- **Interval anchors at saving** (DR-0064) — a daily schedule runs at the
  time it was saved, differently on a copy or after a re-save, and a
  preview needs the server's anchor.
- **The change's parts as members** (`#Tasks.added` in a body) — they
  clash with a dictionary's keys after its chip.
- **A formula with conditions** — its value is left as the last true run
  wrote it.
- **Headers on another page's values when the device sees the change**
  (the earlier answer) — runs depend on which device held what, and the
  loop rules cannot see the other page's automations.
- **`on … { … }` as Rhai custom syntax** — the engine is expression-only
  and built without custom syntax; data stays checkable piece by piece,
  and the listing only prints it.
- **Mixing handlers and a formula** — two meanings of "runs when" in one
  automation, and loop rules that mean different things per rule.

## Decided after review (2026-12-05)

The proof of concept and the review raised these questions; the user
answered each as it recommended. Each decision names the requirements it
settles and the package that delivers it; those requirements stay
proposed until their package lands.

1. **A table's `.added` and `.removed`.** A field's event already fires for
   rows added and removed, so a table had an "added" event under another
   name. Decided: `#X.added`, `#X.removed`, `added(#X)`, and `removed(#X)`
   are allowed on a table, its rows added and removed told from the rows
   the device holds for it before and after the change (its rows become
   blocks of the page at DR-0060 stage 3 anyway); they overlap nothing an
   automation writes. Settles `FR-AUTO-156`, `FR-AUTO-160`, `FR-AUTO-161`,
   `FR-AUTO-164`, `FR-AUTO-166`, `FR-AUTO-175`, and `FR-AUTO-086`'s
   refusal of such a trigger on a table. Packages T1 (the header and the
   functions typed) and T2 (the events and parts run).
2. **`edited(#X)` leaves out what was added.** Example 8 misses a row added
   already Blocked; example 8b, through the whole list with
   `old(r.#Status)` nothing for a new row, catches it. Decided: both forms
   are documented, `edited(#X)` for rows edited only and `#X` with
   `old(item.field)` for edited and added together; there is no
   `changed_rows(#X)` now, and it can be added later as a new requirement.
   Settles `FR-AUTO-165`, `FR-AUTO-167` (notes; their meaning unchanged).
   Package T1 (the help of `edited` names the other form).
3. **Two rules setting one value in a run.** With one snapshot, the later
   set replaced the earlier (example 11 lost its weekday line). Decided:
   two rules of an automation that write one value, or values that overlap
   (`FR-AUTO-079`), where either sets it, are refused when it is saved,
   naming both rules and the value; the proof of concept's warning is now
   that error, and the one snapshot stays. Two rules adding to one list
   both add. Settles `FR-AUTO-197`, `FR-AUTO-198`. Package T2.
4. **A formula's "keep the value".** Decided: a formula owns its targets;
   each run writes what each assignment gives, so a member's edit of a
   target lasts until the next run gives another value, and an assignment
   reading its own target (`else { #Priority }`) reads it as it was before
   the run, so the value stays. "When X changes, set Y" is a rule, not a
   formula. Settles `FR-AUTO-182`, `FR-AUTO-183`. Package T2.
5. **`every` on the clock past the simple cases.** Decided: an interval
   shorter than a day must divide a day (so every interval that divides an
   hour does), and one longer than a day must be a whole number of days;
   others are refused at the event with a hint to write
   `schedule("<cron>")`. A whole number of weeks runs at midnight on
   Mondays, counted from Monday 1970-01-05; another whole number of days
   at midnight on days counted from 1970-01-01; both in the zone. The days
   the clocks change are read as `FR-AUTO-067` reads a pattern of the same
   times. Settles `FR-AUTO-177` (no longer the proof of concept's gap
   before midnight) and `FR-AUTO-178` (applies). Packages T1 (the refusal)
   and T3 (the clock).
6. **`${now}` at midnight prints a date.** Decided: `text()` of a time
   always includes its time, in RFC 3339 form at midnight too
   (`2026-12-05T00:00:00Z`); a template's `${…}` and a time written to text
   follow it, and a time written to a date keeps its day. How a date
   prints: open question 14. Settles `FR-AUTO-058`, `FR-AUTO-119`, outside
   this record's requirements, and touches `FR-AUTO-017`. Package L2, which
   waits for question 14 (after the review it moved out of L1: applied as
   written, it would print every date as a time).
7. **Rhai's own `append`.** Decided: `append` of a list adds it as one
   item, and `append_all` spreads its items. `main` already does so: the
   engine's own two-list `append` comes before the array package's
   (`lists_are_appended_and_joined`: `[[1]].append([2])` gives
   `[[1], [2]]`). Settles nothing of this record; an implementation note on
   `FR-AUTO-139`–`FR-AUTO-140`, their meaning unchanged. No package.
8. **Two call styles.** Decided: the change's parts stay functions
   (`added(#X)`) beside methods for list functions (`list.append(…)`), and
   the language's help says why: the parts are about the change, not the
   value, and member access after a chip is a dictionary's key. Settles
   `FR-AUTO-162` (a note). Package T1 (the catalog's help for `old`,
   `added`, `removed`, and `edited`).
9. **Empty lines in a log.** Decided: a writer's concern, met by the
   editor's help on a text value written as a template, which shows
   `${if added(#Tasks) { … } else { "" }}` for a line written only when
   there is something to write. Settles no requirement. Package T4.
10. **A formula after a merge, and against the server.** Decided: when the
    server stores an update from a member's device that changes a value a
    formula watches, it runs the formula on the stored document as the
    automation's author, writing only the values that differ (so nothing
    after a device's own run, and its write runs nothing, `FR-AUTO-013`).
    It recomputes only a formula that uses the page's values alone, as it
    runs a schedule (`FR-AUTO-042`), and, after the review, only one whose
    assignments read neither their own targets nor the time, so the
    recomputation is idempotent (choice 10, the lead's, for the user to
    confirm); one whose author can no longer write writes nothing and is
    recorded as failed (`FR-AUTO-022`). Settles `FR-AUTO-204` (new),
    `FR-AUTO-183` (a note), `FR-AUTO-016` (a note: the merge itself still
    runs nothing), and `FR-AUTO-055` and `FR-AUTO-172` (notes: the stored
    document after the update, `now` the moment it is stored). Package
    T3b, which already evaluates formulas on stored updates for wake-ups.
11. **An assignment reading another's target.** Decided: refused at the
    read, with the other's expression written in its place as the hint
    (`#C = #B * 2 + 1` for `#A = #B * 2` beside `#C = #A + 1`); the one
    snapshot stays for formulas, and `FR-AUTO-013` stays. Settles
    `FR-AUTO-182`, `FR-AUTO-183`. Package T2.
12. **`main` between packages T2 and T3.** Decided: T2 accepts at most one
    distinct schedule over an automation's headers, and no zone on
    `every`, and runs it as today (an interval on DR-0064's anchor),
    refusing more until T3 lifts the limit to 8; `main` never runs one
    schedule two ways. Settles the timing of `FR-AUTO-152` (a note) and
    `FR-AUTO-176`–`FR-AUTO-181`, not their text. Packages T2 and T3.
13. **A header on a value inside a dictionary.** Decided: yes, by its keys
    after the property's chip, at any depth (`on #Meta.owner.changed`),
    true when the value at that place reads otherwise after the change, as
    `FR-AUTO-077` reads a value inside a property today; it is an event on
    the property for the scope rule, has no `.added` or `.removed`, and
    does not overlap a value beside it in the dictionary (`FR-AUTO-079`).
    Settles `FR-AUTO-153`, `FR-AUTO-205` (new), `FR-AUTO-076`,
    `FR-AUTO-077`. Packages T1 (the
    header) and T2 (the event run).

## Other open questions

Raised by the review after the decisions above; the user has not seen
it, and package L2 waits for it.

14. **How a date prints.** Question 6 makes a time written as text always
    include its time, but a date is a time at midnight (`FR-AUTO-058`), so
    `${today}`, `text(today)`, a date property in a template, and `today`
    written to text would all give `2026-12-05T00:00:00Z` where
    `2026-12-05` is written today, and `today` is told as `YYYY-MM-DD`
    (`FR-AUTO-017`). Should a date (`today`, a date property, a date read
    with `time.parse` of a date) print as its date, with only times always
    printing their time? **Recommended**: yes. A time value carries
    whether it is a date: `today`, a date property, and `time.parse` or
    `time.date` of a date give one; arithmetic of whole days (`add_date`,
    adding `time.day` or `time.week`) keeps it; adding or subtracting a
    duration that is no whole number of days makes it a time. A date
    prints as `2026-12-05`, a time always as RFC 3339, `now` at midnight
    included. Touches `FR-AUTO-017`, `FR-AUTO-058`, `FR-AUTO-119`; package
    L2.

## Settled with DR-0060 stage 3 (2026-12-07)

Landing tables as own-page `column` and `row` blocks closes the stage-3
table items above and adds direct column triggers and column projection
(`FR-AUTO-223`–`228`):

- **Native own-page table runs and PoC Example 8 / R8 / R11.** Because
  tables now resolve as `in_page: true` lists of `row` blocks, `.added`,
  `.removed`, `added(#Table)`, `removed(#Table)`, `edited(#Table)`, and
  `old(row.#Col)` run natively inside the write and on server schedules,
  unlocking PoC Example 8 and Refusals R8 and R11 (`FR-AUTO-223`–`225`).
- **Column changed trigger (`#Table.<Column>.changed`).** Watching a single
  table column fires whenever any row's cell in that column changes or a row
  holding a non-null cell in that column is added or removed, and ignores
  changes to other columns and column reorders (`FR-AUTO-161`,
  `FR-AUTO-226`). Header dot-completion (`complete_header_document`) checks
  `value_chip(last)` rather than a `v_` prefix so `v_col_<id>` column chips
  are recognized as fields of the preceding table chip and offer `.changed`.
- **Column / field projection on lists of records (`List<Record>.<field>`).**
  Reading a column or field directly on a list of records (`#Table.#Amount`,
  `#Table.filter(|r| r.#Active).#Amount`, `added(#Table).#Amount`,
  `old(#Table).#Amount`, `#Tasks.checked`) is typed as `[]<field_type>` by
  `Checker::field`, requiring zero XML or grammar changes (`FR-AUTO-227`).
  `rewrite_in` performs a suffix-only rewrite of `.<field>` to
  `.__column("<field>")` so it never overlaps `old(...)`, `truthy(...)`, or
  `sum` zero-markers and preserves exact span mapping; native `__column` in
  `lists.rs` charges one engine operation per item (`FR-AUTO-074`) and yields
  `()` for missing cells so every aggregation (`sum`, `avg`, `median`,
  `percentile`, `min`, `max`, `count`, `unique`, `join`) works directly.
- **Formula auto-watching and completions.** `reads.rs` records
  `entries = true` and the projected field on the source list for
  `List<Record>.<field>` (including through `filter` and chained
  aggregations), and dot-completion in both headers and expressions offers
  table columns by display label (`kind: "field"`, `from` at the `.`, `to` at
  the caret, `insert: ".v_col_<id>"` so `importExpressionText` lifts it into
  `.<column/>`) after `#Table.` and type-matched list/aggregation functions
  after `#Table.<Column>.` (`FR-AUTO-228`).

## Code anchors

- Reference implementation (never merged): branch `planrs-poc-scopes`,
  `crates/planrs-automation/src/dsl/service/poc/` (`header.rs` the
  grammar, `body.rs` the scope rule, the rewrite with an item's `_old`,
  truthiness, reads, and wake-ups, `run.rs` the runs, `mod.rs` the modes,
  the limits, and the loop rule, `demo.rs` the examples and refusals,
  `tests.rs` the table test).
- Landed with package T1: `crates/planrs-automation/src/dsl/service/`
  `header.rs` (the header), `scope.rs` (the scope rule), `reads.rs`,
  `check.rs` (the change's functions read in a rule, `read_rule`,
  `rewrite_in`), `catalog.rs` (the four functions and their help),
  `complete.rs` (`complete_rule`), `document.rs`
  (`check_rule_document`, `complete_rule_document`, a lambda's item read
  as it was), `tests/document-vectors.json`, and `tests/robustness.rs`.
- To come: `times.rs` (a time as text and whether it is a date, package L2),
  `src/model.rs` (`rules`, the derived WHEN), `src/run.rs` (`fired_in`,
  `run_in`), `src/analysis.rs` (`conflicts`, two rules setting one
  value), `src/schedule.rs` (`every` on the clock, `rules_due`),
  `src/ports/repository.rs` (`scheduled_automations`, wake-ups) and a
  migration adding the wake-ups' column to `document_automations`, the
  server's store of an update (`src/controller/automations.rs`, a formula
  recomputed, question 10), `web/src/lib/components/automations/` (rule
  cards, the formula).
- Landed with DR-0060 stage 3: `crates/planrs-automation/src/dsl/service/`
  `document.rs` (`complete_header_document` recognizing `v_col_<id>` chips),
  `check.rs` (`Checker::field` list-record projection and suffix-only
  `rewrite_in` to `.__column`), `lists.rs` (`__column` with `charged`),
  `reads.rs` (auto-watching projected fields across chained calls),
  `complete.rs` (column and aggregation completions);
  `crates/planrs-automation/src/lib.rs` (PoC Example 8, R8, R11, column
  trigger and projection tests).
