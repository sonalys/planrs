# DR-0071: An automation is rules, each starting with an `on` header of events on the page's own values or of schedules, or one formula of assignments; the change's values are in scope only under a header on that value; any value counts where a boolean is needed

Status: proposed (2026-12-04); the user's decisions and this record's own
choices (listed below, for the user to confirm), to be reviewed by the
user with its open questions before its packages start; each requirement
is accepted with the package that delivers it. When accepted, it amends
DR-0062 (one WHEN list of triggers, stored beside the conditions), DR-0063
(a condition must give a boolean; `trigger` and `old` of every value),
DR-0064 (one anchor per interval, counted from when the server learnt it;
one status per automation), DR-0065 (a test function's body a boolean; a
For each through a list value only), DR-0066 ("What fires it": triggers
and `trigger.added`), and DR-0070 (decision 2, `old(<chip>)` everywhere;
decision 4, the scanner's chips and calls of `old`; decision 5, a
trigger's stored shape; decision 9, triggers picked as values). It follows
DR-0070's chips and lands inside its packages 2 and 6.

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
  (`FR-AUTO-016`, `FR-AUTO-013`); scopes do not change that (but see open
  question 10 for formulas).

A proof of concept (branch `planrs-poc-scopes`, never merged) built the
scopes idea in the crate behind a feature: the header grammar, the lexical
scope rule, truthiness by a rewrite, runs of several rules on one
snapshot, formula mode with time inference, and a report of the user's ten
worked examples, more of its own, and refusals, played over simulated
changes and firings. Its findings and the user's decisions after it are
below.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-150`–`FR-AUTO-203`, proposed).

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
- **Limits** (this record's choice): at most 16 rules, 8 events in a
  header, 8 distinct schedules over an automation's headers, and a header of
  at most 2,048 bytes as written, measured before it is read, as an
  expression is (`FR-AUTO-124`, `FR-AUTO-152`). The 64 automations of a
  document, the 32 derived values, and the run's operations stay as they
  are.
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
          | CHIP ".added" | CHIP ".removed"         entries, items, or keys gained or lost
          | "schedule(" STRING ("," ZONE)? ")"      a cron pattern (DR-0064)
          | "every(" DURATION ("," ZONE)? ")"       an interval on the clock (decision 6)
          | "at(" STRING ("," ZONE)? ")"            "2026-12-24 10:00", once
FIELD    := "checked" | "label" | COLUMN            a checklist's field, a table's column chip
DURATION := (INT "*")? "time." ("minute" | "hour" | "day" | "week")
          | "time.duration(" STRING ")"             whole minutes, 1 to 525,600
ZONE     := STRING                                  an IANA name; UTC when left out
```

A chip is DR-0070's identifier of ids, shown as the value's current name:
`v_<doc>_blk_<releases>.v_col_<status>.changed` is shown
`#Releases.#Status.changed` (`FR-AUTO-153`). The zone of `every` is this
record's choice; the user decided a zone for every schedule.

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
- `#X.added` and `#X.removed` are X gaining or losing entries (a checklist
  of the page), items (a list property, each as often as it is there), or
  keys (a dictionary property) (`FR-AUTO-160`; the properties are this
  record's choice, carried over from `FR-AUTO-056`). A single value and a
  field have no such event (`FR-AUTO-156`). Of a table, they are refused as
  `FR-AUTO-086` refuses them today, while its rows are documents of their
  own, pending open question 1 (a field's event already starts on rows
  added and removed).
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
event on X (`.changed`, `.<field>.changed`, `.added`, `.removed`); a header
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
- `edited(#X)` — for a checklist or a table (this record's choice), the
  entries or rows it held before and after whose fields read otherwise, in
  their order (`FR-AUTO-165`). `.changed` also starts on a change that only
  adds, removes, or reorders, so a rule may start with `edited(#X)` empty.
  An entry or a row the change added is not in it, so a rule that must
  catch a new row goes through `#X` instead (pending open question 2).
- `old(item.field)` — for an item of `#X` in a rule scoped to X, or of
  `edited(#X)` (or of what a list function that keeps its items gives of
  them, `filter`, `sort_by`, `take`, …), the field as it was; an entry the
  change added, read as an item of the whole `#X`, has `old` nothing
  (`FR-AUTO-167`). It is refused on the items of `added(#X)` (they had no
  before) and of `removed(#X)` (they are already as they were)
  (`FR-AUTO-168`).

`added`, `removed`, and `edited` of a value without such parts (a single
value; `added` and `removed` of a table, pending open question 1; `edited`
of anything but a checklist or a table) are refused at the call
(`FR-AUTO-166`). A For each may go through `#X`, `added(#X)`,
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
(`#Tasks.added`, `#Tasks.added()`) are refused with the function to write;
that the change's parts are functions while list functions are methods
(`#Tasks.count(…)`) is open question 8.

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
- **How writes combine** (pending open question 3). The writes apply in
  order, each on what the earlier ones wrote: an addition to a list (the
  `append` write) adds to what earlier rules left, and a set replaces it,
  so two rules that set one value from the snapshot keep only the later's
  value (`FR-AUTO-197`); the checker warns of that (`FR-AUTO-198`).
- **All or nothing, before writing.** Every rule is evaluated and every
  write checked before any is made; a failure then (a condition or a value
  that fails, a write that cannot be made of its values) fails the run,
  which writes nothing of any rule and reports the rule and why
  (`FR-AUTO-173`). A run beside the write that writes several documents
  keeps `FR-AUTO-083`'s rule: when writing one document fails after others
  were written, the member is told what was changed.
- **Reports by rule.** A run's report names each matching rule and whether
  it ran (with what it wrote), skipped at a condition, or failed with why
  (`FR-AUTO-202`, this record's choice). Across automations nothing
  changes: ascending id, each reading what the ones before left
  (`FR-AUTO-010`).
- **Where it runs** (this record's choice). When every matching rule uses
  only the page, the run is inside the change, in its update and undo step
  (`FR-AUTO-010`, `FR-AUTO-014`). When any matching rule uses another
  document, all of the run's matching rules run together beside the write
  on the device (`FR-AUTO-044`, `FR-AUTO-199`): their writes to the page
  leave the change's update and are an update of their own, so undoing the
  change no longer undoes them in one step. A rule with a schedule, and a
  formula the server wakes, use only the page's values (`FR-AUTO-042`).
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
  are; schedules due in one minute make one run (`FR-AUTO-171`). What
  `main` does between packages T2 and T3 is open question 12.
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
  zone for an interval. What `every` does past that (an interval that
  divides no hour or day, several days, weeks, the hours the clocks skip
  or repeat) is open question 5: `FR-AUTO-177` carries the proof of
  concept's behaviour, pending it, and `FR-AUTO-178` the recommended
  refusal, which applies only if the question is answered that way. This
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
  value is always defined. What a formula's `else` should give when it
  means "leave the value as it is" (`else { #Priority }`), and whether a
  member's own edit of a formula's target survives, is open question 4.
- **Watched values** are those it reads minus those it writes, at field
  granularity where the reader knows it (`#Tasks.count(|t| t.checked)`
  watches ticks and which entries there are, not labels), the value whole
  otherwise; a change of one runs it (LEVEL), and each assignment writes
  its value, the value already held writing nothing (`FR-AUTO-010`,
  `FR-AUTO-183`). Another page's values are read, never watched. Every
  assignment reads the run's snapshot (decision 5), so one that reads what
  another assignment writes reads it as it was (open question 11).
- **`today` → a midnight check in UTC** (`FR-AUTO-184`, this record's
  choice). `today` is the UTC date (`FR-AUTO-017`, `FR-AUTO-058`), so it
  changes only at midnight UTC and a check at another zone's midnight would
  read the same day. A zoned day (`time.today("<zone>")`) would move the
  check to that zone's midnight; it is a follow-up.
- **A comparison of `now` with a value → a one-off wake-up**
  (`FR-AUTO-185`; its details are this record's choice):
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
    wake-up needs the server), `FR-AUTO-020` (the server runs it then),
    `FR-AUTO-021` (it learns a formula's wake-ups from the stored update,
    their instants from the values), `FR-AUTO-022` (one whose author can no
    longer write fails and waits for the next), and `FR-AUTO-030` (the list
    shows them).
- **Warnings**: `now` read otherwise in a formula (`#Age = now -
  #Created`) is computed only when what the formula watches changes
  (`FR-AUTO-186`); a rule comparing a time with `now` or `today` under a
  header with no schedule is checked only when its header's values change
  (`FR-AUTO-200`); a rule reading `today` under a header whose schedule
  names another zone than UTC reads the UTC date, which is not that zone's
  day around its midnight (`FR-AUTO-201`, this record's choice); an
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

### 9. Loop rules computed from the scripts

- A header event that overlaps a value one of the automation's own rules
  writes is refused when it is saved enabled, naming the event and the
  write, with the narrower event suggested where there is one: `on
  #Releases.changed` beside a write to `row.#Tags` is refused, `on
  #Releases.#Status.changed` is not (`FR-AUTO-175`, the field granularity
  of `FR-AUTO-079`). A formula never watches what it writes, by
  construction.
- `.added` and `.removed` of a checklist overlap nothing an automation
  writes: no action adds or removes a checklist's entries (`FR-AUTO-079`).
  Of a list or a dictionary property, which a write replaces whole, they
  overlap every write to that property and are refused beside one
  (`FR-AUTO-175`), as the proof of concept does.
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
  removed) and, for a list, any field or one field; "Add event" adds a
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
- Turning a formula into rules puts its assignments in one card with an
  empty header, refused on saving until it has an event (`FR-AUTO-196`).
  The reverse is not offered (this record's choice): conditions,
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

// 4. An activity log, as first written (open question 9: one kind alone writes an empty line)
on #Tasks.added, #Tasks.removed {
  #Activity = `${#Activity}
Added: ${added(#Tasks).map(|t| t.label).join(", ")}
Removed: ${removed(#Tasks).map(|t| t.label).join(", ")}`
}

// 5. Overdue, on edits and every midnight (UTC)
on #Due.changed, every(time.day) { if #Due < today && #Status != "Done" { #Status = "Overdue" } }

// 6. Raise priority a day before the due date (formula: a wake-up the minute after #Due − 1 day;
//    `else { #Priority }` is open question 4)
#Priority = if #Due - now < time.day && #Status != "Done" { "High" } else { #Priority }

// 8. Tag rows that become blocked, through the rows edited: a row added already Blocked is missed
on #Releases.#Status.changed {
  for row in edited(#Releases).filter(|r| r.#Status == "Blocked" && old(r.#Status) != "Blocked") {
    row.#Tags = row.#Tags.append("blocked")
  }
}

// 8b. The same through every row: an added row's old Status is nothing, so it is caught
//     (open question 2)
on #Releases.#Status.changed {
  for row in #Releases.filter(|r| r.#Status == "Blocked" && old(r.#Status) != "Blocked") {
    row.#Tags = row.#Tags.append("blocked")
  }
}

// 9. Only the change that matters runs it: editing Notes runs nothing
on #Status.changed { if #Status == "Done" { #Summary = `Shipped: ${#Notes}` } }

// 11. Two rules, three schedules, one minute: one run, but both rules set #Activity from the
//     snapshot, so on a Monday at 09:00 only the second line is kept (open question 3)
on schedule("0 9 * * 1-5") { #Activity = `${#Activity}
Weekday: ${#Tasks.count(|t| !t.checked)} open` }
on schedule("0 9 * * *"), at("2026-12-07 09:00") { #Activity = `${#Activity}
Daily 9:00` }
```

Example 10 (react to another page's Phase) has no form: a header on it is
refused, and a formula reading only it watches nothing and never runs.

### Packages

Each package leaves `main` working, and is accepted with its requirements
once the open questions it touches are answered. A note on an existing
requirement names the package whose acceptance changes it.

- **T0** — this record and `FR-AUTO-150`–`FR-AUTO-203`, proposed.
- **L1 truthiness** (independent of the rest) — `truthy` in the catalog,
  the `to_run` rewrite, the root conversion, the checker no longer asking
  for a boolean. Accepts `FR-AUTO-189`–`FR-AUTO-191`; changes
  `FR-AUTO-011`, `FR-AUTO-047`, `FR-AUTO-059`, `FR-AUTO-072`.
- **T1 header and scope** (after DR-0070 package 1) — the scanner and
  `scan-vectors.json` learning headers, `added(`, `removed(`, `edited(`,
  and `old(<item>.<field>)`; `dsl/service/header.rs` with a clock handed
  to the checker for a past `at`; the scope check; the four functions
  typed; an item's hidden old field; reads at field granularity
  (`reads.rs`); the rules' time warnings. Accepts `FR-AUTO-153`–
  `FR-AUTO-157`, `FR-AUTO-162`–`FR-AUTO-170`, `FR-AUTO-178` (if open
  question 5 is answered so), `FR-AUTO-180`, `FR-AUTO-200`,
  `FR-AUTO-201`; changes `FR-AUTO-002`, `FR-AUTO-053`, `FR-AUTO-076`,
  `FR-AUTO-077`, `FR-AUTO-113`, `FR-AUTO-114`, `FR-AUTO-116`,
  `FR-AUTO-117`.
- **T2 rules and runs** (inside DR-0070 package 2; needs the list
  functions of another branch, `FR-AUTO-139` onward: `append`,
  `append_all`, `join`, which the examples use) — `rules` in stored shape
  2, the derived WHEN, the rule loop in `fired_in` and `run_in`, one
  snapshot, how writes combine, all or nothing, reports by rule, where a
  run happens, `Problem` with a rule's index, formula mode's watched values
  and warnings, the loop rules, run errors mapped back; the proof of
  concept's examples and refusals as one table test in `src/lib.rs`.
  Schedules in headers as open question 12 answers. Accepts
  `FR-AUTO-150`–`FR-AUTO-152`, `FR-AUTO-158`–`FR-AUTO-161`,
  `FR-AUTO-171`–`FR-AUTO-175`, `FR-AUTO-182`, `FR-AUTO-183`,
  `FR-AUTO-186`–`FR-AUTO-188`, `FR-AUTO-197`–`FR-AUTO-199`,
  `FR-AUTO-202`; changes `FR-AUTO-004`, `FR-AUTO-005`, `FR-AUTO-007`,
  `FR-AUTO-008`, `FR-AUTO-010`, `FR-AUTO-015`, `FR-AUTO-044`,
  `FR-AUTO-045`, `FR-AUTO-063`, `FR-AUTO-064`, `FR-AUTO-079`,
  `FR-AUTO-082`, `FR-AUTO-083`, `FR-AUTO-085`, `FR-AUTO-086` (its
  events), `FR-AUTO-092`, `FR-AUTO-129`.
- **T3 schedules** — several schedules, `every` on the clock with zones,
  `rules_due`, catch-up, the status per schedule, `anchor_at` dropped;
  PostgreSQL tests. Accepts `FR-AUTO-176`, `FR-AUTO-177`,
  `FR-AUTO-179`–`FR-AUTO-181`; changes `FR-AUTO-020`, `FR-AUTO-021`,
  `FR-AUTO-023`, `FR-AUTO-025`, `FR-AUTO-042`, `FR-AUTO-065`–
  `FR-AUTO-067`, `FR-AUTO-069`, `FR-AUTO-071`; replaces `FR-AUTO-068`.
- **T3b time in formulas** — the midnight check, wake-ups with their
  bookkeeping column. Accepts `FR-AUTO-184`, `FR-AUTO-185`,
  `FR-AUTO-203`; changes `FR-AUTO-005`, `FR-AUTO-020`, `FR-AUTO-021`,
  `FR-AUTO-022`, `FR-AUTO-030`, `FR-AUTO-042`.
- **T4 editor** (replaces DR-0070 package 4's trigger picker; targets still
  pick values there) — rule cards, the formula's assignments and "Runs
  when", the mode at creation. Accepts `FR-AUTO-192`–`FR-AUTO-196`;
  changes `FR-AUTO-030`, `FR-AUTO-031`, `FR-AUTO-070`, `FR-AUTO-120`;
  withdraws the trigger clause of `FR-AUTO-118`.
- **T5 removal of the old triggers** (inside DR-0070 package 6) — WHEN,
  `trigger`, `trigger.added` and `trigger.removed`, and the trigger kinds
  removed from Rust and the web. Replaces `FR-AUTO-056` (by `FR-AUTO-160`
  and `FR-AUTO-164`); withdraws the `trigger` of `FR-AUTO-017` and
  `trigger.added` and `trigger.removed` of `FR-AUTO-086`.

## Choices of this record, for the user to confirm

The user decided the rules, headers, own-page triggers, the scope rule
and its four functions, one snapshot, several schedules each in its zone,
`every` on the clock, formulas of assignments, truthiness, and the
editor's cards. These were chosen here, to fill what the decisions left
unsaid; the user confirms or changes each before the packages start:

1. `today` is the UTC date, so a formula reading it is checked at midnight
   UTC (`FR-AUTO-184`), and a zoned schedule reading it is warned
   (`FR-AUTO-201`).
2. The limits: a header of at most 2,048 bytes as written; 16 rules, 8
   events a header, 8 distinct schedules an automation (`FR-AUTO-152`);
   8 wake-ups a formula (`FR-AUTO-203`).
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
  raised the open questions below.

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
  and wake-ups make the server evaluate parts of formulas on stored
  updates. `every` moves an interval's runs to the clock: an existing
  interval's next run can come up to one interval sooner than before. A
  run that uses another document takes the page's writes out of the
  change's update, so undoing the change leaves them. A formula's value
  goes stale after an offline merge (two devices each tick one of two
  tasks; each writes Progress 50, and the merge keeps 50 with both
  ticked) and against the server's runs of it, since nothing runs on a
  merge (open question 10). One formula's assignments read the snapshot,
  so `#A = #B * 2` beside `#C = #A + 1` writes C from the old A, and a value
  derived from a derived value has no form at all: another formula may not
  watch what this one writes (`FR-AUTO-064`), and what an automation
  writes runs nothing (`FR-AUTO-013`) (open question 11). `today` is the
  UTC date: a rule on `every(time.day, "Europe/Berlin")` runs at 23:00
  UTC and reads the day before (`FR-AUTO-201` warns). Reacting to a change
  on another page has no form (example 10).
- **Invariants** — Only a header's events start a rule, and only values
  of the automation's own page start anything; what an automation writes
  runs nothing (`FR-AUTO-013`); a run reads one snapshot and writes
  nothing when it fails before writing; `old`, `added`, `removed`, and
  `edited` are read only in their value's scope; a schedule's arguments are
  literals the server reads without running the script; every place told to
  a writer is in the written text.
- **Follow-up** — The open questions below and the choices above,
  decided by the user before the packages start; a zoned `today`; reacting
  to another page (example 10) needs a decision of its own (a read on the
  server, or a cross-page trigger with its access rules).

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

## Open questions from the PoC

The user decides these before the packages start; the decisions above do
not. Each requirement one of them touches stays proposed and says which it
waits on.

1. **A table's `.added` and `.removed`.** A field's event fires for rows
   added and removed (a decision: nothing → a value, a value → nothing),
   while `on #Releases.added` stays refused (`FR-AUTO-086`): in the proof
   of concept, `on #Releases.#Status.changed` already starts when a row is
   added, so a table effectively has an "added" event under another name.
   Evidence either way: a row is a document of its own until DR-0060 stage
   3, so its change is seen only by a device that has the page open
   (`FR-AUTO-044`, `FR-AUTO-158`), and rows added and removed are told from
   the rows the device holds for the table before and after the change, as
   a field's event already needs. Options: allow `.added` and `.removed`
   (and `added(#X)`, `removed(#X)`) on a table; or not fire a field's event
   for rows added and removed. **Recommended**: allow them on a table; its
   rows become blocks of the page at DR-0060 stage 3 anyway. Touches
   `FR-AUTO-156`, `FR-AUTO-160`, `FR-AUTO-161`, `FR-AUTO-164`,
   `FR-AUTO-166`.
2. **`edited(#X)` leaves out what was added.** Example 8 (`for row in
   edited(#Releases).filter(|r| … old(r.#Status) != "Blocked")`) misses a
   row added already Blocked, while example 8b, through the whole list with
   `old(r.#Status)` nothing for a new row, catches it. **Recommended**:
   document both forms; consider a `changed_rows(#X)` (edited and added
   together), or let the part a field's header brings be "the entries whose
   field changed, added ones included". Touches `FR-AUTO-165`,
   `FR-AUTO-167`.
3. **Two rules setting one value in a run.** With one snapshot and sets,
   two rules that update one value keep only the later write: example 11
   loses its weekday line on a Monday at 09:00, and the proof of concept
   warns. Options: rules read the values as earlier rules of the run left
   them (sequential), which reopens the user's one-snapshot decision
   (decision 5); an "add to" write kind for text and lists; or refuse two
   rules that write one value. **Recommended**: refuse two rules writing one
   value (simple and explicit), the warning promoted to an error;
   sequential reads if the user prefers. Touches `FR-AUTO-197`,
   `FR-AUTO-198`; `FR-AUTO-172` (the snapshot) is not pending.
4. **A formula's "keep the value".** `else { #Priority }` reads the
   formula's own target: every run writes (mostly the same value), and
   while the condition holds any watched change overwrites a member's
   manual edit; a fixed `else` value overrides a manual edit on every
   watched change. **Recommended**: state that a formula owns its targets
   (a manual edit is overwritten at its next run), and that "when X
   changes, set Y" is a rule, not a formula. Touches `FR-AUTO-182`,
   `FR-AUTO-183`.
5. **`every` on the clock past the simple cases.** An interval that
   divides no day (`every(7 * time.minute)`) leaves a short gap before
   midnight; several days need an anchor (the proof of concept counts days
   since 1970-01-01, and weeks on Mondays); DR-0064's stored schedule must
   take a zone for an interval; the hours the clocks skip or repeat need a
   rule. **Recommended**: only intervals that divide an hour or a day,
   others refused with a hint to write `schedule("<cron>")`; weeks on
   Mondays; days counted since 1970-01-01 in the zone. Touches
   `FR-AUTO-177` (the proof of concept's behaviour) and `FR-AUTO-178` (the
   recommended refusal, which applies only if the answer is this one).
6. **`${now}` at midnight prints a date.** The language writes a time at
   midnight as its date alone, and clock-aligned schedules make that
   common (example 15's `every(time.hour)` writing `` `hourly at ${now}` ``
   writes `hourly at 2026-12-05` at midnight).
   **Recommended**: `text()` of a time always includes its time. Touches no
   requirement of this record; it would change how `FR-AUTO-058` and
   `FR-AUTO-119` write a time as text.
7. **Rhai's own `append`.** Rhai's `append(array, array)` changes the list
   in place; the catalog's `append` must hide it (the list functions'
   branch registers the two-list form to add the list as one item).
   **Recommended**: state that `append` of a list adds it as one item and
   `append_all` spreads its items. Touches the list functions'
   requirements, not this record's.
8. **Two call styles.** The change's parts are functions (`added(#X)`)
   while list functions are methods (`list.append(…)`, `list.join(…)`), and
   `#Tasks.added()` is refused. **Recommended**: keep it, and say why in the
   language's help: the parts are about the change, not the value. Touches
   `FR-AUTO-162`.
9. **Empty lines in a log.** Example 4's template writes "Added: " or
   "Removed: " with nothing after when only one kind happened. A writer's
   concern: **recommended** as a hint of the editor, `${if added(#Tasks) {
   … } else { "" }}` inside the template. Touches no requirement.

## Open questions from the review

10. **A formula after a merge, and against the server.** Two devices each
    tick one of two tasks offline; each runs the progress formula on its
    own copy and writes 50; the merge holds both ticks and Progress 50, and
    nothing runs on a merge (`FR-AUTO-016`). The same happens between a
    device and the server: a midnight check or a wake-up runs on the stored
    document without a device's changes not yet sent, and nothing runs
    again when they arrive. Options: the server recomputes a formula when
    it stores an update from a member's device that changes a value the
    formula watches, as the automation's author, writing only a value that
    differs (so it writes nothing after a device's own run, and its own
    write runs nothing, `FR-AUTO-013`); or accept, the value catching up at
    the next local change. **Recommended**: recompute on the server; a
    formula is a derived value, and members expect it right after a merge;
    the server already evaluates formulas on stored updates for wake-ups.
    Touches `FR-AUTO-183` (and `FR-AUTO-016` for formulas).
11. **An assignment reading another's target.** `#A = #B * 2` beside
    `#C = #A + 1` writes C from A as it was before the run, since every
    assignment reads the snapshot, and A is not watched, being written.
    A value derived from a derived value has no other form: another formula
    watching A is refused (`FR-AUTO-064`). Options: refuse an assignment
    that reads another assignment's target, with the inlined form as the
    hint (`#C = #B * 2 + 1`); order a formula's assignments so each reads
    the ones before, which reopens the one snapshot for formulas; or let
    formulas chain across automations, which reopens `FR-AUTO-013`.
    **Recommended**: refuse. Touches `FR-AUTO-182`, `FR-AUTO-183`.
12. **`main` between packages T2 and T3.** T2 brings rules with schedules
    in their headers, but which rules a due minute runs (`rules_due`),
    several distinct schedules, the zone of `every`, and the clock come
    with T3. Options: T2 accepts at most one distinct schedule an
    automation and runs it as today (an interval on DR-0064's anchor, no
    zone on `every`), refusing more until T3; or move T3's schedule model
    ahead of T2. **Recommended**: the refusal; T2 stays small, and `main`
    never runs one schedule two ways. Touches the timing of `FR-AUTO-152`
    and `FR-AUTO-176`–`FR-AUTO-181`, not their text.

## Other open questions

13. Whether a header may name a value inside a dictionary
    (`on #Meta.owner.changed`), as `FR-AUTO-076` and `FR-AUTO-077` watch
    one today; until decided, a dictionary is watched whole.
    **Recommended**: yes, by its keys, as `FR-AUTO-077` reads a value
    inside a property today. Touches `FR-AUTO-153`, `FR-AUTO-076`,
    `FR-AUTO-077`.

## Code anchors

- Reference implementation (never merged): branch `planrs-poc-scopes`,
  `crates/planrs-automation/src/dsl/service/poc/` (`header.rs` the
  grammar, `body.rs` the scope rule, the rewrite with an item's `_old`,
  truthiness, reads, and wake-ups, `run.rs` the runs, `mod.rs` the modes,
  the limits, and the loop rule, `demo.rs` the examples and refusals,
  `tests.rs` the table test).
- To come: `crates/planrs-automation/src/dsl/service/header.rs`,
  `reads.rs`, `scan.rs` and `tests/scan-vectors.json` (the change's
  functions and the item form), `check.rs` (`to_run`, the scope check),
  `catalog.rs` (`truthy`), `src/model.rs` (`rules`, the derived WHEN),
  `src/run.rs` (`fired_in`, `run_in`), `src/analysis.rs` (`conflicts`),
  `src/schedule.rs` (`every` on the clock, `rules_due`),
  `src/ports/repository.rs` (`scheduled_automations`, wake-ups) and a
  migration adding the wake-ups' column to `document_automations`,
  `web/src/lib/components/automations/` (rule cards, the formula).
