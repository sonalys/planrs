# DR-0063: An automation's variables are typed values of the page, objects included; its expressions are a typed DSL over Rhai with one language service in the core; an automation that uses other documents runs beside the write, on the device

Status: accepted (2026-12-04); proof of concept. Builds on DR-0062 and
changes its handle (a variable may name another document's property, or be
an object), its editor (expressions, not comparison blocks), and where an
automation that uses other documents runs. DR-0070 (proposed) would
supersede its named variables: an automation's context, the names its
expressions use, and renaming them; values are written in place as chips,
Rhai names of their ids, and an automation's values are derived from what
names them. DR-0071 (accepted 2026-12-05) amends its conditions and `old`: any
value counts where a boolean is needed, `trigger` is gone, and the change
is read through `old`, `added`, `removed`, and `edited` only in a rule
whose events are all on that value.

## Context

DR-0062 gave a document automations whose handles were its own properties
and whose editor built comparisons from dropdowns. Three things were wrong
with that:

- **A page's values are mostly not its properties.** What people want to
  watch and write are a table's cells and a checklist's entries. Until
  DR-0060 stages 2–3 make them blocks of the page, a cell is a property of
  its row's document and an entry's tick and label are properties of the
  entry's document.
- **A value often is an object.** A checklist entry is a tick and a label; a
  table row is a cell a column. Picking each as a separate variable hides
  that they belong together, and gives the editor nothing to navigate.
- **Dropdown comparisons do not scale and know no types.** `and`, `or`, and
  `not` cannot be mixed, a number can be compared with text, and nothing
  says what a function takes or gives. The editor offered every comparison
  for every value.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-031`, `FR-AUTO-040`–`FR-AUTO-054`).

## Decision

### Variables: typed values, where they are stored

A variable (a handle of the context) is one of:

```json
"status": { "kind": "property", "name": "Status", "type": "string" }
"cell":   { "kind": "property", "name": "Status", "document": "<row>", "type": "string" }
"task":   { "kind": "object", "fields": {
              "checked": { "name": "done",  "document": "<entry>", "type": "boolean" },
              "label":   { "name": "title", "document": "<entry>", "type": "string" } } }
```

- A **slot** is a property of a document (`document` absent: the
  automation's own) with the type the editor saw (`type`, and `item_type`
  for a list). The type tells the checker what to expect; a run reads what
  is stored.
- An **object** groups slots under field names. Expressions read it as a
  Rhai object (`task.checked`); a trigger names the object (any field) or a
  field (`task.checked`); an action names one value by its path.
- `source` keeps what the editor picked the variable as (its label by
  position, such as "Checklist 1 › Entry 2", never what the value holds;
  its block; its fields' labels). Nothing that checks or runs an automation
  reads it.
- The editor offers the open page's variables: its properties, each table's
  cells and rows (a row an object with a field a column), each checklist's
  entries (`checked`, `label`).

When DR-0060 stages 2–3 land, a slot names a field of a block of the page
instead of a property of another document; variables, paths, and
expressions stay as they are.

### Expressions: a typed DSL over Rhai, one language service

Conditions and written values are Rhai expressions (DR-0062's engine and
limits). The crate now knows what they mean:

- **A catalog** (`dsl::functions`) lists every function and operator the
  DSL has as `[types in] → name → [type out]`: `contains(text, text) →
  yes or no`, `add_days(date, whole number) → date`, `count(list) → whole
  number`, `>` on numbers and on dates. Overloads are separate entries.
- **The functions are registered in the engine** (`dsl::register`), each
  safe for a value that is not there: a comparison with nothing is no,
  nothing counts as 0 in arithmetic and as empty text, `is_empty(())` is
  yes. A missing value never fails a run by itself.
- **A checker** (`dsl::check`) reads an expression with its own parser (the
  DSL's subset of Rhai: literals, names, `a.b`, calls and method calls,
  `! -`, `* / + -`, comparisons, `&&`, `||`), types every part against the
  variables' types and the catalog, and returns the type it gives and
  diagnostics by position: an unknown name or field, a function given types
  it does not take, a condition that is not yes or no, a written value that
  does not fit its target. The engine still compiles every expression:
  Rhai the checker cannot read runs unchecked, with a warning.
- **A completer** (`dsl::complete`) says what can be written at a cursor:
  names, an object's fields after a `.`, and the functions that take the
  type before a `.` (`status.` offers `contains`, `lower`, `length`; a list
  offers `count`, `has`), each with its types, those that give the needed
  type first.
- **Times and durations follow Go's `time` package.** A date is a time at
  midnight UTC; `time.hour`, `time.since(t)`, `t.add(d)`, `t.sub(u)`,
  `t.before(u)`, `t.format("2006-01-02")`, `d.hours()`; precision is
  milliseconds, everything UTC. They are engine types of their own, so
  `today + 3` is an error; a time is stored as its date or RFC 3339 text,
  and a duration is not stored. The engine runs without Rhai's optimizer,
  which would fold an operator on constants before the language's own
  operators (a time against text) are asked.
- **Values by condition and objects**: `if c { a } else { b }`, `a ?? b`,
  `choose`, and `#{ … }` literals are parsed and typed like the rest.
