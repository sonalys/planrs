# DR-0070: Values are written in place in expressions, `value("<address>")` shown as the page's reference chip; an automation's values are derived from what names them; "What" and its names are gone

Status: proposed (2026-12-04); decided, and built in packages (below), each
requirement accepted with the package that delivers it: package 1, the
language, accepted `FR-AUTO-119` (templates). When accepted, it
supersedes DR-0063's named variables (an automation's context, the names
its expressions use, renaming them) and amends DR-0062 (the stored shape),
DR-0065 and DR-0066 (a list and an object are addressed in place, not
named), and DR-0069 (the field's document and its scanner gain value
chips).

## Context

An automation's expressions read the page's values by name: the editor's
"What" lists the values the automation works with, each picked from the
page and given a name (`status`, `tasks`), and every condition, written
value, trigger, and action refers to that name (DR-0063). Members found
this a step too many: they had to declare a value before using it, invent a
name for it, and keep the names in step by hand (`FR-AUTO-052` renames them
through the expressions; a rename that clashes is refused). The name is the
automation's own, not the page's: renaming a property on the page leaves
the automation calling it by the old name.

The page already has a way to point at something in text: the reference
chip (`documentReference`), which stores where it points and draws the
current name. DR-0069 put the page's user mention into the expression field
for `user("<id>")`, with a lossless text ↔ document mapping and an offset
map for problems and suggestions. Values can be written the same way.

The user decided:

- "What" (named variables) is removed. Values are referenced in place in
  expressions by `#` chips, as users are by `@`. The automation's values
  (what it reads, writes, needs offline, and what its triggers watch) are
  derived from the chips, never declared. Naming an intermediate result
  comes later, with scripts (`let`).
- `#` inserts a value chip, reusing the page's reference chip. The chip
  stores the value's address and shows its current name; a rename redraws
  it.
- Triggers and action targets pick values directly, with no variable
  dropdown.
- Text values: when an action sets a text value, the field reads what is
  typed as literal text (no quotes), `#` inserts a chip in it, it is stored
  as a Rhai template, and a switch turns the field into a full expression.
- Automations stored with variables are reset, not converted. The demo
  seeds no automations, so nothing is reseeded.
- A lambda's parameters (`|t| t.checked`) stay plain local names.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-112`–`FR-AUTO-122`, proposed).

## Decision

1. **A chip is spelt `value("<address>")`.** The address is the value's
   handle as JSON (DR-0063's `Handle`: `kind`, where it is, its type, and
   `source`, what the editor picked it as, `source.label` the name it had
   then), written as a string literal using only the escapes the checker's
   tokenizer reads (`\\ \" \n \r \t \xHH`; no `\'`, which Rhai refuses in a
   string, and no `\u`). The checker types
   it with the handle's type and accepts it only with one literal address,
   refusing anything else at the argument, as `user("<id>")` is
   (DR-0069). The label is the last-known name: a rename redraws the chip
   and never changes the text. A listing names it by its label
   (`let x = value("Label")`).
2. **`old("<address>")` replaces `old.<name>`** (`FR-AUTO-053`): the value
   at that address as it was before the change that runs the automation,
   of the type `value` gives it. The completer offers `old(`; accepting it
   opens the `#` list, as `user(` opens `@`. It never offers `value(`:
   a value is written by `#`.
3. **The values are derived once, in Rust.** A lexical scanner (strings,
   characters, raw strings, templates with their `${…}`, comments) finds
   each `value(…)` and `old(…)` call written exactly as a chip, also in
   Rhai the checker cannot read. Parsing an automation reads its stored
   shape, resolves it into today's `Automation`, with its context filled
   by derived names (`__v1`, `__v2`, …) for the distinct addresses, and
   rewrites its expressions to those names for compiling and running
   (`old("A")` becomes `old.__v1`), beside `to_run`. Analysis, runs,
   `fired`, conflicts, the listing, and the core's call sites are
   unchanged. Analysis checks the original text, so its messages name
   values by label, never `__v1`. A `value` or `old` call the scanner
   does not take as a chip is a problem, and a lambda's parameter or a
   For each's item whose name starts with `__` is refused, so the derived
   names cannot be shadowed.
4. **Stored shape 2 has no `context`.** A trigger is `{ kind, value:
   <handle>, field? }`; a write is `{ kind, target: { value: <handle>,
   field? } | { item: "<field>" }, value }`; a For each keeps `list` (an
   expression starting with a chip) and `item` (a plain name).
5. **Old automations are reset.** `deny_unknown_fields` makes an
   automation stored with `context` or `handle` fail to parse, so it never
   runs (`FR-AUTO-002`). The automations page lists it as needing to be
   redone, with Redo (a new draft with the same id and name) or Remove,
   and a migration clears the server's projection of scheduled automations
   so none of them is run as a stored one.
6. **The field's chip is the page's reference chip.** The page's
   `documentReference` node moves to a module of its own (as
   `userMentionNode.ts`); the field extends it with one `address`
   attribute, its page attributes filled from the address so the page's
   markup and styles apply. It draws the value's current name, or the
   stored label, subdued, when the page holds no such value or it is not
   loaded. The document keeps the raw call it was read from, so the round
   trip is lossless.
7. **`#` picks a value.** Outside text and comments, `#` lists the page's
   values in the field's own list (as `@` lists users), narrowed by name
   and path, the first 8, ending with "Browse all values…", which opens the
   value tree's dialog and gives the focus and caret back to the field.
   Triggers and action targets pick from that dialog directly, through a
   chip button with `aria-haspopup="dialog"`; a target offers single
   values only, and a trigger on a list chooses any field or one field.
