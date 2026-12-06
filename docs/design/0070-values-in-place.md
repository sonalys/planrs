# DR-0070: Values are written in place in expressions as chips, Rhai names built from ids only, shown as the page's reference chip; an automation's values are derived from what names them; "What" and its names are gone

Status: proposed (2026-12-04); decided, and built in packages (below), each
requirement accepted with the package that delivers it: package 1, the
language, accepted `FR-AUTO-119`, `FR-AUTO-124`–`FR-AUTO-128` (templates,
and a chip counting as written). When accepted, it supersedes DR-0063's
named variables (an automation's context, the names its expressions use,
renaming them) and amends DR-0062 (the stored shape), DR-0065 and DR-0066
(a list and an object are named in place, by ids), and DR-0069 (the
field's document and its scanner gain value chips). It depends on property
ids (DR-0068, package 6a) before its package 3. DR-0071 (accepted 2026-12-05) amends its decision 2 (`old(<chip>)` only in a rule whose events are all on
that value), decision 4 (the scanner also finds `added(`, `removed(`,
`edited(`, and `old(<item>.<field>)`, which is no longer a problem),
decision 5 (stored shape 2 holds rules with `on` headers in place of
triggers), and decision 9 and package 4 (a rule's events are picked in its
card; targets still pick values). DR-0074 (proposed) would supersede
decision 1's chip as a Rhai name in the stored text (a `value` node, the
name kept only in generated Rhai), decision 4's scanner as the way values
are derived (they come from nodes; the scanner stays for paste and
import, and to check the generated Rhai), decision 10's text values stored as escaped Rhai (a `template`),
and decision 12's chip byte counts (limits on the document), amend
decision 5 (each expression of shape 2 a document, a target its node's
attributes), and reorder packages 2–6.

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

An audit of identity found pages, blocks, folders, users, and table
columns named by ids, and properties by their names; the user decided that
properties get ids (DR-0068, package 6a), so every value an automation can
name has ids.

The user decided:

- "What" (named variables) is removed. Values are referenced in place in
  expressions by `#` chips, as users are by `@`. The automation's values
  (what it reads, writes, needs offline, and what its triggers watch) are
  derived from the chips, never declared. Naming an intermediate result
  comes later, with scripts (`let`).
- A chip is a plain Rhai name built from ids only: no string, no JSON, no
  label in the code. It carries its document's id, because a chip pasted
  into another page's automation keeps pointing at its first page.
- `#` inserts a value chip, reusing the page's reference chip, which shows
  the value's current name; a rename redraws it; a value that is gone shows
  as missing.
- Triggers and action targets pick values directly, with no variable
  dropdown.
- Text values: when an action sets a text value, the field reads what is
  typed as literal text (no quotes), `#` inserts a chip in it, it is stored
  as a Rhai template, and a switch turns the field into a full expression.