- `analyze` refuses an automation whose expression the checker finds an
  error in, so a type error is found when the automation is written, in the
  browser and on the server alike.

The editor is built on this service, through WASM: each condition and each
written value is an expression field with suggestions, marks where the
checker finds a problem, and the type the expression gives. The structure
around the expressions stays data: the variables, the triggers, and each
action's target and kind (set, add to a list).

### Automations that use other documents run beside the write

- The core still runs, inside a write, the automations that use only the
  document's own properties (DR-0062): same update, same undo step.
- An automation that uses a value of another document cannot run inside one
  document's write. The core skips it and reports which properties the
  device's own write changed (`takeLocalChanges`). The device then runs the
  open page's automations that watch one of them, right after the write,
  once: it reads each document's properties from a copy of its own, runs
  the crate's `run` through WASM (`runAutomation`), and writes each
  document's part through that document's copy (`applyAutomationWrites`),
  which marks nothing as changed, so nothing chains.
- Such a run is several updates, one a document, sent like any other edit
  and queued offline like any other.
- Expressions read `old`, an object with every variable as it was before
  the change that runs the automation (`old.status != status`): the core
  keeps the value its first change replaced and hands it to the run.
- The device's runs are made one after another, so two changes in a row
  never compute from the same values, and only by a member who may read
  and write what the automation reads and writes.
- A run is a function of the automation, the values read, and the moment
  of the change: `now`, `today`, and `time.now()` are that one moment, and
  the language has nothing random and no clock of its own. What a run
  wrote is stored as updates; nothing re-runs when updates are replayed.
- A schedule uses only the page's own properties: the server runs it on one
  document, and reads no block.

- **No automation watches what it or another writes (FR-AUTO-063,
  FR-AUTO-064).** What one automation writes already runs no other at run
  time (FR-AUTO-013); a definition that leans on that is refused up front
  instead of being kept and silently never firing. `conflicts` refuses a
  trigger on a value the automation writes (an object watched whole
  counts) and, beside the document's other enabled automations that can
  run, a trigger on what one writes and an action on what one watches. It
  is asked when an automation is saved, not when it runs (`analyze`, which
  every run asks, does not): one stored before the rule keeps running. The core's `set_automation` asks both, so every writer
  and the server refuse alike; the editor asks `automationConflicts` on
  every change and shows the problem in place before any save. A disabled automation
  conflicts with none, so two that meet can both be kept with one off.
  Reads are free: reading a value another automation writes is no loop.
  Two devices can still each save one of a pair offline; the merge keeps
  both, and FR-AUTO-013 keeps them from chaining. The check sees the
  automations of one document: an automation of another page that watches
  a value this one writes there is not found (follow-up).
- **The automations of a page are a page of the app, with routes
  (FR-AUTO-060, FR-NAV-007)**: `…/p/<page>/automations`, `/new`, and
  `/<automation>`, each a history entry, like the settings and profile
  pages. Changes an editor holds are kept by page and automation while the
  app is open instead of being asked about on every way out; the app asks
  before it unloads with any kept.

## Consequences

- **Positive** — People pick what they see: a cell, a row, an entry. An
  entry is one variable whose fields the editor and the checker know. One
  definition of what a function takes and gives serves the engine, the
  checker, the completer, the editor, and the server. Conditions are full
  expressions (`a && (b || !c)`), found wrong when written, not when run.
  A missing value no longer fails a run. A link, a page, and a member read
  as text (the address, the id).
