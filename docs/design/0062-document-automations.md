# DR-0062: Document automations are WHEN-IF-THEN data with Rhai expressions, kept in the document; the device that makes a change runs what it triggers, in the same update; the server runs schedules as the automation's author

Status: accepted (2026-12-03); proof of concept. Amends DR-0060's
invariant that the server writes to no document: it writes one when a
scheduled automation runs, and for nothing else. Its handle (a property of
the automation's own document), its editor (comparison blocks), and where
an automation that uses other documents runs are changed by DR-0063.
DR-0070 (proposed) would amend its stored shape: an automation keeps no
context, and its triggers and actions name the values they watch and
write by chips, Rhai names of the values' ids. DR-0071 (accepted 2026-12-05) amends its WHEN-IF-THEN shape: an automation is rules, each starting with an
`on` header of events, or one formula of assignments, and a change runs
each matching rule once.

## Context

Members want a document to react to itself, as home automation reacts to
sensors: when a value changes, check something, and change another value;
or every so often, add an entry. Two examples frame it:

- **When a cell changes**, its value is checked against a condition, and then
  another cell is set. This must work offline, like every other edit.
- **Every so many minutes** (once a minute at most), a row or an entry is
  added. Nobody's device has to be open, so this needs the server.

The forces:

- **Documents are CRDTs and devices edit offline** (DR-0001, DR-0005,
  DR-0051). If every device that *sees* a change ran the automation, an
  "add a row" would run once per device, and two devices would race to
  write. Re-checking a rule on every merge would make the server, and every
  device, a writer of everyone's documents.
- **People have to be able to read what an automation does**: which change
  runs it, what it reads, what it writes, and whether it works offline,
  without running it.
- **No program may run away.** No recursion, no loops without bound, no
  chain of automations triggering each other.
- **The browser and the server must agree** on what an automation means;
  the shared Rust core already runs in both (DR-0001).
- DR-0060 is being carried out in stages: today a table's rows and a
  checklist's entries are documents of their own; stages 2–3 make them
  blocks of the page, a cell or a tick one field of a block.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO`, `NFR-AUTO`).

## Decision

### An automation is data; Rhai is its expression language

An automation is one plain JSON value:

```json
{
  "name": "Mark done when complete",
  "enabled": true,
  "context": {
    "progress": { "kind": "property", "name": "Progress" },
    "status":   { "kind": "property", "name": "Status" }
  },
  "when": [{ "kind": "changed", "handle": "progress" }],
  "if":   ["progress >= 100", "status != \"Done\""],
  "then": [{ "kind": "set", "handle": "status", "value": "\"Done\"" }]
}
```

- **Context** is the automation's scope, its knowledge base: named handles
  to values of the document. Expressions use the names; triggers and actions
  name handles. Today a handle is a property of the automation's own
  document.
- **WHEN** is a list of triggers, any of which runs it: `changed` (a handle's
  value changed) and `schedule` (`every_minutes`, 1 to 525,600).
- **IF** is a list of Rhai expressions that must all be `true`.
- **THEN** is a list of actions run in order: `set` a handle to an
  expression's value (`()` removes it) and `append` an expression's value to
  the list a handle holds.

The structure is the program: only the conditions and the written values
are Rhai, compiled as expressions (`Engine::compile_expression`) on a raw
engine with only the arithmetic, logic, string, maths, array, map, bit-field,
and iterator packages (Rhai's language core holds `sleep`, `exit`, and
`parse_json`, which are functions `disable_symbol` cannot reach), built
without script functions, modules, clock, or custom syntax, with looping,
statement expressions, and shadowing turned off, strict variables on,
`eval`, `print`, `debug`, `Fn`, `call`, `curry`, `import`, and `export`
disabled, and limits on operations (10,000), nesting (32), strings
(16 KiB), arrays (1,000), and maps (256). So an expression cannot assign,
loop, recurse, sleep, or reach the outside, and always ends. A value that
is no finite number fails the run instead of being stored as nothing. A
document holds at most 64 automations, and a part of one with a field this
version does not know is not understood.

Because triggers and targets are data, `analyze` tells without running an
automation what it watches, reads, and writes, whether it runs offline, and
every problem that would stop it. `listing` writes the automation out as one
Rhai-like script for review. The visual editor builds the data and the
expressions; reading a stored automation back, it recognises only the
comparisons and literals it writes itself, and shows any other expression
as Rhai text.

The crate `planrs-automation` holds the model, the analysis, the engine,
and `run`, a pure function from the stored values, the trigger, and the
time to the writes it asks for. It knows how a typed property is stored
(`{ type, value, item_type? }`, FR-PROP): expressions see bare values, and a
write keeps the property's type when the value fits it.

### Automations live in the document they act on

A document holds its automations in a register, `map:automations`, the
automation's id to its definition, beside `map:references` and
`map:mentions` (DR-0060). They travel with the document, are cached and
edited offline, and two people changing two automations both stay. Whoever
may write the document may write its automations; the core refuses one that
cannot run (`set_automation`). A device skips an automation it does not
understand (a newer trigger or action kind) instead of running part of it.

### The device that makes a change runs what it triggers, in the same update

- The core remembers which properties its own writes changed
  (`set_property`, `remove_property`; an unchanged value is no change). An
  update merged from elsewhere is not remembered: whoever made it already
  ran its automations.
- In the browser, every write through `WasmCrdtDocument` ends by running the
  enabled automations that watch a changed property, in ascending order of
  id, once each, before the write's update is taken. Their writes are in the
  same update as the change: stored, sent, queued offline, acknowledged, and
  refused together (DR-0051), under the member's own CRDT client and access.
- What an automation writes triggers no automation. There are no chains, so
  nothing recurses however automations are combined.
- On a merge nothing runs again. An automation is a reaction to a change,
  not an invariant: when two devices change a document offline, the merged
  document is what the CRDT makes of both devices' writes, automations'
  writes included, and it may not satisfy every condition.
- The run's outcome (ran, skipped at a condition, failed with why) is handed
  to the page, which tells the member.

### The server runs schedules, with the access of the automation's author

- When a stored update changes a document's automations
  (`take_automations_changed`), the server projects the enabled, valid ones
  that have a schedule into `document_automations`, with the update's actor
  as the author of each definition that changed, and their next run.
- A scheduler claims due automations (`FOR UPDATE SKIP LOCKED`, moving the
  next run in the same statement, so a schedule missed while the server was
  down runs once and two servers never run one twice), checks that the
  author may still write the document, and runs it on the cached document as
  a server edit (`run_scheduled_automation` through `edit_and_encode_delta`):
  one stored update, actor the author, relayed to subscribers. A run whose
  author lost write access writes nothing and is recorded as failed.
- This amends DR-0060: the server writes to a document only to run a
  scheduled automation, on behalf of its author. There is still no service
  principal; the run is the author's.

### Where it goes next

- **Cells and entries.** When DR-0060 stages 2–3 make rows and entries blocks
  of the page, a handle names a field of a block (a column of a table row, the
  tick of an entry) and `append` adds a block inside a table or a checklist.
  Both stay in one document, so the same device-side and server-side runs
  apply unchanged.
- **Context across documents.** A handle may later name a property of a
  document the register names (`map:references`); a device then needs the
  watched documents' automations to run them, and each document's writes are
  an update of that document.
- **Online-only actions** (a web request, a notification) are queued by the
  device that triggers them and run by the server.

## Consequences

- **Positive** — An automation runs exactly once per change, offline as
  online, and converges like any other edit, because it is one. What runs
  when, what it reads, and what it writes are data the editor shows and the
  server indexes without evaluating anything. Expressions cannot loop,
  recurse, chain, or reach the outside, and the same Rust code decides on
  both sides.
- **Negative** — Rhai adds about 1.6 MB to the uncompressed WASM module
  the browser downloads (7.9 MB to 9.5 MB, with Rhai built for size); an
  engine registering only the packages expressions use would take less. A
  change written by a copy that does not run automations (a client older
  than this record) triggers nothing. A device that holds a document without
  its automations (not yet synced) runs none for its changes. A scheduled run
  needs the server and acts with the author's access; if they leave, it stops
  until someone saves it again. The merged document may break a rule two
  offline devices each kept. Only a document's own properties can be handles
  yet.
- **Invariants** — The writer of a change runs its automations; nobody else
  does (`FR-AUTO-010`, `FR-AUTO-012`). What an automation writes triggers
  nothing (`FR-AUTO-013`). An automation's writes travel in the update of
  the change that triggered them (`FR-AUTO-014`). Every expression ends
  (`FR-AUTO-003`). The server writes to a document only to run a scheduled
  automation, with its author's access (`FR-AUTO-020`, `FR-AUTO-022`).
- **Follow-up** — Fields of blocks as handles after DR-0060 stages 2–3;
  handles in referenced documents; cron expressions and time zones for
  schedules; online-only actions; a run history beyond the last server run.
  From the review of the scheduler, left for after the proof of concept:
  a scheduled run on a page nobody has open loads a new cached copy, so it
  writes under a new server CRDT client each time, and a document's state
  vector grows by one client per such run (reuse a server client the row
  records); the claim moves the next run before the run, so a run cut off
  by a crash or a storage error waits a whole interval (record a claim
  time, back off and retry on infrastructure errors); one global claim of
  64 per tick lets a few documents with many one-minute schedules delay
  others (bound the claim per document); a clone takes its scheduled
  automations from the source's rows rather than from the state it copied,
  and keeps their authors where a batch copy gives them to its member (one
  rule, from the copied state); a definition replaced between the claim and
  the run runs under the claimed author (pass the claimed definition and
  refuse a mismatch); and a run's update reaches the subscribers of the
  server that ran it only, as every update does today.

## Alternatives considered

- **The whole automation as one Rhai script** — the most expressive, but
  what it watches and writes would only be known by running or deeply
  analysing it, and the visual editor would have to parse scripts back into
  blocks.
- **Every device re-runs automations on what it receives** — non-idempotent
  actions (append) run once per device, and devices race to write.
- **The server runs every automation** — nothing would work offline, and the
  server would write members' documents for every change.
- **Automations as unlisted blocks of `map:blocks`** — no separate root, but
  a cleanup of unlisted blocks (DR-0058 follow-up) would delete them, and the
  server would have to read blocks to find schedules.
- **A service principal for the scheduler** — one more kind of subject in
  the access model, and an automation could reach what its author cannot.
- **Chains with a depth limit** — still lets one change fan out through
  several automations nobody reads together; none is simpler and safe.
- **Lua, JavaScript, or a custom expression language** — Lua and JavaScript
  need sandboxing and a second runtime in WASM; Rhai is pure Rust, sandboxed
  by construction, and compiles to the same core.

## Code anchors

- `crates/planrs-automation/` — the model (`model.rs`), the engine and its
  limits (`engine.rs`), the analysis (`analysis.rs`), `run` (`run.rs`), the
  property values (`values.rs`), and the listing (`listing.rs`).
- `src/crdt.rs` — `AUTOMATIONS_ROOT`, `automations`, `set_automation`,
  `remove_automation`, `run_triggered_automations`,
  `run_scheduled_automation`, `take_automations_changed`; the WASM
  `take_update`, `automations`, `setAutomation`, `removeAutomation`,
  `takeAutomationRuns`, `analyzeAutomation`.
- Server: `migrations/202612030003_document_automations.sql`, the
  projection with the stored update, the scheduler and the status endpoint.
- Web: `web/src/lib/models/automations.ts`, the automations panel and its
  editor.
- Tests: the tests of `crates/planrs-automation`, the automation tests of
  `src/crdt.rs`, and the tests named in the spec's acceptance criteria.