- Table fields in scripts are column chips only (`row.#Status`, stored by
  the column's id); a checklist entry's `t.checked` and `t.label` stay
  plain, the schema's names. Dictionary keys stay names: member access
  after the property's chip.
- Duplicating a page keeps property ids, and the copy's automations have
  their chips' document (and block, when regenerated) ids rewritten to the
  copy.
- Automations stored with variables are reset, not converted. The demo
  seeds no automations, so nothing is reseeded.
- A lambda's parameters (`|t| t.checked`) stay plain local names.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-112`–`FR-AUTO-129`).

## Decision

1. **A chip is a Rhai name of ids.** Each id is a UUID in lower case with
   its hyphens written `_` (36 characters), so the parts are told apart by
   their lengths:

   ```text
   value  := "v_" DOC "_prop_" PROPERTY                         a property
           | "v_" DOC "_blk_" BLOCK                              a block (a checklist,
                                                                 a table, an entry)
           | "v_" DOC "_blk_" BLOCK "_f_" FIELD                  a field of a block
           | "v_" DOC "_blk_" BLOCK "_row_" ROW                  a row of a table
           | "v_" DOC "_blk_" BLOCK "_row_" ROW "_col_" COLUMN   one cell
   column := "." "v_col_" COLUMN                                a row's field
   ```

   `FIELD` is a block's field name (`checked`, `label`): one or more name
   characters. A value chip is such a name in the code, not after a `.`; a
   column chip is `v_col_<id>` right after a `.` (`row.v_col_…`, shown
   `row.#Status`). Any other name, the prefix included (`v_status`), is an
   ordinary name. The name a value has is never in the code: a rename
   redraws the chip and never changes the text. A listing prints a chip as
   `#Name`.
2. **`old(<chip>)` replaces `old.<name>`** (`FR-AUTO-053`): the value a
   chip names as it was before the change that runs the automation, of the
   chip's type; anything else in the brackets is refused. The completer
   offers `old(` (behind `OFFER_OLD_CALL` until the field's `#` picker
   arrives in package 3); accepting it opens the `#` list, as `user(` opens
   `@`.
3. **Types come from the documents.** The caller hands the checker the
   chips the documents hold, each with its type (the page's values by id;
   a value of another document typed from what the device holds, not known
   otherwise), as it hands it variables today; a table's rows are objects
   whose fields are `v_col_<id>`. A chip or a column the documents do not
   hold is a missing value, told at the chip.
4. **The values are derived once, in Rust.** A lexical scanner (strings,
   characters, raw strings, templates with their `${…}`, comments, Rhai's
   line ends) finds each chip and each call of `old`, also in Rhai the
   checker cannot read. Parsing an automation reads its stored shape and
   resolves it into today's `Automation`, its context holding each distinct
   chip under its own name, its expressions run with `old(<chip>)` written
   `old.<chip>`; analysis, runs, `fired`, conflicts, the listing, and the
   core's call sites are unchanged. A call of `old` not written
   `old(<chip>)` is a problem, and a lambda's parameter or a For each's item
   named as a chip is refused. Until package 2 derives the values, an
   automation holding a chip or a call of `old` is refused ("cannot be
   saved yet"), since a chip would read nothing.
5. **Stored shape 2 has no `context`.** A trigger is `{ kind, value:
   "<chip>", field? }`, its value one of the automation's own page (its
   properties and blocks, its checklists and tables included): the user
   decided that triggers come only from the automation's own page, and
   another page's values are read, never watched (a later record on
   triggers holds the rule). A write is `{ kind, target: { value:
   "<chip>" } | { item: "<field>" }, value }`; a For each keeps `list` (an
   expression starting with a chip) and `item` (a plain name).
6. **Old automations are reset.** `deny_unknown_fields` makes an
   automation stored with `context` or `handle` fail to parse, so it never
   runs (`FR-AUTO-002`). The automations page lists it as needing to be
   redone, with Redo (a new draft with the same id and name) or Remove,
   and a migration clears the server's projection of scheduled automations
   so none of them is run as a stored one.