- **Negative** — A run across documents is not one update: a refused or
  lost part leaves the others written. Only the device that has the
  automation's page open runs such an automation: a cell changed where its
  page is not open (the row opened as a page of its own, another page's
  view) triggers nothing. A variable names a row or an entry by its
  document, so it does not follow "the row that changed": an automation is
  about the values picked. The checker has a parser of its own for a subset
  of Rhai, to be kept in step with the engine's. Types are what the editor
  saw: a property whose type changed later is checked against the old one
  until the automation is saved again. Whole tables and checklists as lists
  of objects are not variables yet, since the DSL has no way to ask
  something of every item.
- **Invariants** — What an automation writes triggers nothing
  (`FR-AUTO-013`). Every expression the engine runs compiled under DR-0062's
  limits. The catalog is the one description of the DSL's functions
  (`FR-AUTO-046`). The server reads no block and writes one document
  (`FR-AUTO-042`).
- **Planned next** — A whole checklist or table as a variable: a list of
  objects whose members the device looks up when it runs, read with
  functions that take a field's name (`tasks.all("checked")`). Bulk writes
  come from what an action targets, with no new kind of action: a target
  that is an object takes an object and writes the fields it names
  (`set task to #{ checked: true }`); a target that is a list of objects
  takes an object and writes those fields in every item
  (`set tasks to #{ checked: false }`), each document by an update of its
  own.
- **Follow-up** — Slots as fields of blocks after DR-0060 stages 2–3 (one
  document, one update again). Variables for "the row that changed" and for
  a whole table or checklist, with functions over their items. A register of
  watchers on the watched document, so a change made where the page is not
  open still runs. Syntax colouring and hover documentation in the
  expression field.

## Alternatives considered

- **Keep dropdown comparison blocks, made type-aware** — built first in
  this change, then dropped: a table of comparisons and actions per type in
  TypeScript, with patterns to read expressions back. It could not mix
  `and`/`or`/`not`, duplicated the engine's knowledge of functions in a
  second language, and gave hand-written Rhai no checking.
- **Type-check with Rhai's own AST (`internals`)** — one parser, but an
  unstable internal API of the dependency, and no positions suited to
  completion at a cursor.
- **A code editor dependency (CodeMirror) for the field** — completion and
  lint UI for free, at the cost of a second editor framework beside the
  page's; a text field with a suggestion list and a marked layer behind it
  is enough for one-line expressions.
- **One variable a value only** — no navigation, and an entry's tick and
  label as two unrelated names.
- **Run cross-document automations on the server** — nothing would run
  offline, and the server would read blocks to find rows and entries.
- **A back-reference in every watched document** — would let any device run
  the automation, at the cost of a write to each watched document whenever
  an automation changes; left as a follow-up.

## Code anchors

- `crates/planrs-automation/src/model.rs` — `Slot`, `Handle`
  (`Property`, `Object`), `Location`, paths (`split_path`, `slots_at`,
  `slot_at`), `env`, `uses_other_documents`.
- `crates/planrs-automation/src/dsl/` — `Type`, the catalog, `register`,
  `check`, `complete`.
- `crates/planrs-automation/src/analysis.rs`, `run.rs` — type-checked
  analysis; runs over values by location; objects read as Rhai objects.
- `src/crdt.rs` — `run_automations_for` (local automations only),
  `take_touched_properties`, `write_automation_properties`; WASM
  `takeLocalChanges`, `applyAutomationWrites`, `runAutomation`,
  `automationFunctions`, `checkExpression`, `completeExpression`.
- `web/src/lib/app/automationValues.svelte.ts` — the open page's variables;
  `web/src/lib/app/automationRunner.ts` — the device's run beside a write;
  `web/src/lib/api/automationReports.ts` — what writers report.
- `web/src/lib/components/automations/ExpressionField.svelte`,
  `AutomationEditor.svelte` — the editor on the language service.
- Tests: the crate's tests (`src/lib.rs`, `src/dsl/`), the automation tests
  of `src/crdt.rs`, `automations.test.ts`, `ExpressionField.test.ts`,
  `AutomationsPage.test.ts`.
