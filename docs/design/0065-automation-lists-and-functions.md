# DR-0065: Every value of the page is a variable, a whole checklist or table a list of objects; lists are read with lambdas given to list functions and written item by item with For each; every expression ends

Status: accepted (2026-12-04); proof of concept, built in steps. Builds on
DR-0063 and supersedes its "Planned next" (field-name functions such as
`tasks.all("checked")` and an action that writes in every item of a list).
DR-0070 (proposed) would amend it: a list or an object is written in place
as a chip of its ids, not named; a lambda's parameters stay names. DR-0071
(accepted 2026-12-05) amends it: a test function's body counts any value as a
boolean, and a For each may also go through what a change added, removed,
or edited of a list (`added(#X)`, `removed(#X)`, `edited(#X)`).

## Context

An automation's variables are a page property, a table cell, or one object
(a table row, a checklist entry), picked top-down; the steps between (a
checklist, a table, a row, a dictionary's keys) cannot be picked
(DR-0063). Members want to pick any step: a property or a value inside it,
a whole checklist or one entry or its field, a whole table, a row, a cell,
or a value inside a cell (`FR-AUTO-072`–`FR-AUTO-083`).

A whole checklist or table is a list of objects. Reading one needs
functions over its items; writing one needs a way to change some or all of
them. DR-0063 planned field-name functions (`tasks.all("checked")`) and a
write to a list that writes every item (`set tasks.checked = true`). Members
prefer the explicit, familiar form: `tasks.filter(|t| !t.checked)`,
`map`, `reduce`, and a For each that says which items it writes.

Two constraints hold from DR-0062: an automation never runs another, and
every expression ends. Rhai is built with `no_function`, which also rules
out lambdas. Lifting it must not let an expression run indefinitely.

## Decision

- **Lambdas, only as what a list function is given.** Expressions may
  write `|t| …` (or `|acc, t| …`) as the argument of a list function:
  `filter`, `map`, `reduce`, `all`, `any`, `count`, `find`. Rhai is built
  without `no_function`; `compile_expression` still refuses `fn`, `let`,
  and loops everywhere, lambda bodies included; the keywords `call`, `Fn`,
  and `curry` stay disabled, so no script can invoke a function itself. The
  checker refuses a lambda anywhere else (in a list, as a value of a field,
  returned from another lambda, passed by a name), so a lambda's parameter
  is only ever bound to data and no lambda reaches another to apply: every
  call is a list function applying a lambda written there to the items of
  a finite list. Self-application (`[h].filter(h)`), the one way to recurse
  without names, cannot be written. **Every expression ends**: the nesting
  of calls is bounded by the nesting of lambdas in a 2 KB text. The engine's
  limits (operations, call depth, array and text sizes) stay as the
  backstop: anything they stop fails with why, so nothing runs
  indefinitely, whatever is written.
- **Typed lambdas.** A list's type carries its items' type, an object's
  too (`Type::List { item: Option<Box<Type>> }`). The checker types a
  lambda's parameters from the list it is given to (and the initial value,
  for `reduce`'s accumulator), checks its body (yes or no for `filter`,
  `all`, `any`, `count`, `find`), and gives `map` the list of what its body
  gives. The completer offers a lambda's parameter and its fields inside
  the lambda. A lambda that reads the list it iterates
  (`tasks.filter(|t| tasks.len() > 1)`) is refused with why: Rhai shares a
  captured variable, and iterating it while it is read fails.
- **Every step is a variable** (steps 2–3). A handle names a value inside a
  property by a path of keys (a dictionary key, a part of a cell's value);
  a whole checklist or table is a list handle whose members the device
  looks up when it runs (entries and rows are documents of their own); a
  list variable's type is a list of objects with a field per column, or
  `{ checked, label }`.
- **Writing a list is For each** (step 4). There is no write to a list
  that writes its items. A THEN action `for_each` names a list expression
  (the list or what `filter` keeps of it: its items must be the list's
  own), the name of the item, and actions on the item's fields, whose
  values may read the item: data, so what it writes is known without
  running it. A run writes each item's document in one update.
- **Runs over lists** take at most 1,000 items (the engine's array cap); a
  run the member may not make (a member it cannot read or write) is left
  alone, as for any value of another document (`FR-AUTO-044`); a list whose
  block is gone fails the run, which says why. Every operation counts, a
  lambda's too: an expression stops at 100,000, a run at 1,000,000 over
  all its expressions. Rhai is built without `sync`, one engine a thread,
  so a value shared with a lambda that is in use is an error at once
  rather than a wait (`std::thread::sleep`, a panic in WASM).
- **The loop rule** (`FR-AUTO-064`) treats a whole list as overlapping each
  of its items and a value inside a property as overlapping the property.

## Consequences

- **Positive** — members read and change checklists and tables the way they
  know from other languages; the type checker and completer follow lambdas;
  termination is by construction, not only by limits.
- **Negative** — Rhai's anonymous functions bring their own error messages
  (a data race on a captured list) that the checker must explain; the DSL's
  `Type` changes shape at the WASM boundary (a list's item is a type, not a
  name); list variables need the device to look members up for every run.
- **Invariants** — `FR-AUTO-013` (what an automation writes runs nothing),
  `FR-AUTO-055` (replays run nothing), `NFR-AUTO-002` (nothing written stops
  the server or the core); schedules still use only the page's own
  properties.
- **Follow-up** — gains and loses an entry or a row as triggers (step 5)
  need the core to record a local transaction's membership changes, as it
  records its property writes, so only the device that made the change
  runs them; `sort_by` and per-field aggregation helpers may come later.

## Alternatives considered

- **Field-name functions** (`all(tasks, "checked")`, DR-0063's plan) —
  no lambdas to bound, but a second vocabulary for what members already
  write as `filter`/`map`; the user asked for the familiar form.
- **A write to a list that writes every item** (`set tasks.checked`) —
  short, but it changes every child implicitly; For each says which items.
- **Lambdas with no further rule, limits only** — ends too (the limits
  stop it), but a self-applying expression would run until stopped and
  fail at run time instead of being refused when it is written.

## Code anchors

- `crates/planrs-automation/src/engine.rs` — the engine's features and
  limits; `crates/planrs-automation/Cargo.toml` — Rhai without
  `no_function`.
- `crates/planrs-automation/src/dsl/service/` — the parser's lambdas, the
  catalog's list functions, the checker's lambda rules, the completer.
- `crates/planrs-automation/tests/robustness.rs` — lambdas among the
  rounds; `crates/planrs-automation/src/dsl/service/check.rs` tests —
  self-application and a lambda as a value refused.
