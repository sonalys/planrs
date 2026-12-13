# Comments Block Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the `comments` opaque page block and its child `comment` blocks
(DR-0099): section header with editable optional title, count, and persisted
resolved filter toggle; chronological list of CRDT child `comment` blocks with
rich-text bodies (`@` mentions and `#` references), 1-level thread replies,
likes, emoji reactions, author attribution, relative timestamps, edited
markers, and resolved badges; writer composer with rich text and IME-safe
keyboard submission; inline comment editing, resolving, and deletion; read-only
rendering for viewers; and tolerant CRDT reading (DR-0067).

Implemented by: `CommentsBlock.svelte` (pure block UI component),
`models/page/comments.ts` (types, tolerant normalizers, thread grouping,
mention extraction, emoji validation, ordering, and time formatting),
`app/page/blockComments.svelte.ts` (reactive read projection and atomic CRDT
child-block mutations including replies, mentions, likes, and reactions),
`crates/planrs-crdt/src/blocks.rs` and `collab/{pageBlocks,blocksInside}.ts`
(`comments` record key and `all_fields_in_map("comment")`),
`models/page/{blockType,blockFields,pageModel,sectionCommands}.ts`,
`app/page/sectionCommands.svelte.ts`, `editor/{pageClipboard,pageBlockClipboard}.ts`,
`PageBlockRenderer.svelte`, `PageSections.svelte`, `PageBody.svelte`,
`components/common/EmojiPicker.svelte`, `components/common/icons/misc.ts`, and
`styles/comments-block.css` (container-aware segmented card layout, thread
indentation, reaction pills, focus rings, coarse-pointer target sizes, and
light/dark parity).

Related specs: [`PageSections.spec.md`](../page/PageSections.spec.md)
(`FR-SECTION`), [`UserProfile.spec.md`](../auth/UserProfile.spec.md)
(`FR-PROFILE`), DR-0060 (nested CRDT blocks and routed fields), DR-0067
(tolerant block readers), DR-0083 (frontend domain architecture), and DR-0099
(rich opaque page blocks).

## Context

Pages support opaque widget blocks stored in `map:blocks` and
`list:display-order` (DR-0014, DR-0058, DR-0060). A `comments` block embeds an
inline discussion thread directly in a page without separate server endpoints
or schema migrations. Storing each comment as a child `comment` block whose
fields live in `map:fields` ensures concurrent posts and edits merge cleanly
both online and offline under page-level ReBAC write enforcement (DR-0099).

## Actors

- **Writer** — a member who can write the page (`canWrite = true`); posts,
  edits, resolves/reopens, and deletes comments, edits the section title, and
  toggles resolved comment visibility.
- **Reader** — anyone who can read the page (`canWrite = false`); reads
  comments, opens author profiles when wired, and toggles resolved comment
  visibility, with no composer or mutation controls.

## Definitions

- **Comments block** — an opaque page block of type `comments` whose record
  stores optional section metadata `{ title?: string }` (`CommentsBlockConfig`)
  in `map:blocks` and owns child `comment` blocks via `map:parents`.
- **Comment block** — a child block of type `comment` inside a `comments`
  block whose non-identity fields (`author`, `body`, `createdAt`, `editedAt?`,
  `resolved?`, `replyTo?`, `mentions?`, `like:<userId>`,
  `react:<emoji>:<userId>`) live exclusively in `map:fields`
  (`all_fields_in_map`, DR-0099).
- **Resolved comment** — a comment whose `resolved` field is `true`; shown with
  a resolved badge and muted styling and filterable from the section header.

## Functional requirements

### Header and filtering

- **FR-COMMENT-001** A comments block shall display a header containing the
  section title (defaulting to `Comments` when omitted or blank) and the total
  comment count, and shall display the empty state `No comments yet.` when the
  thread has no comments.
- **FR-COMMENT-002** When a writer activates inline title editing, the system
  shall present an explicitly labeled text input capped at 120 characters,
  saving trimmed non-empty titles into `CommentsBlockConfig`, omitting `title`
  when saved blank, ignoring `Enter` during active IME composition, and
  cancelling on `Cancel` or `Escape` without writing.
- **FR-COMMENT-003** Resolved comments shall be hidden by default; when one or
  more comments are resolved, the header shall provide a toggle button
  (`aria-pressed`) switching between showing and hiding resolved comments and
  persisting the preference across reloads on the current device (via
  `jsonCache` under `commentsShowResolved`, cleared on sign-out and synced
  across tabs via `storage` events); when hiding resolved comments leaves zero
  visible comments, the block shall display `All comments are resolved.`.

### CRDT storage and chronological display

- **FR-COMMENT-004** Comment entries shall be stored as CRDT child `comment`
  blocks inside their parent `comments` block with their fields (`author`,
  `body`, `createdAt`, `editedAt`, `resolved`) stored in `map:fields`, so
  concurrent posts and field updates from multiple writers merge without loss
  both online and offline.
