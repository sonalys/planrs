# Poll Block Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: embedded poll blocks on a page — displaying a question and selectable
options, casting and changing single-choice or multiple-choice votes, storing
concurrent CRDT votes on child `poll_option` blocks, showing live counts,
percentages, progress fills, and voter attribution, managing options and poll
settings (question, choice mode, optional static or live property-referenced
voting deadline with deterministic UTC date/datetime expiry, unlinking, and
manual close/reopen), and enforcing read-only rendering for readers.

Implemented by: `PollBlock.svelte` (the poll card, voting controls, voter
avatars and expandable breakdown, writer settings/option editor, linked-deadline
source selector, source badge navigation, and **Unlink** action),
`models/page/poll.ts` (poll types, `PollDeadlineReference`, tolerant DR-0067
normalizers, deterministic UTC date/datetime deadline parsing, effective
deadline resolution, totals, deadline countdown formatting, and initial child
block creation),
`app/page/blockPolls.svelte.ts` (reading child options and applying atomic CRDT
writes for voting—enforcing static and live linked deadlines—poll configuration,
and option CRUD), `app/page/references.svelte.ts` (live reference tracking for
linked poll deadlines with `FR-ACCESS` redaction and `FR-ACCESS-012` offline
handling),
`crates/planrs-crdt/src/blocks.rs` and `collab/{pageBlocks,blocksInside}.ts`
(`poll` record key and `all_fields_in_map("poll_option")`),
`models/page/{blockType,blockFields,pageModel,sectionCommands}.ts`,
`app/page/sectionCommands.svelte.ts`, `editor/{pageClipboard,pageBlockClipboard}.ts`,
`PageBlockRenderer.svelte`, `PageSections.svelte`, `PageBody.svelte`, and
`styles/poll-block.css` (responsive container-query layout, choice-card
selection states, linked source badge/picker styles, focus rings,
reduced-motion, and forced-colors styling).

Related specs: [`PageSections.spec.md`](../page/PageSections.spec.md)
(`FR-SECTION`), [`UserProfile.spec.md`](../auth/UserProfile.spec.md)
(`FR-PROFILE-060`, `FR-PROFILE-061`), DR-0060 (child blocks and `map:fields`),
DR-0067 (tolerant block reading), DR-0083 (frontend architecture boundaries),
DR-0086 (opaque block selection tinting), and DR-0099 (rich opaque page blocks).

## Context

A poll block is an opaque page widget (`type: "poll"`) whose configuration
lives under the `poll` key of its block record in `map:blocks` and whose
options live as child `poll_option` blocks (`parent` = poll block id) with
their fields stored exclusively in `map:fields` (DR-0060, DR-0099). Storing
each member's vote as a dedicated `vote:<userId>` key in `map:fields` lets
concurrent votes from different members and concurrent option renames merge
without last-writer-wins data loss both online and offline.

## Actors

- **Writer** — a signed-in member with write access (`canWrite = true`) to the
  page; casts and changes votes while a poll is open, edits the question, choice
  mode, options, and optional deadline, and manually closes or reopens the poll.
- **Reader** — any member or visitor without write access (`canWrite = false`)
  to the page; views the poll, live results, status, and voters read-only.

## Definitions

- **Poll block** — a page block of type `poll` holding a `poll` configuration
  record `{ question, multiple?, deadline?, deadlineRef?, closed? }` (DR-0099),
  where optional `deadlineRef` is a `PollDeadlineReference`
  (`{ $ref: DocumentId, property: string }`) linking the poll's voting deadline
  live to a page property.
- **Poll option** — a child block of type `poll_option` whose `parent` is the
  poll block id and whose fields (`label` and `vote:<userId>` entries) live in
  `map:fields`.
- **Vote field** — a `map:fields` entry keyed `<optionId>|vote:<userId>` whose
  value is `true` while the member's vote is cast and absent (`null` on write)
  when withdrawn.
- **Closed poll** — a poll whose `closed` flag is `true` or whose effective
  voting deadline (resolved from `deadlineRef` when present, otherwise static
  `deadline`) is at or before the current time.

## Functional requirements

### Display and default options

- **FR-POLL-001** A poll block shall render inside a size-container card
  showing its question (or a neutral placeholder when empty), its options in
  display order, its choice mode, and its total vote summary.
- **FR-POLL-002** Creating a new poll block shall initialize two default child
  `poll_option` blocks (`Option 1`, `Option 2`) inside the poll block so every
  new poll starts with at least two selectable choices.

### Voting and concurrent CRDT storage

- **FR-POLL-003** When a poll is open and single-choice (`multiple` not true),
  a writer selecting an option shall record their vote on that option and
  atomically clear any vote they hold on every other option of the same poll;
  activating their already-selected option shall withdraw their vote.
- **FR-POLL-004** When a poll is open and multiple-choice (`multiple: true`),
  a writer toggling an option shall add or remove their vote on that option
  independently without changing their votes on other options of the poll.
- **FR-POLL-005** Each cast vote shall be stored as `vote:<userId> = true` (and
  deleted when unvoted) in `map:fields` on its `poll_option` child block so
  concurrent votes from distinct members and concurrent option label edits merge
  cleanly across replicas without loss.

