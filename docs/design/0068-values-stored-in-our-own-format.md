# DR-0068: Values are stored in planrs's own format: a closed rich-text vocabulary the core owns, one source per text, list and dictionary items in shared roots by path, and every write diffed into minimal operations; editors are adapters

Status: proposed (2026-12-04); amends DR-0058 (what a `text:` root holds,
the page body's root name, the schema gate), DR-0067 (rich text read from a
field, and how unknown rich text is read), DR-0060 stage 2 (an entry's
`label` is no field, and entries are blocks only), and DR-0060's id rule (a
property's id is derived from its page and name, (l)); supersedes DR-0060 stage 7 (list and dictionary
properties as blocks)

## Context

A page's values are stored the way each writer found convenient, and it
shows:

- **A text has two sources.** A text or heading block lives in the page
  body's Yjs XML (`text:page-body`, one `flowSection` per block,
  `web/src/lib/editor/sectionContent.ts`) and again as an HTML copy in its
  block record's `value` (`src/crdt.rs`, written from `host.innerHTML` by
  `serializeFlowSections` in `web/src/lib/editor/virtualSections.ts`). A
  page whose body is empty is filled from that copy by the first tab to open
  it, racing on claim flags in `map:collab` (`seedCollaborationFragment` in
  `RichTextEditor.svelte`). A checklist entry's label is HTML in
  `map:fields` (`<id>|label`) and again a root of its own,
  `text:checklist:<id>`, saved as HTML on blur
  (`ChecklistRowContent.svelte`, `blockChecklists.svelte.ts`). The two
  drift, and every reader has to pick one.
- **HTML is scraped in two languages.** Plain text, mentions, and
  references are read from the HTML copies by Rust (`rich_text_to_plain`,
  `plain_to_rich_text`, `mentioned_in_html` in `src/crdt.rs`) and by some
  twenty TypeScript readers (`richText.ts`, `virtualSections.ts`,
  `viewPreviews.ts`, `references.ts`, `references.svelte.ts`,
  `checklistEntries.svelte.ts`, …), each with its own idea of a line break
  or a tag. DR-0067 had to make them inert because stored HTML ran handlers.
- **Whole-value writes lose concurrent edits.** A list or dictionary
  property is one `{ type, value }` written whole on every keystroke that
  commits (`DictValueEditor.svelte`, `ListValueEditor.svelte`,
  `pageProperties.svelte.ts`); an automation rebuilds the whole value to
  change one item (`with_value_at` in `crates/planrs-automation`); a label
  is replaced whole on blur. Two people who change different items keep one
  change, and each replacement leaves tombstones the size of the value.
- **A root per label meets a cap that never frees.** Every root stays in
  memory for as long as the document does, whatever became of its content,
  and a document has at most 65,536 (`MAX_ROOTS`, DR-0058). A root per
  entry label, or per list or dictionary value, spends that budget on data
  that comes and goes. DR-0060 stage 7 planned list items as blocks, which
  spends the block map instead and still writes values whole.