- **FR-COMMENT-005** The comments list shall render comments in chronological
  order (oldest first by `createdAt`, with CRDT order as a stable tie-breaker)
  inside an ordered list, displaying each comment's author avatar
  (`MemberAvatar` on `avatarColor(author)`), author display name resolved from
  the workspace directory (falling back to `Unknown member`), body text
  preserving line breaks, and timestamp inside a `<time datetime="...">`
  element formatted relative to the current time or as a localized date for
  older comments.
- **FR-COMMENT-006** When an `onOpenUser` callback is provided, each comment's
  author display name shall be a native button that invokes `onOpenUser` with
  the comment's `author` user ID when activated, with the author avatar
  rendered as a decorative sibling.
- **FR-COMMENT-007** When a comment has a valid `editedAt` timestamp, the block
  shall display an `(edited)` indicator alongside the comment's timestamp; when
  `editedAt` is absent, no edited indicator shall be displayed.

### Posting, editing, resolving, and deleting

- **FR-COMMENT-008** A writer shall see a composer `<form>` with an explicitly
  associated `<label>` and `<textarea>` and an explicit **Post** submit button;
  submitting non-empty trimmed text up to 4000 characters shall append a new
  child `comment` block authored by the signed-in user with a UTC ISO-8601
  `createdAt` timestamp and clear the composer, while blank or over-limit
  submissions shall be rejected without writing.
- **FR-COMMENT-009** Pressing `Enter` without `Shift` inside the composer or
  inline edit `<textarea>` shall submit the form only when the event is not
  part of an active IME composition (`!event.isComposing && event.keyCode !==
  229`); pressing `Shift+Enter` shall insert a newline without submitting.
- **FR-COMMENT-010** A writer shall be able to edit a comment inline via a
  per-comment Edit button with a disambiguated `aria-label` (for example,
  `Edit comment by Alice`), pre-filling an explicitly labeled `<textarea>`,
  saving changed non-empty trimmed text (up to 4000 characters) by updating
  `body` and recording a UTC ISO-8601 `editedAt` timestamp, and cancelling via
  `Cancel` or `Escape` without mutating the comment.
- **FR-COMMENT-011** A writer shall be able to resolve or reopen a comment via
  a per-comment action button with a disambiguated `aria-label` (`Resolve
  comment by <Author>` / `Reopen comment by <Author>`), setting `resolved:
  true` when resolving and removing `resolved` when reopening; resolved
  comments shall display a visible `Resolved` badge and muted styling.
- **FR-COMMENT-012** A writer shall be able to delete a comment via a
  per-comment Delete button with a disambiguated `aria-label` (`Delete comment
  by <Author>`), removing the child `comment` block and all of its fields from
  the page CRDT.

### Authorization and tolerant reading

- **FR-COMMENT-013** Readers (`canWrite = false`) shall see no title edit
  control, no per-comment Edit/Resolve/Delete controls, and no composer form;
  every CRDT mutation helper in `blockComments.svelte.ts` shall verify page
  write access (`requirePageWrite()`) and refuse writes when denied.
- **FR-COMMENT-014** Tolerant readers (DR-0067) shall accept `{}` or `{ title?:
  string }` for `comments` block configuration (dropping non-string or blank
  titles and capping overlong stored titles without mutating stored data),
  ignore non-`comment` child blocks, drop malformed `comment` child blocks
  missing a valid UUID `id`, valid UUID `author`, non-empty string `body`, or
  valid `createdAt` timestamp, and preserve unknown extra fields untouched.

### Rich text, thread replies, mentions, likes, and reactions

- **FR-COMMENT-015** Comment and reply composers, inline edit forms, and
  read-only comment bodies shall support rich-text formatting, `@` member
  mentions, and `#` document references via the shared lazy `RichTextEditor`
  (falling back gracefully to plain text / `<textarea>` before the editor chunk
  loads), storing validated non-empty bodies capped at 4000 plain-text
  characters and 32000 HTML characters (`MAX_COMMENT_HTML_LENGTH`) and
  reporting `#` references inside rendered comments via `onReferencesChange` so
  linked document values resolve live (and clearing `comment:<id>` reference
  subscriptions when a comment is deleted, hidden by the resolved filter, or
  unmounted).
- **FR-COMMENT-016** Writers shall be able to reply to any top-level comment
  via a **Reply** control that opens an inline reply composer beneath that
  thread (closing on `Cancel` or `Escape` and returning focus to the **Reply**
  button); replies shall store `replyTo` referencing the top-level comment ID
  (flattening replies-to-replies to 1 level), render chronologically in an
  indented thread under their parent (promoting orphaned replies to top-level),
  be hidden together with their resolved parent when resolved comments are
  hidden, and be deleted atomically alongside their parent comment with full
  undo/redo support.
