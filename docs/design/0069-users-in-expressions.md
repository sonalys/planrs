# DR-0069: An expression names a user by their id, `user("<id>")`, shown as the page's mention; the expression field becomes a Tiptap editor

Status: accepted (2026-12-04), for the language (`FR-AUTO-107`,
`FR-AUTO-108`) and the field (`FR-AUTO-109`–`FR-AUTO-111`). Amends
DR-0063, which chose no editor framework for the expression field.
DR-0070 (proposed) would amend the field's document and scanner: values
are chips beside mentions, `#` picks one, and templates are typed.
DR-0074 (proposed) would supersede `user("<id>")` stored in the text, the
field's document as a view of the text, and the offset map: an expression
is stored as a document whose `user` node generates `user("<id>")`, and
the field binds that document.

## Context

Members want conditions about people: "the assignees contain me", "the
owner is not Ana". An expression reads a user variable as the user's id,
which is text (DR-0063: a user value reads as text, its id), so today such
a condition needs the id written by hand, `owner == "0b7e…"`. Nobody knows
an id, and writing a name instead breaks on the first rename: the page
already shows a user as a mention (`@ana`) that keeps the id and draws the
current name, and the expression should do the same.

Three things must hold:

- **Rename-safe.** What is stored is the id; the name is drawn when the
  expression is shown.
- **One language.** The server, the device, and the browser read and run
  the same text (`FR-AUTO-046`); a mention is a way to show part of it,
  not new syntax only the editor knows.
- **Atomic.** A mention is picked, deleted, and copied whole; a caret
  never lands inside an id.