- **Storage is shaped by the editor library.** The editor binding
  (`@tiptap/y-tiptap`) stores a Yjs element named after the ProseMirror
  node (`paragraph`, `bulletList`, `userMention`), a mark as a text
  attribute keyed by the mark's name (or `name--hash` when marks of one type
  may overlap) holding all its attributes, library defaults included (a
  link's `target`, `rel`, `class`). The Rust readers read those names. A
  library upgrade that renames a node, or a different editor, would leave
  every stored document unreadable. The goal is that the stored
  representation stays valid whatever edits it: Tiptap may be replaced, the
  stored format may not move with it.

The behavior is proposed in [`product.spec.md`](../specs/product.spec.md)
(`FR-COLLAB-043`–`FR-COLLAB-079`, `NFR-RELIABILITY-031`–`041`),
[`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md)
(`FR-PROP-080`–`101`),
[`ChecklistBlock.spec.md`](../../web/src/lib/components/checklist/ChecklistBlock.spec.md)
(`FR-CHECK-079`–`092`, `FR-CHECK-099`–`100`),
[`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md)
(`FR-SECTION-122`–`126`),
[`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md)
(`FR-EDITOR-052`–`059`, `FR-EDITOR-069`–`070`),
[`websocket.spec.md`](../../src/controller/websocket.spec.md) (`FR-WS-017`),
and [`workspaceSeed.spec.md`](../../web/src/lib/app/workspace/workspaceSeed.spec.md)
(`FR-SEED-019`–`021`). No automation requirement is added now: in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md),
`FR-AUTO-040`'s reading and writing of a label changes with the labels
(package 5), and the requirement for automation writes of values (a path,
an append flag) is added with package 7.

## Decision

### (a) The stored format is ours

The Yjs tree at rest is planrs's rich-text format, version 1, specified
here completely. It uses planrs's own short names, chosen independently of
any editor, and stores nothing a library adds: no library node or mark name,
no library default, no attribute the format does not list. The editor's
schema is renamed to the same names (`.extend({ name })`), so the tree at
rest, the editor's ProseMirror JSON, and the XML text form (b) use one set
of names and the mapping between them is the identity.

**Document containers.** These are the document's grammar around rich
text, not part of a rich-text value.

| Root or element | Where | Attributes (type, default) | Holds |
| --- | --- | --- | --- |
| `text:body` | a page's body root (renamed from `text:page-body`, see (h)) | — | `section` and `widget`, in page order |
| `section` | a text or heading block of the page | `id` string, required (the block's id); `kind` string `text` or `heading`, default `text`, always stored (the block's `type` in `map:blocks` wins where they differ, DR-0067); no `level` | blocks; a `heading` section holds one `h` |
| `widget` | an opaque block (checklist, table, view, canvas, image, link, …) | `id` string, required; `kind` string, default `checklist`, always stored (the block's `type` in `map:blocks` wins where they differ, DR-0067) | nothing |
| `text:labels` | the page's labels root | — | `label` |
| `label` | one checklist entry's label | `id` string, required (the entry block's id) | exactly one `doc` |
| `doc` | the top node of a rich-text value held by an element (a label's text, the node a label editor binds to) | — | blocks |

**Blocks and inline nodes.** A rich-text value is a sequence of blocks. "Always
stored" marks an attribute whose default is a value; the others have no
default and are stored only when they hold one. `names.json` pins the Yjs type
of each (a number for an integer, a string for text).

| Name | Is | Attributes (Yjs type, default) | Holds |
| --- | --- | --- | --- |
| `p` | paragraph | `align` string `center` or `right`; absent is left | inline |
| `h` | heading | `level` number, integer 1–6, default 1, always stored; `align` as `p` | inline |
| `ul` | bullet list | — | `li` |
| `ol` | ordered list | `start` number, integer ≥ 0, default 1, always stored; `type` string, one of `a A i I`; absent is decimal | `li` |
| `li` | list item | — | a `p`, then blocks |
| `quote` | block quote | — | blocks |
| `pre` | code block | `lang` string; absent is none | text without marks |
| `hr` | horizontal rule | — | nothing |
| `br` | line break (inline) | — | nothing |
| `mention` | a member mentioned (inline) | `user` string, required (member id); `label` string, default empty, always stored (the name shown when written) | nothing |
| `ref` | a reference to a page, its block, its property, or a value inside that property (inline) | `doc` string, required (page id); `section` string (block id); `property` string (property id, (l)); `path` string, a JSON Pointer (RFC 6901) of dictionary keys below the property, empty is absent (how it is read, a malformed one included, is in (l)); `label` string, default empty, always stored | nothing |

**Marks** are attributes of Yjs text, keyed by the mark's name. At most one
mark of each name covers a character, so no key ever carries a suffix. A
mark's stored value is a complete object holding every key the table lists,
a key without a value as `null`, because the binding stores a mark's
attributes whole (`y-tiptap:826`) and rewrites a partial object on the next
edit (`y-tiptap:982-991`).

| Key | Is | Stored value |
| --- | --- | --- |
| `b` | bold | `{}` |
| `i` | italic | `{}` |
| `u` | underline | `{}` |
| `s` | strike-through | `{}` |
| `code` | inline code; excludes every other mark | `{}` |
| `link` | link | `{ "href": string, "title": string or null }` |
| `color` | text colour | `{ "value": "#rrggbb" }` |

Rules that make this a format and not a description of Tiptap:

- **What is stored is complete and closed.** An attribute whose default is
  a value is always stored, its default included (the binding stores
  defaults, `y-tiptap:869,1102`); one with no default is stored only when it
  holds a value; a mark's value lists every key. Nothing outside the tables
  is stored by planrs's writers. So y-tiptap conforms by construction rather
  than by being kept from writing.
- **`doc` is the format's name for the top node.** The binding binds an
  element as a document only when the element's name equals the schema's
  top node (`y-tiptap:1092`), so the element a label editor binds must carry
  the top node's name. The format names that node `doc`, as its own choice
  (Tiptap happens to use the same word); any adapter must use it.
- **What a library supplies is supplied when drawn.** A link's `target`,
  `rel`, and `class` come from the adapter at render time (Tiptap's
  `HTMLAttributes`), never from storage; the colour is drawn from `value`.
- **The code block is `pre` and the inline code mark is `code`**, so no name
  is both an element and a mark.
- **Element names and mark keys are disjoint**, and the vocabulary is the
  file `names.json` frozen with the fixtures (i).
- **A reference names by id.** A `ref` names a page, a block, and a
  property by their ids, never by a name, so a rename never breaks it; a
  value inside a dictionary property is named by its keys below the
  property (`path`), which are that value's own names. `names.json` lists
  `path` and states that `property` holds a property id.
- **A heading's level has one source: its `h` element's `level`.** A
  section holds no level and a block record holds none (today both the
  `flowSection` and the record copy one). Every reader that needs a
  heading's level (the contents panel, a view, plain text, automations)
  reads the `h`; the editor's heading commands write only the `h`.

### (b) The core owns the format

- **One parser and serializer, in Rust** (crate `planrs-richtext`, free of
  Yrs, built natively and for `wasm32`), shared with the browser through
  WASM. It reads and writes the tree, the XML text form, and ProseMirror
  JSON; the bridge to Yrs lives in `src/crdt.rs`.
- **The XML text form is a 1:1 spelling of the stored tree**: a document
  `<rich-text v="1">…</rich-text>` whose elements are the stored elements
  and whose attributes are the stored attributes (typed by the vocabulary:
  `level="2"` is the integer 2). Marks are spelled as elements around text
  (`<b>`, `<link href="…">`, `<color value="…">`), nested in one canonical
  order, outermost first: `link`, `color`, `b`, `i`, `u`, `s`, `code`, then
  the marks the format does not list by key (as attributes are by name),
  whichever prefix spells them (below). The
  canonical form spells every attribute the tree stores (defaults included
  where they are always stored), orders attributes by name, merges adjacent
  runs with equal marks, and escapes `&`, `<`, `>`, and `"`. The parser
  accepts input that leaves out an always-stored attribute and supplies its
  default.
- **Input never brings an unknown name into storage.** When the core reads
  XML or ProseMirror JSON (a script, an automation, a paste through the
  core), an element the format does not list becomes its text, and an
  attribute or a mark it does not list is dropped, before anything is
  written. So the core, like the editor, writes only the format.
- **A strict validator.** The core exports `is_canonical_v1` over a stored
  tree: only listed names, every required and always-stored attribute
  present with its pinned type, complete mark objects, no suffixed mark key,
  and the content rules of the tables (a `li` starts with a `p`, a heading
  section holds one `h`, a `pre` holds unmarked text, `code` excludes other
  marks). Adjacent and empty text nodes are allowed: they carry no meaning,
  readers merge and skip them, and the canonical form has none.
- **A string is rich text only when it is a `<rich-text v="1">` document.**
  Anything else, HTML included, is literal text: its characters, never
  parsed as markup.
- **Plain text, mentions, and references are derived from the tree** by the
  core: a `br` and the end of a block between content are a line break, a
  `mention` reads as `@` and its `label`, a `ref` as its `label`. Nothing
  scrapes HTML any more; `src/crdt.rs`'s HTML readers go in package 8 and
  the browser's in package 9 (see the packages).
- **Total, bounded, and all-or-nothing.** A string is parsed whole or not
  at all: malformed XML (an unclosed element, a bad entity, a stray `<`),
  even under a `<rich-text v="1">` root, and a tree nested deeper than
  allowed, read whole as literal text. The depth allowed is
  `MAX_TYPE_DEPTH` less the depth of the containers above the value (one
  for a body's `section`, two for a label's `label` and `doc`), so a parsed
  value always fits where it is written. Input over `MAX_FIELD_BYTES` is
  refused: the write fails and nothing is stored, as markup or as text; so
  is a well-formed document whose value is past the mark budget or whose
  canonical form is over `MAX_FIELD_BYTES` (both below), which is never read
  as literal text. The parser never panics and never recurses; its time is
  linear in its input and in the value it reads, which the mark budget
  bounds by a fixed multiple of the size limit.

Settled with package 1 (the crate `planrs-richtext`):

- **The tree is shaped as Yjs holds it.** An element holds elements and
  texts; a text is one Yjs text, a list of runs, each with its marks, and is
  one child of its element however many runs it holds. Adjacent and empty
  texts are allowed and read as nothing more than their runs. The tree's
  JSON is the stored shape (`{ "text": [{ "insert", "attributes" }] }`).
- **Edits are addressed as Yrs addresses nodes.** A node is reached by a
  path of child indexes from the value's top; an edit inserts or removes
  children by index, or inserts, removes, or formats bytes of a text, an
  offset counting UTF-8 bytes, the offset unit of the core's Yrs documents
  (`Doc::new()`, `OffsetKind::Bytes`); no offset falls inside a character,
  and a binding that counts UTF-16 (the browser's Yjs) converts. Characters
  inserted where a text ends join that text; where a text starts and none
  ends, they go at its start; anywhere else (between elements, into an
  empty `p`) they make a new text. An element inserted inside a text splits
  it: the text keeps what lies before, and what follows moves to a new text
  after the inserted nodes. An edit that does not fit is refused and
  changes nothing.
- **Names are ASCII and escaped one way.** A name (of an element, an
  attribute, or a mark key) is spelled as it is when it holds only ASCII
  letters, digits, and `-` and starts with a letter; any other byte of its
  UTF-8 is `_` and two upper-case hex digits (`_2B` for `+`, `_5F` for
  `_`), a leading digit or `-` included, and the empty name is `_`. An
  element named like a mark, and an element or attribute name starting with
  `xml` in any case (`xmlns` too), has its first byte escaped as well (`_62`
  is an element `b`, `_78mlns` an attribute `xmlns`). A mark key the format
  does not list, a suffixed one too, gets the byte escape only (behind its
  prefix, a key starting with `xml` needs no other): it is `_-` and its
  escaped bytes when its value is an object of strings, the strings as its
  attributes (y-tiptap's `b--aB3+/x=Q` is `<_-b--aB3_2B_2Fx_3DQ>`), and
  `_--` and its escaped bytes otherwise, with the value's JSON as the one
  attribute `json` (`<_--k json="true">`), U+FFFE and U+FFFF in it as JSON
  escapes (`\ufffe`, `\uffff`), so it reads back as stored; neither prefix
  is any element's spelling. `names.json` states this escape. No name
  holds a colon, so a namespace-aware parser reads the form; nothing stored
  is dropped or unwrapped when spelled. Only a name's canonical spelling is
  read (`<_70>`, `_61lign` are malformed), and an end tag is its start
  tag's name as written, with one exception, so that a document written
  before a mark was listed keeps its meaning: a mark the format lists,
  spelled as a mark it does not list (`<_-b>`, `<_-link href="h">`,
  `<_--link json="…">`), reads as that listed mark, as its value reads
  (one of the wrong type as no mark), and the canonical form spells it as
  listed (decided after package 2c's review). Names starting with `x-` are
  reserved: the format never adopts one, and the fixtures and tests name
  content the format does not list with them (`x-block`, `x-mark`,
  `x-attr`), so a name the format adopts later never changes a frozen
  fixture.
- **Spelling.** An element with no children is written `<x/>`, and the
  empty value `<rich-text v="1"/>`; the root holds `v="1"` and nothing
  else. Marks are attributes of text and an element holds none, so an atom
  keeps the marks it was stored with (none), never those of the text
  before it: every element, an atom included, is spelled outside every
  mark, and an element spelled inside a mark element reads as holding no
  mark. Marks nest in their order, so at a text the open marks stay open,
  outermost first, up to the first one the text does not open at that
  place with an equal value, and the others close. Only an empty `br`, a
  line break in the text, keeps marks open across it: the open marks,
  outermost first, up to the first one the next text spelling anything
  (past further empty `br`s) does not open at that place with an equal
  value; so a mark over many lines is spelled once, and a `br` between
  `a` in `b` and `c` in `link` and `b`, or between `a` in `b` and `i` and
  `c` in `i`, lies outside every mark. Every other element, and the end of
  its parent, closes every open mark. The re-spelling around any other
  element is charged to the mark budget like any text's marks (below), so
  it stays bounded. (Settled after package 2's review: until then a mark
  stayed open across any element with nothing inside, which spelled a
  trailing atom inside the mark before it.) A `json` attribute is the
  value's compact JSON with the keys of each object in the order of their
  UTF-8 bytes (not their UTF-16 code units), whatever order the value's map
  keeps; its numbers are JavaScript numbers, as Yjs stores them: each reads
  as the nearest double, a whole one of magnitude at most 2^53 − 1 is held
  and spelled as that integer (`2.0` is 2), and any other is spelled as
  `JSON.stringify` spells it (`1e+300`), so a JavaScript implementation
  spells the same. A `json` attribute whose JSON holds a number past the
  double range (`1e400`) or nests more than 127 arrays and objects (the
  JSON reader's limit), or holds a string escape of a lone surrogate
  (`\ud800`), is malformed, and the document reads as literal text; a
  JavaScript reader checks all three itself, since `JSON.parse` checks
  none. In the stored shape, a mark's or an attribute's value that nests
  more than 127 arrays and objects is not read (decided after package 2d's
  review): the mark reads as no mark, as one of the wrong type does, and
  the attribute as absent, so the tree never holds a value whose spelling
  would read as literal text. An element named like a mark the format
  lists later is spelled with that name and so reads as that mark: the
  mark spans the text inside, and block content inside reads as those
  blocks, their text carrying the mark. The JSON of the fixtures is
  compared by value, never by its bytes; only the canonical XML is
  compared byte for byte. The size cost is pinned by a test: a 1,000-byte link
  over 248 mentions spells 261,458 bytes from an 8,250-byte input and is
  accepted, and one more mention is refused. An attribute the format
  lists is spelled as it reads: one of the wrong type as its default (an
  always-stored one) or not at all (an optional one), so a no-op round trip
  never turns `level: "2"` into 2 or `user: 5` into a mention, and handing
  back what was read writes nothing. A known mark is spelled as it reads,
  or not at all; any other attribute as stored (a number as
  `JSON.stringify` spells it, so `2.0` is `2`, and any other value that is
  not a string as its JSON, keys sorted, read back as a string), and any other mark as stored (above). The parser reads the same way: a known attribute or mark as it
  reads, and runs with equal marks as one run. So a value spells back as
  itself: `parse(serialize(t))` is `t` for every value `parse` or
  `from_pm_json` accepts, and `from_pm_json` gives what its JSON's XML
  spelling reads as, under the same limits.
- **XML any parser reads.** Text escapes `&`, `<`, `>`, `"`, and a carriage
  return (`&#xD;`); an attribute value also a tab (`&#x9;`) and a line break
  (`&#xA;`), which XML would read as spaces. The characters XML 1.0 forbids
  (U+0000–U+001F but tab, line break, and carriage return; U+FFFE; U+FFFF)
  are never stored by planrs's writers, never spelled (in a `json`
  attribute they are JSON escapes, above), and left out by readers; input
  holding one, raw or as a reference, is malformed and reads as literal
  text without it.
- **What the parser reads.** Elements, attributes in double or single
  quotes, text, the five named character references, and decimal and hex
  numeric ones with any number of leading zeros (the value checked); a
  comment, CDATA, a processing instruction, or a declaration is malformed.
  Input is normalized as XML normalizes it, so this parser and any XML
  parser agree: a carriage return in text, with the line break after it,
  is a line break, and a tab, line break, or carriage return in an
  attribute value is a space (references are not normalized). XML
  whitespace around the root is allowed. Text
  of only spaces, tabs, line breaks, and carriage returns is formatting and
  is not read at the top of a value or a root and in every element the
  format lists whose `holds` is neither inline nor text (a list, an item, a
  quote, a container, an element that holds nothing); in a `p`, an `h`, a
  `pre`, and an element the format does not list it is text. A stored run
  of only whitespace where it would not be read is spelled as character
  references (`&#x20;`), which are read.
- **Empty means absent; integers are whole.** An optional string attribute
  holding `""` (a `pre`'s `lang`, a `ref`'s `section`) is the same as none,
  and a link's `title` `""` the same as `null`; neither is spelled. An
  integer is canonical stored as an integer: `2.0` reads as 2 but is not
  canonical, and the bridge to Yrs, whose numbers are `f64`, converts a
  whole number to an integer when it reads one. `names.json` states that
  ids are non-empty, the colour pattern `^#[0-9a-fA-F]{6}$`, which optional
  strings an empty value leaves absent, and the name escape.
- **The tree keeps unknown content.** The parser and the ProseMirror
  reader keep unknown names, attributes, and mark keys; closing an input to
  the format (`conform`) is the first step of every core write, and the
  diff conforms what it is handed.
- **Depth, as written and as it reads.** An element at the top of a value
  is at depth 1 and its text at depth 2 (a Yjs text is a shared type): a
  value held by a body's `section` may reach `MAX_TYPE_DEPTH` − 1, one held
  by a label's `doc` `MAX_TYPE_DEPTH` − 2. Input is refused (literal text
  for XML, an error for ProseMirror JSON) when it is deeper than that as
  written or as `conform` reads it (text loose in a list reads two levels
  deeper, as a list item's paragraph). Mark elements are no level of the
  stored tree, and their nesting has no limit of its own: the mark budget
  bounds what marks cost, so a run with any number of marks reads back. A
  document both too deep and too large (below) is decided by what is seen
  first: too deep as written is seen while parsing and reads as literal
  text; the sizes are checked next and refuse it; too deep only as it
  reads is checked last.
- **A mark budget.** The marks a value's runs carry, all told, may be at
  most 16 times the size limit. The parser charges each text it reads
  between two tags the marks over it, whether or not the text joins the
  run before it: for each mark 16 bytes, its key, and what its value takes
  in memory (each JSON node at least a JSON value's size, each object entry
  its key and a string's size beside), so a value of many empty arrays is
  charged what it takes, not the 3 bytes each spells. Charging per text is
  what bounds the work of building runs, which compares each text's marks
  with those of the run before it. A canonical form spells each run as one
  such text, so it is charged no more than any spelling that reads as the
  same value, and reads back. A well-formed input past the budget is
  refused (the parser stops copying marks there and only checks the rest),
  and so is one whose canonical form is over the size limit. Every reader
  of a parsed value (its ProseMirror JSON included, which repeats a mark on
  each run) stays within a fixed multiple of the size limit, and the
  parser's work is linear in its input but for the marks it copies, which
  the budget bounds.
- **Plain text.** Blocks are separated by one line break, so an empty `p` is
  an empty line; `hr` reads as nothing; inline nodes between blocks read as
  a paragraph of their own, and as nothing when they hold no character; an
  unknown element reads as its blocks' text when it holds a block and as
  its inline text otherwise, and adds no line when that text is empty.
- **Mentions and references** are read from the `mention` and `ref` of a
  `p`, an `h`, or the inline nodes between blocks, never from a `pre` or an
  unknown element (both read as text), once each, in order; a `mention`
  needs a non-empty `user`, a `ref` a non-empty `doc`.
- **Conform's content rules.** A `li` outside a list reads as its blocks,
  so a chain of them never nests deeper; a block other than `li` in a list
  becomes a `li` of its text (nothing when it has none); a list item that
  starts with an `h` or a `pre` starts with a `p` of the same text instead,
  and one that starts with anything else gets an empty `p` first, the one
  place where conform reads as one more line.
- **Diff.** Inserted characters take the marks of the character before them
  in the same block (none at its start or in a `pre`). Mark changes are
  worked out once per span of characters that share their stored and new
  marks, each stored run read once however many spans it meets; they leave
  unknown keys alone and remove every key that reads as a removed mark (its
  suffixed keys, and one a removed `code` was hiding); with `code` wanted,
  the marks that showed are removed, so the write is canonical. An inline
  unknown element is edited inside when the change lies wholly in its runs,
  and replaced across its edge. An unknown block (an element of a value
  that is neither a block nor inline: a name the format does not list, or
  a container's, `section`, `doc`, …, out of its place; readers and both
  diffs treat it alike) is never removed by a diff: one holding only runs
  takes one line of plain text inside; a line
  break keeps it with the text before the break and puts what follows in a
  new `p` after it; emptying leaves it empty, with the empty line as a `p`
  after it; any other block in its place, a rewrite by the plain diff, and
  a range the diff removes (the extra blocks of a gap, the middle of a
  capped diff, the blocks a plain-text join covers) empty it and keep it,
  a new block following it. Only an unknown block nested in a known block
  the diff removes, or in an unknown block the diff empties, goes with that
  block. A plain-text change across blocks
  removes the known blocks it covers and keeps an ancestor of the last
  block that holds more after it, with what it held before that block
  removed, so a list item may be left without its first paragraph; readers
  tolerate it. A diff that cannot be addressed in the tree is an error,
  never a shortened list of edits.
- **Diff cost.** Myers' trace keeps O(D²) memory, at most about 8 MB at the
  1,000-edit cap, and the alignment takes O((N + M)·D) comparisons; the
  rest of a diff is linear in the values it reads: each parent's spans are
  read once, as far as the changes need, a child is found by binary search,
  and formatting is performed a text at a time.
- **Notes for the bridge to Yrs.** A Yjs embed is one position of its
  text, and `from_stored_json` skips embeds, so a text holding one reads
  with offsets short of Yrs's: the bridge treats such a text as a misfit
  rather than diff it. The diff runs on the tree as stored: normalizing
  first (merging adjacent texts or runs) would move child indexes and
  offsets away from Yrs's. An `InsertText` is performed with
  `insert_with_attributes`, its marks given whole and every mark around it
  that it lacks given as `null`, so it takes exactly its marks, not its
  neighbour's. `apply` performs edits one by one, and an error part way
  leaves the earlier ones done: the bridge performs a diff in one
  transaction and drops it on error. A plain-text write may add a `p` (or a
  `li` and its `p`) beside an unknown block or in a list, one or two levels
  deeper than what it replaces: at the deepest level a foreign tree
  reaches, the bridge checks the depth of what it inserts and refuses the
  write rather than send an update the server would refuse. Block keys
  (each block's canonical spelling) are compared as strings; for large
  values the bridge may intern them.

### (c) Editors are adapters

- **Tiptap is configured to conform**: its nodes and marks are renamed to
  the format's names; library strings that name nodes are overridden (the
  flow section's content expression, the list item's content, the colour
  extension's types, the alignment extension's types, the undo plugin's
  protected nodes, the list keymaps); attributes are renamed (`textAlign` →
  `align`, `language` → `lang`, `userId` → `user`, `docId` → `doc`,
  `docSection` → `section`, `docProperty` → `property`, the colour's
  `color` → `value`); the link mark declares only `href` and `title` (both
  with a `null` default, so both are always in its stored object); no mark
  is declared overlapping.
- **Conformance is tested against the fixtures** (i), on the load path and
  on the edit path. Load: for each fixture, the editor loaded from its
  ProseMirror JSON writes exactly `.stored.json`, and an editor bound to
  `.stored.json` writes nothing and reads back the same JSON. Edit: the
  editor's commands (marks, headings and their levels, lists, links,
  colour, alignment), its input rules, paste, and the binding's re-sync of
  a node it edits each leave a tree `is_canonical_v1` accepts; the browser
  suite runs the validator after every editor transaction.
- **Content the editor cannot read is contained, not deleted and not
  blocking.** Any client may store any element in a `text:` root (the
  server checks only the grammar), so a tree with a name, an attribute, or a
  mark the format lacks can reach any tab, whatever its version. The binding
  throws on an unknown element name and strips unknown attributes when it
  writes (`y-tiptap:693,793,1104`), so such a tree is never bound. The check
  (`richTextMisfit`, `schemaFit.ts`) runs before binding and on every remote
  change, per unit an editor binds:
  - a label that misfits is shown read-only as its plain text, as the core
    reads it; the page and its other labels stay editable;
  - a body section that misfits makes the page's text read-only, shown as
    the core reads it (an unknown element as its text); the page's other
    blocks stay editable, and a writer is offered **Repair**;
  - Repair is a core write that replaces only the offending section's (or
    label's) content with its plain text, one update and one step of the
    page's history; the text then binds again. No page stays blocked, and no
    reload is asked for. This replaces FR-EDITOR-048's page-wide block.
- **Replacing Tiptap is a new adapter** that passes the same fixtures; the
  storage and the fixtures stay. If y-tiptap cannot be made to conform (a
  fixture fails for a reason configuration cannot reach), or containment
  proves impossible with it (the binding writes before the check can stop
  it), planrs writes its own binding then, not before: that is the recorded
  fallback.

### (d) One source per text

- **A page's text lives only in its body root** (`text:body`), one
  `section` per text or heading block. The block record holds no copy:
  `value` and `level` are no longer written or read for text and heading
  blocks, and nothing fills a body from records. Adding a text block writes
  its `section` in the same update, by the core (package 8).
- **Labels share one root.** `text:labels` holds one
  `<label id="<entry id>"><doc>…</doc></label>` per entry; the label editor
  binds to the `doc` (Collaboration's `fragment` option), typing writes
  only its edit, and nothing is saved on blur. `label` is no longer a field
  of an entry (amends DR-0060 stage 2 and DR-0067's declared fields); an
  entry with no `label` element reads as an empty label.
- **A label is created with its entry, and a section with its block**, in
  the same update, never on first typing, so two devices cannot each make
  one for an entry they both see. Where two `label` elements (or two
  `section`s) still carry one id (two devices relabelling an old entry
  whose label was a field, or adding blocks offline), the first in the root
  is the one read; an editor bound to another rebinds to it, and what was
  typed into the other stays stored, unread, until the sweep.
- **Text properties stay plain text**: a property of type text is a scalar
  in `map:properties`, never rich text, and is shown as its characters.
- **A checklist entry is a plain block** (DR-0060 stage 2): it holds its
  tick in its block's fields and its label in its `label` element, and
  nothing else; there is no `done` key. Linking a page from an entry is
  removed: no entry points at a page (`FR-CHECK-091`), and an entry stored
  before that points at one reads as a plain entry, its own tick and label
  or empty, the page it pointed at unchanged (`FR-CHECK-092`); the
  requirements about such entries are withdrawn with them, as
  `ChecklistBlock.spec.md`, `automations.spec.md`, and `product.spec.md`
  mark. No checklist is kept in a list document (`FR-CHECK-089`), and one
  stored before is not read (`FR-CHECK-090`), accepted with package 6a-1b:
  the user decided canvas checklist objects, which were such checklists,
  hold entry blocks, as canvas tables will hold row blocks with stage 3.

### (e) Dictionaries and lists in shared roots

- **Items by path in `map:values`.** A list or dictionary property keeps a
  header in `map:properties` (`{ type: 'list', item_type }` or
  `{ type: 'dict' }`, without `value`); its items are entries of the shared
  root `map:values`, keyed by path: `p/<property id>/<segment>/…` (only
  properties live there). The property's segment is its id (l), never its
  name, so a rename moves no item. A dictionary's key is escaped as in JSON
  Pointer (`~` → `~0`, `/` → `~1`), since it may hold either character; a list
  item's segment is `~i` followed by its generated id, which escaping never
  produces, so a list's items and a dictionary's keys cannot be mistaken for
  one another when a value changes kind. A path key holds a scalar (a typed
  value, as today) or the header of a nested list or dictionary, whose items
  follow under its path. A list item's id is short: 8 random base-62
  characters, drawn again if its parent already holds it.
- **Table cells get roots of their own.** Compound values in block fields
  (DR-0060 stage 3, table cells) use the same layout in `map:cells` and
  `list:cell-order`, keyed `<block>/<column id>/…`, so a cell edit never
  touches the roots properties are composed from. The field segment is the
  column's id, never its name, as a property's is its id (l).
- **Order in `list:value-order`.** One shared list holds the path of every
  list item and dictionary entry; the children of a value are shown in the
  order their paths have there, each once, at its first place, and only when
  `map:values` holds the path (the rule of DR-0058 for blocks). A move
  changes only this list: it deletes every occurrence of the path and
  inserts it once at its new place; a removal deletes every occurrence too.
  Every write to a value also sweeps, in the same update, the order
  elements under that value's path that `map:values` does not hold and the
  repeated occurrences of a path, as a structural write does for blocks
  (`FR-SECTION-114`).
- **No root per value.** Two roots serve every value of the document,
  however many there are.
- **Readers see whole values.** `get_properties` composes each compound
  value whole, in the shape readers know (`{ type, item_type?, value }`),
  beside the property's id and name (l), so the property table, views, and
  references read what they read today, and the listing and the offline
  GraphQL store read by name through the projection (l). A change under
  `p/<property id>`, of `map:properties[<property id>]`, or of
  `map:property-names[<property id>]` (a rename) is a change of that
  property (`NFR-RELIABILITY-024`), and `take_properties_changed` fires on
  the three roots. Composition is per changed prefix: an update recomposes
  only the properties whose paths or names entries it touched, and reuses
  the rest.
- **No value is stored whole under an id.** Package 6a lands before 6 or
  with it, and no release is cut between them, so nothing stored or queued
  under a property id holds a whole list or dictionary: the values stored
  whole before were keyed by name and go with the reset (h). There is no
  split of a whole value and no derived item id: every item id is drawn. A
  header that holds `value` anyway (no planrs writer stores one) is read
  by its items, `value` ignored (`FR-COLLAB-079`), and the next write of
  the header drops it.
- **A property created at once as two kinds** (one person makes a list,
  another a dictionary of the same name) keeps one header, the last
  written; the items the other wrote lie under segments its kind cannot
  hold (`~i` under a dictionary, keys under a list), so they are not read,
  and the next header written clears them.
- **Readers tolerate whatever merging and other writers leave** (DR-0067):
  - a path is read only when every ancestor holds a header of a kind that
    can hold it: a `~i` segment under a list header, any other segment under
    a dictionary header, the first under the property's header in
    `map:properties`; anything else under a path is ignored;
  - a path the order list does not name is not shown, and the order list's
    elements that are not strings, or hold a segment with an invalid escape
    (a `~` followed by anything but `0`, `1`, or `i` at a list segment's
    start), are skipped;
  - a header's `value` is ignored: the value is its items;
  - a path deeper than `MAX_VALUE_DEPTH` (32 segments below the property,
    the nesting the server allows a value, `NFR-RELIABILITY-022`) is
    ignored by readers and never written;
  - composing and diffing walk paths iteratively, never by recursion, and
    nothing they meet stops the core.
- **A new header clears its path.** Writing a header where none was, or one
  of another kind, removes everything under its path in the same update, so
  items left there by an earlier value, or by a concurrent writer, never
  come back under the new one.

### (f) Every write is diffed into minimal operations

Writers that hand a whole value (automations, scripts, the property editor,
the core's own operations) go through one diff in the core, which writes
only what differs. The editor already writes minimal operations through its
binding and is not diffed.

| Kind | The writer hands | The core writes |
| --- | --- | --- |
| Scalar (a property, a field, a path holding a scalar) | a value | nothing when equal by value; otherwise one set |
| Dictionary | an object | the paths of both, flattened: each path whose value differs is set, each path the new value lacks is removed with everything under it, each new path is placed in the order list after its previous sibling. A renamed key is a removal and an insertion |
| List | an array | a shortest edit script of old and new items by value (Myers, O(ND)), capped at D = 1,000 edits: matched items keep their ids; within each gap the unmatched items are paired in order and changed in place (same id, diffed recursively), the rest removed or inserted with new ids. When the script would pass the cap, the common prefix and suffix are kept and the middle removed and inserted. An editor that knows a gesture (move, insert at) writes it directly |
| Rich text | a tree (XML text form or ProseMirror JSON) | the same capped edit script over blocks by equality; paired blocks of one name get the attributes that differ; a paired text block is diffed by characters (common prefix and suffix; marks set as formatting on the changed range and where they differ); a container is diffed recursively; a block of another name is replaced |
| Plain text over rich text | text | a diff against the text's plain projection; only the changed range is edited: characters outside it keep their marks and elements; inserted characters take the marks of the character before them; a line break inserted inside a block is a `br`; a range that crosses a block boundary removes the blocks it covers and joins the rest into the first; a range that overlaps a `mention` or a `ref` (whose projection is its label) removes the atom whole and stores the new characters as plain text |

### (g) Unknown content is read tolerantly and never deleted

Following DR-0067: planrs's writers never store a name the vocabulary
lacks (b), but another client may. What is already stored is kept: an
element, attribute, or mark key the vocabulary lacks is never removed or
renamed by a core write that does not remove the block holding it, and a
diff never removes an unknown block: it empties it and keeps it (b). An
unknown element reads as its text, and a diff matches it by that text, so a
writer who hands back what it read leaves it as stored, and an edit of that
text is made inside it. An unknown attribute and an unknown mark key are
ignored by readers; a key `<mark>--<suffix>` (what the binding writes for
overlapping marks) reads as the mark `<mark>`. A known attribute or mark of
the wrong type reads as its default (a `level` of `"two"` reads as 1, a
`link` without a string `href` as no link, a `color` that is not `#rrggbb`
as no colour). The editor cannot bind such content; it is contained to the
unit that holds it, and Repair rewrites only that unit (c).

### (h) Content stored before this record

Nothing is converted: old content is reset, as the user chose. The
containers and the body root are renamed with the vocabulary
(`flowSection` → `section`, `sectionWidget` → `widget`, `text:page-body` →
`text:body`), and that rename is how the reset works: a body stored before
lies in a root no reader binds, so its blocks show as empty, and the editor
never meets its old names, so FR-EDITOR-048 never blocks the page or asks
for a reload because of them. The labels move in the same package as the
rename (5): old label roots hold the old names too, and a label editor
bound to one would misfit, so after package 5 no `text:checklist:<id>` root
is bound again, and no throwaway root per label is made on the way (roots
are never freed). What reads as what, and from which package:

| Stored before | Reads as | From package |
| --- | --- | --- |
| A page body in `text:page-body` (editor names: `flowSection`, `paragraph`, …) | not read; the page opens with no notice and takes edits | 5 |
| A text or heading block's HTML copy in its record (`value`, `level`) | until package 8, the existing fill of an empty `text:body` on first open (`FR-EDITOR-042`) still reads it, so a page opened in between shows that copy's text again; from package 8, not read, and the block reads as empty | 8 |
| An entry's label root `text:checklist:<id>` | not read and never bound; the page opens with no notice | 5 |
| An entry's HTML label in `map:fields` (`<id>\|label`) | literal text, the markup shown as characters, until the label's first edit, which writes its `label` element and removes the field in one update | 5 |
| A text property holding HTML | literal text, until rewritten | 9, where a reader still parses it |
| A list or dictionary stored whole (`value` in its header, keyed by its name) | not read: it goes with the user properties stored by name (l) | 6a |
| A page's user property keyed by its name in `map:properties` (the system keys `title`, `folder`, `parent`, `content_type`, `source`, `path` excepted; other documents keep their keys by name, (l)) | not read: the names root names none of them (l); the page shows no user property until one is created; the system keys read as before | 6a |
| A reference value, or a `ref`, naming a property by its name | a missing property: a name is no id | 6a |
| A table cell linked by hand to a page's property by its name (`{ $ref, path }`) | a missing property: relinking the cell writes the property's id | 6a |
| An automation naming a property by its name (a slot, a trigger, a `docProperty` chip) | reset by DR-0070, whose value chips address a property by its id | DR-0070's packages, after 6a |
| A checklist entry that points at a page | read as a plain entry, its own tick and label or empty; the page it pointed at unchanged, and no entry can be pointed at a page again (d) | 6a-1a |
| A document entry of a list document (a checklist block naming one, or a canvas checklist object made before 6a-1b) | not read (`FR-CHECK-090`): the checklist shows the entry blocks inside it, none at first; the list and its entries' documents unchanged; canvas checklist objects hold entry blocks (d) | 6a-1b |

Package 5 carries the test that an old page with labelled entries opens
with no notice and its labels show their fields as literal text.

Between packages 5 and 8 the fill makes the reset uneven: a page opened in
that window is silently migrated from its record copies (its text comes
back, parsed from HTML once more), while a page nobody opens until package
8 is reset. This is accepted because no release is cut between the
packages: a deployment sees the end state.

No page crashes or is blocked for what it held before. The demo is reseeded
in the new layout (`FR-SEED-019`–`021`). The old roots stay in documents that have
them, unread; a root costs memory, not correctness.

### (i) Frozen fixtures

- `fixtures/rich-text/v1/<name>.xml` is an input; beside it
  `<name>.tree.json` (the parsed tree), `<name>.canonical.xml` (the
  serializer's form), and `<name>.stored.json` (the Yjs tree as stored:
  elements, attributes, text deltas with their mark attributes).
  `fixtures/rich-text/v1/names.json` lists the vocabulary with every
  attribute's Yjs value type and default, and whether it is always stored.
- **Coverage.** Every attribute appears at its default and at a value that
  is not; every mark alone and nested; every content rule; a `ref` to a property with and without `path`. Tolerated-input
  fixtures hold what readers must accept and writers never produce:
  adjacent and empty text nodes, an unknown element, attribute, and mark,
  a `b--XXXXXXXX` key, a wrong-typed attribute, an incomplete mark object;
  their `.tree.json` is what they read as.
- A hash manifest lists every fixture file. `make spec-check` (through
  `scripts/check-fixtures.sh`, called from `scripts/check-specs.sh`) fails
  when a file and its hash disagree or a file is unlisted. From package 5,
  where conformance is first tested, it also fails when an entry present on
  `main` changed or went: the manifest is append-only against `main`.
  Before that, fixtures may change as the adapter is made to conform.
  The append-only check is written and tested ahead of package 5, which
  only enables it (`append_only=1`): the base ref is resolved explicitly
  and a missing one fails rather than passes; a version directory the
  base lacks (`git cat-file -e`) is new and has nothing frozen, while one
  the base holds without a readable manifest fails; each entry of the
  base's manifest must be in the manifest unchanged, but for
  `names.json`, which grows with the vocabulary: it is checked by its
  structure, so a new element, attribute, mark, kind, root, or rule is
  additive and anything else fails (the strings of `names.json` speak of
  kinds and of `holds`, never listing elements, so a new element changes
  none of them). The maps `elements`, each element's `attributes`, `marks`,
  `excludes`, `kinds`,
  `holdsMeans`, `roots`, and `depth`, and the top level, may gain keys and
  keep every key of the base, but a new key of `excludes` names a mark the
  base does not list (an exclusion between two listed marks would change
  what stored runs mean); a new attribute of an element the base lists
  is neither `required` nor `alwaysStored`, so what is stored without it
  stays canonical. Everything else is exact: an attribute's descriptor (so
  a new constraint key on it, `oneOf`, `pattern`, `min`, fails), each
  element's `kind` and `holds`, each listed mark with its `keys` (decided
  after package 2e's review, reversing 2d's: a mark's value is complete,
  so a new key, even a nullable one, would make every stored value of that
  mark not canonical), each entry of `excludes`, `kinds`, `holdsMeans`,
  and `depth`, and every other top-level value (`escapes`, `order`,
  `reserved`, ...). Two
  lists may grow, the base's values a subset in any order since neither is
  ordered by meaning: an attribute's `oneOf` (decided after package 2c's
  review: a new allowed value reads as itself where it read as the default
  before, which only a new writer writes) and a root's `holds`. The base's
  `markOrder` keeps its order, a new mark placed among its marks, and its
  `contentRules` stay the first rules, a new one appended. The check needs
  `jq` and fails without it. `scripts/check-fixtures.test.sh`, run by
  `make spec-check`, tests the check and its append-only path against a
  temporary repository. Already now the check fails when a file under
  `fixtures/rich-text/` is untracked.
- The serializer's canonical form round-trips: canonical → tree →
  canonical is the identity, for every fixture, and tree → canonical →
  tree is the identity for every tree the parser gives; a fixture's
  `.tree.json` is what its input reads as (a known value of the wrong type
  read as its default, runs with equal marks merged).
- **The format is additive-only.** A new element, attribute, or mark is
  added to `names.json` with fixtures of its own; changing or removing what
  a name means takes a new version directory (`v2/`), a
  `<rich-text v="2">` text form, and a record of its own.

Settled with package 2 (the fixtures):

- **Two kinds of input.** What XML cannot spell (adjacent and empty texts,
  a stored value of the wrong type, an incomplete mark object, a character
  XML forbids) is an input in the stored shape, `<name>.input.json`, in
  place of `<name>.xml`. Its `.tree.json` is what it reads as, the tree its
  spelling parses to (the wrong type as its default, the mark complete, the
  texts merged, the forbidden characters left out); the raw stored tree is
  only in the input. An input that is not rich text reads as the value a
  writer stores for literal text.
- **Each fixture states how it is checked**, in `<name>.meta.json`, never
  by its name: `input` (`xml` or `stored`), `scope` (`value`, `body`, or
  `labels`: where its tree lies, for `is_canonical_v1`), `limits` (`root`,
  `body`, or `label`: what holds the input, nothing, a body's `section`, or
  a label's `doc`, and so how deep it may nest; the keys of `names.json`'s
  `depth`), `richText` (whether the
  input is rich text rather than literal text), and `canonical` (whether
  its tree is canonical v1).
- **Written by the crate, never by hand.**
  `UPDATE_RICHTEXT_FIXTURES=1 scripts/cargo test -p planrs-richtext --test fixtures`
  writes every file, `names.json`, and `MANIFEST.sha256` (in `sha256sum`'s
  format) from the definitions in `crates/planrs-richtext/tests/fixtures.rs`;
  without it the tests read the files. The files are byte-exact data
  (`-text -whitespace` in `.gitattributes`), and their bytes depend on no
  library's float formatter: a number in a fixture's JSON is spelled by
  the crate, an integer in decimal and any other as JavaScript spells it
  (`crates/planrs-richtext/src/number.rs`), with `.0` after a spelling of
  only digits so that it reads back as the double it is.

Settled with package 3 (the format through WASM):

- **The exports.** `mod wasm` in `src/crdt.rs` exports `richTextParse`,
  `richTextSerialize`, `richTextConform`, `richTextIsCanonicalV1`,
  `richTextPlain`, `richTextToPmJson`, `richTextFromPmJson`, and
  `richTextNames`, thin wrappers of `src/rich_text.rs` (built for `wasm32`
  and for its native tests only), JSON text in and out. What a member
  hands is answered, never thrown, as `scheduleNextRuns` answers: a string
  reads as `{ kind: "richText", tree }`, `{ kind: "literal", text, tree }`,
  or `{ kind: "refused" }`; a tree not read is `{ error: "malformed" }` or
  `{ error: "tooDeep" }`, ProseMirror JSON also `{ error: "tooLarge" }`.
  Only a name of limits or of a scope the format lacks throws. The
  wrappers in `web/src/lib/api/wasm.ts` make one call per value, never per
  node, a tree passed as its JSON text; there is no TypeScript parser or
  serializer.
- **Embeds.** `richTextIsCanonicalV1` reads strictly: a tree whose text
  holds a Yjs embed is not canonical (`Embeds::Refuse`,
  `StoredError::Embed`). The other exports leave an embed out, as
  `from_stored_json` does, so none of them answers that error.
- **Bounded JSON readers.** The text bound belongs to the exports that
  take JSON text, and is checked first, before anything is parsed; the
  bridge from Yrs (package 4a) reads no JSON text, so it applies only the
  127 rule to each mark's and attribute's value, with a walk of its own.
  JSON text read as a tree
  (`from_stored_json_str`, and `from_pm_json_str` after its size check) is
  first scanned for its nesting, linearly and without recursion, and
  refused as too deep past `MAX_JSON_NESTING`, 2 × `MAX_TYPE_DEPTH` + 3 +
  127 = 330 levels: two per level of the tree, three for a text's runs and
  marks, and a mark's or an attribute's value as deep as a `json`
  attribute may nest. Then `serde_json` reads it with its depth limit
  lifted (`unbounded_depth`, now a dependency of the crate). Its default
  of 127 refused the deepest legal trees (`nesting-quotes-deepest` nests
  200 levels), and an unbounded read would trap WASM on hostile nesting.
  Tests read text exactly at the limit and refuse one level more, and
  refuse 100,000 nested arrays on a 64 KiB stack. A tree argument takes no
  size limit (it is what the core or a binding already holds) and is never
  read by `Node`'s `Deserialize`, which bounds nothing.
- **Limits and scopes by name**: `Limits::ROOT` (a root's own tree),
  `Limits::named`, and `Scope::named` read the names of the fixtures'
  metadata and of `names.json`'s `depth`.
- **Web parity** (`web/src/lib/api/richTextFixtures.test.ts`, driven by
  each fixture's metadata): every input reads as its `.tree.json`, rich or
  literal as stated; the tree and `.stored.json` spell `.canonical.xml`
  byte for byte, which reads back; `isCanonicalV1` holds exactly for the
  fixtures called canonical; a value conforms to a canonical one; and
  `richTextNames()` is `names.json`. JSON is compared by its parsed value,
  never its bytes, since the fixtures spell a whole double with `.0`; one
  check hands the stored shape through `JSON.parse` and `JSON.stringify`,
  as a browser does, and it still spells the canonical form.
- **The schema.** A value's ProseMirror JSON is checked against a schema
  the test builds from `names.json` (each `holds` a content expression,
  each kind a group, each attribute's type validated, the marks declared in
  `markOrder`, `code` excluding the others), because the editor names its
  nodes as Tiptap does until package 5 and its schema cannot read the
  format's JSON yet; package 5 swaps the check to the editor's schema
  (`editorSchemaExtensions`). The JSON also writes back unchanged from the
  node ProseMirror reads, since ProseMirror sorts marks as it reads JSON
  and its `check` alone would not see their order. Since package 5a each
  attribute's and mark key's constraints (`oneOf`, `min`, `max`,
  `integer`, `nonEmpty`, `emptyIsAbsent`, `pattern`) and the characters
  XML forbids (`forbidden.characters`, in every string) are `validate`
  functions, tested to refuse a value outside each one, and building the
  schema fails on an `excludes` rule other than "every other mark", a
  descriptor key it does not model, or a constraint on a type it does not
  belong to (`min` on a string, `oneOf` on a number) or of a shape it does
  not read (`min: "1"`), so none is skipped; the editor's schema must carry the
  same constraints when package 5 swaps the check to it. ProseMirror
  cannot check the depth limits, a value's completeness (it fills a
  missing attribute with its default, which the write-back comparison
  catches), or a `path` past `maxSegments` (stored as written, naming no
  value); the core's validator and the fixtures' other checks hold those.
- **The bridge from Yrs to the tree is package 4's**, with containment; this
  package reads trees only from JSON text.
- **Size.** The release build (`bun run build:wasm`) of
  `web/src/wasm/planrs_bg.wasm` grows from 11,638,810 to 11,905,490 bytes
  raw (+266,680, +2.3 %), from 3,228,816 to 3,304,566 with `gzip -9`
  (+75,750, +2.3 %), and from 1,983,172 to 2,028,532 with `brotli -q 11`
  (+45,360, +2.3 %), against `main` at `95d7ba1`. These were measured
  before the package was rebased onto `e03334a` (DR-0072 and DR-0073's
  WebAssembly plugins), which changes the absolute sizes; the growth was
  not measured again after the rebase. No ceiling is set; this records it.

Settled with package 4a (the bridge to Yrs, split out of package 4 so that
it lands before package 5, whose core half needs it; containment and
Repair stay in package 4):

- **Where it lives.** `src/crdt/rich_text_bridge.rs`, a module of
  `src/crdt.rs`, built natively and for `wasm32`. It ships dark: nothing
  calls it until package 5 (`whole_block` reading a label from
  `text:labels`, an automation reading a label as plain text and writing
  plain text over it), so its items allow dead code until then.
- **A unit is a root or an element.** The bridge reads and writes the
  value a rich-text root holds (`text:body`, `text:labels`) or an element
  of one holds (a body's `section`, a label's `doc`): the unit's children
  are the value's top.
- **Read as `from_stored_json` reads the stored shape.** An element reads
  as its name, its attributes, and its children; a text as the runs of its
  delta, each with its formatting attributes as its marks. A value nested
  deeper than `MAX_TYPE_DEPTH` below the unit is not read (too deep); an
  attribute's or a mark's value is read with its numbers as JavaScript
  holds them (`javascript_number`: a whole double of magnitude at most
  2^53 − 1 is that integer), and one that nests more than 127 arrays and
  objects is not read: left out by a tolerant read, refusing the tree in a
  strict one, as `Embeds` says. Every walk, of the tree and of a value,
  has a stack of its own and no recursion, and a value's nesting is
  counted before it is converted. Offsets are UTF-8 bytes, the offset unit
  of the core's documents.
- **Misfits.** What the stored shape cannot hold shifts Yrs's indexes or
  offsets away from the tree's: an embed in a text (one position of it,
  even one holding a string, which the delta shows as a string), any
  other content a text's delta leaves out, and a child of a unit that is
  neither an element nor a text. A strict read takes a text only when its
  length is both its runs' bytes and the bytes of its string content
  alone (`TextRef::get_string`), so no mix of embeds and left-out content
  can balance the count. A tolerant read (`Embeds::Skip`) leaves each out, as
  `from_stored_json` leaves out an embed; a strict read
  (`Embeds::Refuse`) refuses the tree: `StoredError::Embed` for a text,
  `Malformed` for a child, and `TooDeep` for a value past 127. A text's
  adjacent runs with equal marks read as one run (Yrs's delta may split
  them where a format item lies), which moves no offset. A mark whose
  value reads as null (Yjs's `undefined`; a `null` formatting attribute is
  a removal) is no mark, as `from_pm_json` drops one, so handing back what
  was read never writes a removal for it. An
  attribute holding a shared type is no value: a tolerant read leaves it
  out, and a strict one refuses the tree (`Malformed`), since a write that
  re-inserted its element would drop it. Some plain values read as the
  stored shape holds them rather than as Yjs holds them: a buffer as the
  list of its bytes, `undefined` as `null`, and an integer past 2^53 as
  the nearest double. This is inherent to the shape; such a value is left
  as stored by a write that does not touch it, and rewritten as read by a
  diff that re-inserts the block holding it.
- **Writes.** The bridge writes a list of the crate's edits, a
  replacement tree (diffed by `diff_rich` against the unit as read), or
  plain text over the unit (diffed by `diff_plain`, so only the changed
  range is touched), into the caller's one transaction. Yrs cannot roll a
  transaction back, so the write is dropped by checking everything before
  the first change: the unit is read strictly (a misfit refuses the
  write), a list of edits is written only over the tree it was worked out
  against, which the caller hands with it (`Stale` when the unit no longer
  reads as that tree, so no edit lands elsewhere than meant; a replacement
  tree and plain text are diffed against the read itself), the edits are
  performed on that tree by `apply` (one that does
  not fit refuses the write), each inserted node's depth is checked
  against what the unit may hold where it lies (`MAX_TYPE_DEPTH` less the
  unit's own depth in the document, counted from its root; a unit whose
  depth cannot be counted, below a fragment nested in another type, takes
  no insert), and each value written against `MAX_VALUE_DEPTH` (32), the
  update reader's limit, so the bridge never sends an update the server
  would refuse: a value nested 33 to 127 levels deep reads, and a write
  that hands it back unchanged leaves it as stored, but one that inserts
  or sets it is refused. A
  refused write changes nothing, so its transaction raises no update; a
  checked one cannot fail part way, since each Yrs call was checked on
  the same tree in the same transaction.
- **After the first change.** Nothing is checked once the first Yrs call
  is made. A call that then finds no node the check found is
  `WriteError::Broken`, never a refusal (the checks make it unreachable),
  and Yrs may panic. Either leaves the transaction part written, so a
  native caller wraps a write as `apply_update` wraps an update: the
  transaction in `ManuallyDrop`, so a panic never commits it, the write in
  `catch_unwind`, and on a panic or `Broken` the document discarded and
  rebuilt from its last good state.
- **How edits are performed.** An inserted node is built level by level
  with a stack of its own: an element inserted empty, then its attributes,
  then its children; a text inserted empty, then its runs. Characters are
  inserted with `insert_with_attributes`, the run's marks given whole and
  every mark of the character before them that they lack given as `null`,
  so they take exactly their marks; formatting sets a mark's value and
  removes one with `null`. A number is written as JavaScript holds it: an
  integer of magnitude at most 2^53 − 1 as that integer, any other as a
  double, so no write holds an integer a JavaScript number cannot
  (NFR-RELIABILITY-020).
- **No requirement is accepted by this package**; its tests are the
  evidence the bridge reads every fixture's stored shape as its tree and
  writes minimal, all-or-nothing updates (`src/crdt/rich_text_bridge.rs`'s
  tests).

Settled with package 5a (the freeze checklist, before package 5 makes the
manifest append-only; no wire bump, no change users see), each item from
the last fixture review done: a test that the vocabulary adopts no name
`names.json`'s `reserved` rules out (`x-`, an escaped spelling, a name both
an element's and a mark's, `--` in a mark key), whose text now names a
mark named like an element too; `is_inline` and `conform_inline` dispatch
by an element's kind, as `is_block` and `is_line_break` do, no fixture
changing; fixtures of a mark over whitespace and blocks, over loose text
and a block, over an unlisted element, and of a wrong-typed mark over
blocks; `from_stored_json` reading a hostile `Value` nested 100,000 levels
on a small stack; and the web parity schema's constraints (the schema
bullet above). After 5a's review: `conform_inline` keeps an inline or
atom element when every required attribute is among its `known_attrs`,
one rule for what is kept and how; a test that every element of kind
inline or atom reads as text; `listedLater` says the text inside an
element in a mark carries the mark; and fixtures of an unlisted mark over
a block, whitespace kept inside a mark, a marked whitespace run between
blocks, and a mark around list items, `unknown-mark-over-unlisted-element`
renamed `unknown-element-in-mark` before the freeze.

### (j) Wire versions

Each package that changes the stored layout (a root added or renamed, a
value moved between roots, the vocabulary changed) raises the wire version
in `src/controller/websocket.protocol`, regenerates the codecs and vectors,
and appends a `schemaFingerprint.json` entry, so a tab on the old layout is
disconnected and reloads before it can write it (`FR-WS-002`–`003`,
`FR-WS-017`). The fingerprint grows from the editor's schema to the layout:
a hand-kept layout manifest checked in beside `schemaFingerprint.json`
(every root the core and the browser write, its kind, and what it holds),
which a test holds to the root names the code uses, and the hash of
`names.json`.

A reload does not drop what the device queued offline: updates made under
the old layout are replayed after it (`FR-SYNC`'s offline queue). After each
bump, what such an update wrote reads by these rules:

| Replayed write under the old layout | After the bump |
| --- | --- |
| A label written as a field (`<id>\|label`), or into `text:checklist:<id>` | the entry's `label` element, when it has one, wins over the field; without one the field reads as literal text (h); the root is never read: an edit there is lost |
| A list or dictionary written whole under a property id (a header with `value`) | none is queued: no release separates 6a and 6, and before 6a a property was written by its name (below); were one replayed, its `value` is ignored and its items read (e) |
| Text written into `text:page-body`, or a record's `value` | not read: the edit is lost |
| A property created, renamed, or written under its name (6a) | not read (h): the write is lost |

### (k) Growth and performance, carried into stage 3

These hold for every value this record stores, and are the invariants
DR-0060 stage 3 (table rows and cells) builds on:

- **An update is proportional to its change**: one item, one key, one
  character written sends that, never the value, the row, or the table;
  tests assert update byte sizes.
- **No root per value, row, cell, or label**: shared roots with path keys;
  cells in roots of their own (`map:cells`, `list:cell-order`).
- **Growth under repeated edits is bounded**: 1,000 edits of one item grow
  the encoded document by a small bounded amount, not 1,000 times the value.
- **Removal and moves cost a per-item budget, not the content.** A map key
  is never freed (its tombstone keeps the key), and a move is a deletion and
  an insertion of the path in the order list, so each removal or move
  leaves about the path's length: at most the path's length plus 64 bytes,
  whatever the item held. Short item ids keep paths short. Adding then
  removing 100 items returns, after garbage collection, to the baseline plus
  that budget per item.
- **Reorders move ids**: a move changes the order list only and never
  deletes and reinserts an item's content.
- **Diffs are bounded**: the shortest edit script stops at 1,000 edits, so
  a diff's memory stays O(D²), at most about 8 MB, and its time
  O((N + M)·D), whatever the value; marks are worked out once per run, a
  parsed value carries at most 16 times the size limit of marks, and edits
  are addressed and performed in work linear in what they touch, so a
  diff's cost is bounded by what it reads (package 1, (b)).
- **Per-update composition stays cheap**: `get_properties` runs after every
  applied update (`src/workspace_core.rs:134-165`), so composition is per
  changed prefix (an update recomposes only the properties whose paths it
  touched), linear in what those hold, and skipped when neither the value
  roots nor the names root changed; a cell edit in stage 3 touches no property at all.
- Stage 3 measures a 100-row × 10-column table (mixed types, lists,
  members, references, long text) for opening, scrolling, one cell edit,
  row add, remove, and reorder, a view's filter and sort, an automation over
  every row, encoded size, and memory, and checks budgets for them in Rust
  and browser tests.

### (l) Properties are identified by id

Properties have had no id: a document's `map:properties` is keyed by the
trimmed name, so a rename breaks every reader that names the property
(automation slots and triggers, a `ref`'s `property`, reference values,
hand-linked table cells), and a rename that meets a concurrent value edit
brings the old name back. Pages, blocks, folders, users, and table columns
have ids; from package 6a the properties of a page do too.

- **Pages only.** This holds for documents of content type `page`. Other
  documents (canvas objects, table row documents, entry pages, blob
  documents) keep their properties keyed by name until DR-0060 stages 3–4
  give them a layout of their own (`FR-PROP-101`). What follows says
  "property" for a page's.
- **A property has an id; its name is stored apart.** A user property's
  value (a scalar, or a list's or dictionary's header) is
  `map:properties[<id>]`, and its items lie under `p/<id>/…` (e). Its name
  lives in a root of its own, `map:property-names[<id>]`, as
  `{ "name": <the trimmed name>, "created": <ms since the epoch> }`;
  `created` is written by the create and kept by every rename. An id is a
  lower-case UUID. The system keys (`title`, `folder`, `parent`,
  `content_type`, `source`, `path`) keep their reserved names as keys of
  `map:properties`, have no names entry, and are never given an id; no
  UUID spells one of them.
- **Writes keep the two roots together.** A create writes the names entry
  and the value or header in one update. A rename writes only the names
  entry, and a value edit never does, so a rename and a concurrent value
  edit both stay. A removal, in one update, replaces the names entry with
  a tombstone, `{ "removed": true }`, and deletes the value or header,
  every path under `p/<id>/`, and those paths' elements of the order list.
  A rename is a change of its property like a value edit: the names root
  counts with the value roots wherever a change is watched (e).
- **What is read.** A property is read only when both roots hold its id:
  `map:properties` a value or header, and the names root an entry that is
  no tombstone. A value under an id the names root lacks, and a names
  entry with no value, are not read. A names entry is read tolerantly
  (DR-0067): its `name` is trimmed, and one that is no object, or holds no
  `name` that is a string, non-empty once trimmed, reads as a property
  named by its id; `created` is read only when it is a finite number of at
  least 0 (a NaN, an infinity, a negative number, a string, or a BigInt
  no JavaScript number holds exactly reads as absent; Yrs decodes a
  BigInt as an integer, so a smaller one, `5n`, reads as its number).
- **Names: one trim, no normalization, unique where they are made.** A
  name is trimmed of its leading and trailing characters of Unicode's
  White_Space property and U+FEFF, the same rule in Rust and in JS (not
  either language's own trim: they differ on U+0085 and U+FEFF), and is
  never normalized, so names that differ in a code point are different
  names. A create and a rename refuse an empty name, a reserved name, and
  one a property of the page already shows, as the new-property row does
  today (`properties.ts`); only a merge makes two properties share a name.
- **A create derives the id from the page and the name.** The id is the
  UUIDv5 (RFC 9562), under a namespace frozen in the core with a fixture,
  of these bytes: the page's id in its lower-case hyphenated text form, in
  UTF-8; one byte 0x00; the trimmed name in UTF-8. One function in the
  core computes it for Rust and, through WASM, for the browser. It is used
  unless the id is *taken* on the writing device: the device's names root
  holds an entry under it, whatever the entry holds (a property read under
  it, one renamed since, a removed one's tombstone, an entry readers skip).
  A taken id makes the create draw a random UUIDv4. So two devices that
  create "Status" on one page at once, neither having seen the other's,
  write one id and end with one property. This is an exception to
  DR-0060's "nothing derives an id from a name or a place", recorded here,
  and the only one this record makes: it buys creates that merge.
- **Removing then creating makes a new property.** The tombstone keeps the
  derived id taken, so a create of the same name on a device that has seen
  the removal draws a random id: references to the removed property stay
  missing rather than point at the new one, and a write queued offline for
  the removed property lands under the tombstoned id, where it is never
  read, never in the new one. Creates that meet no removal still merge.
- **The edges it leaves.** Concurrent writes of one key merge as Yjs
  merges a map key: one write wins, the same on every device, by Yjs's
  order of the writing clients, not by which came later in time.
  - Device A creates "Status" and renames it "State" while device B, which
    has not seen it, creates "Status": both write the derived id, so B's
    property merges into A's. Its name, its header, and a scalar value are
    each one device's, whichever Yjs orders last; a list's or a
    dictionary's items merge item by item, and a property made at once as
    two kinds keeps one header (e).
  - Two ids can carry one name (A renames a property to "Status" while B
    creates "Status"): both are kept and shown, each by its id.
  - A removal that meets a concurrent rename, or a concurrent value edit,
    keeps the property removed: a names entry or a value alone is not read.
    A removal that meets both, from one device or from two, can lose: when
    Yjs orders the rename's names entry after the tombstone, the property
    comes back with that name and the edited value (the removal deleted
    only the value it had seen).
  - A removal meets a create the same way when a device that has not seen
    the removed property creates its name: both write the derived id, and
    when Yjs orders the create's names entry after the tombstone, the
    created property is read, with its own value.
- **Readers read by id.** The core's API reads and writes properties by
  id: `get_properties` gives each property's id, name, and value; a create
  takes a name and returns the id; a rename, a value write, and a removal
  take the id. The properties panel lists properties by id and shows their
  names. A table cell linked by hand to a page's property
  (`{ $ref, path }`) names it by its id from 6a; a cell of a table row
  document keeps the name until stage 3. Value paths are
  `p/<property id>/…`, and a table cell's field segment is its column's id
  (e). DR-0070's value chips name a property by its page's id and its id.
- **A reference by id and path.** A `ref` names a property by its id, and
  follows it through renames. Its `path` is a JSON Pointer (RFC 6901) of
  dictionary keys below the property: empty or absent names the whole
  value; otherwise each `/`-led segment is one key, `~1` read as `/` and
  `~0` as `~`. A path that is not that names no value, as one to a key the
  value lacks does, and the reference reads as missing: a non-empty one
  without a leading `/`, one with a `~` followed by anything but `0` or `1`
  (a `~i` segment, which names a list item in a value path, included), and
  one of more than 32 segments (the depth a value may have, (e)). A `path`
  without a `property` is ignored: the `ref` reads as a reference to its
  page or block. The crate stores `path` as written, an empty one being
  absent, and `references()` gives each distinct page, block, property,
  and path once, so references to two keys of one property are two.
- **A projection by name, for two readers.** The server's properties
  column (the page listing) and the offline GraphQL store
  (`crates/planrs-local-graphql`) keep their by-name shape, by one rule in
  both: each name maps to one property. The system keys always keep their
  names: a user property named like one (which only another writer or a
  merge can make) is left out. A name several ids carry maps to the oldest
  of them, by a total order: the smallest `created` first, a property
  without one after every property with one, and ties and absents by the
  smaller id. Oldest means the smallest claimed creation time: `created`
  is the creating device's clock, so a device whose clock runs ahead can
  lose a name it made first. A rename changes the projection; nothing
  writes through it.
- **Duplicating a page keeps property ids**, and their names: an id is
  unique within its page, and a page's id with a property's id names a
  property anywhere. What the copy's automations name is rewritten to the
  copy by the value-chips record (DR-0070).
- **Content stored before is reset** with the rest (h): a page's user
  property keyed by its name is not read once the names root is, the
  system keys survive, references and table cells by name read as missing,
  automations naming a property by name go with DR-0070's reset, and the
  demo is reseeded. A system key added later is read tolerantly (DR-0067):
  a user property stored by name before the reset may already lie under
  its key.
- **Package 6a** carries this, before package 6 or with it (no release
  between them, (e)), and before the value-chips record's package 3, the
  first that stores chips, so no chip ever stores a property's name. Value
  chips' package 1 (DR-0070's language: identifier chips that name a
  property by its id) reached `main` before this amendment; it stores no
  chip, so nothing on `main` names a property by its name in a chip.

Settled with package 6a-2 (the core, which nothing calls until 6a-3):

- **The namespace** is `UUIDv5(NAMESPACE_URL, "urn:planrs:property-id")`,
  `3bc97b97-d2d8-5c47-b0c6-48f98cb33459` (`PROPERTY_ID_NAMESPACE` in
  `src/crdt/property_ids.rs`). Its fixture is three page id and name pairs
  with their ids, computed with Python's `uuid.uuid5` and frozen in
  `derived_ids_match_the_frozen_vectors`. A page id is accepted in either
  case and lower-cased; one that is no hyphenated UUID derives nothing.
- **The trim** lists its 26 characters (`NAME_SPACE`: the 25 of
  `White_Space` and U+FEFF) rather than calling either language's trim; a
  test holds the list to Rust's `char::is_whitespace` plus U+FEFF over
  every code point. `trimPropertyName` exports it to the browser.
- **Both ids are built with the `uuid` crate** (features `v5` and `js`,
  shared by the server and the WASM build; `js` gives the workspace's `v7`
  its source of randomness in WASM): v5 hashes with `sha1_smol`; a v4 is
  built from 16 bytes `getrandom` draws (the browser's
  `crypto.getRandomValues` in WASM, the operating system's source on the
  server). A draw that fails is an error, `NoPropertyId`, never a panic,
  which in WASM would trap the core.
- **An id is read only when it is a lower-case hyphenated UUID**: a names
  entry under any other key (a system key's among them) names no property,
  so no system key is ever read as a user property (`FR-PROP-091`).
- **`created` written** is the creating device's clock in ms when it lies
  between 0 and 2^53 − 1, and absent otherwise; the clock a browser hands
  (`created_from_js_clock`) is truncated to whole ms, and one that is NaN
  (`+undefined`), an infinity, or negative stores no `created`. Read, an
  integer no JavaScript number holds exactly is absent, whether it was
  stored as a number or as a BigInt (Yrs decodes both to an integer, so a
  BigInt a number holds, `5n`, reads as 5), as NaN, the infinities,
  negatives, and non-numbers are; -0 reads as 0.
- **A rename keeps the whole entry** (its `created` and any field another
  writer stored) and sets only `name`; an unchanged entry writes nothing.
- **The removal that meets a rename and a value edit** follows Yrs's
  order of the remover's and the renamer's clients, the larger client id
  last, whichever device edited the value: the remover last keeps it
  removed; the renamer last brings it back with the new name and the
  edited value. A create meeting a removal of its derived id follows the
  creator's and the remover's order the same way (fixed-client tests in
  `src/crdt/property_ids/tests.rs`).
- **The by-id listing is oldest first**, in the projection's order
  (`created`, absent last, then id), so the server and the browser list a
  page's properties alike. Reading stays linear; the order adds a sort's
  comparisons, counted beside it in the test of `NFR-RELIABILITY-041`.
- **The names root is live from this package**: every document registers
  it, and on the server a change to it, a rename or an entry another
  writer leaves, flips `take_properties_changed` and the `properties`
  section change, as a change of `map:properties` does.
- **A create refuses** an empty name, a system key's, and one a property
  read on the page shows (`FR-PROP-100`), as a rename does for a name
  another property shows; a write by an id the page does not read is
  refused.

Settled with package 6a-3a (the core's page mode, dark: nothing declares
a page yet, so users see no change):

- **A document is a page by declaration.** `declare_page` names the page
  a copy is; its properties are read by id while it is declared and its
  `source` is no non-empty string, read from the document at each use and
  never kept, so a table row (a page with a `source`) stays by name
  (`FR-PROP-101`). A copy never declared reads by name, as before. The
  declaration survives a refused update's rebuild and the empty copy a
  panic leaves; a copy built from a stored state is declared by its
  loader (6a-3b, 6a-3c).
- **On a declared page the readers by name read the projection**:
  `get_properties`, the `properties` section, and the snapshot, which
  also lists the properties by id (`properties_by_id`, absent when
  empty). What is checked on an update is still the stored map; the
  projection keeps the system keys under their names, so the structural
  keys are refused there as before.
- **Writers by name refuse a user property** on a declared page:
  `set_property` and `remove_property` accept only `title`, `source`, and
  `path` there, and refuse any other name (`PropertyById`), so a writer not
  yet moved to ids fails loudly rather than writing a key no reader reads.
- **An automation writes a property by its name through the projection**:
  the name resolves to the oldest property carrying it, which is set or
  removed (a tombstone); a value for a name no property shows creates it
  under the id a create derives from the declared page, with the run's
  time as `created`, once however many writes of the run name it; a
  removal of a name none shows writes nothing. A run's later write of a
  name lands where its earlier ones left it: after a removal, in the next
  property carrying the name, or a new one. A name is trimmed as a
  property's is, so a system key padded with U+FEFF is that system key,
  written by name. Its inputs are read by name through the projection.
- **A declared page tells its own changes by name**, as the entries are
  told (DR-0066): it keeps the projection as it was when its changes were
  last taken in; a change of the names root only marks it touched, and the
  projection read again is compared with it, each name whose value
  differs recorded with its value before. So a rename is a change of both
  names, a removal of its name, and a name moving to an older property a
  change of that name. A value put back is compared with the projection
  now. Only a copy that records its own edits (a device's) keeps the
  view; a declared copy that does not (the server's) tells no property
  change, and a projection that cannot be read keeps the view as it was
  and tells nothing. The property changes a copy told before it was
  declared are dropped, not kept by name: they were told by stored key,
  and a loader declares a page before any write. Other documents keep the
  observer of each key.
- **The flag that the properties changed is read in the browser too**,
  by its workspace core; the section changes stay the server's.
- **The workspace core rebuilds a row's properties only when they
  changed**, or when an import replaced the row of a document it holds
  (its next update rebuilds it, whatever it changed): the structural keys
  (`content_type`, `folder`, `parent`), a blob's `referrers` and the
  metadata the server recorded of its bytes (for a blob only, so a page's
  removed `path` leaves its row), then the properties as the document
  reads them by name. This fix is live now: before, the merge only
  inserted, so a property removed or renamed by name stayed in the offline
  store's row. Declaring a page from its row's content type, when a
  document is created and when the core is restored, sits behind
  `pages_by_id`, off until package 6a-3c turns it on.
- **The browser's wrappers** (`wasm.ts`) make one call per value: the
  listing and the projection each come as one JSON string.

Settled with package 6a-3b (the adapters, dark: nothing declares a page
at runtime yet, so users see no change):

- **One constant switches pages to ids**: `PAGES_BY_ID` in
  `src/crdt/property_ids.rs`, off until 6a-3c turns it on. The server's
  repositories and the workspace core start from it (`pages_by_id`);
  a test turns it on for one repository (`with_pages_by_id`) or core of
  its own, never for the process, so the tests beside it keep their
  pages by name.
- **A loader declares from the row's content type**
  (`declare_from_row`): every `page` row, a table row included, whose
  `source` the core reads at each use and so keeps by name
  (`FR-PROP-101`); the row's `source` is not consulted, so the server,
  the memory repository, and the workspace core declare alike. The
  PostgreSQL load reads `properties->>'content_type'` beside the
  snapshot, in the same statement.
- **A loaded document is declared as its copy was**: `LoadedDocument`
  keeps the page its cached copy was declared, so the document a reader
  builds from its state (a section subscription, a `GetSection`) reads
  the projection as the cache does.
- **A batch declares from the properties a document is created with**,
  before the entry's update, so the listing is the projection the
  update writes by id; a copy keeps its source's state and so its ids
  (`FR-PROP-092`).
- **Every browser writer of a page's property by name goes through one
  helper** (`writePageProperty`, `removePageProperty` in
  `pagePropertyWrites.ts`): by name until the document reads its
  properties by id (`readsPropertiesById`, a new binding), then by id as
  an automation writes: the name resolves to the oldest property
  carrying it, which is set or removed (a tombstone), and a value for a
  name none shows creates one; `title`, `source`, and `path` stay by
  name, padded or not. The canvas writes an object's and a linked page's
  properties through it too.
- **A new table row writes `source` first**, in a statement of its own
  before any column (`writeTableRowProperties`): `Object.entries` lists
  an integer-like key such as `2024` first, which a row not yet holding
  its `source` would write by id.
- **A content type that changes declares the document again**: a REST
  change of `content_type` drops the server's cached copy, so its next
  use loads and declares it from its row as it is now (the memory
  repository drops its command copy); an import that changes a held
  document's content type rebuilds it in the workspace core from its
  state, declared as its row now says.
- **The browser knows the constant**: `pagesById()`, a WASM export of
  `PAGES_BY_ID`, so the demo declares a page it builds and writes its
  properties by id, as the server will read them.

Left for 6a-3c by 6a-3b (done with 6a-3c, below):

- **The panel's rename moves to `renameProperty`.** Until then a rename
  is a removal and a create (the panel writes the whole map), which on a
  declared page gives the property a new id (`FR-PROP-088`).
- **The browser's loaders declare a page** (`pageDocument.svelte.ts`,
  `documentSockets.ts`, and the copies built to read a page: duplicate,
  references, offline, canvas trash checks, view previews).
- **The list-document entries** (`checklistEntries`,
  `checklistEntryEditor`, `checklistItems`, `checklistPaste`) still write
  `done` and `checklist_label` by name; 6a-1b converts them first.

Settled with package 6a-3c (the switch: pages are read by id, and users
see it):

- **The switch is on**: `PAGES_BY_ID` is true. The server's loaders, its
  batch, and the browser's workspace core declare every `page` row; a test
  that needs pages by name turns it off for its own repository or core
  (`with_pages_by_id(false)`).
- **The browser declares a copy as the server does.** One module,
  `web/src/lib/api/pageDeclaration.ts`, declares a copy from its row's
  content type (`declareFromRow`, `loadedCopy`), taken from the rows the
  tab holds (`knowContentTypes`, set by `documents.svelte.ts`): the open
  page and its rollback copy, the writer copy of `withDocumentSocket`, the
  replicas and the content of a document made on the device, the listing
  an offline batch plans, and the copies built to read a page (duplicate,
  references, canvas trash checks, the offline dependency walk, view
  previews, a pasted table's rows and canvas objects). A copy is declared
  after its state is loaded, so its changes are told from that state. A
  new page is declared from the content type it was created with, since
  its row may not be in the tab's list yet. A copy is declared once
  (`declareFromRow` keeps the copies it declared); the open page and a
  writer copy built before their row was known are declared when it
  arrives, and the page is shown again. The local sections of a page
  (`snapshotFromState`, given the document's id) read it declared, so
  they give the projection by name, as the server's do.
- **The properties table works by id.** On a page read by id its rows are
  the core's listing by id, oldest first, keyed by id (drafts, the open
  row, and `data-property-*`), an entry with no name labelled "Unnamed
  property", never by its id (`FR-PROP-102`–`103`); a
  rename goes through `renameProperty`, a create through `createProperty`
  (the name trimmed by `trimPropertyName`, created at `Date.now()`), a
  value or a type through `setPropertyValue`, and a removal through
  `removePropertyById`; a name the page shows is refused with "That
  property already exists." before the core is asked, and the core's own
  refusal reads the same. A document not read by id (a table row opened
  as a page) keeps the table by name. An Enter that confirms an input
  method's composition adds, saves, and renames nothing (`isImeEnter`,
  `FR-PROP-104`). A title saved on a page read by id writes the title
  alone, never the tab's listing merged in, which may hold names from
  before the reset. A link to a property by name finds its row
  through the oldest property carrying the name until references move to
  ids (6a-4).
- **Wire 3**, its `schemaFingerprint.json` entry carrying wire 2's
  fingerprint (the layout changed, not the editor's schema), and the
  browser's workspace core snapshot at version 3, so a device's store
  built by name is discarded and imported again.
- **The reset** (h): a migration
  (`202612050002_page_properties_by_id.sql`) leaves a page's listing only
  its system keys, its next update writing the projection; a table row's
  (a page with a `source`) and every other document's listing keep their
  names; the documents' states are left as they are. The demo writes its
  pages' user properties by id (`FR-SEED-022`).
- **Accepted**: `FR-PROP-088`–`092`, `094`–`095`, `097`–`104` (`FR-PROP-101`
  amended: a table row and a canvas object are pages with a `source`;
  the reference clauses of `FR-PROP-088` and `FR-PROP-098` moved to
  `FR-PROP-093` and `FR-PROP-096`; `FR-PROP-102`–`104` new: the table's
  order, an unnamed property, and an IME-safe Enter),
  `FR-COLLAB-065`–`067`, `FR-COLLAB-070`–`074`, `NFR-RELIABILITY-040`–`041`,
  `FR-SEED-022`. The references by id (`FR-PROP-093`, `FR-PROP-096`,
  `FR-COLLAB-075`–`076`, `FR-COLLAB-078`) wait for 6a-4, and a header
  holding `value` (`FR-COLLAB-079`) for package 6.
- **Left as follow-ups** (none loses a write: each reads by name a page
  that only another copy writes):
  - `deepClone.ts` reads its root, rows, and parts undeclared; it writes
    only `title` and `source`, which a page keeps by name, and a copy keeps
    its source's ids (`FR-PROP-092`).
  - `offline.ts` builds undeclared copies to merge states
    (`mergedState`) and read mentions (`membersOfState`), neither of which
    reads properties.
  - The device's cached listing (`documents` in local storage) keeps a
    page's user properties by name until the server's listing replaces
    it; queued updates written by name before the bump are replayed and
    never read (j).
  - A refused rename or create is told by a notice, not on the field
    (`aria-invalid` with its message), as before this package.

Settled with package 6a-1a (linking a page from an entry removed):

- **6a-1 is split.** 6a-1a removes entries that point at a page and
  accepts `FR-CHECK-091`–`092`. The rest, checklists kept in a list
  document (`FR-CHECK-089`–`090`), is package 6a-1b: the user decided
  canvas checklist objects, which are list-document checklists, become
  entry blocks. Until then the list-document paths stay: the entry editor
  and its panel (a canvas checklist object's entries are pointed at their
  documents with them), document entries' subscriptions with their
  offline and redaction rules (`FR-CHECK-062`–`065`), and pasting into a
  list document.
- **A stored entry that points at a page reads as a plain entry** in the
  core's tolerant reader (`whole_block` and `read_entries_view` in
  `src/crdt.rs`): its `page`, in its record or as a field, is never read,
  so it shows, ticks, and runs in automations as an entry of the page, with
  its own tick and label where it holds them and empty where it does not.
  Hiding it instead would leave a row inside the checklist that nobody can
  see or remove. The page it pointed at is never read or written, and the
  stored `page` is left as it is, to go with the reset (h).
- **A copied entry that names a page** (a clipboard written before) pastes
  as a new entry from its copied label and tick, into a checklist of entry
  blocks or a list document; the `page` is ignored, so `FR-CHECK-077`,
  which acted only on it, is withdrawn.
- **The register of the pages entries pointed at** is no longer written;
  an entry left behind in it is harmless (a register can lag, DR-0060).

Settled with package 6a-1b (canvas checklist objects hold entry blocks; no
list documents):

- **The user decided** canvas checklists and canvas tables use blocks, as
  the page's own do. Canvas tables go with stage 3 (tables as blocks); this
  package does checklists.
- **Where the entries live.** In the canvas page's document, not the
  object's: a `checklist` block whose id is the object's document id, lying
  inside the canvas block, holds the object's entries as `entry` blocks
  inside it. DR-0060 puts what a block holds inside the block; every entry
  path (the checklist store and writers, the page's history, views, and
  package 5's `text:labels`) is bound to the page; and the object's own
  document is read by every viewer of the canvas only for its look. The
  object's value is `{ type: 'checklist' }` (`FR-CANVAS-182`). The core
  needs no change: a block inside the canvas block is no page block
  (`FR-COLLAB-036`), and removing the canvas removes its tree
  (`FR-COLLAB-037`).
- **Made lazily, merged by id.** A new object writes no block: its first
  entry is written with the checklist block, inside the canvas, in one
  update. Two first entries written at once make the same block under the
  same id, which merges into one (`FR-CANVAS-205`).
- **Removal is one step.** Taking the object off the canvas removes its
  checklist block's tree from the page, remembered whole, and the undo adds
  it back in one update, in the same step of the page's history as the
  object (`FR-CANVAS-203`). Labels stay fields until package 5, whose
  removal undo must bring labels back from the values remembered here.
- **Copies are re-keyed.** Duplicating an object and pasting a canvas copy
  the entries under the copy's id (new entry ids, in the copy's update);
  duplicating the page re-keys each canvas checklist block to its object's
  copy in the copied page's state (`FR-CANVAS-204`).
- **Reset, not converted.** A canvas checklist object stored naming a list
  document reads as `{ type: 'checklist' }` with no entries yet; a page's
  checklist block naming a list reads its entry blocks; the list documents
  and their entries' documents are left unread and unchanged
  (`FR-CHECK-090`), as the rest of DR-0068's reset (h). With them go the
  document entries' subscriptions with their offline and redaction rules
  (`FR-CHECK-062`–`065` withdrawn; an entry block is never redacted on its
  own, `FR-CHECK-093`), the entry editor and its panel, and pasting into a
  list document.
- **Automations** keep the stored handle of a list of other documents
  (`Handle::List { in_page: false }` in `planrs-automation`), which stored
  automations carry; the editor no longer offers one. A canvas checklist
  block is a checklist of the page to the core: a stored automation that
  names one, its list or an entry, already reads and runs on it, and its
  entries are among those a run of the page sees (`read_entries_view`,
  `misnamed_block`), also when the canvas no longer lists the object
  (`FR-CANVAS-203`). Only the automation editor's offering of canvas
  checklists waits for DR-0071's T-packages.

Settled with package 5 step 5b (the stored names as constants; no
behaviour change, the requirements stay proposed):

- **One module names what is stored.** `web/src/lib/editor/storedNames.ts`
  holds a constant per node, attribute and root name the editor stores,
  each still holding today's name, with the format name it becomes: the
  section `flowSection` (`section`), the widget `sectionWidget` (`widget`),
  the reference `documentReference` (`ref`) with `docId`, `docSection` and
  `docProperty` (`doc`, `section`, `property`), the mention `userMention`
  (`mention`) with `userId` (`user`), `paragraph` (`p`), `heading` (`h`),
  the alignment `textAlign` (`align`), and the body root `page-body`
  (`body`; `pageBody.ts` re-exports `PAGE_BODY_ROOT`). Every writer and
  reader of stored rich text names them through it: the schema's nodes,
  `virtualSections.ts`, `RichTextEditor.svelte`, `richTextClipboard.ts`,
  `sectionContent.ts`, `checklistList.ts`, `textAlign.ts`, and the
  automation expression field, which extends the same mention node.
  `schemaFit.ts` and `schemaFingerprint.ts` read names from the schema and
  named none. The core's mention reader names its constants the same way
  (`MENTION_NODE`, `MENTION_USER_ATTR` in `src/crdt.rs`). Step 5d changes
  only the values; the schema fingerprint is unchanged by 5b.
- **Left for 5d.** The section's `kind` values (`'heading'`, `'text'`),
  stored on the section and read by `virtualSections.ts`,
  `sectionContent.ts` and `RichTextEditor.svelte`, are 5d's decision with
  the section's `level`. Not stored editor names, and kept as literals: a
  block's `type` (`'heading'` in the page's block list, `viewPreviews.ts`,
  `PageSections.svelte`), the `nodes` option keys of
  `EditorSchemaOptions` and local variable names, the expression field's
  own `paragraph` (it stores text, not a tree), the library's own names
  (StarterKit's nodes and marks, overridden in 5d), DOM names
  (`dataset.sectionWidgetFrame`) and CSS classes. Tests, the core's test
  fixtures (`src/update_skim.rs`, `src/crdt.rs`), the format crate's `kind`
  values (`vocab.rs`, `canonical.rs`), comments and specs keep the literal
  names.

Settled with package 5 step 5c (the core's label readers and writers,
dark: nothing writes `text:labels` until 5d; no wire bump, the
requirements stay proposed):

- **The root.** `LABELS_ROOT` (`text:labels`) in `src/crdt.rs`: `label`
  elements naming their entry by `id`, each holding its rich text in one
  `doc`. The update skim knows no root by name and takes it by its kind,
  as every `text:` root (`src/update_skim.rs`'s test). The core makes the
  root in every document it builds, as it makes its other roots, to
  observe it; `MAX_ROOTS` is unchanged, but that root counts toward it, so
  a document holds one root fewer of its own content than before.
  Children are read as the bridge reads them (`children_of`), since
  `XmlFragment::children` stops at the first child that is no element and
  no text: a foreign client's value or map in the root, or in a label,
  hides no label and no `doc` after it.
- **Readers take a label from the root whenever it has one**, so they read
  as before while it is empty. An entry's label is the plain text
  (`planrs_richtext::plain_text`) of the first `label` naming it
  (`FR-CHECK-086`), its `doc` read tolerantly by the bridge; with none
  there, its field as today. `whole_block` (every block read: `block`,
  `blocks_inside`, the page's blocks, the snapshot) and `automation_inputs`
  read it so. A label with no `doc`, or one too deep to read, shows no
  text. The mention scan already read every `text:` root, the labels root
  among them.
- **A label in the root is plain text and never meets the HTML reader.**
  `automation_inputs` puts it in a run's values as read;
  `automation_field_value` and its `rich_text_to_plain` read only a label
  still in its field. A change of an entry's field is no change of what a
  run reads once the entry has a label in the root. The wasm
  `runAutomation` (the device's runner, for automations that use another
  document) is handed `whole_block`'s label by the web and cannot tell
  which source it came from; nothing writes the root before 5d, which reads
  the old field as literal text (`FR-CHECK-081`), after which no label goes
  through the HTML reader there either.
- **A label's change is tracked from a projection.** A deep observer of
  the labels root marks it touched; a copy that records its own edits keeps
  the plain text of every label (`label_view`, beside `entries_view`), and
  taking in its changes compares the two. Each entry whose label changed is
  told in `LocalChanges::labels` with the plain text it showed before
  (`None`: it had no label there, and a run reads its field's text, as the
  field's change tells it). It merges, prunes (a label put back as it was
  changed nothing), and reaches a `changed` trigger on the entry's `label`
  as a field's change does; a change of formatting alone is no change,
  since the plain text is compared. The web reads `fields` only; 5d reads
  `labels` there too.
- **Writers, behind `LABELS_IN_ROOT` (off; a test turns it on per
  thread).** An automation's write of a label is plain text over it
  (`write_plain`): only the changed range is touched, and the bold outside
  it stays. The label is made with an empty `doc` when the entry has none,
  and the field is removed in the same update (`FR-CHECK-081`). The text it
  already shows writes nothing, and a label holding what the format does
  not list refuses the write before anything is written (`FR-CHECK-083`).
  An added entry gets its label in the same update (`FR-CHECK-085`): the
  text its `label` names as plain text, in place of the field, or, naming
  none, an empty `doc` (the `labels-label` fixture's empty label). An entry
  added under an id the root already has a label for takes that label (its
  text written over it, or the label kept when it names none; no second
  label is made), and one naming text over a label the format does not
  list is refused before anything is written (`adds_labels`).
  Removing blocks removes every label naming them in the same transaction
  (`remove_in`, `FR-CHECK-080`), each run of adjacent labels at once; this
  runs unflagged, since there is nothing to remove before 5d.
- **Bridge writes are guarded as `apply_update`.** A write that may write a
  label (an automation run writing one; an add of an entry the document
  does not show yet, with the flag on) first takes in the copy's own
  changes, holds its transaction in `ManuallyDrop`, and runs whole in
  `catch_unwind`, so a panic anywhere in it, not only in the bridge,
  commits nothing. On a panic or an error the transaction is left behind,
  never committed, and the document rebuilt from its state before the
  write, keeping the copy's local changes, views, page, and update
  recorder (`rebuild_keeping`, which `apply_update`'s refusal now shares).
  The whole write is refused: an automation run's other writes are not
  kept. Any other write runs in a plain transaction as before, which a
  panic commits as it unwinds, so no write lock is ever left held. The
  state is encoded only for a guarded write.
- **Left for 5d.** Flipping `LABELS_IN_ROOT`; a block's other writers of
  `label` (`set_block_fields`, `patch_block`, a retype to or from an entry)
  still write the field, which a label in the root hides; the web's
  readers of `LocalChanges::labels`; the undo re-add of an entry with its
  label's rich text (the add takes plain text). An old client that sets an
  entry's field concurrently with its first edit into the root leaves that
  field as an orphan no reader takes while the label is in the root.
- **Costs, for 5e to measure.** The labels root's projection reads every
  label on each change taken in, and `blocks_inside` and `get_page_blocks`
  read every label on each call; a lookup of one label (`label_element`)
  lists the root's children once; a removal costs one Yrs call per run of
  adjacent labels, so a scattered removal of k labels is O(k·n); a guarded
  write encodes the whole state first.
- **Evidence:** `src/crdt.rs`'s tests from
  `a_label_is_read_from_the_labels_root_and_the_field_otherwise` to
  `a_mention_in_a_root_label_is_found`, the guard's
  (`a_panic_in_an_unguarded_write_leaves_the_document_usable`,
  `a_panic_in_a_guarded_add_discards_it`,
  `a_discarded_write_keeps_the_copys_own_state`), and every earlier test
  unchanged with the flag off.

Settled with package 5 step 5d-1 (the web's half of the labels, dark: every
change below holds only while `LABELS_IN_ROOT` does, and the switch stays
off; no wire bump; the requirements stay proposed):

- **The switch.** `labelsInRoot()` in `wasm.ts` reads the core's
  `LABELS_IN_ROOT` (the wasm export `labelsInRoot`, as `pagesById`).
  `setLabelsInRootForTests` turns it on for a test, in the core's writers too
  (an atomic the wasm build alone reads, beside the Rust tests' per-thread
  override); it ships in the bundle while the switch is dark, and 5d-2
  deletes it. 5d-2 flips the switch together with the schema rename, in one
  merge: until the editor's names are the format's, a label the core writes
  (`p`, `b`) is content the editor's schema does not hold, so the misfit
  check would show it read-only (FR-EDITOR-048), and the tests here write
  labels with the editor's names.
- **The core's calls for the web.** `label_rich_text` (`labelRichText`)
  gives an entry's label as its XML text form, read tolerantly; an add's
  `NewBlock.label` takes that form back and writes it through the bridge's
  `write_tree` (no longer dead code) over the entry's label, in place of its
  `label` field; text that is no `<rich-text v="1">` document is plain
  text. `write_entry_label` (`writeEntryLabel`) writes a shown entry's label
  into the root and removes its field in one guarded update, refused while
  the switch is off and, with nothing written, over a label the format does
  not list (FR-CHECK-083). A label an undo puts back is a new element
  appended to the root, not put at its old place: no reader reads the
  root's order but to find the first label naming an entry.
- **The label editor binds the label's `doc`.** `entryLabels.svelte.ts`
  reads the root as the core does (the first `label` with a non-empty string
  `id` naming the entry, FR-CHECK-086; anything else skipped), reactively:
  a lookup is read again when a child of the root, or a label's own
  children or attributes, change, never for typing. `ChecklistRowContent`
  binds that label's `doc` (`CollaborationConfig.fragment`, Collaboration's
  `fragment` option), keyed by the element, so a removal or a first label
  arriving remounts the editor (FR-CHECK-082, FR-CHECK-086). The editor
  checks only what the `doc` holds against its schema, seeds nothing into
  it, makes no root, and never binds `text:checklist:<id>` (FR-CHECK-084);
  nothing is saved on blur (FR-CHECK-087). The browser showed that a
  removal is not enough by itself: before the row unmounts, the blur of the
  editor losing its DOM is a transaction, on which the binding writes what
  the editor shows into the removed element. The editor therefore sees its
  element removed (`beforeObserverCalls`, before the binding's observer)
  and takes no transaction from then on (`BoundUnitGuard`).
- **A label still in its field (FR-CHECK-081).** The row shows the field's
  characters as one literal paragraph, unbound. Its first edit, reported
  once an IME composition ends (`onedit`), hands the editor's content as the
  XML text form (`entryLabelXml`: its ProseMirror JSON read as the format
  reads it) to `saveChecklistLabel`, which writes it through
  `writeEntryLabel` in one update and one step of the page's history whose
  undo writes back the text the field showed; the row then binds the label
  and its editor goes on at the caret (`initialSelection`, through
  Collaboration's own `onFirstRender` option, which overrides
  `ySyncOptions.onFirstRender`). Until the rename the editor's names are
  not the format's, and `conform` reads them as their text: formatting typed
  during that first edit is dropped (the field held literal text, so only
  that edit's formatting goes). With the switch on, `saveChecklistLabel`
  writes nothing that is not that form: a blur's HTML, and a cut's trim,
  which the label's editor already wrote into the label (or, for a field,
  its first edit).
- **The page's history (the spike's arrangement).**
  `holdLabelsInPageHistory` adds the labels root to the scope of the manager
  Tiptap's undo plugin made for the page editor and wraps its
  `captureTransaction`: a transaction whose every change lies inside a label
  is not taken; the plugin's rule still refuses what it refused. Label
  editors keep their own managers. Typing so skipped is an edit of this
  tab, so it clears the page manager's redo stack, as a captured step would,
  and tells `trackHistory`, whose next reading would otherwise take the
  page's next step for a redo. The page editor writes inside no existing
  label; its cross-section deletion removes its blocks' labels in its own
  transaction (`removePageBlockTrees`, mirroring `remove_labels`) and tells
  `trackHistory` after it, as a label-only step needs. That removal runs
  whatever the switch says, as the core's does; it removes nothing while no
  label exists, and leaves a document with no labels root without one.
- **A removal's undo puts the labels back.** `writeEntryChecklist`
  remembers each removed entry's label (`readLabelRichText`) beside the
  entry (`knownEntryBlocks`), and the undo's add hands it back
  (`NewPageBlock.label`); a canvas checklist object's removal (6a-1b) reads
  each entry's label into the blocks it puts back (`blockTree`). Both are
  one update of the core, under `REMOTE_ORIGIN` in the editor's replica, so
  no manager takes them; their steps are the page history's.
- **The spike's file** is gone: its four pins of library behaviour are in
  `RichTextEditor.roots.collab.test.ts`, beside the tests of
  `holdLabelsInPageHistory`.
- **Costs, for 5e to measure.** One module counter is bumped by any change
  of a labels root's children, and every row's lookup then reads the root's
  children again: an added or removed label costs O(rows × labels); typing
  costs none. `writeEntryChecklist` and `blockTree` read a label's tree per
  removed entry.
- **Left for 5d-2.** Flipping the switch with the schema rename; deleting
  `setLabelsInRootForTests`; the web's readers of `LocalChanges::labels`; a
  block's other writers of `label` (5c's list); a paste's redo, which adds
  its entries from their plain labels.
- **Evidence:** `labelsInRoot.test.ts`; `src/crdt.rs`'s
  `the_labels_switch_is_off_until_5d_2`,
  `an_entry_put_back_takes_its_label_s_rich_text`,
  `an_entry_added_with_a_label_writes_it_only_while_the_switch_holds`, and
  `writing_an_entry_label_moves_it_from_its_field_in_one_update`;
  `entryLabels.test.ts`, `ChecklistBlock.labels.test.ts`,
  `RichTextEditor.roots.collab.test.ts`, `checklistEntryBlocks.test.ts`
  ("labels in text:labels"), `canvas.svelte.test.ts` (a checklist object's
  labels put back); the browser's `ChecklistBlock.focus.browser.test.ts`,
  `ChecklistBlock.resilience.browser.test.ts`, and
  `ChecklistBlock.clipboard.browser.test.ts`; every earlier test unchanged
  with the switch off.

Settled with package 5 step 5d-2 (the flip: the names, the labels, the
wire bump, the freeze, the conformance tests, the reseed, and row 5's
requirements accepted; 5e measures):

- **The user's decision: legacy data is reseeded.** Nothing stored before
  this package is read or kept readable: no old label field read
  literally, no first edit moving it into the root, no special handling of
  old per-entry label roots or of a body in `text:page-body`, and no layout
  manifest unless the final design needs one. `FR-CHECK-081`,
  `FR-CHECK-084`, `FR-COLLAB-051`, `FR-SECTION-123`, and `FR-SECTION-126`
  are withdrawn ("legacy data is reseeded"), with the rows of the table in
  (h) and the replay rows of (j) that describe them; package 5's and 8's
  rows above no longer accept them. What a member can write today is still
  read tolerantly (g).
- **The names are the format's.** `storedNames.ts` holds the format's
  names, `storedNames.test.ts` holds them to `names.json` and to the core's
  `MENTION_NODE`, `MENTION_USER_ATTR`, `BODY_ROOT` (`text:body`), and
  `LABELS_ROOT`. Tiptap's nodes and marks are renamed in
  `formatExtensions.ts`, each library string that names a node overridden
  (a list item's content, the lists' item type, the list keymaps, the
  heading's and the code block's fall back to `p`, the node after a rule,
  the undo plugin's protected nodes through `yUndoOptions`); the link
  declares only `href` and `title` (`target` and `rel` are rendered, never
  stored), the colour is a `color` mark holding `value`, and a code block's
  language is `lang`. Marks are declared in the format's order. The
  section's `kind` stays `text` or `heading`, as `names.json` already
  pins it; the section holds no `level`, a heading's level is its `h`'s
  (1 to 6, 1 when absent; the writer is offered 1 to 3, and 4 to 6 are
  shown as stored), and a heading block made from its record writes its
  `h` with the record's level, 2 when the record holds none, until package
  8 drops the record's copy. A `ref` carries `path` in the editor's schema
  already (stored as written, offered by no command until 6a-4).
- **Constraints lenient on read, checked where the editor writes.** The
  format's constraints are the schema's `validate` functions
  (`formatConstraints.ts`). ProseMirror runs `validate` whenever it builds
  a node or mark from given attributes, and y-tiptap builds every node it
  reads from the shared document so: enforced there, a stored value
  outside its constraints would make the binding report or delete the unit
  (`formatSchema.test.ts` pins it). So the constraints are enforced only in
  `strictAttributes`: by the misfit check (`schemaFit.ts`, which now also
  reports a known value outside its constraints, contained as (c) says),
  by the editor's write check (`formatWriteCheck.ts`, which logs a
  transaction the format does not hold and repairs out-of-range values or
  drops unrepairable marks in the same transaction in the app, while throwing
  under `test/setup.ts` and `test/browser-setup.ts`, `FR-EDITOR-069`), by
  mention/reference insertion stripping XML-forbidden characters
  (`withoutForbidden` in `RichTextEditor.svelte`, `FR-EDITOR-069`), and by the
  tests (`formatSchema.test.ts`, `RichTextEditor.test.ts`).
- **Paste under the format's names (`FR-EDITOR-070`).** `formatExtensions.ts`
  (`FormatOrderedList`, `FormatCodeBlock`) converts plain-text numeric,
  alphabetic (including ambiguous opening markers such as `c. one\nd. two`),
  and Roman ordered lists (when not overridden by HTML), CSS
  `list-style-type` ordered lists, and VS Code `vscode-editor-data` code
  pastes directly into `ol` (`start`/`type`) and `pre` (`lang`) nodes within
  the format's constraints, leaving code blocks, heading sections, and
  cross-section selections unchanged (`formatPaste.test.ts`).
- **Labels live only in `text:labels`.** `LABELS_IN_ROOT` and its test
  switches are gone, with `write_entry_label`, the web's first-edit path
  (`onedit`, `initialSelection`, the literal row, `saveChecklistLabel`), and
  the HTML readers `rich_text_to_plain`, `plain_to_rich_text`, and
  `mentioned_in_html`. `whole_block` and an automation read an entry's label
  only from the root, empty when it has none; a field named `label` is
  never read nor stored. A write of an entry's `label` as a field
  (`set_block_fields`, `set_blocks_fields`, `patch_block`, a `set_block` of a
  shown entry) writes plain text over its label, `null` an empty one, and a
  value that is no text changes nothing (`FR-CHECK-100`). Retyping a shown
  block **to** `"entry"` without naming `label` ensures its label `doc` exists
  in `text:labels` (`ensure_label_doc` in `patch_block` and `write_block`) so
  it is editable rather than read-only (`FR-CHECK-099`), while retyping **from**
  `"entry"` removes its label, as its fields go (`FR-COLLAB-042`). Mentions
  are read from `text:body`, `text:labels`, and structured values only
  (`FR-COLLAB-039`, amended).
- **The row.** A row whose label is bound edits it; one with nothing to
  bind (a view of another page, a page whose document is not open, an
  entry another client left with no label) shows the label's plain text
  read-only, so nothing typed is dropped (`FR-CHECK-099`). The 5d-1
  review's obligations: a label's binding carries no page-wide block, so
  one misfit label blocks that label only (2); an editor whose bound label
  was removed takes no change of whether it is editable (5); the
  single-line Enter leaves an IME's confirming Enter alone (`isComposing`,
  229); obligations 1 (`takeover`) and 3 (the first edit's undo) went with
  the first-edit path, and 4 is the read-only row.
- **Wire 6.** The layout changed (the body root, the vocabulary, the
  labels), so the wire version is raised to 6 (above wire 5 on `main`;
  `websocket.protocol`, `make wire`, the vectors), `schemaFingerprint.json`
  records the editor's new schema under wire 6, and the browser's workspace
  core snapshot is version 4 (`CORE_SNAPSHOT_VERSION`), so a device's cached
  documents of the old layout are discarded and fetched again rather than
  read. No layout manifest is added: (j)'s manifest served reading old
  layouts, which the reseed makes moot.
- **The freeze.** `scripts/check-fixtures.sh` is append-only by default
  (`append_only=1`; `FIXTURES_APPEND_ONLY=0` turns it off for a local run
  only), and its test runs the default. The CI docs job fetches `origin/main`
  and names it the base (`FIXTURES_BASE`). Only the rich-text directories
  are frozen: the expression format's (DR-0074) stay changeable until its
  package E4.
- **Conformance.** `formatConformance.test.ts`: every canonical value
  fixture loaded from its ProseMirror JSON is stored as exactly its
  `.stored.json`; an editor bound to each stored tree writes nothing and
  shows it; the commands, an input rule, a paste, and a remote re-sync each
  leave a tree `is_canonical_v1` accepts; and the list keys, the undo's
  protected `p`, the link, the colour, and the alignment are pinned. The
  web parity test (`richTextFixtures.test.ts`) checks the fixtures against
  the editor's own schema, which carries every element, attribute, and mark
  of `names.json` with its constraint, and no attribute of its own. Every
  editor transaction of both test suites (jsdom and the browser) is checked
  against the format's constraints by the write check, a misfit throwing;
  the core's `is_canonical_v1` runs in the conformance test's edit path
  rather than after every transaction of the browser suite, which would
  need each editor's tree read back from Yjs on every step.
- **Format details the conformance found.** A link's `href` is any string
  (`names.json` pins only its type), so an empty address is a link to none.
  The editor's lists hold at least one item, as ProseMirror's do, while the
  format reads an empty `ul` or `ol` (`li*`) that no writer stores. An
  empty value is no editor's document (an editor holds a block), so the
  load and bound paths skip it and the parity test compares only its JSON.
- **A link's address is never drawn live when it would run something.**
  Since any string is stored, the link's `renderHTML` blanks an address the
  allowlist refuses (`javascript:`, `data:`, `vbscript:`), and every reader
  that draws stored rich text draws it through the editor's schema: the
  editor, the HTML it hands on, and a read-only view (`linkAddress.test.ts`).
  A click opens only what `safeLinkHref` allows, and the link popup only
  `http`/`https` (`linkHref`).
- **The demo.** Its entries hold their labels as plain text, which the
  core's add writes into each page's `text:labels` and no field
  (`FR-SEED-019`, `demoWorkspace.test.ts`).
- **The web's readers and writers of the labels.** The JavaScript copy reads
  an entry's label from `text:labels` through the core's reader
  (`entryLabelReader`, scanning `text:labels` once per `shownBlocksInside`
  pass and reading each entry's label through WASM once), the editor's add
  writes it there (`addEntryLabel`), and the device's automation runner takes
  a label's value before a change from `LocalChanges::labels`. For entry
  creation, checklist paste, view unlink, page clipboard, canvas copy, and
  deep clone, `entryLabelXml.ts` (`entryLabelPayload`, `clipboardEntryNewBlocks`)
  turns HTML or plain text into canonical `<rich-text v="1">` XML
  (`NewPageBlock.label`), `addPageBlocks` writes it into `text:labels` via
  `writeEntryLabelContent` (and drops stale fields/labels on retype via
  `dropRetypedFields`), and `rememberEntryBlock` / `viewSourceLabelRichText`
  capture `readLabelRichText` before removal so formatting survives undo and
  redo (`FR-CHECK-080`, `FR-CHECK-085`). `loadEntryChecklistPreview` in
  `viewPreviews.ts` trims already-plain `entry.label` directly (`viewPreviews.test.ts`).
- **Left for 5e.** The JavaScript copy scans the labels root once per
  `shownBlocksInside` pass and reads each entry's label through the WASM
  reader once (`entryLabelReader`); measure that WASM reader cost beside
  the labels' other costs. Before the WASM module loads, that reader gives
  an empty label: a bound row shows its label from Yjs and needs no WASM,
  and a row with nothing to bind is read-only, so an empty label is never
  written; 5e confirms the module loads before any checklist draws in
  every entry path. The size note above is re-measured on the final main.
- **Follow-up.** The contents panel stays `h1`–`h3` (`FR-SECTION-013`), so a
  stored heading of level 4 to 6 is not listed there.
- **Evidence:** `formatConformance.test.ts`, `formatPaste.test.ts`,
  `linkAddress.test.ts`, `richTextFixtures.test.ts`, `demoWorkspace.test.ts`,
  `entryLabels.test.ts`, `storedNames.test.ts`, `formatSchema.test.ts`,
  `RichTextEditor.test.ts`, `RichTextEditor.labels.test.ts`,
  `ChecklistBlock.labels.test.ts`, `checklistEntryBlocks.test.ts` ("labels
  in text:labels"), `pageBlocks.test.ts`, `checklistPaste.test.ts`,
  `checklistPaste.undo.browser.test.ts`, `canvas.svelte.test.ts`,
  `deepClone.test.ts`, `viewPreviews.test.ts`, `test/setup.ts`,
  `test/browser-setup.ts`, and
  `src/crdt.rs`'s `a_label_written_as_a_field_is_written_over_the_label`,
  `set_blocks_fields_routes_entry_labels_to_root_and_row_label_columns_to_fields`,
  `retyping_a_block_drops_its_old_fields`,
  `retyping_a_block_to_entry_without_label_ensures_its_label_doc`,
  `the_stored_names_the_core_reads_are_the_formats`,
  `mentions_are_read_only_from_the_body_and_the_labels`,
  `a_label_is_read_from_the_labels_root_only`, and
  `a_mention_in_an_entrys_label_tags_the_member`.

## Consequences

- **Positive** — The stored representation no longer depends on an editor:
  a Tiptap upgrade or a different editor is an adapter change checked by
  fixtures, and old documents stay valid. One parser in one language reads
  plain text, mentions, and references the same on the server, in WASM, and
  in every view. Each text has one source, so nothing drifts and no fill
  races. Concurrent edits to different items of a list or dictionary, and
  to different words of a label, both stay. Updates shrink to the change,
  and roots stop growing with entries and values.
- **Negative** — Every stored body and label is left behind: because the
  body root and its containers are renamed (`text:page-body` → `text:body`,
  `flowSection` → `section`, `sectionWidget` → `widget`), a page stored
  before shows its text and heading blocks empty (after package 8; until
  then the fill brings back its HTML copy) instead of the reload notice of
  FR-EDITOR-048, its old root stays in memory unread, and the demo is
  reseeded. Moving a heading's level to its `h` changes the editor's
  heading commands and every reader of a level. Renaming the editor's schema touches
  about ninety references in nine files and the library strings that name
  nodes, and a missed library default fails silently (a list keymap that
  looks for `listItem`, an undo filter protecting `paragraph`); the rename
  package must test list keys, undo protection, colour, and alignment.
  Renaming a dictionary key is a removal and an insertion: when one person
  renames a key while another changes its value, the renamed entry shows
  with the value it had, and the other person's change stays stored under
  the old key but is not shown, because the rename removed the old key's
  place in the order list; it is lost to readers. Updates queued offline under an old layout and replayed
  after a bump lose their text written into `text:page-body`, a record's
  `value`, or a label root (j). Composing compound values on every applied update costs time
  the browser and the offline store pay. Containment makes a page's text
  read-only until a writer repairs a misfit section, and Repair flattens
  that section to plain text. Properties stored before package 6a are reset
  too: a page's user properties stop showing (its system keys stay),
  references to a property by name read as missing, an entry that points
  at a page reads as a plain entry, and an entry can no longer link a
  page. A property's id derived from its name
  merges two creates of one name, and also an offline create with a
  property renamed away from that name on a device it has not met; its
  name, header, and scalar value are then one device's by Yjs's order of
  clients, not the later write (l). Removing a property leaves a tombstone,
  so creating its name again makes a new property and references to the
  removed one stay missing; a removal that meets a rename and a value
  edit, from one device or two, can lose to them, as it can to a create
  of the name by a device that had not seen the removed property (l). The properties of documents other
  than pages keep their names until DR-0060 stages 3–4.
  Four wire version bumps (packages 5, 6, 6a, and 8), each reloading open
  tabs.
- **Invariants** — The stored tree uses only the vocabulary of `names.json`
  and stores no library-specific name, attribute, or key
  (`FR-COLLAB-043`, `FR-COLLAB-052`); each text has one source
  (`FR-COLLAB-044`, `FR-COLLAB-061`); derived values come from the tree (`FR-COLLAB-045`); a
  value equal to the stored one writes nothing and a change writes only
  itself (`FR-COLLAB-048`, `NFR-RELIABILITY-033`); unknown content is never
  deleted by a diff (`FR-COLLAB-050`) and never blocks a page
  (`FR-COLLAB-053`, `FR-EDITOR-058`, `FR-CHECK-083`); a property is
  stored and referred to by its id, its name apart (`FR-COLLAB-065`,
  `FR-PROP-088`, `FR-PROP-093`); the core never stops
  for any input (`NFR-RELIABILITY-031`, `NFR-RELIABILITY-036`); the roots of a document do not grow with its
  values (`NFR-RELIABILITY-035`); the fixtures on `main` never change.
- **Follow-up** — Typed (monomorphic) lists, record schemas, and typed
  dictionaries are out of scope. Frozen encoded whole-document fixtures wait
  for DR-0060 stage 4. A sweep of `label` elements and value paths no block
  or header names. Each package updates the status lines of the records it
  amends when it lands: DR-0019 (the body root and its fill), DR-0049 (the
  alignment attribute is `align`), DR-0061 (mentions are `mention`
  elements), DR-0058, DR-0060, and DR-0067.

## Alternatives considered

- **Editor names at rest, with a name table in the core** — the XML text
  form would use short names and storage Tiptap's. Smaller, and every stored
  body would have stayed readable, but storage would keep the library's
  names, defaults, and attribute shapes, so replacing or upgrading the
  editor would still mean converting documents: the goal this record exists
  for.
- **A custom binding instead of y-tiptap** — full control of what is
  written, at the cost of a binding to write and maintain. Configuration
  appears enough; the conformance fixtures tell, and the custom binding
  remains the fallback.
- **A root per value or per label** — the simplest binding, but roots are
  never freed and capped, so documents with many entries or values would
  approach the cap, and nothing would let them recover.
- **Keep HTML with one shared sanitizer** — one sanitizer in two languages
  is still two parsers of an open language, HTML's ambiguity stays in
  storage, and it keeps two sources per text.
- **Whole-value automation writes** — simple, and what runs today, but a
  concurrent edit of another item is lost and each write leaves tombstones
  the size of the value.
- **List and dictionary items as blocks (DR-0060 stage 7)** — reuses the
  block machinery, but a block is a record plus its fields, its parent, and
  its place, for a value of a few bytes; path keys in one map are smaller,
  and a dictionary's key is its identity, so two people adding one key
  converge on one entry.

## Implementation packages

Each lands by itself, reviewed and gated, and leaves the product working.
A requirement is accepted by exactly one package; one that spanned several
was split so that each part is accepted where it becomes true.

| # | Package | Raises the wire version | Requirements accepted |
| --- | --- | --- | --- |
| 0 | This record, its proposed requirements, and the index rows | no | — |
| 1 | Crate `planrs-richtext`: the tree, the total, bounded parser (`MAX_FIELD_BYTES`, `MAX_TYPE_DEPTH`, literal text unless `<rich-text v="1">`), the canonical serializer, plain text, mentions, references, ProseMirror JSON both ways, and the diff of rich and plain text; unknown content per (g); unit tests and seeded never-panic and round-trip tests (the xorshift generator of `crates/planrs-automation/tests/robustness.rs`) | no | `NFR-RELIABILITY-032` |
| 2 | The fixtures (with the coverage of (i)), `names.json`, the hash manifest, and `scripts/check-fixtures.sh` called from `scripts/check-specs.sh`; the manifest is not yet append-only. Before the fixtures are written, the crate's vocabulary gives `ref` its `path` attribute (a), so `names.json` lists it and states that `property` holds a property id; the crate's `Reference` carries `path`, and `references()` gives each distinct page, block, property, and path once | no | `FR-COLLAB-069`, `FR-COLLAB-077` |
| 3 | WASM exports (`mod wasm` in `src/crdt.rs`, `web/src/lib/api/wasm.ts`), `is_canonical_v1` among them, and web parity: every fixture through WASM, and the JSON it gives passes a ProseMirror schema built from `names.json` (the editor names its nodes as Tiptap does until package 5, so its own schema cannot read the format's JSON yet) | no | — |
| 4 | The Yrs bridge moved to package 4a, which lands before 5. Containment and Repair (c), on that bridge: the misfit check per bound unit before binding and on remote changes; a misfit label read-only as its plain text; a misfit body section making the page's text read-only with Repair; the core's Repair write; FR-EDITOR-048's page-wide block replaced | no | `FR-COLLAB-053`, `FR-EDITOR-058`, `FR-CHECK-083` |
| 4a | The Yrs bridge, split out of package 4 to land before package 5, which needs it; dark until then: a stored tree read from Yrs into the crate's tree as `from_stored_json` reads one (numbers as JavaScript holds them, a value nested past 127 levels not read; the JSON-text bound is the text exports' and checked first by them, while the bridge applies only the 127 rule, with a walk of its own), strictly or tolerantly; the crate's edits, a replacement tree, or plain text over rich text written in one transaction, all checked before the first change (see "Settled with package 4a") | no | — |
| 5 | The schema rename and the labels, together (h), after the spike below: the editor's nodes, marks, and attributes renamed to the format (c), library strings overridden, the link mark declaring only `href` and `title`; the body root `text:page-body` → `text:body` and the containers `flowSection` → `section`, `sectionWidget` → `widget`; the section loses `level`, heading commands write only the `h`, and readers of a heading's level (`sectionContent.ts`, `pageHeadings.ts`, `viewPreviews.ts`, the core) read the `h`; the readers by editor name in Rust and TypeScript (`src/crdt.rs`, `sectionContent.ts`, `schemaFit.ts`) changed; write-time constraint repair/logging in the app and throwing in both test setups (`formatWriteCheck.ts`, `formatConstraints.ts`, `test/setup.ts`, `test/browser-setup.ts`) plus forbidden XML char stripping on mention/ref insertion (`FR-EDITOR-069`), and plain-text/CSS/VS Code paste under format names (`formatExtensions.ts`, `formatPaste.test.ts`, `FR-EDITOR-070`). Labels in `text:labels`: the label editor binds the `doc`, no save on blur, the row keyed by its element, row without a bound label shown read-only (`FR-CHECK-099`), `set_block_fields`/`set_blocks_fields`/`patch_block`/`set_block` label field writes routed to `text:labels` (`FR-CHECK-100`), retype to/from `"entry"` handled, old HTML readers (`rich_text_to_plain`, `plain_to_rich_text`, `mentioned_in_html`) deleted (`mentioned_members` reads `text:body` and `text:labels` directly); `whole_block` gives the plain `label` from the tree; an automation reads a label from the tree and writes it as plain text over rich text (`automation_field_value` and `write_automation_properties` in `src/crdt.rs`, `LocalChanges::labels` in `automationRunner.ts`), and `FR-AUTO-040` changes for that. Conformance tests over the fixtures, load and edit path (`is_canonical_v1` in `formatConformance.test.ts`), `formatWriteCheck.ts` on every editor transaction in both test suites, the web parity test's schema check (`richTextFixtures.test.ts`) swapped from the schema built from `names.json` to the editor's (`editorSchemaExtensions`), tests of list keys, undo protection, colour, and alignment, and legacy data reseeded (withdrawing `FR-CHECK-081`, `084`, `FR-COLLAB-051`, `FR-SECTION-123`, `126`); the manifest becomes append-only; demo reseeded | yes (wire 6, snapshot 4) | `FR-COLLAB-043`–`046`, `FR-COLLAB-049`–`050`, `FR-COLLAB-052`, `FR-COLLAB-060`, `FR-COLLAB-063`–`064`, `NFR-RELIABILITY-031`, `FR-CHECK-079`–`080`, `FR-CHECK-082`, `FR-CHECK-085`–`088`, `FR-CHECK-099`–`100`, `FR-CHECK-069` (amended, the spike below), `FR-SECTION-125`, `FR-EDITOR-052`–`056`, `FR-EDITOR-059`, `FR-EDITOR-069`–`070`, `FR-WS-017`, `FR-SEED-019` |
| 6 | Dictionaries and lists in `map:values` and `list:value-order`; `set_property` diffs; `get_properties` composes (a compound header loses `value`); `take_properties_changed` fires on the new roots; the property editor writes through the diff; demo (`demoWorkspace.ts`) | yes | `FR-COLLAB-047`–`048`, `FR-COLLAB-054`–`056`, `FR-COLLAB-058`–`059`, `FR-COLLAB-079`, `NFR-RELIABILITY-033`–`039`, `FR-PROP-080`–`084`, `FR-PROP-086`, `FR-SEED-020` |
| 6a | Properties of pages by id (l), landing before 6 or with it (no release between them) and before the value-chips record's package 3 (DR-0070): the root `map:property-names`; a page's user property, its header, and its value paths keyed by its id; the id derived from the page and the name (the frozen namespace and byte form, with their fixture) or drawn when taken; a create in one update, a removal in one update leaving a tombstone; the core's API by id (`get_properties`, create, rename, value write, removal) in `src/crdt.rs`, `mod wasm`, and `wasm.ts`; the properties panel by id, refusing a name the page shows; `ref.property` resolved as an id with its `path`; a table cell linked to a page's property by its id; the by-name projection for the server's properties column and the offline GraphQL store (`crates/planrs-local-graphql`), one rule in both; duplicating a page keeps property ids; checklist entries plain blocks, linking a page from an entry removed (d, package 6a-1a below), and canvas checklist objects holding entry blocks with list documents unread (d, package 6a-1b); a page's user properties, references, and cells by name left unread (h); demo reseeded | yes | `FR-PROP-088`–`101`, `FR-COLLAB-065`–`067`, `FR-COLLAB-070`–`076`, `FR-COLLAB-078`, `FR-CHECK-091`–`092` (6a-1a), `NFR-RELIABILITY-040`–`041`; `FR-CHECK-089`–`090`, `FR-CHECK-093`, `FR-CANVAS-203`–`205` (6a-1b) |
| 7 | Automation writes of values carry a path and an append flag and are diffed by the core (`crates/planrs-automation/src/run.rs`, `values.rs`, `write_automation_properties` in `src/crdt.rs`, `automationRunner.ts`), with their `FR-AUTO` requirement | no | — (its `FR-AUTO` requirement is added then) |
| 8 | Bodies with one source: no record `value` or `level` (a heading's level already lives on its `h` since package 5), the core writes the `section` when a text block is added, the fill and `map:collab` removed (`mentioned_members` in `src/crdt.rs` already reads `text:body` and `text:labels` and `rich_text_to_plain`, `plain_to_rich_text`, and `mentioned_in_html` were deleted in package 5 step 5d-2). The riskiest package (the structure reconciliation of DR-0019 and DR-0026); lands last of the layout changes | yes | `FR-COLLAB-061`–`062`, `FR-SECTION-122`, `FR-EDITOR-057`, `FR-SEED-021` |
| 9 | Sweep: `normalizeRichText` and the HTML branches removed; references from the core; final reseed | no | `FR-SECTION-124` |

**Open items from the crate's review**, left for a later package (each
costs a write or time, never content):

- A write that hands back what was read, over a stored `li` outside a
  list that holds several blocks, is not a no-op: the `li` reads as its
  blocks, one unit aligned against several (`diff_blocks` in `diff.rs`),
  so the diff replaces it with them. The value read stays the same.
- Removing a range that holds many unknown blocks is quadratic in their
  number (`delete_keeping_unknown` in `diff.rs`): each kept block splits
  the removal, and each removal performed shifts the children after it.

Settled by the spike, before package 5 (the evidence is
`web/src/lib/collab/labelsUndo.spike.test.ts`, which builds the page editor
and the label editors package 5 would, on Tiptap's Collaboration binding):
`text:labels` joins the page's history, so removing an entry and its `label`
is one undo step and undo brings both back. The fallback (leave the `label`
when its entry goes, and sweep it once the removal leaves the tab's
history) is not taken, and `FR-CHECK-080` holds as written; its note that it
is subject to this spike goes when package 5 accepts it.

- **One manager holds the labels.** The page editor's undo manager takes
  `text:labels` into its scope beside the body and the block roots
  (`addToScope`, where `RichTextEditor.svelte` adds `pageBlockTypes`). A
  transaction under the binding's origin (`ySyncPluginKey`) that removes an
  entry block and its `label` is one step; undo brings both back, the label
  in its place with its `id` and content as before, and redo removes both
  again.
- **A label comes back as a new element.** Yjs restores a removed type as a
  new object; the removed one stays removed. A label editor binds a `doc`
  element as it binds a root (Collaboration's `fragment` option; a
  `Y.XmlElement` is a `Y.XmlFragment`) and makes no root. An editor bound to
  a removed `doc` is dead: it shows nothing written to the restored label,
  and what is typed in it still goes out as an update, into the removed
  element, which no reader sees. So the row is keyed by its element, the
  first `label` its entry's id finds (the lookup of `FR-CHECK-086`), not by
  the document as today (`ChecklistRowContent.svelte`): a removal unmounts
  the editor before it can write, which is the only way `FR-CHECK-082`'s
  "writes nothing" holds, and an undo mounts a new editor on the restored
  element, with an empty history of its own.
- **Typing in a label is one manager's step.** Every binding writes under
  one origin, `ySyncPluginKey`, so a page manager holding `text:labels` also
  takes the typing the label editor's own manager takes: two steps for one
  edit. Once the label's manager undoes it (under its own origin, which the
  page's does not track), the page's step is stale, and the page's next undo
  drops it silently and takes back the older step under it as well.
  Package 5 therefore keeps each label editor's own manager per bound `doc`,
  as now, and the page editor's manager takes no transaction whose every
  change lies inside a label. The page editor wraps the `captureTransaction`
  of the manager `yUndoPlugin` made, where it already widens that manager's
  scope (`addToScope` in `RichTextEditor.svelte`), with that predicate over
  `transaction.changed`; the wrapped rule still refuses what the plugin's
  refuses (`addToHistory: false`). That is what the spike tests
  (`skipTypingInLabels`). The page editor does not build a manager of its
  own and pass it as `yUndoOptions.undoManager`: that manager would have to
  copy the plugin's tracked origins, delete filter, and `addToHistory`
  capture, and the plugin skips its destroy-listener cleanup for a manager
  it was given. Adding or removing a `label` changes the root itself and
  stays the page's step: a label added alone, and an entry block added with
  its label in one transaction, are each one page step that undo and redo
  take whole. Hence a rule for package 5: the page editor never writes
  inside an existing `label` (its attributes, its `doc`, or its text); such
  a write goes through the core or through the label's own editor. Under the
  predicate, a page-editor write that lies only inside labels would be
  recorded by no manager when no label editor is mounted on that label, and
  one that also changes the body or the blocks would be recorded twice, by
  the page's manager and by a mounted label editor's.
- **No manager is lent to the label editors.** A label editor that borrows
  the page's manager (`yUndoOptions.undoManager`) keeps its typing undoable
  across a removal and its undo (Yjs follows removed text to its restored
  copy), but Tiptap's undo plugin destroys the manager it was given when the
  editor unmounts, which stops the page's history; and the timeline
  (`pageUndoTimeline`) records a step for each editor whose manager grew
  (`trackHistory`), so one manager in several editors is counted more than
  once.
- **Package 5's obligation, not the spike's evidence: a checklist removes
  entries through the core.** Removing an entry from its checklist is the
  core's write (`writeEntryChecklist`, `writePageBlocksOutcome`), whose
  update reaches the editor's replica under `REMOTE_ORIGIN`
  (`sendPageUpdate`), as another replica's does, so no manager takes it (the
  spike's remote test shows that much); its step is the page history's
  (`removeChecklistItem`, `pushPageHistoryBatched`). Package 5 makes the
  core remove the entry's `label` in the same update as the entry (beside
  its fields, `remove_block_trees`), and makes that step's undo re-add the
  entry with its label's rich text, remembered at the removal as
  `knownEntryBlocks` remembers the entry, in one update of the core (the add
  of `FR-CHECK-085`), so the label comes back as a new element with its id
  and content as before, as it does from the manager. Package 5 also makes a
  cross-section deletion that removes a checklist block in the page
  editor's transaction (`applyCrossSectionDeletion`, `removePageBlockTrees`)
  remove its entries' labels in that transaction, mirroring the core, so the
  page manager's undo brings them back. Package 5's tests are the evidence
  for both.
- **Other tabs stay out.** Another replica's update, applied under
  `REMOTE_ORIGIN`, that removes, adds, or types into a label is no step of
  this tab, and this tab's undo of its own removal keeps another replica's
  later changes to the labels root. Undo steps stay per tab.
- **A removal and its undo lose the label's typing steps.** Typing in a
  label before its entry was removed is not undone after the removal's undo:
  the editor that held those steps was unmounted (they leave the timeline,
  `pageUndoTimeline.forget`), and the restored label is other text to Yjs (a
  re-add by the core is no Yjs redo, so even a shared manager would not
  reach it). Today a label saved on blur is a page-history step that
  survives this; with no save on blur (`FR-CHECK-087`) it is not. Accepted:
  the label comes back as it was when removed. This amends `FR-CHECK-069`
  (a relabel is a step undo takes back): a relabel is the label editor's
  steps, taken as it is typed, in the page's undo order, and once its entry
  is removed and the removal undone they take nothing back
  (`ChecklistBlock.spec.md` states it beside the label requirements).

Notes for package 5, which the spike does not test:

- **Skipped typing leaves the page's redo stack.** Label typing the
  predicate skips is no capture, so it never clears the page manager's redo
  stack, as a captured step does (`UndoManager`'s capture). After a page
  undo and some typing in a label, the page's next edit grows its undo stack
  by one and shrinks its redo stack by one, which `trackHistory`
  (`RichTextEditor.svelte`) reads as a redo, so the timeline gets no step
  for that edit. This happens today too, label editors binding roots the
  page's manager does not hold; package 5 handles it.
- **A page step that changes only the labels root needs its own
  `trackHistory`.** Adding or removing a `label` alone in the page editor's
  transaction is no ProseMirror transaction of the page editor, so its
  `onTransaction` never tells the timeline; the writer calls `trackHistory`
  itself, as `writePageBlockValue` does after its block write.
- **The spike's test file is temporary.** Package 5 moves its pins of
  library behaviour (an editor bound to a removed label stays dead, typing
  in a label recorded by both managers, the stale step and the older step
  the page's next undo takes with it, a lent manager destroyed with its
  editor) into `RichTextEditor.roots.collab.test.ts` and deletes
  `labelsUndo.spike.test.ts`; the rest is covered by package 5's own tests.

Row 5 keeps its scope: the predicate the page editor wraps around its
manager's capture, the row keyed by its element, the core removing a label
with its entry, and the re-add with the label are how it meets
`FR-CHECK-080` and `FR-CHECK-082`; it amends `FR-CHECK-069` as above, and
its tests take over what they keep of the spike's.

## Code anchors

- `src/crdt.rs` — `MAX_ROOTS`, `set_property`, `get_properties`,
  `take_properties_changed`, `whole_block`, `set_blocks_fields`,
  `write_automation_properties`, `mod wasm`; a declared page's readers and
  writers (l): `PAGE_KEYS_BY_NAME`, `writable_property_name`,
  `CrdtSnapshot::properties_by_id`, and its changes by name (`property_view`,
  `changed_names`, `absorb_local_changes`, `forget_tracked`,
  `prune_local_changes`); the labels (h, 5c, 5d-2): `BODY_ROOT`,
  `LABELS_ROOT`, `MENTION_NODE`, `MENTION_USER_ATTR`, `root_labels`,
  `label_elements`, `label_element`, `label_doc`, `ensure_label_doc`,
  `label_plain_text`, `write_label_plain`, `write_label`, `parsed_label`,
  `label_xml`, `remove_labels`, `label_view`, `LocalChanges::labels`,
  `transact_guarded`, `discard_failed_write`, `NewBlock::label`,
  `label_rich_text`;
  `src/update_skim.rs` — root kinds; `src/workspace_core.rs` — a row's
  properties rebuilt when they changed (`BLOB_ROW_KEYS`, `rows_replaced`, `row_properties`), a
  page declared from its row behind `pages_by_id` (`new_document`).
- `src/crdt/property_ids.rs` — properties by id (l): `PROPERTY_NAMES_ROOT`,
  `SYSTEM_PROPERTY_KEYS`, `PROPERTY_ID_NAMESPACE`, `trim_property_name`,
  `derived_property_id`, the tolerant names reader, `create_property`,
  `rename_property`, `set_property_value`, `remove_property_by_id`,
  `properties_by_id`, `project_by_name`; `declare_page`,
  `reads_properties_by_id`, `oldest_property_id`, `plan_write_by_id`,
  `write_by_id`; `PAGES_BY_ID` and `declare_from_row` (6a-3b).
- The loaders that declare a page (6a-3b): `stored_document` and
  `with_pages_by_id` in `src/adapters/postgres.rs`, `declared` in
  `src/adapters/memory.rs`, `loaded_copy` in
  `src/adapters/document_cache.rs`, `LoadedDocument` and
  `plan_batch_document` in `src/ports/repository.rs`.
- `web/src/lib/api/wasm.ts` — `declarePage`, `readsPropertiesById`,
  `createProperty`, `renameProperty`, `setPropertyValue`,
  `removePropertyById`, `propertiesById`, `projectPropertiesByName`,
  `trimPropertyName`, `derivedPropertyId` (l);
  `web/src/lib/api/pagePropertyWrites.ts` — `writePageProperty`,
  `removePageProperty`, the one way a page's property is written by name
  (6a-3b).
- `src/crdt/rich_text_bridge.rs` — the bridge between Yrs and the tree
  (package 4a).
- The browser's declaration and the table by id (6a-3c):
  `web/src/lib/api/pageDeclaration.ts` (`declareFromRow`, `loadedCopy`,
  `knowContentTypes`); `web/src/lib/app/pageProperties.svelte.ts`
  (`PanelProperty`, `savePropertyValue`, `renamePropertyById`,
  `addPropertyById`, `confirmRemovePageProperty`) and
  `web/src/lib/components/page/PageProperties.svelte`; the reset,
  `migrations/202612050002_page_properties_by_id.sql`.
- `src/rich_text.rs`, the `richText*` exports of `mod wasm`, and their
  wrappers in `web/src/lib/api/wasm.ts` — the format through WASM;
  `crates/planrs-richtext/src/json.rs` — JSON text read as a tree.
- `web/src/lib/editor/editorSchema.ts`, `storedNames.ts`,
  `formatExtensions.ts`, `formatConstraints.ts`, `formatWriteCheck.ts`,
  `entryLabelXml.ts` (`entryLabelPayload`, `clipboardEntryNewBlocks`),
  `virtualSections.ts`, `sectionContent.ts`, `schemaFit.ts`,
  `schemaFingerprint.json`, `richText.ts`;
  `web/src/lib/components/editor/RichTextEditor.svelte` (the Collaboration
  binding, `seedCollaborationFragment`); `web/src/lib/collab/pageBody.ts`
  (root names).
- `web/src/lib/components/page/ChecklistRowContent.svelte`,
  `web/src/lib/app/blockChecklists.svelte.ts` (`rememberEntryBlock`),
  `web/src/lib/app/checklistEntries.svelte.ts`,
  `web/src/lib/app/checklistPaste.ts`, `web/src/lib/editor/pageClipboard.ts`,
  `web/src/lib/models/canvasBlock.ts`, `web/src/lib/models/deepClone.ts`,
  `web/src/lib/app/viewSources.svelte.ts` (`viewSourceLabelRichText`),
  `web/src/lib/components/view/viewPreviews.ts` (`loadEntryChecklistPreview`),
  `web/src/lib/collab/blocksInside.ts` — labels; with 5d-2,
  `web/src/lib/collab/entryLabels.svelte.ts` (`entryLabelReader`,
  `writeEntryLabelContent`, `addEntryLabel`, `removeEntryLabels`,
  `holdLabelsInPageHistory`, `entryLabels`), the label binding in
  `RichTextEditor.svelte` (`CollaborationConfig.fragment`, `BoundUnitGuard`),
  `addPageBlocks`, `dropRetypedFields`, and `removePageBlockTrees` in
  `web/src/lib/collab/pageBlocks.ts`, `blockTree` in
  `web/src/lib/app/canvas.svelte.ts`, and `readLabelRichText` in
  `web/src/lib/api/wasm.ts`.
- `web/src/lib/components/page/DictValueEditor.svelte`,
  `ListValueEditor.svelte`, `PropertyValueEditor.svelte`,
  `web/src/lib/app/pageProperties.svelte.ts`,
  `web/src/lib/models/compoundValues.ts` — compound values.
- `crates/planrs-automation/src/run.rs`, `values.rs` — automation writes.
- `src/controller/websocket.protocol` — the wire version.
- The tests named in the acceptance criteria of the requirements above,
  once their packages land — evidence.