### Live results and voter attribution

- **FR-POLL-006** Each poll option shall display its live vote count, its
  percentage share of total votes (0% when zero votes exist), and a proportional
  visual progress fill that updates as votes change.
- **FR-POLL-007** Each option with votes shall display member avatars via
  `MemberAvatar`, and the poll shall provide an expandable **Voters** breakdown
  listing who voted for each option; activating a voter's avatar or name shall
  invoke `onOpenUser` with that member's user id when provided.

### Option management

- **FR-POLL-008** A writer shall be able to add a new option to a poll,
  creating a new `poll_option` child block with its trimmed label inside the
  poll block; blank or whitespace-only option labels shall be rejected.
- **FR-POLL-009** A writer shall be able to rename any existing poll option,
  updating its `label` field in `map:fields` without clearing existing votes on
  that option.
- **FR-POLL-010** A writer shall be able to remove a poll option whenever more
  than two options exist, deleting that `poll_option` child block and its vote
  fields from the page CRDT while preventing deletion below two options in the
  poll editor.

### Poll settings, deadline, and closing

- **FR-POLL-011** A writer shall be able to edit the poll question and toggle
  between single-choice and multiple-choice mode from the poll settings editor,
  persisting the updated `poll` configuration to the poll block.
- **FR-POLL-012** A writer shall be able to set, change, or clear an optional
  voting deadline (date and time). While a deadline is set, the poll shall show
  a localized countdown before expiry or an expired status once the deadline has
  passed, and voting shall automatically lock once the deadline is reached.
- **FR-POLL-013** A writer shall be able to manually close an open poll to lock
  voting and reopen a manually closed poll to resume voting.

### Access control and tolerant reading

- **FR-POLL-014** A reader (`canWrite = false`) shall see the poll question,
  options, live counts, percentages, deadline/closed status, and voter breakdown
  read-only, with voting controls disabled and all editing, option-management,
  and close/reopen controls hidden; write helpers shall refuse mutations when
  the page is not writable.
- **FR-POLL-015** Reading malformed poll configurations, invalid deadline
  strings, invalid `deadlineRef` entries (non-UUID `$ref`, blank/overlong/control-char
  `property`), non-`poll_option` child blocks, or non-boolean or malformed vote
  fields shall never throw; invalid optional fields and foreign children shall
  be ignored without mutating stored data (DR-0067).

### Linked deadline property references

- **FR-POLL-016** When `linkOptions` and `loadReferenceTarget` are provided to a
  writable poll block, the poll settings editor shall offer a segmented deadline
  source toggle switching between **Date & time** and **Page property**; in
  **Page property** mode, a writer shall be able to pick any readable page
  (including the current page) via `SearchPicker`, choose a `date` or `datetime`
  property (or any property whose current value parses as a valid date or
  date-time) via `FieldDropdown` (showing `"This page has no date or time properties."`
  when none match), receive an accessible validation error and focus management
  if submitted without both a page and property chosen, and save a
  `PollDeadlineReference` (`deadlineRef: { $ref, property }`) on the poll block
  while omitting static `deadline`.
- **FR-POLL-017** When a page contains poll blocks with valid `deadlineRef`
  links, the page reference tracker (`references.svelte.ts`) shall track each
  poll block's `{ $ref, property }` reference in `referenceValues` (resolving
  current-page properties immediately without a socket and subscribing to other
  readable pages live while respecting `FR-ACCESS` redaction and `FR-ACCESS-012`
  offline availability), `togglePollVote` shall enforce voting locks against the
  live resolved linked deadline, and page clipboard copy/paste shall preserve
  `deadlineRef`.
- **FR-POLL-018** When a poll block has a valid `deadlineRef`, the block shall
  treat `deadlineRef` as its authoritative deadline source (taking precedence
  over any static `deadline` stored alongside it), parse date-only values
  (`YYYY-MM-DD`) as expiring at the end of that UTC calendar day
  (`(YYYY-MM-DD + 1 day)T00:00:00.000Z`, formatted in UTC without local-zone
  date drift), parse timezone-aware ISO-8601/RFC 3339 timestamps at their exact
  UTC instant and timezone-naive ISO-8601 date-times deterministically as UTC,
  update countdowns and lock/unlock voting live as the referenced property or
  clock changes, render a linked-source control in the poll metadata that
  activates `openDocumentReference(deadlineRef.$ref, null, deadlineRef.property)`
  when provided and the target is readable (hiding the source link/badge and
  property name whenever redacted, offline-unavailable under `FR-ACCESS-012`,
  or unverified), and keep voting unlocked (unless manually `closed`) with
  clear status notices when the linked property is redacted (`[Redacted]`,
  never revealing target page or property names), unavailable offline
  (`FR-ACCESS-012`), empty/missing, or holds an unparseable value.
- **FR-POLL-019** When editing a poll block with a linked `deadlineRef`, the
  poll settings editor shall offer an **Unlink** action that removes
  `deadlineRef` and persists the current resolved deadline as a standalone
  canonical UTC ISO-8601 static `deadline` (or omits `deadline` when the linked
  property has no valid date or time).