- **FR-COMMENT-017** When posting or editing a comment or reply containing
  valid `@` mentions (`[data-user-id]` parsed via inert HTML with zero live DOM
  injection), `blockComments.svelte.ts` shall store
  `mentions: [{ $user: id }, ...]` (or clear `mentions` when empty) in
  `map:fields` so `planrs-crdt`'s `mentioned_members()` indexes comment
  mentions for Member Profiles (`DR-0061`, `FR-PROFILE-005`).
- **FR-COMMENT-018** Every comment and reply shall support conflict-free CRDT
  thumbs-up likes (`like:<userId> = true`) and mutually exclusive thumbs-down
  dislikes (`dislike:<userId> = true`) in `map:fields` (toggling one on
  atomically clears the opposite vote for the same user in the same write;
  toggling off deletes the key); writers shall see one-click thumbs-up and
  thumbs-down buttons (`aria-pressed`, count when `> 0`, tooltip listing
  voters), while readers shall see static screen-reader-accessible count
  indicators when `likes.length > 0` or `dislikes.length > 0`.
- **FR-COMMENT-019** Every comment and reply shall support conflict-free CRDT
  emoji reactions stored under disjoint `react:<emoji>:<userId> = true` keys in
  `map:fields` (deleted when toggled off), validating emojis as single grapheme
  clusters of at most 32 characters containing no `|`, `:`, whitespace, or
  control characters and capping distinct active emojis at 20 per comment;
  writers shall see toggleable reaction pills (`aria-pressed`, count, tooltip
  listing reactors) and an **Add reaction** control that directly opens the
  shared `EmojiPicker` (portaled to `document.body`, anchored to the button,
  and synced with the active app theme), while readers shall see static
  screen-reader-accessible reaction pills.
- **FR-COMMENT-020** Inline `@` member mentions rendered inside a comments
  block shall display in accent text without a background pill fill (matching
  sibling link hover underline treatment and remaining distinguishable in
  forced-colors mode), and comment reaction chips and static reaction pills
  (thumbs-up, thumbs-down, emoji reactions, and the **Add reaction** button)
  shall render prominent icons (`16px`) and full-sized reaction emojis
  (`>= 1rem`) inside balanced pill targets (`>= 28px` desktop, `>= 44px` on
  coarse pointers).
- **FR-COMMENT-021** Pressing `Escape` inside a rich-text inline comment edit
  or reply composer shall first dismiss any open `@` mention, `#` reference, or
  editor popover while preserving the draft, and pressing `Escape` again when
  no popover is open shall cancel editing or replying and restore focus to the
  owning Edit or Reply button without ProseMirror swallowing the key; inline
  `#` references in comments (including modern `text:body` heading/text blocks,
  page titles, and typed properties, including titles or values containing
  spaces, commas, quotes, emojis, and `<...>` characters) shall insert without
  shaped-section errors, update live on target edits, hydrate unknown readable
  targets on demand (`DR-0011`), redact deleted or unreadable targets, and
  navigate cleanly on click without opening Page Properties for `title` links.
- **FR-COMMENT-022** When a comment or reply is liked or disliked by the
  current writer (active vote buttons) or displayed as a read-only like/dislike
  indicator for viewers, its thumbs-up or thumbs-down icon shall render as a
  strokeless filled version of the same thumbs-up/thumbs-down shape as the
  inactive outline icon (preserving matching proportions, cuff-and-hand
  separation, and `16px` framing without stroke lines) so toggling active state
  never distorts or shifts the icon across light, dark, and forced-colors modes.

## Out of scope

- Multi-level nested reply trees deeper than one level.
- Viewer-level commenting, liking, or reacting permissions (deferred per DR-0099).
- Live views (`VIEWABLE = true`) of comments blocks.

## Acceptance criteria

- `FR-COMMENT-005`, `FR-COMMENT-007`, `FR-COMMENT-008`, `FR-COMMENT-014`,
  `FR-COMMENT-015`, `FR-COMMENT-016`, `FR-COMMENT-017`, `FR-COMMENT-018`,
  `FR-COMMENT-019` — `web/src/lib/models/page/comments.test.ts` proves tolerant
  parsing of `CommentsBlockConfig`, comment block normalization (`replyTo`,
  `likes`, `reactions`, malformed-block filtering), `commentThreads` grouping
  and orphan promotion, rich-text and plain-text body length validation,
  inert-HTML `extractCommentMentionIds`, `normalizeReactionEmoji` validation,
  chronological sorting with stable CRDT-order fallback, and relative/localized
  timestamp formatting via `formatCommentTime`.