DR-0063 rejected a code editor for the field ("a text field with a
suggestion list and a marked layer behind it is enough for one-line
expressions"). A textarea cannot hold an atomic, differently drawn piece of
its text: its value is the text, character by character.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-100`, `FR-AUTO-107`–`FR-AUTO-111`).

## Decision

### The language: `user("<id>")`

- **A catalog function `user(id)`** gives a user (`Type::User`) from
  their id. A user stays a value held as text (DR-0063), so
  `owner == user("<id>")`, `owner == "<id>"`, and
  `assignees.has(user("<id>"))` compare ids.
- **The type is named "user" in words** (`a user`, `[]user`, `users`),
  in the checker's messages, the completer's details, and the editor's
  labels alike (`FR-AUTO-100`). It was "member", which reads as a role in
  a workspace rather than the person a value names; the function and the
  type now say the same.
- **Only a literal id.** The checker accepts `user` only with a string
  literal in the form of a user's id, a UUID in lower case, and refuses
  anything else at the argument ("‘abc’ is no user's id: type @ and pick a
  user"). An expression that builds an id (`user(status)`) could not be
  shown as a mention, and the field could not tell which user it names.
  The checker does not ask whether the id is a user of the workspace: the
  language service has no list of users, and an expression stays valid
  when someone leaves.
- **Runs never fail on it.** At run time `user` gives the id when it is
  one and nothing otherwise (`FR-AUTO-046`), so a definition written by
  another client, or by hand, never fails a run because of it.
- **`contains` on any list means `has`.** People write "assignees contains
  me"; a new catalog entry, `contains` over a list and an item, types it as
  `has` does, and Rhai's own array `contains` runs it. `().contains(x)` is
  false, as for text.
- **`user` is not reserved.** Functions and values have their own names
  in Rhai: a variable called `user` still reads as itself.
- **Completion** offers `user(` first where a user is expected, and never
  after a `.` (`"…".user()` names no one the field can show).

### The field: a Tiptap editor whose document maps to the text

- **The field is a small Tiptap (ProseMirror) editor**, the same framework
  as the page's, with a schema of its own: one paragraph of text and
  `userMention` nodes, no marks, whitespace kept, Enter inserting a line
  break as text, its own undo history. A mention is the page's own
  `userMention` node (moved to a module of its own so the field does not
  load the page's extensions), drawn `@<current username>`, or
  `@unknown user` for an id no user has.
- **The expression is the stored value; the document is a view of it.**
  Loading reads the text into a document: each exact
  `user("<lower-case uuid>")` outside text and comments, and not after a
  name character or a `.`, becomes a mention holding the id; everything
  else stays text. Writing turns the document back into the text, a
  mention into `user("<id>")`. The round trip is lossless, so an
  expression nobody edits is never rewritten.
- **An offset map** translates between the two: a mention is one position
  in the document and the length of `user("<id>")` in the text. The
  checker's problems and the completer's ranges (UTF-16 offsets in the
  text) map onto the document, and the caret maps back for the completer;
  a text offset inside a mention snaps to its edges.
- **Problems are ProseMirror decorations**, inline over text and on the
  node for a mention, with the wavy underline and the list of messages
  below the field (not colour alone). One path replaces the textarea's
  Custom Highlight ranges and their `<mark>` fallback. Decorations are held
  while an input method composes.
- **Copy and paste carry the id.** The clipboard's plain text holds
  `user("<id>")`; pasted text is read like a stored expression, so a
  pasted id becomes a mention.
- **`@` picks a user.** Outside text and comments, `@` lists the
  workspace's users (the writer first), filtered by what follows; picking
  one inserts a mention. The list shares the field's popup with the
  completions.
- **Loaded lazily.** All of the field's Tiptap imports sit in one module
  imported when a field first mounts; until then, and for a reader, the
  field is a static line of text and mentions (`aria-disabled="true"`
  for a reader), with no editor. A load that fails is said below the
  field with Retry, and tried again when the device is back online
  (`FR-AUTO-111`). A browser may keep a module that failed to load, and a
  deploy may remove the chunk, so a retry that fails too offers to reload
  the page instead.
- **`user(` leads to the picker.** The completer offers `user(`, but its
  argument is an id nobody knows: accepting it writes `@` and lists the
  users, and picking one after a `user(` written by hand replaces that
  `user(`, and a `)` right after it. The list searches names only: an id's hex digits would match
  nearly anyone.

## Consequences

- **Positive** — A condition about people is written by picking them, and
  stays right through renames. The language gains one function and one
  overload, both in the one catalog; the server, the device, and older
  definitions read the same text. The field gets real undo, atomic
  mentions, and one way of marking problems.
- **Negative** — A second Tiptap schema to keep beside the page's, and an
  offset map between text and document that every range crosses. jsdom
  cannot measure a caret, so the field needs a browser test. A core cached
  offline before this change does not know `user`: a run there fails with
  the engine's reason until the app updates. Messages that named the type
  "a member" now say "a user".
- **Invariants** — The stored expression is text the language reads; the
  field never stores anything the checker and the engine do not read. An
  expression the writer does not edit is not rewritten by loading it. A
  user is compared by id (`FR-AUTO-108`); a run never fails on a bad id
  (`FR-AUTO-107`). The catalog stays the one description of the language
  (`FR-AUTO-046`).
- **Follow-up** — Users in the completer's suggestions for an argument
  (`.has(` of a list of users) are not offered by type yet. A mention is
  selected whole before the caret passes it with the arrow keys, as in a
  page; undo takes back a picked user with what was typed just before it.

## Alternatives considered

- **A textarea with chips drawn over it** — the text under a chip is still
  `user("<id>")`, so the caret, selection, Backspace, and a screen reader
  all walk through the id; keeping an overlay aligned with wrapped text is
  fragile.
- **A custom `contenteditable`** — atomic inline nodes, selection,
  undo, paste, and input methods would be written again, where the page
  already depends on ProseMirror for all of them.
- **A code editor (CodeMirror)** — as DR-0063 says, a second editor
  framework beside the page's, and its widgets would not be the page's
  mention.
- **Names instead of ids (`@ana` in the text)** — breaks on a rename and
  on two people of one name.
- **Accept any text in `user(…)`** — the field could not show an
  expression-built id as a mention, and a typo would be found only when a
  run compares nothing.
- **`member("<id>")`, and the type named "member"** — first written so;
  "member" names a role in a workspace, and a value names the person, a
  user.

## Code anchors

- `crates/planrs-automation/src/dsl/service/catalog.rs` — the `user` and
  `contains_item` entries, `Returns::User`, `USER`;
  `crates/planrs-automation/src/dsl/mod.rs` — the type's words.
- `crates/planrs-automation/src/dsl/service/check.rs` — the literal id
  check of a `user` call; `src/dsl/service/functions.rs` — `user` at run
  time, `is_user_id`; `src/dsl/service/complete.rs` — `user(` first where
  a user is expected, not after a `.`.
- `web/src/lib/models/automations.ts` — the type's label in the editor.
- `web/src/lib/components/automations/ExpressionField.svelte` (the
  field, its popup, the static line), `web/src/lib/models/expressionDocument.ts`
  (text ↔ document, the offset map, the `@` being typed),
  `web/src/lib/components/automations/expressionEditor.ts` (every Tiptap
  import of the field) and `expressionEditorLoader.ts` (its lazy load),
  `web/src/lib/editor/userMentionNode.ts`, and `userMentionOptions` in
  `web/src/lib/models/users.ts` (shared with the page's mention picker).
- Tests: the crate's `src/dsl/service/` tests named in the spec's
  acceptance criteria, `web/src/lib/models/automations.test.ts` through
  WASM; `expressionDocument.test.ts`, `users.test.ts`,
  `ExpressionField.test.ts`, `AutomationsPage.test.ts`,
  `ExpressionField.browser.test.ts`.