## Out of scope

- Allowing page viewers (`canWrite = false`) to cast votes without write access
  to the page document (DR-0099).
- Anonymous or secret-ballot polls that hide voter identities from other
  members.
- Offering poll blocks as live view sources (`VIEWABLE = false`, DR-0099).

## Acceptance criteria

- `FR-POLL-002`, `FR-POLL-006`, `FR-POLL-012`, `FR-POLL-013`, `FR-POLL-015`, `FR-POLL-018` —
  `web/src/lib/models/page/poll.test.ts` covers tolerant `parsePollConfig`
  normalization (empty question, valid/invalid ISO and date-only deadlines,
  valid/invalid `deadlineRef`, precedence of `deadlineRef` over static
  `deadline`, malformed shapes), `parsePollDeadline` / `parsePollDeadlineMs`
  (date-only end-of-UTC-day `(date + 1d)T00:00:00.000Z`, leap years, impossible
  dates, timezone-aware offsets, fractional millisecond truncation, and
  UTC-deterministic naive datetimes), `effectivePollDeadline`,
  `isPollOptionBlock`, `normalizePollOption`, `pollOptionsFromBlocks` (ignoring
  foreign children and malformed votes), `isPollClosed` (manual close, static
  deadline, and linked resolved deadline including fail-open on missing/invalid/
  redacted/offline values), `pollTotals` (vote counts, unique voters,
  percentages), `formatPollDeadline` (countdown and expired labels for datetimes
  and UTC date-only values with `Intl.DurationFormat` and fallback),
  `newPollChildBlocks`, and local date-time input round-trip conversion.
- `FR-POLL-003`–`FR-POLL-005`, `FR-POLL-008`–`FR-POLL-014`, `FR-POLL-017` —
  `web/src/lib/app/page/blockPolls.svelte.test.ts` verifies `blockPollOptions`,
  `updatePollConfig` (including `deadlineRef` persistence and unlinking with
  undo/redo), single-choice atomic vote switching and unvoting via
  `setBlocksFields`, multi-choice independent vote toggling, concurrent
  multi-replica CRDT vote merges and concurrent rename + vote merges,
  `addPollOption`, `renamePollOption` (preserving votes), `removePollOption`,
  static and live linked deadline voting locks (including fail-open on redacted/
  offline/missing linked properties), and read-only write refusal.
- `FR-POLL-001`, `FR-POLL-003`, `FR-POLL-004`, `FR-POLL-006`–`FR-POLL-019` —
  `web/src/lib/components/blocks/PollBlock.test.ts` renders open, closed,
  expired, single-choice, multi-choice, linked-deadline, and read-only polls;
  checks native radio/checkbox markup without list wrappers, vote callbacks and
  single-choice unvoting, live counts/percentages/progress fills, `MemberAvatar`
  rendering, expandable Voters breakdown and `onOpenUser` callbacks, writer
  settings form (question, multiple-choice toggle, static deadline set/clear,
  `SegmentedControl` **Date & time** / **Page property** switching,
  `SearchPicker` + `FieldDropdown` filtering `date`/datetime/parseable-string
  properties, empty-property notice, validation error on incomplete property
  link, **Unlink** snapshotting resolved deadline or clearing when unresolved,
  manual close/reopen preserving `deadlineRef` and hiding reopen when expired),
  linked-source badge navigation (`openDocumentReference`), live countdown and
  auto-locking for date-only and datetime linked properties, redacted/offline/
  invalid/missing linked notices without leaking redacted targets, option
  add/rename/remove (including minimum-2-options guard, IME-safe `Enter`/
  `Escape`), and tolerant rendering of null/empty configs.
- `FR-POLL-016`–`FR-POLL-019` — `web/src/lib/components/blocks/PollBlock.browser.test.ts`
  verifies in real Chromium the linked deadline picker flow (`SegmentedControl`,
  `SearchPicker`, `FieldDropdown`, **Unlink**), linked source badge navigation
  and styling in light and dark themes, live expiry locking, and keyboard Escape
  handling without console errors.
- `FR-POLL-017` — `web/src/lib/app/page/references.svelte.test.ts` verifies
  live tracking of linked poll `deadlineRef` references in
  `referencesState.referenceValues` for both current-page and cross-page date /
  datetime properties, including `FR-ACCESS` redaction and `FR-ACCESS-012`
  offline availability handling.
- CRDT, clipboard, view exclusion, and page integration —
  `crates/planrs-crdt/src/tests/blocks.rs`, `web/src/lib/collab/pageBlocks.test.ts`,
  `web/src/lib/collab/blocksInside.test.ts`, `web/src/lib/models/page/blockFields.test.ts`,
  `web/src/lib/editor/pageClipboard.test.ts` (including `deadlineRef` clipboard
  round-trip and deep-clone isolation), `web/src/lib/app/page/viewSource.test.ts`,
  `web/src/lib/app/canvas/canvasViewObjects.test.ts`,
  `web/src/lib/components/page/PageSections.arrowKeys.browser.test.ts`, and
  `web/src/lib/components/page/PageSections.selection.browser.test.ts`.