7. **Copies and pastes.** Duplicating a page keeps its property ids and
   rewrites its automations' chips to the copy's document id (and block
   ids, where the copy's blocks get new ones; `FR-AUTO-129`). A chip
   pasted into another page's automation keeps pointing at its first page
   (`FR-AUTO-117`): a read of another document, which runs beside the
   write as DR-0063 says, and never a trigger.
8. **The field's chip is the page's reference chip.** The page's
   `documentReference` node moves to a module of its own (as
   `userMentionNode.ts`); the field extends it with the chip's name, its
   page attributes filled from the ids so the page's markup and styles
   apply. It draws the value's current name from the documents, and a
   missing value as such. The document keeps the name it was read from, so
   the round trip is lossless.
9. **`#` picks a value.** Outside text and comments, `#` lists the page's
   values in the field's own list (as `@` lists users), narrowed by name
   and path, the first 8, ending with "Browse all values…", which opens the
   value tree's dialog and gives the focus and caret back to the field.
   Inside a For each, the item's fields come first. Triggers and action
   targets pick from that dialog directly, through a chip button with
   `aria-haspopup="dialog"`; a target offers single values only, a trigger
   only the page's own values, and a trigger on a list chooses any field or
   one field.
10. **Text values are written as text.** An action that sets a text or
    link value, or adds to a list of text, edits literal text with chips (a
    value, an old value, or a For each item's field). `@` is plain text
    there. With no chip the text is stored as a string literal (escaping
    `\\ \" \n \r \t`); with a chip, as a template (escaping `` ` `` as
    ```` `` ```` and `${` as `\${`; a backslash right before a chip is
    written `${"\\"}`). The field opens as text only when the target is
    textual and the value is empty or written exactly as the text field
    writes it; otherwise it opens as an expression. Loading never rewrites.
    An untouched empty value stays empty; one edited and cleared is `""`.
    Colours are not text values: `#ff0000` would fight `#`.
11. **A template is typed as text.** Each `${…}` is checked as an
    expression and may give a number, a boolean, a time, a duration, text,
    or nothing, each written as `text()` writes it; a user or a page is a
    warning (its id is written); a list, a dictionary, an object, or a place
    is an error. The completer reads a `${…}` as code. Every position is in
    UTF-16 units.
12. **Limits.** A chip counts as written toward an expression's 2,048
    bytes (a block's chip is 79 bytes, a property's 80, a block's field
    83 or more), and
    the length is read before anything scans the expression; an automation
    has at most 32 derived values (`MAX_HANDLES`).

### Packages

Each package leaves `main` working; the Rust side reads both stored shapes
until package 6.

0. This record and `FR-AUTO-112`–`FR-AUTO-129`.
1. The language: the scanner, templates, chips typed from the documents
   and missing ones told, `old(<chip>)`, completion after a chip.
2. Derivation and the web model: resolving stored shape 2 beside the old
   one, the derived values and their types from the documents, which the
   runner and labels read.
3. The field's `#` chips (after property ids, DR-0068 package 6a).
4. Triggers and targets pick values.
5. Text values and the switch.
6. "What" removed and the reset: shape 1 dropped from Rust and the web,
   the migration, the row to redo.

## Consequences

- **Positive** — An automation is written as it reads: "when Status
  changes, if Progress ≥ 100, set Status to Done", each value picked where
  it is used. No names to invent, clash, or rename; a renamed property
  redraws every chip naming it, and the code never holds a name that can go
  stale. A chip is a plain Rhai name: the engine, the checker, and the
  scanner read it without escapes, and Rhai that the checker cannot read
  still names its values.
- **Negative** — Automations stored before this change stop running and
  must be redone. Two scanners, the Rust one and the field's TypeScript
  one (package 3), must agree: one file of cases
  (`tests/scan-vectors.json`) is read by the Rust suite and will be read by
  the web's, and the Rust scanner is checked against Rhai's own syntax
  tree.
  A chip is long (79 bytes or more), so an expression holds about twenty.
  The raw text is unreadable without the field; a listing prints names. A
  value of another document not loaded on the device is not known before
  it runs.
- **Invariants** — What is stored stays text the language reads; the
  editor stores nothing the checker and the engine do not read. A value's
  name is never part of what is stored, checked, or run. Loading an
  expression never rewrites it. Every value an automation reads, watches,
  or writes is one its chips, triggers, or targets name (`FR-AUTO-114`).
  A chip always names its document.
- **Follow-up** — Chips cannot be clicked in this version: a value is
  replaced by deleting its chip and picking another. Naming a result for
  reuse waits for scripts (`let`). Triggers on chips' events
  (`#X.changed`), from the automation's own page only, are a later record
  (triggers).

## Alternatives considered

- **`value("<address>")`, the value's handle as JSON in a string** — the
  first spelling, built in package 1 and dropped: names and labels in the
  code, escapes and an address cap to read, a second definition of a chip
  in the checker, and a pasted chip re-targeting by name. Ids alone are
  shorter to check, never stale, and plain Rhai names.
- **Chips without their document (`v_prop_<id>`)** — a chip pasted into
  another page would silently name that page's value of the same id, or
  none.
- **Keep "What" optional, chips beside names** — two ways to say one
  thing, and every rule about names (reserved, clashing, renamed) stays.
- **A `{` key for values** — `{` is code in Rhai (blocks, `#{` objects,
  `${`); `#` is the page's own key for references.
- **Convert old automations** — every stored name would map to a chip
  through each expression's text, including Rhai the checker cannot read;
  few automations exist, and a reset is honest about what changed.

## Code anchors

- `crates/planrs-automation/src/dsl/service/scan.rs` — the chips'
  grammar (`value_chip`, `column_chip`) and the scanner;
  `crates/planrs-automation/tests/scan-vectors.json` — the cases both
  scanners read; `the_scanner_reads_chips_as_rhai_does` in
  `crates/planrs-automation/tests/robustness.rs` — the scanner against
  Rhai's syntax tree.
- `crates/planrs-automation/src/dsl/service/tokens.rs` and `parser.rs` —
  templates (`Kind::Template`); `check.rs` — templates typed, a missing
  chip told, `old(<chip>)`; `complete.rs` — `${…}` as code, completion
  after a chip, `old(` behind `OFFER_OLD_CALL`; `catalog.rs` and
  `functions.rs` — the `old` entry, nothing at run time.
- `crates/planrs-automation/src/analysis.rs` — the expression's length
  read first, and chips refused until package 2.
- Packages 2–6: `crates/planrs-automation/src/model.rs` (stored shape 2,
  resolution), `run.rs`, `listing.rs`, `src/crdt.rs`;
  `web/src/lib/models/automations.ts`, `expressionDocument.ts`,
  `web/src/lib/editor/documentReferenceNode.ts`,
  `web/src/lib/components/automations/`.