8. **Text values are written as text.** An action that sets a text or link
   value, or adds to a list of text, edits literal text with chips (a
   value, an old value, or a For each item's field, offered first inside
   a For each). `@` is plain text there. With no chip the text is stored as
   a string literal (escaping `\\ \" \n \r \t`); with a chip, as a
   template (escaping `` ` `` as ```` `` ```` and `${` as `\${`; a backslash
   right before a chip is written `${"\\"}`). The field opens as text only
   when the target is textual and the value is empty or written exactly as
   the text field writes it; otherwise it opens as an expression. Loading
   never rewrites. An untouched empty value stays empty; one edited and
   cleared is `""`. Colours are not text values: `#ff0000` would fight
   `#`.
9. **A template is typed as text.** Each `${…}` is checked as an
   expression and may give a number, a boolean, a time, a duration, text,
   or nothing, each written as `text()` writes it; a user or a page is a
   warning (its id is written); a list, a dictionary, an object, or a place
   is an error. The completer reads a `${…}` as code. The checker's
   template spans and every interpolation's offsets are in UTF-16 units,
   as the rest of its positions.
10. **Limits.** A chip counts 16 bytes toward an expression's 2,048; an
    address holds at most 4 KiB; an automation has at most 32 derived
    values (`MAX_HANDLES`).

### Packages

Each package leaves `main` working; the Rust side reads both stored shapes
until package 6.

0. This record and `FR-AUTO-112`–`FR-AUTO-122` (proposed).
1. The language: the scanner, templates, `value` and `old` typed from the
   address, completion after a chip, the chip's bytes and the address cap.
2. Derivation and the web model: resolving stored shape 2 beside the old
   one, the derived values in the analysis's report, which the runner and
   labels read.
3. The field's `#` chips.
4. Triggers and targets pick values.
5. Text values and the switch.
6. "What" removed and the reset: shape 1 dropped from Rust and the web,
   the migration, the row to redo.

## Consequences

- **Positive** — An automation is written as it reads: "when Status
  changes, if Progress ≥ 100, set Status to Done", each value picked where
  it is used. No names to invent, clash, or rename; a renamed property
  redraws every chip naming it. The language gains two functions in the
  one catalog and a typed template, read the same on the server, the
  device, and in the browser.
- **Negative** — Automations stored before this change stop running and
  must be redone. Two scanners, the Rust one and the field's TypeScript
  one, must agree: one file of cases (`tests/scan-vectors.json`) is read by
  both test suites. A chip's text is long (its address is JSON), so the
  expression's byte limit counts a chip as 16 bytes, and a stored
  expression may be larger than 2,048 bytes. A chip pasted into another
  page's automation names the same property of that page when its address
  is the page's own, a missing block otherwise (drawn as missing; a run
  fails as `FR-AUTO-081` and `FR-AUTO-084` say). A value the page has not
  loaded is drawn by its stored label and is no error. A value a scanner
  misses would be read by no one: the leftover-call problem closes that.
  The field stays a `textbox` with `aria-activedescendant`, as DR-0069's.
- **Invariants** — What is stored stays text the language reads; the
  editor stores nothing the checker and the engine do not read. A value's
  name is never part of what is checked or run. Loading an expression never
  rewrites it. Every value an automation reads, watches, or writes is one
  its chips, triggers, or targets name (`FR-AUTO-114`). A run never fails
  on a chip's form: `value` and `old` run raw give nothing (`FR-AUTO-046`).
- **Follow-up** — Chips cannot be clicked in this version: a value is
  replaced by deleting its chip and picking another. Naming a result for
  reuse waits for scripts (`let`).

## Alternatives considered

- **Keep "What" optional, chips beside names** — two ways to say one
  thing, and every rule about names (reserved, clashing, renamed) stays.
- **A `{` key for values** — `{` is code in Rhai (blocks, `#{` objects,
  `${`); `#` is the page's own key for references.
- **Convert old automations** — every stored name would map to a chip
  through each expression's text, including Rhai the checker cannot read;
  few automations exist, and a reset is honest about what changed.
- **A chip as a bare identifier (`__v1`, or the address as a name)** —
  the stored text would not say what it reads without a side table that
  every client keeps in step; `value("<address>")` carries its address and
  runs where the checker does not read it.

## Code anchors

- `crates/planrs-automation/src/dsl/service/scan.rs` — the chip scanner;
  `crates/planrs-automation/tests/scan-vectors.json` — the cases both
  scanners read.
- `crates/planrs-automation/src/dsl/service/tokens.rs` and `parser.rs` —
  templates (`Kind::Template`); `check.rs` — templates typed, `value` and
  `old` typed from the address; `complete.rs` — `${…}` as code, completion
  after a chip, `old(`; `catalog.rs` and `functions.rs` — the `value` and
  `old` entries, nothing at run time.
- `crates/planrs-automation/src/analysis.rs` — the limits;
  `crates/planrs-automation/tests/robustness.rs` — chips and templates
  among the fuzzed tokens.
- Packages 2–6: `crates/planrs-automation/src/model.rs` (stored shape 2,
  resolution), `run.rs`, `listing.rs`, `src/crdt.rs`;
  `web/src/lib/models/automations.ts`, `expressionDocument.ts`,
  `web/src/lib/editor/documentReferenceNode.ts`,
  `web/src/lib/components/automations/`.
