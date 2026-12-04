# DR-0073: Automations call plugins as typed functions: queries in expressions, commands in a Call action, run only on the server, which answers each call outside the document's lock and runs the automation again with the answers

Status: accepted (2026-12-04); proof of concept. Amends DR-0062 (the server
waits for the network during a scheduled run, never while it holds the
document) and DR-0063 (the catalog is no longer only built in). Plugins are
DR-0072.

## Context

DR-0072 makes plugins typed functions that only the server can call. An
automation should use one as it uses any function: `weather.current(home)
.temperature > 30` in a condition, `` `${weather.current(home).icon}
${weather.current(home).summary}` `` as a value, with the checker's errors and
the completer's suggestions.

- **A call may act.** A function that posts a message must not run while a
  condition is still being decided, nor twice because an expression names it
  twice.
- **A run is pure and quick and happens under the document's lock**
  (`DocumentCache::run_automation`, `crdt.rs`): the server holds the
  document's mutex while `run` reads values and computes writes. A network
  call there would block every writer of the page.
- **Automations triggered by a change run on the device**, in the change's own
  update, offline too (FR-AUTO-010, FR-AUTO-014). A device has no plugins.
- The catalog (`dsl::functions()`) is a compiled-in table; the browser's
  checker reads it through the WASM core.

## Decision

### Plugin functions are catalog entries under the installation's alias

- `planrs_automation::plugins::PluginCatalog` lists the enabled installations
  (alias, name, functions: name, query or command, about, parameters with
  their types, result type). The checker, the completer, and the analysis take
  it beside the names an expression may use; the browser sets it once
  (`setPluginCatalog`) from `GET /api/plugins/catalog`, cached for offline
  editing, and the server builds it from its loaded plugins.
- `alias.function(arguments)` is read like a member of `time`: its arguments
  are checked against the parameters, it gives the result type, and after a
  `.` the completer offers the result's fields. An alias is a reserved name,
  and an unknown alias or function is a problem where it is written.
- A **query** may be called anywhere an expression is. A **command** may only
  be the whole value of a **Call action**, `{ "kind": "call", "value":
  "<expression>", "as": "<name>" }`; elsewhere it is a problem ("acts: use a
  Call action"). The actions after it read its answer by `as`, typed as the
  command's result.
- An automation that names a plugin function **needs the server**; one that
  also has a change trigger is refused for now ("a plugin can only be used on
  a schedule"), so a device never meets a plugin call.

### A run stops at a call it has no answer for; the server answers it and runs again

- `run` takes the answers known so far, keyed by (alias, function, arguments).
  Rhai calls `__plugin(alias, function, arguments)`, which `to_run` writes in
  place of `alias.function(arguments)`; an answer known is given, typed by the
  function's result; an answer not known stops the run with that call, and
  the run writes nothing.
- The scheduler runs the automation under the document's lock as today. When
  the run stops at a call, the server releases the lock, checks that the
  installation is enabled, makes the call (DR-0072's sandbox), adds the
  answer, and runs the automation again under the lock: the run is pure, so
  this costs only the evaluation. The last run, which needs no call it lacks,
  writes as one stored update, against the document as it is then.
- A run makes at most **8** distinct calls; the same call with the same
  arguments is made once. A command is reached only after every condition
  held, and its answer is kept for the rest of the run, so it is made at most
  once. A later round may find a condition no longer holds (someone changed
  the page meanwhile); the run is then skipped, and its result says which
  commands were already made.
- A call that fails (the plugin's error, a limit, a refused request, a plugin
  turned off or uninstalled) fails the run with
  `<alias>.<function>: <why>`, secrets replaced (DR-0072), and writes
  nothing.

## Consequences

- **Positive** — plugins are used in the language members already know,
  typed by the same checker; no thread blocks on the network and no document
  is held while a plugin works; the conditions decide before anything acts.
- **Negative** — a run may evaluate up to nine times; a decision made on
  answers may see a page that changed between rounds (the last round always
  decides on the page as it is); automations using plugins cannot react to a
  change yet.
- **Invariants** — no plugin call while the document's lock is held
  (`FR-AUTO-135`); commands only in Call actions, at most once a run
  (`FR-AUTO-131`, `FR-AUTO-136`); a device never runs a plugin call
  (`FR-AUTO-133`).
- **Follow-up** — change triggers run by the server after it stores the change
  (a job queue, a separate update; amends FR-AUTO-014), a way to try a
  function from the editor, and the editor showing a field's docs.

## Alternatives considered

- **Blocking on the call inside the run** — holds the document's lock (or a
  thread) for seconds; every writer of the page waits.
- **Running on a snapshot outside the lock, then writing** — the writes would
  be computed from a page that may have changed; rounds keep the decision on
  the current page at the cost of re-evaluating.
- **A separate "fetch" step before the conditions** — clear, but loses the
  composition the language already has (lists, templates, `??`).
- **Allowing commands in conditions** — a condition that acts cannot be
  re-evaluated safely.

## Code anchors

- `crates/planrs-automation/src/plugins.rs`, `src/dsl/service/check.rs`,
  `src/dsl/service/complete.rs`, `src/engine.rs`, `src/run.rs`,
  `src/analysis.rs`, `src/model.rs` (`Action::Call`).
- `src/crdt.rs` (`setPluginCatalog`, the scheduled run with answers),
  `src/adapters/document_cache.rs`, `src/controller/automations.rs` (rounds).
- `crates/planrs-automation/src/lib.rs` tests and
  `src/controller/automations_tests.rs`.