- `FR-COMMENT-002`, `FR-COMMENT-004`, `FR-COMMENT-008`, `FR-COMMENT-010`,
  `FR-COMMENT-011`, `FR-COMMENT-012`, `FR-COMMENT-013`, `FR-COMMENT-016`,
  `FR-COMMENT-017`, `FR-COMMENT-018`, `FR-COMMENT-019` —
  `web/src/lib/app/page/blockComments.svelte.test.ts` proves reactive reads via
  `blockComments`, `updateCommentsConfig`, `addComment` (auth check, trim,
  max-length enforcement, `replyTo` 1-level normalization, `mentions` storage,
  atomic child block creation), `editComment` (`body` + `editedAt` + `mentions`
  updates, unchanged no-op), `toggleCommentResolved` (`true` / field removal),
  `toggleCommentLike`, `toggleCommentDislike` (mutually exclusive atomic
  switching, concurrent CRDT merge, undo/redo), and `toggleCommentReaction`
  (concurrent CRDT merge, emoji validation, 20-emoji cap), `deleteComment`
  (atomic parent + child replies deletion, `comment:<id>` reference cleanup,
  and undo/redo), concurrent CRDT merge of comments and field edits across two
  replicas, page history undo/redo, and read-only refusal.
- `FR-COMMENT-001`, `FR-COMMENT-002`, `FR-COMMENT-003`, `FR-COMMENT-005`,
  `FR-COMMENT-006`, `FR-COMMENT-007`, `FR-COMMENT-008`, `FR-COMMENT-009`,
  `FR-COMMENT-010`, `FR-COMMENT-011`, `FR-COMMENT-012`, `FR-COMMENT-013`,
  `FR-COMMENT-015`, `FR-COMMENT-016`, `FR-COMMENT-018`, `FR-COMMENT-019` —
  `web/src/lib/components/blocks/CommentsBlock.test.ts` proves header title and
  count, empty state, inline title editing and Escape cancel, default-hidden
  resolved comments and persisted `commentsShowResolved` preference across
  remounts and `storage` events, author avatar/name resolution and
  `Unknown member` fallback, `onOpenUser` invocation, `<time datetime>`
  rendering, `(edited)` and `Resolved` indicators, composer and reply composer
  submission and validation, IME-safe `Enter` vs `Shift+Enter`, inline edit and
  Escape cancel with focus restoration, disambiguated `aria-label` per-comment
  action buttons, thread replies rendering and hiding with resolved parents,
  mutually exclusive thumbs-up/thumbs-down controls, 1-click portaled full
  `EmojiPicker` reaction pills, and viewer read-only rendering.
- `FR-COMMENT-019`, `FR-COMMENT-020`, `FR-COMMENT-021`, `FR-COMMENT-022` —
  `web/src/lib/components/blocks/CommentsBlock.browser.test.ts` and
  `web/src/lib/components/blocks/CommentsBlock.test.ts` prove clicking **Add
  reaction** opens a visibly `:popover-open` `EmojiPicker` portaled to
  `document.body` and anchored to the button (with toggling closed on a second
  button click and selecting a reaction), transparent background styling on
  comment `@` mentions, prominent `16px` reaction icons
  and `>= 1rem` reaction emojis, strokeless filled vs outline thumbs-up and
  thumbs-down icon parity across active buttons and read-only pills without
  stroke bloat or layout shift, two-step `Escape` dismissal (picker first,
  then edit/reply form cancel with focus restoration) in real rich-text
  comments, `#` reference search-input focus/keyboard selection without
  premature form submission, and live `#` reference rendering and click
  navigation; `web/src/lib/components/editor/RichTextEditor.test.ts`,
  `web/src/lib/app/page/references.svelte.test.ts`, and
  `web/src/lib/app/core/routing.svelte.test.ts` prove switching an existing `#`
  reference via **Back** to a different target document, IME-safe `Enter` and
  native button `Enter` activation, modern `text:body` section resolution/live
  streaming with nested-reference redaction and offline guards, plain-text
  `<...>` preservation, `DR-0011` hydration/refusal retry, and `title`
  navigation without expanding Page Properties.
- DR-0083 boundary compliance, CRDT storage, and page integration —
  `web/src/lib/architecture.test.ts`, `crates/planrs-crdt/src/tests/blocks.rs`,
  `web/src/lib/collab/pageBlocks.test.ts`,
  `web/src/lib/collab/blocksInside.test.ts`,
  `web/src/lib/models/page/blockFields.test.ts`,
  `web/src/lib/editor/pageClipboard.test.ts`,
  `web/src/lib/app/page/viewSource.test.ts`,
  `web/src/lib/app/canvas/canvasViewObjects.test.ts`,
  `web/src/lib/components/page/PageSections.arrowKeys.browser.test.ts`,
  `web/src/lib/components/page/PageSections.selection.browser.test.ts`, and
  `web/src/lib/components/page/PageSections.slashInsert.browser.test.ts`.
