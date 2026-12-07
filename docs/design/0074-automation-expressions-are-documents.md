# DR-0074: Automation expressions are stored as documents in planrs's own XML format, Rhai text beside value, column, and user nodes, from which Rust generates the Rhai to run and a map of where each part came from

Status: proposed (2026-12-06). The user decided the direction: "Use XML
that is also capable of casting as a Rhai script, so we would have Rhai
nodes and our nodes, and we can convert it all into a Rhai script from and
to easily", and approved the lead's scope (below, "Context"). The record's
own choices wait for the user ("Choices of this record"). When accepted,
it supersedes parts of DR-0069 (`user("<id>")` stored in the text, the
field's document a view of the text, the offset map) and of DR-0070 (a
chip as a Rhai name in the stored text, decision 1; the lexical scanner as
the way values are derived, decision 4; text values stored as escaped Rhai
and opened as text when written so, decision 10; the chips' byte counts,
decision 12), and amends DR-0071's stored shape (decision 1: rules hold
documents), its decision 2 (headers' chips are nodes), its decision 4
(the change's values are nodes whose scope is checked on the node; the
scanner's kinds for its calls land in package E1, not in T1), its
decision 11 (run errors map through the document too), and its package
T1 (after E2, with no scanner kinds of its own). It changes
no part of the rich-text format of DR-0068, whose XML conventions it
borrows.

## Context

An automation's expressions are stored as Rhai text (DR-0062), and every
part of the text that is not Rhai the writer typed is spelled inside it as
Rhai: a user is `user("<id>")` (DR-0069), a value of a page is a name built
from its ids, `v_<doc>_prop_<property>` (DR-0070), an old value is
`old(<chip>)`, and a text value typed as text is a template with escapes
(DR-0070 decision 10). The field shows the text as a Tiptap document
(DR-0069) by reading it back. That costs, today and in the packages
planned:

- **Chips counted as written.** A chip is 79 bytes or more (a property's
  80, a block's field 83 or more), and counts toward an expression's 2,048
  bytes (`FR-AUTO-124`, DR-0070 decision 12): about twenty values fill an
  expression that reads as a short line. A header's 2,048 bytes are counted
  the same way (`FR-AUTO-152`).
- **A lexical scanner over strings, templates, and comments.** Values are
  derived by scanning the text (`scan.rs`, 782 lines; DR-0070 decision 4),
  because a chip in a string or a comment names nothing: string and
  character literals with their escapes, raw strings (`#"…"#`), templates
  with ```` `` ````, `\${`, and nested `${…}`, nested block comments, and
  Rhai's line ends. Its cases (`tests/scan-vectors.json`) are checked
  against Rhai's own syntax tree (`the_scanner_reads_chips_as_rhai_does`).
- **A second scanner in TypeScript.** The field reads `user("<id>")` out of
  the text with its own reader (`inertRanges` in `expressionDocument.ts`),
  which already reads differently from the Rust one: it knows no raw
  strings, no nested comments, and ends a `//` comment only at a line feed.
  DR-0070 package 3 would have made it read every chip and `old(` too,
  through the shared cases.
- **More scanner kinds to come.** DR-0071's package T1 teaches the scanner
  and its shared cases `added(`, `removed(`, `edited(`, and
  `old(<item>.<field>)`, so the derived values and the field's chips see
  them.
- **A text round trip in the field.** `expressionDocument.ts` cuts the text
  into segments and writes it back (`expressionSegments`,
  `segmentsText`), promising a lossless round trip so that loading never
  rewrites; DR-0070 decision 8 has the field keep the name a chip was read
  with for the same reason.
- **Two offset maps, back to front.** The checker's problems and the
  completer's ranges are offsets in the text, mapped onto the document by
  an offset map (`offsetMap`, `textToDoc`, `docToText`) in which a mention
  is one position and the length of its call; a run's error is an offset in
  the rewritten text (`to_run`: `truthy(…)`, a `sum`'s zero, a plugin
  call), mapped back to the written text piece by piece (DR-0071 decision
  11). Every new spelling adds a case to both.
- **Text values as escaped Rhai.** A text value with a chip is stored as a
  template whose backticks, `${`, and a backslash before a chip are
  escaped, and the field opens it as text only when it is written exactly
  as the text field writes it (`FR-AUTO-120`, `FR-AUTO-121`).

The user decided that expressions are stored as documents in planrs's own
XML format, not as Rhai text, with Rhai nodes and planrs's nodes, and that
they convert to a Rhai script and back. The lead proposed this scope and
the user approved it:

- **What is stored as a document.** An automation expression, and each
  part of a rule (DR-0071: the `on` header, each condition, each written
  value; a formula's assignment).
- **What a document holds.** Runs of Rhai source text, and planrs's nodes:
  a value chip (the ids of DR-0070's chip grammar), a user (today
  `user("<id>")`, DR-0069), `old(<chip>)`, and templates with their
  interpolations if that design is cleaner. Not a full Rhai syntax tree.
- **Generation.** Rust generates the Rhai to run, and a span map, so the
  checker's problems and a run's errors land on the node or the text that
  caused them.
- **The editor.** The expression field, already a Tiptap editor (DR-0069),
  binds the document directly, and Tiptap stays replaceable.
- **Paste.** A plain Rhai script pasted or imported is scanned once, to
  lift ids into nodes.
- **What stays.** The truthy, zero, and plugin rewrites run on the
  generated Rhai, because Rhai needs booleans in `if`, `&&`, and `||`.
- **No migration.** Automations stored before are reset anyway (DR-0070
  decision 6).

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-206`–`FR-AUTO-220`, proposed, and notes on the requirements they
change).

## Decision

### 1. A vocabulary of its own: the expression format, version 1

An expression is a document of planrs's **expression format**, a
vocabulary separate from the rich-text format (DR-0068), in the same crate
(`planrs-richtext`) and with the same XML conventions:

```xml
<expression v="1"><value doc="0190a000-0000-7000-8000-00000000d0c1" property="0190a000-0000-7000-8000-00000000a001"/> != &quot;Done&quot; &amp;&amp; <user id="0190a000-0000-7000-8000-0000000000a1"/> == <value doc="0190a000-0000-7000-8000-00000000d0c1" property="0190a000-0000-7000-8000-00000000a002"/></expression>
```

| Element | Where | Attributes | Holds |
| --- | --- | --- | --- |
| `expression` | the root | `v`, the version: `1` | code, or exactly one `template` and nothing else |
| `template` | the root, alone | — | literal text, `value`, `item`, `code` |
| `code` | a `template` | — | code |
| `value` | code, a `template` | `doc` required (a page id); then `property` (a property id), or `block` (a block id) with at most one of `field` (a block's field name) and `row` (a row id), and with `row` an optional `column` (a column id); `of` optional, one of `old`, `added`, `removed`, `edited` | nothing |
| `column` | code | `id` required (a column id) | nothing |
| `user` | code | `id` required (a user id) | nothing |
| `item` | code, a `template`, inside a For each | exactly one of `field` (a checklist entry's field name) and `column` (a column id); `of` optional: `old` | nothing |

**Code** is Rhai source text and the elements `value`, `column`, `user`,
and `item`, in any order. Ids are UUIDs in lower case, with their hyphens, as
the documents hold them; a `field` is a name (`[A-Za-z_][A-Za-z0-9_]*`, at
most 64 bytes). No name the format lists is ever stored by a writer, and no
attribute it does not list.

- **`value`** is a value written in place (DR-0070's chip): a page's
  property, a block (a checklist, a table, an entry), a block's field, a
  table's row, or one cell. `of` makes it the change's value of it:
  `old(#X)`, `added(#X)`, `removed(#X)`, `edited(#X)` (DR-0071 decision
  4), one node drawn as "old Status" or "added Tasks", so a template can
  hold an old value as a chip (`FR-AUTO-120`).
- **`column`** is a row's field (`row.#Status`), right after a `.` in
  code.
- **`user`** is a user named by their id (DR-0069).
- **`item`** is a field of a For each's item: a checklist entry's
  `checked` or `label`, or a table row's column. DR-0070 decision 10 keeps
  an item's field a chip in a text value, so it is a node, usable in a
  template and in code alike, not code drawn read-only. `of="old"` is the
  field as it was (`old(<item>.<field>)`, DR-0071 decision 4). It is valid
  only in a For each's actions, whose `item` name generation writes
  (decision 4).
- **`template`** is a text value typed as text (`FR-AUTO-120`): its
  characters are the text itself, not Rhai, beside `value` and `item`
  chips and `code`, an interpolation of code (anything a text value holds
  that is no single node, as the switch back to text or a paste gives
  it). A `template` is the whole of a document or absent: in code, a Rhai
  template is Rhai text, written with backticks as any other.

**Why a vocabulary of its own.** An expression is code, not prose: it has
no blocks and no marks, its whitespace is always content, and its nodes
mean nothing in a page. Added to the rich-text format, a `value` would be
legal inside a page's body, and every rich-text reader, `conform`, the
diff, and the page editor's schema would carry it; and package 5 of
DR-0068 is about to make the rich-text fixtures append-only, which would
freeze the expression vocabulary before packages E2–E4 have used it. A
separate version moves on its own: it is frozen with package E4, when
documents are first stored. **Why in the rich-text crate.** The crate
already owns planrs's XML: the total, bounded, linear reader, the
spelling of names, text, and attributes, the characters XML forbids, the
canonical writer, ProseMirror JSON, and the frozen fixtures with their
manifest. Package E1 factors the reader's and writer's lower layer out of
`xml.rs`, so both vocabularies use one, the rich-text format's output
unchanged byte for byte (its fixtures say so). The crate stays free of
Rhai: generation lives in the automation crate (decision 4).

**Its own `names.json` and version.** `fixtures/expression/v1/` holds the
format's `names.json`, fixtures in DR-0068 (i)'s layout (`.xml`,
`.tree.json`, `.canonical.xml`, `.meta.json`, and `.pm.json`, the field's
ProseMirror JSON), and a `MANIFEST.sha256` that `scripts/check-fixtures.sh`
checks as it checks the rich-text one, append-only from package E4. A
change of meaning takes `v="2"`.

### 2. How it is read and spelled

- **Text is content everywhere.** Code text, and a template's text, are
  the characters they hold, whitespace and line breaks included; nothing
  inside the root is formatting. Text escapes `&`, `<`, `>`, `"` (`&amp;`,
  `&lt;`, `&gt;`, `&quot;`) and a carriage return (`&#xD;`); an attribute
  value also a tab and a line break. Rhai's comments (`//`, `/* */`) are
  text like any other; an XML comment, CDATA, a processing instruction, or
  a declaration is malformed, as in DR-0068 (b). A character XML 1.0
  forbids is never stored.
- **Canonical form.** As DR-0068 (b): attributes in the order of their
  names' bytes, an element without children spelled `<x/>` (the empty
  expression `<expression v="1"/>`), adjacent texts merged, no empty
  text; `v="1"` is the root's one attribute. A `code` holding only one
  `value` or one `item` is spelled as that node, since both give the same
  Rhai, and an empty `code` is dropped, since it gives nothing a template
  needs.
- **Total, and documents only.** The reader is DR-0068 (b)'s: linear,
  never recursing, never panicking, all or nothing. Shape 2 holds
  documents only, and a stored expression that is not a version 1
  document fitting decision 1's table is **not understood**, told one of
  two ways:
  - **written by a newer app**: a well-formed `expression` of another
    version, or one holding an element or an attribute version 1 does not
    list (`FR-AUTO-208`);
  - **damaged**: anything else that does not fit, malformed XML and a
    plain string (Rhai included) among it, an element where the table
    does not allow it (a `template` beside code, a `code` outside a
    template), or an attribute missing, extra in its combination, or
    wrong (a `value` with both `property` and `block`, an id that is no
    UUID in lower case, an `of` not listed) (`FR-AUTO-215`).

  What is not understood is kept and spelled back as it was, never
  generated, and its automation is not run (`FR-AUTO-002`, DR-0062: never
  run half understood). There is no fallback that reads a stored string as
  Rhai source: reading Rhai into a document is import (decision 6), for a
  paste, for the field's lifting, and for shape 1's text.
- **Stricter than rich text, on purpose.** DR-0068 (g) reads unknown
  content tolerantly and keeps the rest of a value in use. An expression is
  not read around what it does not understand: a run with a part skipped
  or guessed would write other values than the writer meant, so the whole
  expression is refused. It keeps DR-0068 (g)'s other half: nothing is
  deleted.
- **Bounded.** A document's input is refused past 32 KiB before it is
  read. The largest version 1 document decision 5 allows spells about 25
  KB: 2,048 bytes of text that are all `"` (`&quot;`, 12,288 bytes) and 64
  nodes of about 200 bytes each (a cell's `value` with `of`, 198). What it
  holds is bounded by decision 5.

### 3. Positions

A **position** in a document counts as ProseMirror counts the field's
document (decision 7): the content of the root (code) or of its
`template` starts at 1; a character of text counts its UTF-16 units; a
`value`, a `column`, a `user`, and an `item` count one each; a `code`
counts one at each edge and its content between. Positions are those of
the **canonical** document (decision 2): the core canonicalizes the field's
document after each change and hands its JSON back when it differs
(decision 7), so the field and the core count one document. The checker's problems, the
completer's ranges, the caret, and a run's errors are given to the field
in positions, so the field keeps no map of its own.

### 4. Generation: the Rhai to run, and a span map

`planrs-automation` generates, from a document, the Rhai the checker, the
completer, the header's grammar, and the runner read, with a span map:

| Part | Rhai |
| --- | --- |
| code text | copied as it is |
| `value` | DR-0070's name of its ids: `v_<doc>_prop_<property>`, `v_<doc>_blk_<block>`, `…_f_<field>`, `…_row_<row>`, `…_row_<row>_col_<column>`, each id's hyphens written `_` |
| `value` with `of` | the call around it: `old(v_…)`, `added(v_…)`, `removed(v_…)`, `edited(v_…)` |
| `column` | `v_col_<id>` |
| `user` | `user("<id>")` |
| `item` | the For each's item name, a `.`, and the field: `<item>.<field>`, or `<item>.v_col_<id>`; with `of`, `old(<item>.<field>)`; outside a For each, a problem at the node |
| `template` of text only | a string literal, escaping `\` `"` and a line feed, carriage return, and tab as `\\` `\"` `\n` `\r` `\t` |
| `template` with a node | a template: `` ` `` written ```` `` ````, `${` written `\${`, a `\` right before a node written `${"\\"}`; a `value` as `${<its Rhai>}`, a `code` as `${<its Rhai>}` |

- **The ids' names stay, only in the generated Rhai.** The checker, the
  runner's bindings, `old(<chip>)`'s rewrite, the header's grammar
  (DR-0071 decision 2), and the derived values' types (DR-0070 decision 3)
  already read DR-0070's names, built from ids alone, so the same value has
  the same name in every expression of an automation without a table.
  They are never stored, counted, or shown (this record's choice 4).
- **Deterministic.** Generation is a pure function of the document: one
  document gives the same bytes on the server, the device, and every
  version that reads its format version.
- **Linear.** One pass; the Rhai is at most twice the document's text
  (escapes) and 180 bytes for each node, and the span map has one entry
  for each text, node, edge of a `template` or a `code`, and escape.
- **The span map.** Each entry pairs a range of the generated Rhai (UTF-16
  units, as the checker counts) with a range of positions (decision 3),
  and says whether it is **linear** (code text, and a template's text
  between escapes: one unit for one) or **whole** (a node, an escape, the
  syntax a `template` or a `code` adds). A generated range maps to the
  positions of its ends: inside a linear entry at the same offset, inside a
  whole entry at the node's start for a start and its end for an end. A
  problem whose range is exactly a node's is that node's.
- **Nodes and code agree, both ways.** One pass of the scanner over the
  generated Rhai finds, in code, every chip and every call of `old(`,
  `added(`, `removed(`, `edited(`, and `user(`. Each node's generated
  range must be exactly one of them: a node inside a Rhai string, a
  template's text, or a comment would generate a name inside text, which
  reads nothing, and is a problem at the node (`FR-AUTO-212`). And each
  one found must be exactly one node's range: a chip's name, a
  `user("<id>")`, or a call of `old(` written as code text, `old(` typed
  around a picked value included, spells a node without being one, and is
  a problem at its place (`FR-AUTO-213`). So a document has one way to
  hold each node, and the values derived from its nodes are all the values
  its Rhai reads. The field lifts text spelling a node as the writer types
  (decision 6), so the problem is seen only where no lift can be made
  (`old (#X)` with a space, `user(status)`). **Exactly** means that the
  chip or the call the scanner finds starts where the node's Rhai starts
  and ends where it ends: a node joined to a name written beside it (`x`
  just before `#Status`, `1` just after it, a `column` not right after a
  `.`) generates a longer name, or no chip, and is a problem at the node
  (`FR-AUTO-212`). An `item` generates plain names, which the scanner does
  not report: it must lie in code and be joined to no name beside it.
- **What the scanner still does.** It no longer derives; it checks, on
  the generated Rhai, as it checked the stored text: the two-way rule
  above, a schedule called anywhere but a header (`FR-AUTO-157`), and a
  call of `old` not written around a value alone, or a function's
  parameter or a For each's item named as a chip (`FR-AUTO-114`); and it
  reads pasted Rhai for import (decision 6).
- **What stays on the generated Rhai.** `to_run`'s rewrites (`truthy(…)`,
  a `sum`'s zero, a plugin call) and DR-0071's hidden names run on the
  generated Rhai, and their own map of edits composes with the span map, so
  a run's error lands on the document (`FR-AUTO-174`, `FR-AUTO-210`).

### 5. Limits, counted on the document

An expression's document holds at most 2,048 bytes of text (code text and
a template's text, in UTF-8) and at most 64 nodes (`value`, `column`,
`user`, `code`), counted before anything else reads it; a node counts
none of the bytes (this record's choice 5). A header is counted the same
way (`FR-AUTO-152`). An automation still derives at most 32 values
(`MAX_HANDLES`, `FR-AUTO-122`). The generated Rhai is not counted: it is
bounded by the document (decision 4). Rhai's own limits still apply to
it: `MAX_EXPRESSION_DEPTH` (32) refuses deeper nesting, which the checker
tells as "Expression exceeds maximum complexity" (64 values joined by 63
`+` are refused, as the proof of concept found), whatever the node cap
allows.

### 6. Import from Rhai text, only for paste and import

A plain Rhai script, pasted into a field or imported, is read once into a
document by the scanner of DR-0070, extended with what it lifts:

- each value chip in code becomes a `value`, each column chip after a `.`
  a `column`, each `user("<lower-case uuid>")` in code (not after a `.` or
  a name character) a `user`, and each `old(`, `added(`, `removed(`, or
  `edited(` written around a value chip alone a `value` with `of`;
- inside a For each, given its item's name, each `<item>.checked`,
  `<item>.label`, or `<item>.<column chip>` in code an `item`, and
  `old(` around one an `item` with `of="old"`;
- everything else stays code text, nothing rewritten;
- text holding a character XML 1.0 forbids is refused, not stripped: the
  paste changes nothing and says why (`FR-AUTO-220`), so what the writer
  sees is what would be stored;
- asked for a template (the field's switch back to text, `FR-AUTO-121`),
  a script that is one string literal or one template becomes a
  `template`: its text unescaped, each `${…}` holding a value alone (or
  one with `of`) a `value`, and each other `${…}` a `code` of what it
  holds; anything else is no template.

Import is the only path that lifts, and it reads only Rhai that is not
stored as shape 2: a paste, the field's lifting, and shape 1's text (E3,
until DR-0070's package 6 removes shape 1). Loading a stored document,
showing one, and the listing never scan. The TypeScript reader goes, and
the scanner's shared cases are Rust's alone.

**Lifting as the writer types** (this record's choice 9). Text that spells
a node is a problem (decision 4), so the field lifts it when it is
complete: when the writer types the closing bracket of `user("<id>")` or
of `old(`, `added(`, `removed(`, or `edited(` around a value alone, or the
last character of a chip's name, the core imports the code text around
the caret and the field replaces what spells a node with the node, in the
same undo step as the character typed (DR-0069's `user(` before `@`,
generalised; `FR-AUTO-214`).

### 7. The field binds the document

- **The schema is the format's.** The field's Tiptap schema has the
  format's nodes under the format's names: `value`, `column`, `user`, and
  `item` as inline atoms with the format's attributes, `template` as the block of
  a text value, `code` as an inline node that holds its code as content
  and is marked `atom` (selected and deleted whole, drawn read-only as its
  code and chips, edited by switching to an expression), so ProseMirror
  counts it as decision 3 does, one at each edge and its content between,
  and a `paragraph` holding code, its whitespace kept and no marks. The field's
  document is `doc` holding one `paragraph` (an expression) or one
  `template` (a text value), so positions are ProseMirror's (decision 3).
  The page's reference chip and mention are extended under these names
  (DR-0070 decision 8, DR-0069), drawing the current name from the
  documents and the workspace's users; no name is stored, so the field
  keeps none either.
- **The core converts.** As for rich text (DR-0068 (b)), the conversion
  between the document and ProseMirror JSON is the crate's, through WASM,
  one call a change: the field hands its JSON and gets the stored XML, the
  problems in positions, and, at the caret, the completions and whether
  the caret is in code, text, or a comment (where `#` and `@` pick). The
  fixtures' `.pm.json` pin the mapping; a replacement for Tiptap is a new
  adapter that reads and writes the same JSON.
- **Canonical after each change.** The core canonicalizes the document it
  is handed (decision 2: a `code` holding one node becomes that node, an
  empty `code` goes, adjacent texts merge) and returns the canonical
  ProseMirror JSON whenever it differs from the field's; the field
  replaces its document with it in the same undo step, so the positions
  the core gives are always those of the document the field shows.
- **What goes from `expressionDocument.ts`.** Its text reading
  (`inertRanges`, `expressionSegments`, `segmentsText`), its offset map
  (`offsetMap`, `textToDoc`, `docToText`), and `mentionQueryAt`'s scan of
  the text: the document is the value, and positions come from the core.
- **Problems on nodes.** A problem whose positions are one node's is a
  node decoration; inside text, an inline one; across both, both (as
  DR-0069's decorations).
- **Copy and paste.** Copying writes the generated Rhai of the selection as
  plain text and the document fragment for planrs; pasting a fragment
  inserts its nodes as they are (`FR-AUTO-219`; `FR-AUTO-117`'s chip
  keeps its page), and pasting plain text imports it (decision 6,
  `FR-AUTO-209`), refusing a character XML forbids (`FR-AUTO-220`).
- **Loading never rewrites.** The field opens a document as it is stored:
  as text when it is a `template`, as an expression otherwise
  (`FR-AUTO-120`), with no reading back.

### 8. The stored shape

Under DR-0070's stored shape 2 and DR-0071's rules, first stored by
package E4, each part that is an expression holds its document's
canonical XML, and a target holds its
value node's attributes as JSON (this record's choice 6):

```json
{
  "name": "Close when done",
  "enabled": true,
  "rules": [
    {
      "on": "<expression v=\"1\"><value block=\"…\" doc=\"…\"/>.changed</expression>",
      "if": [
        "<expression v=\"1\"><value doc=\"…\" property=\"…\"/> != &quot;Done&quot; &amp;&amp; <value block=\"…\" doc=\"…\"/>.all(|t| t.checked)</expression>"
      ],
      "then": [
        {
          "kind": "set",
          "target": { "value": { "doc": "…", "property": "…" } },
          "value": "<expression v=\"1\"><template>Done</template></expression>"
        },
        {
          "kind": "set",
          "target": { "value": { "doc": "…", "property": "…" } },
          "value": "<expression v=\"1\">today</expression>"
        }
      ]
    }
  ]
}
```

- A rule's `on`, each `if`, each write's `value`, a For each's `list`,
  and a Call action's `value` (DR-0073) are documents; a For each's `item`
  stays a plain name; a target is `{ "value": { <the value node's
  attributes but of> } }`, or, for a For each's item, `{ "item": {
  "field": "<name>" } }` (a checklist entry's) or `{ "item": { "column":
  "<id>" } }` (a table row's), as an `item` node's attributes.
- A header holds only code text, `value`, and `column` (DR-0071 decision
  2); a `user`, a `value` with `of`, an `item`, or a `template` there is
  refused at the node.
- Duplicating a page (`FR-AUTO-129`) rewrites the `doc` and `block`
  attributes of the nodes and of the targets, never text.
- The listing (`FR-AUTO-008`) prints a document's code text and each node
  as `#Name`, `@name`, or `old(#Name)`, with no scan.
- The register (`map:automations`) and its JSON values are unchanged; the
  wire version is raised with the stored shape's switch, as DR-0068 (j)
  and DR-0070 package 6 require.

### 9. Errors and the checker's problems

- **Checked from the document.** `check` and `complete` take a document
  and the types of its values: they generate, read the Rhai as today, and
  give every problem and range in positions through the span map. A
  value's type comes from the documents by its ids, as DR-0070 decision 3
  says, and a missing value is told at its node (`FR-AUTO-123`).
- **Run errors.** A run compiles `to_run` of the generated Rhai, and
  Rhai's place in it (`rhai::Position`, kept by the runner, not parsed
  from the message) goes to the rule, the part, and the positions
  (`FR-AUTO-174`) in four steps, each in its own unit:
  1. Rhai's line and character to a character of the text the run
     compiled, splitting lines as Rhai does;
  2. `to_run`'s edit map (`Rewrite::written_at`, DR-0071's package L1) to
     a character of the generated Rhai; that map counts characters, so it
     comes before the next step;
  3. a character to UTF-16 units of the generated Rhai (`Chars`);
  4. the span map to positions (decision 4).

  E2 tests each step where it can go wrong: text over several lines,
  non-ASCII text (a character of two UTF-16 units) before the error, and a
  `to_run` edit (`truthy(…)`) before it, as the proof of concept does for
  one error. A message naming a value's generated name names the node's
  current name instead, never an id.
- **The derived values** are the document's `value` nodes, each once,
  with the values a header's nodes watch and targets write (DR-0070
  decision 4, without the scan); a `value` with `of` is a read of the
  change, checked against its rule's scope structurally (DR-0071 decision
  4), in Rhai the checker cannot read too.

### Choices of this record, for the user to confirm

1. **A vocabulary of its own** in `planrs-richtext`, with its own
   `names.json`, fixtures, and version, frozen at package E4; not
   additive elements of the rich-text format (decision 1).
2. **Templates only as a whole text value** (`template` with literal
   text, `value`, `item`, and `code`); in code a template is Rhai text (decision
   1). A template inside code would need a nested editable node in the
   field.
3. **The change's values as `of` on `value`**, one node for `old`,
   `added`, `removed`, and `edited`, not an `old` element around a chip;
   `old(<item>.<field>)` stays code text around a `column` (decision 1).
4. **Generated names from ids** (DR-0070's `v_…`), not a table of short
   names per automation: everything that reads chips today reads them,
   and an expression's Rhai does not depend on the automation's other
   expressions (decision 4).
5. **The limits**: 2,048 bytes of text and 64 nodes an expression, and 32
   KiB of input (decisions 2 and 5).
6. **A target as its node's attributes in JSON** (a `value`'s, or an
   `item`'s for a For each's item), not a document of one node (decision
   8).
7. **Documents only in shape 2**: a string there that is no expression
   document, an expression of another version, or one holding what the
   format does not list, is kept and not run; no stored string is read as
   Rhai source, which import reads only from a paste, the field's lifting,
   and shape 1 (decisions 2 and 6).
8. **Positions are ProseMirror's** of the field's document, computed by
   the core (decision 3).
9. **Text spelling a node is a problem** at its place, and the field
   lifts it into the node as the writer types, so a document holds each
   node one way (decisions 4 and 6).

### Packages

Each package leaves `main` working. Stored shape 2 (rules `{ on?, if,
then }`, each expression a document, no `context`) is first stored by one
package, **E4**, which brings DR-0070's package 2 and DR-0071's T2 with
it: a package before E4 stores nothing new (it is dark) or keeps saving
shape 1, and from E4 on what is stored as shape 2 must read forever, so E4
freezes the expression format (its manifest append-only) and raises the
wire version. DR-0070's packages 3–5 and DR-0071's T4, which build the
editor of shape 2, come after E4.

- **E0** — this record, `FR-AUTO-206`–`FR-AUTO-220` proposed, the notes
  on the requirements they change, and the index rows.
- **E1 the format and its Rhai** (dark; independent of DR-0071's L2) —
  in `planrs-richtext`: the XML layer factored out of `xml.rs` (the
  rich-text fixtures unchanged), the `expression` module (tree, reader,
  canonical writer, ProseMirror JSON both ways, `names.json`),
  `fixtures/expression/v1/` with its manifest, not yet append-only; in
  `planrs-automation`: `dsl/service/document.rs` (generation, the span
  map, the limits, import, the two-way check of decision 4), the scanner's
  new kinds (`user(`, and `added(`, `removed(`, and `edited(` beside
  `old(`) in `scan.rs` and `tests/scan-vectors.json`, used both by import
  and on the generated Rhai by the two-way check, and seeded never-panic,
  linear, and round-trip tests (`tests/robustness.rs`); the vectors hold
  the exact-range rule (a node just after and just before a name
  character, a `column` after and not after a `.`, a node in a `${…}`, in
  a string, and in a comment, and text spelling each node).
  It may land before DR-0068's package 5 makes the rich-text manifest
  append-only, provided its `xml.rs` refactor changes the output of no
  rich-text fixture, which the manifest check (`scripts/check-fixtures.sh`
  under `make spec-check`) proves. Accepts no requirement; its tests are
  evidence. It deletes the Rust spike (`document_spike.rs`), whose cases
  its own tests take over.
- **E2 the crate on documents** (dark) — check, complete, and run from a
  document, problems in positions, the derived values from nodes, run
  errors through decision 9's four steps (tested over several lines, with
  non-ASCII text, and after a `to_run` edit), the canonical document
  returned when it differs, and the WASM exports (`expressionFromPm`,
  `expressionToPm`, `checkExpressionDocument`,
  `completeExpressionDocument`, `importExpression`). Nothing is stored as
  a document: shape 1's text is checked and run as before. Accepts no
  requirement; its tests are evidence.
- **E3 the field binds the document** — the schema of decision 7, the
  core's conversion, problems and completions in positions, `@` inserting
  a `user` node, paste and copy; `expressionDocument.ts`'s text reading and
  offset map removed. What is stored is still shape 1: a shape-1
  expression is imported when loaded and generated when saved, the old
  round trip kept at the field's edge for shape 1 until DR-0070's package 6
  removes shape 1. Shape 1 names values by variables, not chips, so `#`
  waits for DR-0070's package 3. It deletes the web spike
  (`expressionDocument.spike.test.ts`), whose checks its own tests take
  over. Accepts `FR-AUTO-209`, `FR-AUTO-210`, `FR-AUTO-214`,
  `FR-AUTO-219`, `FR-AUTO-220`; changes `FR-AUTO-107`, `FR-AUTO-109`,
  `FR-AUTO-110`.
- **E4 shape 2** (one package with DR-0070's package 2 and DR-0071's T2)
  — the core reads, checks, runs, and stores shape 2: T2's rules and runs,
  each part of a rule a document, targets as their node's attributes, and
  the values derived from nodes (DR-0070's package 2); the web model reads
  and writes it; the expression fixtures made append-only; the wire
  version raised. An automation stored as shape 2 opens and saves as shape
  2, each field binding its document; one stored as shape 1 still opens,
  runs, and saves as shape 1, through E3's import and generation. A new
  automation is created as shape 2 from DR-0070's package 3, when the
  editor can name a value in it, and as shape 1 until then. Accepts
  `FR-AUTO-206`–`FR-AUTO-208`, `FR-AUTO-211`–`FR-AUTO-213`,
  `FR-AUTO-215`, `FR-AUTO-217`, `FR-AUTO-218`; changes `FR-AUTO-112`,
  `FR-AUTO-113`, `FR-AUTO-114`, `FR-AUTO-122`, `FR-AUTO-123`,
  `FR-AUTO-150`, `FR-AUTO-152`, `FR-AUTO-174`; replaces `FR-AUTO-124` by
  `FR-AUTO-211`.
- **After E4** — DR-0071's T3 and T3b; DR-0070's package 3 (`#` inserts
  a `value` node; a new automation is created as shape 2), package 4
  (targets pick values, stored as their node's attributes), and package 5
  (a text value is a `template`; the switch is generation one way and
  import the other), and DR-0071's T4 (rule cards whose fields bind
  documents). DR-0070's package 5 accepts `FR-AUTO-216`; these change
  `FR-AUTO-116`, `FR-AUTO-117`, `FR-AUTO-120`, and `FR-AUTO-121` as their
  notes say.
- **Last, DR-0070's package 6 with DR-0071's T5** — shape 1 and its text
  path removed from Rust and the web (E3's import on loading and
  generation on saving included), what is still stored as shape 1 reset
  (`FR-AUTO-115`), and the old triggers removed.

**How it reorders DR-0070 and DR-0071.**

| Package | Before | With this record |
| --- | --- | --- |
| DR-0070 2 (derivation, web model) | scan the stored text; shape 2 read beside shape 1 | inside E4: values from nodes; shape 2 first read and stored there |
| DR-0070 3 (the field's `#` chips) | a TypeScript scanner on the shared cases, chips in the text | after E4, on E3's schema: `#` inserts a `value` node, and a new automation is created as shape 2; no TypeScript scanner |
| DR-0070 4 (targets pick values) | a target's chip name | after E4: a target is its node's attributes |
| DR-0070 5 (text values, the switch) | escaped Rhai, opened as text when written so | after E4: a `template`; the switch is generation one way and import the other |
| DR-0070 6 ("What" removed, the reset) | shape 1 dropped | last, with T5: shape 1, its text path, and E3's round trip removed; the reset |
| DR-0071 T1 (headers and scope) | the scanner and shared cases learn `added(`, `removed(`, `edited(`, `old(<item>.<field>)` | after E2: the scanner's kinds land in E1, and T1 adds none; `header.rs` reads the generated Rhai, and the scope of `old`, `added`, `removed`, and `edited` is checked on nodes (a `value`'s `of`), in Rhai the checker cannot read too; `old(<item>.<field>)` on the checker's tree |
| DR-0071 T2 (rules and runs) | rules hold Rhai text; run errors mapped through the rewrite | inside E4: rules hold documents; run errors through the rewrite and the span map |
| DR-0071 T3, T3b | — | after E4, which brings the rules they need; they read the generated Rhai |
| DR-0071 L1 (merged), L2 | — | unchanged: they read the generated Rhai |
| DR-0071 T4 (the editor's cards) | — | after E4, beside DR-0070's 3–5: its fields bind documents |
| DR-0071 T5 (old triggers removed) | — | last, with DR-0070's 6 |

The order: E0; E1 (beside L2); E2; T1; E3 and E4 (E4 with DR-0070's 2
and T2); DR-0070's 3 with T4 (rule cards); T3 and T3b; DR-0070's 4 and 5;
DR-0070's 6 with T5. The user set it on 2026-12-06, moving T4 before T3:
until T3 lands, T4 shows the one schedule T2 allows (question 12 of
DR-0071), and if T4's assignments need DR-0070's package 4 (targets that
pick values), that package comes with T4.

## Proof of concept

A spike on this branch, tests only and marked as such, with the crate's
own checker, scanner, and engine and a Tiptap editor:
`crates/planrs-automation/src/dsl/service/document_spike.rs` (a document
type, a canonical XML writer and a reader of what it writes, generation
with a span map, and import over `scan`; four tests), which package E1
deleted, its cases taken over by `dsl/service/document.rs`'s tests and
the shared vectors (`tests/document-vectors.json`), and
`web/src/lib/components/automations/expressionDocument.spike.test.ts`
(the field's schema under the format's names and a stand-in for the
core's ProseMirror mapping; seven tests), which E3 deletes. Run E1's
with `scripts/cargo test -p planrs-automation --lib document::tests` and
the web spike's with
`cd web && bun run test src/lib/components/automations/expressionDocument.spike.test.ts`.
The design holds; nothing the spike found asks for another one.

- **(a) Generated Rhai is checked and run.** A condition of a value
  chip, an old value, a list's `.contains(` of a user, and a Rhai template
  holding a chip generates
  ``v_… != old(v_…) && v_….contains(user("…")) && `Status: ${v_…}` == "…"``,
  which the checker accepts as a boolean with no problem and the engine
  runs through `to_run` (true: `old(<chip>)` runs as nothing until
  DR-0070's package 2 binds it). A text value of literal text, a chip, an
  old value, a backtick, a literal `${`, and a backslash right before a
  `code` holding `row.` and a column generates
  ``` `Shipped: ${v_…} (was ${old(v_…)}) ``q`` \${lit} ${"\\"}${row.v_col_…}` ```,
  which the checker types as text and the engine runs to
  ``Shipped: N (was ) `q` ${lit} \Blocked``: DR-0070 decision 10's
  escapes, moved into generation, read as Rhai reads them. A text value of
  text only generates a string literal with `\\ \" \n \t`. The canonical
  XML reads back as the document, `<`, `&&`, quotes, and a carriage return
  (`&#xD;`) included.
- **(b) Problems land on the node or the characters.** Mapped through the
  span map: a type error inside text (`1 - "a"`) lands on its characters,
  positions 10–17; a missing value on its node, 1–2; a value of the wrong
  type with the text around it on both, 1–6; a column missing from a row,
  inside a template's `code`, on the column, 37–38. That last one settles
  how a `code` counts: as two edges and its content (decision 3), or a
  problem inside an interpolation could only be told on the whole `code`.
  ProseMirror counts it the same when the field's `code` holds its content
  and is marked `atom` (spike (d)); decision 7 said "an inline atom",
  which read as a leaf counting one, and now says so. A node inside a Rhai
  string or a comment is found from the generated Rhai (the scanner's
  `place` before the node), and one in a template's `${…}` is in code.
- **A run's error lands too.** The engine reports
  `Array index 5 out of bounds … (line 1, position 91)`: Rhai's line and
  1-based character column in the Rhai it ran. Parsed from that text and
  mapped, it lands on position 12, the `5` of the text written (indexing
  is Rhai the checker does not read, so `to_run` leaves it as written).
  Since DR-0071's package L1, `to_run` writes `truthy(…)` around a value
  read where a boolean is needed, and its `Rewrite` says where each piece
  of its text comes from (`written_at`): `#Notes &&` then, on a second
  line, `"😀" != "" && 1 / 0 > 0` runs as `truthy(v_…) && …`, and Rhai's
  `Division by zero … (line 2, position 18)`, counting the emoji as one
  character, goes from line and character to a character of the run's
  text, back through the rewrite to the generated Rhai, to UTF-16 units
  (`Chars`), and through the span map to position 24, the `/` written.
  Found for E2: the runner turns Rhai's errors into text
  (`engine::evaluate`), so E2 keeps `rhai::Position` instead of parsing
  it (decision 9 states the order of the conversions).
- **(c) Import gives the document back.** The generated Rhai of the
  condition, of the text value (asked for a template), of a string
  literal, and of `added(<chip>)` imports as the document it came from.
  Rhai written by hand imports with only code lifted: a chip in a string
  and in a comment, and `x.user("…")`, stay text, `old (<chip>)` (a space
  before the bracket, which the scanner does not read as `old(`) stays
  `old (` and a value, and generating what was imported gives the same
  text back. One string literal or one template is a template; `` `a` + x ``
  is not.
- **(d) The field holds the document.** Five documents (the text value,
  the condition, Rhai that XML escapes with a carriage return and runs of
  whitespace, an empty expression, an empty text value) load into a Tiptap
  editor of the format's names, whose ProseMirror JSON is the mapping's
  unchanged, and write back as the same XML byte for byte; `whitespace:
  'pre'` keeps spaces, tabs, line breaks, and the carriage return. The
  editor's positions are the Rust spike's: the chips at 10 and 17, the
  `code` at 32 holding seven positions, the column at 37, the template's
  content 38 (40 with its two edges); the condition's nodes at 1, 6, 11,
  22, and 39. Text inserted
  after a node, with a line break, and a node deleted whole write back as
  the format.
- **Limits.** 64 values and 136 bytes of text (`[#P, #P, …].count()`)
  are within decision 5's limits and generate more than twice the 2,048
  bytes `FR-AUTO-124` counts today; the checker accepts the Rhai. Rhai's
  own nesting limit (`MAX_EXPRESSION_DEPTH`, 32) still applies to what the
  text writes: the same 64 values joined by 63 `+` are refused, by the
  checker, as "Expression exceeds maximum complexity". The node cap does
  not make every shape of 64 nodes runnable, and need not.
- **After the review.** The spike's `code` holds `row.` and a column; with
  the `item` node (decision 1), a For each item's field is one `item`,
  and a `code` stands for any other interpolation. How a `code` counts is
  unchanged.
- **Found for E1.** The scanner reports no `user(` calls: the spike lifts
  them through its `names` walk, and E1 makes the scanner report them.
  The spike looks up the place of each node with a scan of the Rhai before
  it, quadratic in the nodes; E1 does it in one walk, handing the walk the
  nodes' generated offsets (decision 4 says one pass). A `code` holding
  only a `value` generates what the `value` alone does, so import gives the
  `value`: the canonical form's rule (decision 2) is needed for import's
  round trip, and holds.

## Settled with package E1

Package E1 landed dark: the expression format in `planrs-richtext`
(`src/expression/`, the XML layer `src/xml_layer.rs` shared with the
rich-text format, whose fixtures did not change a byte), its fixtures
(`fixtures/expression/v1/`, checked by `scripts/check-fixtures.sh`, not
append-only until E4), and in `planrs-automation` generation, the span
map, the limits, the two-way check, and import (`dsl/service/document.rs`),
with the scanner's new kinds. Nothing calls them yet; users see no change.
What it settled:

- **The shape-1 interim is dropped** (the user's decision, after E0):
  legacy data is reseeded, so only the final result counts. Import
  serves a paste and the lifting of text as the writer types, never a
  stored shape-1 automation; E3 and E4 move straight to stored documents
  (shape 2), with no shape-1 round trip at the field's edge; DR-0070's
  "Rust reads both stored shapes until package 6" no longer applies; old
  automations are reset by the reseed. The packages' text above still
  describes the interim, and is read with this note.
- **WASM exports wait for E2**, as its bullet lists them; E1 exports
  none.
- **The fixtures' layout.** `.xml`, `.meta.json` (`reads`: `document`,
  `newer`, or `damaged`; `canonical`), and for a document `.tree.json`,
  `.canonical.xml`, and `.pm.json`, which takes the place of
  `.stored.json`: an expression has no Yjs tree, and is stored as its
  canonical XML (decision 8). The tree's JSON writes each node as its
  attributes (`{ "value": { "doc": …, "property": … } }`), the shape a
  target is stored in. A fixture's name says what it covers (`tolerated-`,
  `newer-`, `damaged-`, `literal-` for a string that is no document at
  all, which is damaged), and a test holds each to it.
- **Whitespace beside a `template` is damaged.** Text is content
  everywhere (decision 2), so a line break before or after a `template`
  is code beside it, and the document reads as damaged.
- **What is not understood, in order.** Malformed XML, a character XML
  forbids, and a root other than `expression` are damaged; a well-formed
  `expression` whose `v` is not `1`, or that holds anywhere an element or
  an attribute version 1 does not list, is newer; a missing `v`, an
  element where the format does not allow it, and an attribute missing,
  in a wrong combination, or wrong are damaged. A name the shared lexer
  does not read (a `:`, a non-ASCII name) is malformed.
- **Rhai's templates read two more characters apart.** Running every
  escape through Rhai's own tokenizer found that it drops a carriage
  return before a line feed, and a line break right after a template's
  opening backtick. Generation writes a carriage return in a template's
  text as `${"\r"}`, and a line feed first as `${"\n"}`; a `\` right
  before any interpolation (a node, a `code`, or one of these) is written
  `${"\\"}`, so a run of backslashes before a node is too. Each escape is
  whole, one position for one character. Import reads the three
  interpolations back as text, and a template's raw text as Rhai reads
  it. The Rhai is therefore at most seven times the text (not twice),
  and 180 bytes a node beside the For each item's name: still linear.
- **The scanner reports every call** of `old`, `added`, `removed`,
  `edited`, and `user`, a method's and a `!` call's too, from its name to
  past its `(`: a change's call as a chip's when written exactly around a
  value chip, a call of `user` with the user's id when written exactly
  `user("<id>")` not after a `.`. So `x.user("…")` and `user(status)` in
  code are problems (`FR-AUTO-213`). `analysis.rs` still refuses only
  what it refused before (a value chip, a column chip, a call of `old`),
  so stored automations behave as they did. The names in code come from
  the same walk, with whether each follows a `.`.
- **The two-way check, exactly.** A chip inside a change's call written
  as text (`old(` typed around a picked value) is read: the `value` node
  matches its chip, and only the call is the problem, at its place
  (covering `old(`, the node, and `)`). An `item` must be its item's name
  in code not after a `.`, a `.`, and the field's name or column chip
  ending where the node ends (`old(` and `)` around it for `of="old"`);
  outside a For each it generates `()` and is a problem at the node.
  Text in a For each that spells an item's field (`t.checked`) is no
  problem: the scanner reports no plain names, as decision 4 says, and
  Rhai reads the same field; import lifts it.
- **Nodes count `item`.** Decision 5's list omitted it; an `item` counts
  as one node, as `value`, `column`, `user`, and `code` do.
- **Import lifts only exact spellings**: `<item>.checked`,
  `<item>.label`, and `<item>.<column chip>` with nothing between, and
  `old(` right around one; a chip whose field the format cannot hold
  (`_f_1st`) stays text. Asked for a template, it reads only what
  generation writes: a string literal whose escapes are `\\ \" \n \r \t`,
  or one Rhai template whose interpolations are not empty; anything else
  (`\x41`, `${}`, two templates, code around one) is no template.
- **One walk, measured.** The scanner counts the characters it walks
  (`document::walked`, for the tests), so the tests hold import and the
  two-way check to one walk of their text, and the reader's own count
  (`read_work`) to a linear bound, without timing anything.
- **Shared vectors** (`crates/planrs-automation/tests/document-vectors.json`,
  written by the crate) pin, for E2 and E3, each document's Rhai, span
  map, nodes' positions, and exact-range problems, and each paste's
  import; the spike's positions (the condition's nodes at 1, 6, 11, 22,
  and 39; the text value's at 10, 17, and 37, its `code` at 32–39, its
  content 40) hold.

## Settled with package E2

Package E2 landed dark: checking, completing, and running a document,
every place told in its positions, the WASM exports, and the E1
review's fixes. Nothing in the app calls them yet; users see no change.
Legacy automations are reseeded (the user's decision, "Settled with
package E1"), so E2 builds nothing for shape 1: its text keeps being
checked and run as before only because E3 and E4 have not switched the
field and the store yet. What it settled, its deviations from the
record's text included:

- **Check, complete, and run live in `document.rs`**, not in `check.rs`,
  `complete.rs`, and `run.rs` as the code anchors foresaw: those stay
  the text-level service, which the document service calls on the
  generated Rhai. `check_document` counts the limits first and reads
  nothing else past them; then the two-way check; then the checker,
  each problem mapped through the span map. A checker's problem that
  overlaps a two-way problem is left out, since it tells the same fault
  twice (a node joined to a name is one problem, not also an unknown
  name). `values` derives the values a document reads from its `value`
  nodes, each once, a value read with `of` counted as the value it is
  of. `complete_document` maps the caret to the Rhai (`rhai_at`), says
  where it is (`code`, `template` for a text value's text, or `text` for
  a string or a comment of code, where nothing is picked), and offers
  completions only in code, their ranges in positions.
- **Run errors through `run_document`, a separate entry.** The engine
  keeps Rhai's place (`compile_placed`, `evaluate_placed`: the message
  without any `(line L, position P)`, the line and column from
  `rhai::Position`), and `Generated::run_positions` takes decision 9's
  four steps, each its own unit. `run_document` refuses a document past
  its limits or whose nodes and Rhai disagree, never running half of it.
  `run.rs`'s shape-1 path still places errors by `written_message` until
  E4 runs stored documents through `run_generated`. A message naming a
  value's generated name is not yet renamed to the node's current name:
  the core does not know names, so E4, which runs stored documents with
  the documents at hand, renames it.
- **Where Rhai places a character is a walk of its own** (`places.rs`,
  `rhai_index`), held to Rhai's syntax tree by
  `rhai_places_characters_as_its_tokenizer_does` for the backtick and
  `\${` cases (its two `//`-plus-CR cases are refused by Rhai's parser
  and skipped, so a bare CR after `//` is pinned against Rhai only by
  `run_errors_land_on_the_document`, and CRLF after `//` by `places.rs`'s
  own numbers; E3 rewrites them as `1 + // a\r…`): Rhai starts a line at
  a line feed, and also at a carriage return that ends a `//` comment or
  follows a template's opening backtick (a line feed after it the same
  break); and it counts a template's `\${` as two columns, not three. A
  split at line feeds misplaces both; E1's test helper did.
  The checker's own placing of Rhai's compile refusals (`check.rs`
  `place_index`/`index_place`) still splits at line feeds, as shape 1
  always has; E3 moves it onto `rhai_index` before it draws positions.
- **A template's `code` keeps to its `${…}`** (the E1 review's medium
  finding). A `//` comment, an open `/*`, an open string, a `}`, or a
  backtick inside a `code` would read the template's text as code, or
  its code as text. Generation notes the edges it writes (each
  interpolation's `${` and `}`, and the closing backtick); the two-way
  check's one walk returns the edges the scanner reads, and where they
  differ at the template's own depth, the `code` the place lies in after
  its `${`, or the last one before it, is the problem
  (`ProblemKind::Unclosed`, at the whole `code`). Code text in an
  expression that leaves a string or a comment open across a node needs
  nothing new: the node is read in text, `FR-AUTO-212`'s problem.
- **A `code` of a character's escape is the character.** A template's
  `code` holding exactly `"\\"`, `"\r"`, or `"\n"` gives the Rhai
  generation writes for that character of the text, so import read it
  back as text. Decision 2's canonical form gains a rule beside the
  `code` of one node: such a `code` is the character, merged into the
  text around it. A `code` of any other string (`"\t"`) stays code.
- **`from_pm_json` takes the field's JSON as text** and refuses it past
  32 KiB before parsing it (`PmError::TooLarge`), with its nesting
  bounded as rich text's is; the reader of parsed JSON is private.
- **Import's error is `ImportError`**: `TooLarge` past
  `MAX_IMPORT_BYTES` (32 KiB, which the Rhai of every document within
  decision 5's limits fits), `ItemName`, and `Forbidden` (`FR-AUTO-220`),
  each before anything is read.
- **An item name is an ASCII name or refused** (`is_item_name`:
  `[A-Za-z_][A-Za-z0-9_]*`, at most 64 bytes). Generation reads a
  document handed another as outside a For each (each `item` a problem
  at its node), so no other name is written into the Rhai; import and
  the exports refuse it.
- **The reader tells attributes apart with a set**, as rich text's
  `named` does, and counts the work it does (each name hashed, each
  checked against the element's list), so many attributes cost their
  bytes, not each pair of them.
- **The scanner's work is counted whole** (`document::worked`): each
  character walked, each looked ahead at (past a call's name to its
  bracket over spaces and comments, a chip inside `old(`, a user's id, a
  raw string), each character of a name read, and each entry of
  import's maps; text built to make them costly stays within a fixed
  multiple of its length. The seven-times bound has a real worst case in
  the tests: 2,048 carriage returns, or backslashes, before a node.
- **The exports** (`src/expression.rs`, wrapped in `mod wasm`):
  `expressionFromPm` (`{ xml, canonical }`, the canonical JSON when it
  differs from the field's, `null` when not), `expressionToPm` (`{ doc }`,
  or `newer` or `damaged` with the wording), `checkExpressionDocument`
  (`{ xml, canonical, type, type_name, understood, diagnostics, values }`,
  each value its node's attributes and its generated name, by which the
  web types it), `completeExpressionDocument` (`{ place, completions }`),
  and `importExpression`. As rich text's, what a writer hands is answered,
  never thrown: `{ error }`. Each refuses the document or the text it is
  handed past 32 KiB before any work; the names' types the app hands are
  bounded at 256 KiB, since a table's row type names each of its columns,
  and malformed types throw, the caller's mistake. A For each's item
  name is handed as a string, empty outside one.

## Settled with package E3a

Package E3a landed dark: the field bound to the document
(`ExpressionDocumentField.svelte`, built and tested, mounted by nothing
until the flip), and the E2 review's obligations. Legacy automations are
reseeded, so it builds no shape-1 round trip; the flip (with E4) mounts
the field, deletes `ExpressionField.svelte`, `expressionEditor.ts`, and
`expressionDocument.ts`, and accepts `FR-AUTO-209`, `FR-AUTO-210`,
`FR-AUTO-214`, `FR-AUTO-219`, and `FR-AUTO-220`. What it settled, its
deviations from the record's text included:

- **The checker's compile refusals are placed as Rhai counts.**
  `check.rs`'s `rhai_error` and `written_message` read Rhai's line and
  column through `places.rs` (`rhai_index`, and its inverse
  `rhai_line_column`), so a carriage return ending a `//` comment and a
  template's `\${` no longer misplace them ("Settled with package E2"
  said E3 would). The robustness test's two `//`-plus-CR cases are
  written `1 + // a\r…`, which Rhai's parser reads, and each quirk case is
  asserted to compile, so all seven are held to Rhai's syntax tree.
- **Limits first, everywhere.** `check_document` gives no values past the
  limits; `complete_document` counts them first and, past them, offers
  nothing and says the caret is in `text`, where nothing is picked; the
  `complete` export counts them before it reads the types, and returns the
  canonical document as `check` does. The limit's problem is `0..0` and
  the field draws it on the whole field; a problem of no width at the end
  (`1 +`) is drawn at the field's end, with a mark of its own.
- **An edge with no `code` before it is the whole template's fault.**
  Where the edges generation wrote and those the scanner read differ
  before any `code`, the problem is `Unclosed` over the whole template
  (positions 0 to its end), so no difference goes unreported.
- **Messages name values as the writer knows them** (the plan's decision
  7): `check` and `complete` take a labels map (each generated name to its
  current name), and `labelled` writes each generated name in a message
  or a completion's words by its label; a value or a column the map does
  not hold reads "a missing value" or "a missing column", never its ids.
  The labelling is the core's (`document::labelled`), so E4 labels a run's
  errors with it.
- **`expressionRhai`, an export the record did not list.** Copying writes
  the selection's generated Rhai as plain text, and lifting `old(` around
  a value hands the core that value's Rhai: both need generation through
  WASM.
- **The schema** (`expressionSchema.ts`) is the format's: `value`,
  `column`, `user`, and `item` inline atoms with the format's attributes,
  `template`, `code` an inline atom holding its content (drawn read-only
  between `${` and `}`), and a `paragraph` of code, whitespace kept, no
  marks. There is no page reference chip to extend: `user` extends
  DR-0069's mention under the format's name and `id`; `value`, `column`,
  and `item` are drawn by a node view of their own (`#Status`,
  `old(#Status)`, `t.checked`) from the names the field is handed. Each
  node is written to HTML with its attributes, so a copied fragment pastes
  as its nodes. The shared vectors' every document loads into it as the
  core's JSON, unchanged, at the core's positions, in jsdom and in
  Chromium.
- **One call of the core a change.** The editor checks the document in
  its plugin's state; when the answer holds the canonical document, it is
  appended to the change (one undo step), and that answer's positions,
  already the canonical document's, draw the marks. A composition is
  never redrawn or replaced under the input method: both wait for its end.
  Completions are asked for only when a list is open or wanted (after a
  `.`, on Ctrl+Space, on `@`).
- **`@` finds its query in the field, and the core decides the place.**
  The field matches `@` and the name typed after it before the caret (the
  gesture, not Rhai), and the core says whether that place is code;
  outside code `@` is a character. A `user(` written right before it and a
  `)` right after it are taken into the node.
- **Lifting** imports the text run around the caret, only when the
  character typed can complete a spelling (a name's or `)`) and the run
  may spell a node; for `)` right after a value, the run before the value,
  the value's Rhai, and the run after it, lifted only when the result is
  the value read with a change's call. Never while an input method
  composes.
- **Paste into a text value's text** inserts the text as it is (after the
  same refusal of a character XML forbids); in code it is imported. A
  fragment copied from a field (ProseMirror's HTML of the format's nodes)
  pastes as its nodes, a value of another page naming that page.
- **The field says its findings once the writer pauses or leaves**, in one
  polite region (the count and the first), and a refused paste at once;
  the list below the field is named by the field only while it holds
  something, and the field is invalid only then.

### P3a: the field hardened before it is mounted

The P1 review's obligations (items 1–7 and 9; item 8, `labelled`, is
package P2's), still dark:

- **A field holds one kind.** Its schema's document holds the opening
  block's kind only (`ExpressionSchemaOptions.block`), so Backspace at the
  start of an empty template or one of chips, and a selection of all
  deleted, typed over, or pasted over, refill it with its own kind: a text
  value never becomes code, nor the reverse. A paste over everything reads
  the document's kind. A value of the other kind handed by the owner is
  shown in a new editor (`setDoc` answers false).
- **A throw from the core never breaks typing.** A check that throws (a
  context it cannot read: malformed, or past its 256 KiB) is the whole
  field's problem, the document still stored through
  `expressionXmlFromPm`; completions and the `@` query offer nothing;
  lifting types the character as it is; an editor that cannot be made is
  the load that failed, never a blank field.
- **Lifting reads the run up to the caret only**, so the caret stays right
  after what was typed when a name is spelled after it; a name's character
  typed inside a word lifts nothing.
- **The canonical document replaces only the part that differs**, so the
  caret and a range selection are mapped through it.
- **Completions and the `@` query offer nothing on a document that is not
  canonical**: the core's positions are the canonical document's.
- **A composition is drawn and canonicalized 50 ms after it ends**
  (`COMPOSE_END_MS`), past ProseMirror's own 20 ms compose end, which reads
  the composition's last text; a new composition or the field's end
  cancels it.
- **A fragment pasted or dropped is held to FR-AUTO-220** (its text, and the
  Rhai copied with it), and **kept whole across kinds**: its kind is the
  block it was copied out of (ProseMirror's `data-pm-slice` element), or for
  a node copied alone, an interpolation's (a text value) or a column's or
  user's (code). A text value's fragment pasted into code is the Rhai copied
  with it read as code (a template string, each node lifted); code pasted
  into a text value is an interpolation of it. Neither is read from the
  slice ProseMirror fitted to the field, which drops what the field's
  block does not hold. A drop is read as a paste is.
- **One polite region a page.** The field says its statuses through the
  notices' announcement (FR-NOTICE-019: `announceStatus`, `clearStatus`),
  the page's one polite region or `ariaNotify`, never a region of its own:
  a rules editor holds many fields. Its findings are said a moment (500 ms)
  after the writer leaves, so they do not talk over the field focused next;
  withdrawn once fixed or after a refused paste is followed by a change; and
  the list of suggestions or users opening is said once.

### Settled with DR-0070 package 3's `#`

DR-0070's `#` (decision 9, `FR-AUTO-116`) on the document field, still
dark (part of plan package P3):

- **The values are the value tree's.** The field takes a `values` prop
  (`expressionValues.ts`; the page's through `pageExpressionValues` in
  `automationValues.svelte.ts`), read from `pageVariables()` each time and
  storing nothing: each value with its node's attributes (ids only), its
  current name, and its type; a For each's item fields first (`item`
  nodes: a checklist entry's `checked` and `label`, a table row's
  columns); the page's tables' columns for after a `.`.
- **`#` finds its query in the field, and the core decides the place**,
  as `@` does: in code and in a text value's text, never in a string or a
  comment. The words after it narrow the list by name and path; the first
  8, then "Browse all values…", which opens `ValueTreePicker` with no
  button of its own and gives the focus and caret back to the field.
  Right after a `.` in code, `#` lists the columns of the table whose
  `value` is before the `.` (every table's when none is), with no tree.
- **A pick is a node, never text, in its own undo step**: a `value`, an
  `item`, or a `column`; an `old(` right before the `#` and a `)` right
  after it are taken in as `of="old"`. In a text value the node is written
  in the template itself, which holds a `value` and an `item` (DR-0070
  decision 10; a `code` holding one node is canonicalized to it); only a
  node the template cannot hold would go in a `code`.
- **What `#` does not list.** A dictionary's member is member access after
  its property's node, not a node. The page's title is left out: it has
  no property id, so no `value` names it. Open: a reserved id for it is
  proposed to the user.
- **Not yet:** accepting the completion `old(` does not open the list (the
  core offers it only in a rule's scope, with the rules editor), and the
  tree opened from the field draws no block preview (`blockOf`).

## Settled with package E4a

Package P2 of the delivery plan (E4a, with DR-0071's package T2 and
DR-0070's package 2) landed dark (2026-12-06): the core and the web model
read, check, run, and store stored shape 2 beside shape 1, and no client
writes it until package P4, when the editor (P3) can. Legacy automations
are reseeded, so nothing converts shape 1. What it settled, its
deviations included:

- **The stored shape, as built.** `{ name, enabled, rules: [{ on?, if,
  then }], tables? }`: each expression a document's canonical XML, a
  target `{ "value": { <a value node's attributes but of> } }` or
  `{ "item": { "field" | "column": … } }`. Shape 2 is told apart by its
  `rules` key (`has_rules`); `parse` reads every document with this
  version's reader, and one not read is newer (another version, an
  element or an attribute it does not list, or a field or an action kind
  it does not know) or damaged (`unread`, `FR-AUTO-208`, `FR-AUTO-215`):
  it is kept, never runs, and is listed to be deleted only.
- **`tables`: a table's values as the device resolved them, bounded by
  DR-0060 stage 3.** Until a table's rows are the page's blocks, only the
  device knows which document holds a row's cell, so the device writes a
  derived map, by each table node's generated name, of the handle it
  resolved (a row's fields keyed `v_col_<column id>`), never authored and
  rewritten on every save; the core reads it for a table's nodes only. A
  table node with no stored handle is a problem ("save the automation
  again"), never a crash. The map serves checking and the device's runs;
  a rule the server runs on a schedule reads the page's own values only
  (`FR-AUTO-042`), so a schedule over a table waits for stage 3, as it
  did for shape 1's stored context.
- **Values from nodes** (DR-0070 decision 4). `resolve` derives each
  value its rules name (`rule_values`: the documents' value nodes and the
  targets, each once) into `context` by its generated name, as a
  `Lookup` finds it: the core's `automation_lookup` resolves, on the
  document it is called on, a property by its id (named and typed from
  what it holds), and on the automation's own page a checklist, an entry,
  or an entry's field; another loaded page's properties through that
  page's document (`automationHandles`, which the web calls on the open
  page today; a lookup across every document the device holds is still to
  come, and a rule reading another page's value is refused as reading a
  missing value until it does; settled with package P2d). `when` is the union of the headers'
  events, a header read with values not found typed as anything so its
  schedules are projected; a formula's is its watched values, the page's
  only, less its targets; each rule keeps the indices of its own.
- **The page is the loader's, never one a node names.** A copy is told
  its page by whoever loads it (`declare_from_row`, `declare_page`,
  `setPageId`); one whose page is not known finds none of its own values,
  so its automations of rules are refused and never run on another page.
- **Runs** (DR-0071 decision 5). `fired_in` gives `Fired::Rules` (each
  rule whose header holds an event the change makes true); `run_in` runs
  each once, in order, on one snapshot, its writes made on the earlier
  rules', all or nothing, and reports `Outcome::Rules` (a `RuleRun` each:
  skipped at a condition, or what it wrote); the core's
  `AutomationResult::Rules` tells the device. The change's values run as
  hidden names the run binds in a rule scoped to the value
  (`old(#X)` as `__old_<X>`, and `__added_`, `__removed_`, `__edited_`),
  rewritten by `rewrite_in` so a run's error lands on the written text;
  an item's hidden old field is `__old` (the language's own name, so never
  forged or read by hand), an empty map for an entry the change added,
  and stripped from what a run writes (`==`, `unique`, `has`, and `text`
  of such an item still see it: a follow-up, settled with package P2c).
  A run's failure carries its
  rule, part, and positions.
- **A value read for its truth alone** (`if #Tasks`, `&&`, `||`, `!`)
  reads a list's entries, which there are, and a single value whole
  (`reads.rs`), so a formula `if #Tasks { … }` watches no label.
- **Names in messages.** The app hands the core the names it knows values
  by (`setAutomationLabels`; `analyzeAutomation` and `runAutomation` take
  them), over the names the core knows (`labels_of`) where it hands none;
  `labelled` writes only generated names (a key that is a word of the
  message is left alone), and a generated name joined to a suffix prints
  no id. `check_rule_document_with` and `check_header_with` label a
  rule's and a header's problems.
- **Duplicating a page** (`FR-AUTO-129`): `rewrite_ids` moves the `doc`
  and `row` ids of the nodes and the targets, and the `tables` map's keys
  and handles, to the copy's (blocks keep their ids in a copy);
  `planDeepClone` calls `rewriteAutomationIds`, which writes nothing when
  nothing moved.
- **Until T3** (DR-0071 question 12): one distinct schedule over an
  automation's headers, and no zone on `every`; a header's zone is
  trimmed, and UTC, the one left out, stored as none; a pattern or a date
  with none is read in UTC.
- **Before the flip (P4), in a follow-up package.** Two of what E4a
  left open must land before package P4 stores shape 2 from the editor:
  an item's `__old` kept out of `==`, `unique`, `has`, and `text` of the
  item (the rest of the T1 review's first obligation), and the web's
  lookup across every document the device holds, so a rule reading
  another page's value runs instead of being refused as reading a missing
  value.
- **Deviations.** A lambda's item never shadows another, so `old(t.f)`
  names one item only (the checker refuses the shadowing). The relaxed
  two-way check of `old(<item>.<field>)` applies only in a rule and only
  to `old(` written exactly. A header holds code text, values, and
  columns only, each other node refused at it.

## Settled with package P3 (the rules editor, a developer's preview)

Landed 2026-12-06, worked directly by the lead (the delivery plan's P3,
`/home/raicon/.local/share/opencode/plans/dr0074-e3-e4-plan.md`), so the
new triggers can be tried before the flip (P4):

- **Behind a developer switch.** The automations list offers "New
  automations use the rules editor (preview)" in development builds only
  (`import.meta.env.DEV`), kept on the device. With it on, a new automation
  is written as rules; an automation stored with rules opens in the rules
  editor whatever the switch says. Production builds offer neither, so no
  client writes shape 2 outside a developer's preview until P4.
- **Rule cards** (`AutomationRulesEditor.svelte`, `RuleActions.svelte`,
  `models/rulesDraft.ts`): a name and Enabled; each rule its header
  ("On"), its conditions ("If"), and its actions ("Then": set a value, add
  to a list, For each with actions of its own); up to 16 rules. A target is
  picked in the value tree (or, in a For each, from its item's fields), and
  stored as `{ value: { <ids> } }` or `{ item: { field | column } }`.
- **A field is checked as its rule reads it.** New exports
  `checkRuleExpressionDocument` and `completeRuleExpressionDocument`
  (`src/expression.rs` `check_rule`, `complete_rule`) take a rule role: the
  header checked as one (`check_header_with`), a formula's body, or the
  rest in the scope its header gives (`check_rule_document_with`,
  `complete_rule_document`); a header that does not read gives no scope, so
  the change's functions are refused until it does. The field takes the
  rule as a prop (`ExpressionContext.rule`).
- **What is checked while a target is not picked.** The core reads no
  automation holding a write with no target, so the editor's values and
  problems are read from the draft without those writes
  (`withTargetsOnly`), and each is its own problem, "pick what it writes
  to" (`untargeted`). A rule's problems are shown once a save is tried.
- **Names.** Chips are drawn with the names `#` lists (`valueNames`), and a
  list's handle the core resolves without a name is named as the page's
  values name it (`automationHandles.ts`), so the list of automations says
  "watches Checklist: Checklist 1" and messages name it the same way.
- **Checked in the running app**: a rule `#Checklist.added` setting Status
  was written with `#`, saved, reopened as saved, and ran on the device when
  an entry was added (Status became its value); the console stayed clean.

Left for P4 and after: a plugin's Call action in the editor; formula mode
and the mode at creation, moving rules (T4b); the `tables` map written on
save (a rule reading a table is refused until it is); the editor's own
component and browser tests and the acceptance of FR-AUTO-193 with them;
keeping unsaved rules drafts (FR-AUTO-035); `@` users in the rule fields.

## Settled with package P2b (a table's values stored on save)

Landed 2026-12-06 (lead, directly). The rules editor stores the `tables`
map E4a reads: `automationTableValues` lists the table values (rows,
cells) an automation's rules name by their generated names, and the web
fills each from the handle the page's value tree already holds for it
(`tablesFor`, `withTables` in `automationHandles.ts`), a row's fields
keyed by their columns (`automationColumnName`, from its table's
`source.columns`). The editor checks and analyses with the map too, so a
table's value is typed while it is written and a saved one runs. A value
the page no longer holds is left out, and the core asks for the automation
to be saved again. Checked in the running app: a rule setting the page's
Status to a row's Status cell when Visibility changes saved and ran.

A table whole is stored the same way (`automationTableValues` lists every
block; the web keeps one only when the page's value tree has it as a
table, its fields and their labels keyed by their columns), since the
core reads a table block as one whose handle the device stored
(`Lookup::Table`). A header's `.` offers the events its value has
(`complete_header_document`: `changed`; `added` and `removed` of a list or
a dictionary; an entry's or a row's fields, matched by the names the
writer reads), and a column picked there is drawn by its name. A table's
`.added` and `.removed` stay refused while its rows are pages of their own
(until DR-0060 stage 3); its `.changed` and a column's `.changed` are read.

Still open from P2b: an item's hidden old field (`__old`) is seen by `==`,
`unique`, `has`, and a map's text; the web's lookup of another document's
values.

## Settled with package P2c (what an item was, kept beside it)

Landed 2026-12-06 (lead, directly), closing the first of the two gaps P2b
left (`FR-AUTO-221`). An item no longer holds what it was in a hidden
field. The run keeps it beside the item: `Bindings` holds the old values
of the items it binds, each item carries only the index of its own in its
Rhai tag (one more than the index; none for an item that carries
nothing), and `old(item.field)` runs as `__old_of(item).field`, a
function of the language's own name that reads the tag. Tags are user
data Rhai keeps through every copy (a lambda's argument, `filter`,
`sort`, `find`); no package the engine loads reads or sets them, so an
expression neither sees nor forges one, and `==`, `has`, `unique`, and
`text` see the item's fields alone. What an item was is converted with
the item's type, so an old date is a time, which the field (typed as
anything) never gave. What a run writes no longer needs stripping: a
value leaves the script without its tag.

Rhai's tag is 32 bits on the server and 16 in the browser's WASM, so the
index is held to 16 bits on both: past 32,767 items bound at once, an
item reads as it was as nothing, the same way on both. A For each's item
and narrowed list are unbound with what they carried, so a run holds at
most a rule's change's items and one For each item's.

Option (a) of the plan (overloading `==` for objects and stripping the
field in `unique`, `has`, and `text`) was not taken: every function that
compares or prints a value would have needed it, and a function added
later would have shown the field again.

Still open from P2b: the web's lookup of another document's values.

## Settled with package P2d (another page's properties resolved on the device)

Landed 2026-12-07, closing the second of the two gaps P2b left
(`FR-AUTO-222`): rules reading or writing a property of another page.

- **Core: `Lookup::Unloaded` and `other_page_values`.** `Lookup::Unloaded`
  separates a property of another page that the caller does not hold from
  `Lookup::Gone` (a property checked and absent, or another page's block
  or entry, which `automation_lookup` refuses per `FR-AUTO-044`). Only
  `ValueAt::Property` on a page other than the automation's own enters
  `Automation.other_page_values` (`BTreeMap<String, Location>`).
  `check_rules` types each unloaded property as `Type::Any` for both
  expression reads and action targets (`Set` and `Append`), still
  enforcing `FR-AUTO-198` duplicate-write checks across rules, counting
  `context.len() + other_page_values.len()` against `MAX_HANDLES`
  (`FR-AUTO-122`), recording their document ids in `analysis.documents`,
  and keeping raw property ids out of `analysis.writes`.
  `uses_other_documents()` counts `other_page_values`, so a write on the
  page's document leaves the automation to the device (`FR-AUTO-044`,
  `FR-AUTO-199`) instead of running it inside the write, and a scheduled
  rule naming any other-page value (found, unloaded, or missing) is
  refused (`FR-AUTO-042`).
- **WASM exports (`src/expression.rs`, `src/crdt.rs`).**
  `automationOtherPages` (`other_pages`) returns `{ <page>: [<name>, …] }`
  for the properties of pages other than `page` that an automation's rules
  name (empty for shape 1 or an empty `page`; properties only).
  `CrdtDocument::automation_handles(value, this, page)` clears
  `automation.tables` when `this != page` so the automation's own page's
  stored table handles never leak into another page's lookup.
  `analyzeAutomation` takes an optional `checked_json` list of generated
  names already asked of readable other pages: an absent name present in
  `checked_json` resolves to `Lookup::Gone` and is reported as missing
  (`FR-AUTO-123`), while a property on an unread page stays
  `Lookup::Unloaded` (`Type::Any`). `runAutomation` passes none (strict),
  so a missing property on a loaded other page always fails the run
  cleanly.
- **Device lookup, reactivity, and runs (`automationHandles.ts`,
  `automations.svelte.ts`, `automationRunner.ts`).** `readOtherPages`
  resolves each readable other page once from its own document through
  `withDocumentSocket` (`copy.automationHandles(json, other, page)`,
  filtered to the requested names, serialized per page with at most 8
  pages side by side) and stores found handles and asked names in
  `otherPages`, bounded to `OTHER_PAGES_KEPT` (64) pages with
  least-recently-read eviction tracked in a plain `recency` set so
  unchanged `again = true` refreshes cause no Svelte reactivity churn.
  `fromOtherPages` checks `canReadReference(other)` synchronously
  (preventing stale handles from leaking when read access is revoked and
  tracking access changes via `referenceAccessVersion`), returns
  `{ handles, checked, unloaded }`, schedules background reads inside
  `untrack(...)` with per-name in-flight tracking (`readingNames`, released
  before updating `otherPages` so sibling properties on the same page are
  never dropped during Svelte flushes; skipped with `background = false`
  inside runner lookups), prevents LRU thrashing loops when a page
  references more than 64 other pages (`evictedOnPage`), and backs off
  failed background reads (`RETRY_BACKOFF_MS = 15_000`) while explicit
  `readOtherPages` retries immediately; `forgetOtherPages()` resets the
  cache with a generation guard. `reportFor` passes `checked` to
  `analyzeAutomation` and `rulesContext` types `unloaded` names as
  `{ type: 'any' }`, keeping editor fields and analysis aligned. During a
  run, `automationRunner.ts` checks both `canReadReference` for every
  referenced other page and static write permissions for shape-2 rule
  targets (`pageWritable`, `canWriteLocally`) before opening any socket
  (exiting silently per `FR-AUTO-044`), refreshes other pages with
  `again = true` (reporting a failed read as a run error), and enforces
  full read and write permissions in `mayRun()` for shape-2 rule targets
  as well (including `ForEach` item fields and columns, table cells, and
  other-page properties).

Both follow-up gaps left open by P2b are now closed.

## Settled with DR-0060 stage 3 (native own-page tables, retiring the `tables` sidecar)

Landed 2026-12-07 (`FR-AUTO-223`–`228`):

- **Native own-page table lookup.** `CrdtDocument::automation_lookup` now
  resolves `ValueAt::Block("table")`, `ValueAt::Row`, and `ValueAt::Cell`
  directly from the page's shown `column` and `row` blocks (all guarded
  `if own`), retiring P2b's `Lookup::Table` / `is_table_value` bypass and
  derived `tables` sidecar. Previously stored shape-2 automations that still
  carry a `tables` map remain readable (tolerated and ignored on load).
- **Column names, header completion, and column projection.** `labels_of`
  and `Automation::location_label` read display column names from
  `source.fields[field]` instead of raw `slot.name` UUIDs (`FR-AUTO-225`).
  `complete_header_document` checks `value_chip(last)` so `#Table.<Column>.`
  offers `.changed` (`FR-AUTO-226`). Both header and expression
  dot-completions emit table columns by display label with `kind: "field"`,
  `from` at `.`, `to` at the caret, and `insert: ".v_col_<id>"` so
  `importExpressionText` lifts them cleanly into `[Text("."), Column(id)]`.
  `Checker::field` + `rewrite_in` (suffix-only rewrite to `.__column`) +
  `lists::__column` + `reads.rs` + `complete.rs` deliver direct
  `List<Record>.<field>` column projection, aggregations, exact span mapping,
  formula watching, and column/aggregation completions with zero changes to
  the `<expression v="1">` XML schema (`FR-AUTO-227`–`228`).
- **Retired P2b bridge.** `tablesFor`, `withTables`, and `keyedByColumn` in
  `web/src/lib/app/automationHandles.ts`, `Automation.tables` in
  `web/src/lib/models/automations.ts`, and the `automationTableValues` /
  `table_values` Rust/WASM export (`src/crdt.rs`, `src/expression.rs`,
  `web/src/lib/api/wasm.ts`) are removed; previously stored shape-2
  automations carrying a `tables` map remain readable and ignored on load.

## Consequences

- **Positive** — A value counts as a value, not as 80 bytes. Values are
  derived from nodes; no scanner decides what a value is, the TypeScript
  one goes, and the scanner's new kinds land once, in E1, for import and
  for the two-way check on the generated Rhai, so T1, after E2, checks
  scope on nodes and adds none of its own. The field holds what is stored:
  no lossless-round-trip promise, no offset map, no name kept to write
  back. Problems and run errors land on the node or the characters that
  caused them through one map. A text value is a template element, its
  escapes written only when Rhai is generated. Copies rewrite attributes,
  not text; the listing prints nodes, not scanned names. Tiptap is one
  adapter, pinned by fixtures.
- **Negative** — A third vocabulary to freeze and keep (beside the
  rich-text format and the wire), and a generation step between every
  stored expression and Rhai, whose bytes and span map must stay
  deterministic. The scanner stays, for import and to check that nodes
  land in code. Stored definitions are XML inside JSON strings, harder to
  read raw than a Rhai line; the listing is the readable form. Until
  DR-0070's package 6 removes shape 1, the field keeps the text round trip
  at its edge for it. A Rhai
  error message names generated names that the run must rename.
- **Invariants** — What is stored is a document of the expression format;
  the Rhai is generated from it, never stored. A value's name is never
  stored, checked, or run (`FR-AUTO-112`). One document gives one Rhai
  text. Loading or showing a document never rewrites it. An expression
  holding what its reader does not understand is never run. Every place
  told to a writer is a position of the document.
- **Follow-up** — Whether code-mode templates should become elements (a
  nested editable node) once text values exist; the fixtures' freeze with
  E4; the listing's spelling of a document pasted back (decision 6 reads
  it as Rhai).

## Alternatives considered

- **Keep Rhai text, improve the scanner** — the scanner stays the
  derivation path and grows with every language change (T1), the field
  keeps a second scanner and an offset map, and chips still count 80
  bytes.
- **Elements added to the rich-text format** (additive under its freeze)
  — expression nodes become legal in page bodies and every rich-text
  reader must know them, and the expression vocabulary would freeze on the
  rich-text format's timetable (decision 1).
- **A full Rhai syntax tree as the document** — the field would edit a
  tree, every Rhai construct would need an element, and Rhai the checker
  cannot read could not be stored at all; the user asked for Rhai text
  with planrs's nodes.
- **The document as JSON** (the tree's stored shape) **instead of XML** —
  the user chose XML; the canonical XML string is also the fixtures' form
  and reads in any XML parser.
- **The document as a Yjs XML tree** (as rich text) — an automation is
  saved whole into a register (DR-0062), with no concurrent editing of
  one expression to merge; a shared type per expression would cost roots
  and a binding for nothing.
- **Short generated names from a table** (`__v3`) — every expression's
  Rhai would depend on the automation's other expressions, and the
  checker, the header's grammar, and the run's bindings would read a
  second spelling of a chip (choice 4).
- **An `old` element around a chip** — one more container with a content
  rule, and `added`, `removed`, and `edited` would each need one too
  (choice 3).

## Code anchors

- Package E1: `crates/planrs-richtext/src/expression/` (the format: the
  tree, the reader and the canonical writer, the tree's and the field's
  JSON, `names.json`), `crates/planrs-richtext/src/xml_layer.rs` (the XML
  layer shared with `src/xml.rs`), `fixtures/expression/v1/` (written by
  `crates/planrs-richtext/tests/expression_fixtures.rs`, checked by
  `scripts/check-fixtures.sh`), `crates/planrs-richtext/tests/expression.rs`;
  `crates/planrs-automation/src/dsl/service/document.rs` (generation, the
  span map, the limits, the two-way check, import),
  `crates/planrs-automation/src/dsl/service/scan.rs` (the calls of
  `added`, `removed`, `edited`, and `user`, and the names in code, in one
  walk), `crates/planrs-automation/tests/document-vectors.json` (the
  shared vectors), `tests/scan-vectors.json`, and `tests/robustness.rs`.
- Package E2: `crates/planrs-automation/src/dsl/service/document.rs`
  (`check_document`, `complete_document`, `values`, `run_document`, and
  the edges' check of a template's `code`),
  `crates/planrs-automation/src/dsl/service/places.rs` (decision 9's
  first step), `crates/planrs-automation/src/engine.rs` (`compile_placed`,
  `evaluate_placed`), `src/expression.rs` and its exports in `src/crdt.rs`
  `mod wasm`, `web/src/lib/api/expressionDocuments.test.ts`.
- Package E3a: `web/src/lib/components/automations/expressionSchema.ts`
  (the schema), `expressionDocumentEditor.ts` (checking, canonical
  documents, marks, completions, `@`, lifting, copy and paste),
  `expressionDocumentEditorLoader.ts`, `ExpressionDocumentField.svelte`,
  and their tests; `labelled` and `Labels` in `document.rs`;
  `rhai_line_column` in `places.rs`; the `expressionRhai` export and the
  typed wrappers in `web/src/lib/api/wasm.ts`.
- DR-0070 package 3's `#`: `web/src/lib/components/automations/expressionValues.ts`
  (what `#` lists), `pageExpressionValues` in
  `web/src/lib/app/automationValues.svelte.ts`, `valueQuery` and
  `insertValue` in `expressionDocumentEditor.ts`, the list in
  `ExpressionDocumentField.svelte`, `ValueTreePicker.svelte`'s `buttonless`,
  `onclose`, and `show()`, and their tests.
- Package P2d: `crates/planrs-automation/src/model.rs`
  (`other_page_values`, `uses_other_documents`), `rules.rs`
  (`Lookup::Unloaded`, `resolve`, `Checking::target`, `check_rules`),
  `analysis.rs` (`MAX_HANDLES`, `documents`), and `src/lib.rs`;
  `src/expression.rs` (`other_pages`) and `src/crdt.rs`
  (`automation_handles`, `handed_automation`, `analyze_automation`,
  `automationOtherPages`); `web/src/lib/api/wasm.ts`,
  `web/src/lib/app/automationHandles.ts` (`OTHER_PAGES_KEPT`,
  `readOtherPages`, `fromOtherPages`, `forgetOtherPages`),
  `automations.svelte.ts`, `automationRunner.ts`,
  `automationRunner.test.ts`, and `automationHandles.svelte.test.ts`.
- DR-0060 stage 3: `src/crdt.rs` (`automation_lookup`, `page_list_members`,
  `misnamed_block`, `written_label`, `write_automation_properties` for
  own-page tables); `crates/planrs-automation/src/rules.rs` (retiring
  `Lookup::Table`, reading `source.fields` in `labels_of`);
  `crates/planrs-automation/src/dsl/service/` (`document.rs`, `check.rs`,
  `lists.rs`, `reads.rs`, `complete.rs` for `#Table.<Column>.changed` header
  completion and `List<Record>.<field>` column projection/aggregations);
  `web/src/lib/app/` (`automationValues.svelte.ts`, `automationHandles.ts`,
  `automations.svelte.ts`, `automationRunner.ts`),
  `web/src/lib/models/automations.ts`, and
  `web/src/lib/components/automations/` (`expressionValues.ts`
  `forEachListBlock`, `flow/AutomationFlowEditor.svelte`, `ValueTreePicker.svelte`).
- To come in E4 and the flip: `crates/planrs-automation/src/model.rs`
  (stored shape 2's documents), `run.rs` (stored documents run through
  `run_generated`, their errors labelled);
  `web/src/lib/components/automations/ExpressionField.svelte`,
  `expressionEditor.ts`, and `web/src/lib/models/expressionDocument.ts`
  (removed).
- The spikes: the web spike (`expressionDocument.spike.test.ts`) went with
  E3a, the Rust spike with E1.
