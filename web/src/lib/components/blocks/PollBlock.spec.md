# Poll Block Specification

Status: implemented (2026-12-11)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: embedded poll blocks on a page — displaying a question and selectable
options, casting and changing single-choice or multiple-choice votes, storing
concurrent CRDT votes on child `poll_option` blocks, showing live counts,
percentages, progress fills, and voter attribution, managing options and poll
settings (question, choice mode, optional deadline, manual close/reopen), and
enforcing read-only rendering for readers.

Implemented by: `PollBlock.svelte` (the poll card, voting controls, voter
avatars and expandable breakdown, and writer settings/option editor),
`models/page/poll.ts` (poll types, tolerant DR-0067 normalizers, totals,
deadline countdown formatting, and initial child block creation),
`app/page/blockPolls.svelte.ts` (reading child options and applying atomic CRDT
writes for voting, poll configuration, and option CRUD),
`crates/planrs-crdt/src/blocks.rs` and `collab/{pageBlocks,blocksInside}.ts`
(`poll` record key and `all_fields_in_map("poll_option")`),
`models/page/{blockType,blockFields,pageModel,sectionCommands}.ts`,
`app/page/sectionCommands.svelte.ts`, `editor/{pageClipboard,pageBlockClipboard}.ts`,
`PageBlockRenderer.svelte`, `PageSections.svelte`, `PageBody.svelte`, and
`styles/poll-block.css` (responsive container-query layout, choice-card
selection states, focus rings, reduced-motion, and forced-colors styling).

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
  record `{ question, multiple?, deadline?, closed? }` (DR-0099).
- **Poll option** — a child block of type `poll_option` whose `parent` is the
  poll block id and whose fields (`label` and `vote:<userId>` entries) live in
  `map:fields`.
- **Vote field** — a `map:fields` entry keyed `<optionId>|vote:<userId>` whose
  value is `true` while the member's vote is cast and absent (`null` on write)
  when withdrawn.
- **Closed poll** — a poll whose `closed` flag is `true` or whose valid ISO-8601
  `deadline` timestamp is at or before the current time.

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
  strings, non-`poll_option` child blocks, or non-boolean or malformed vote
  fields shall never throw; invalid optional fields and foreign children shall
  be ignored without mutating stored data (DR-0067).

## Out of scope

- Allowing page viewers (`canWrite = false`) to cast votes without write access
  to the page document (DR-0099).
- Anonymous or secret-ballot polls that hide voter identities from other
  members.
- Offering poll blocks as live view sources (`VIEWABLE = false`, DR-0099).

## Acceptance criteria

- `FR-POLL-002`, `FR-POLL-006`, `FR-POLL-012`, `FR-POLL-013`, `FR-POLL-015` —
  `web/src/lib/models/page/poll.test.ts` covers tolerant `parsePollConfig`
  normalization (empty question, valid/invalid ISO deadlines, malformed shapes),
  `isPollOptionBlock`, `normalizePollOption`, `pollOptionsFromBlocks` (ignoring
  foreign children and malformed votes), `isPollClosed` (manual close and
  deadline expiry), `pollTotals` (vote counts, unique voters, percentages),
  `formatPollDeadline` (countdown and expired labels with `Intl.DurationFormat`
  and fallback), `newPollChildBlocks`, and local date-time input conversion.
- `FR-POLL-003`–`FR-POLL-005`, `FR-POLL-008`–`FR-POLL-014` —
  `web/src/lib/app/page/blockPolls.svelte.test.ts` verifies `blockPollOptions`,
  `updatePollConfig`, single-choice atomic vote switching and unvoting via
  `setBlocksFields`, multi-choice independent vote toggling, concurrent
  multi-replica CRDT vote merges and concurrent rename + vote merges,
  `addPollOption`, `renamePollOption` (preserving votes), `removePollOption`,
  deadline/closed voting locks, and read-only write refusal.
- `FR-POLL-001`, `FR-POLL-003`, `FR-POLL-004`, `FR-POLL-006`–`FR-POLL-015` —
  `web/src/lib/components/blocks/PollBlock.test.ts` renders open, closed,
  expired, single-choice, multi-choice, and read-only polls; checks native
  radio/checkbox markup without list wrappers, vote callbacks and single-choice
  unvoting, live counts/percentages/progress fills, `MemberAvatar` rendering,
  expandable Voters breakdown and `onOpenUser` callbacks, writer settings form
  (question, multiple-choice toggle, deadline set/clear, manual close/reopen,
  hiding reopen when expired), option add/rename/remove (including
  minimum-2-options guard, IME-safe `Enter`/`Escape`), and tolerant rendering of
  null/empty configs.
- CRDT, clipboard, view exclusion, and page integration —
  `crates/planrs-crdt/src/tests/blocks.rs`, `web/src/lib/collab/pageBlocks.test.ts`,
  `web/src/lib/collab/blocksInside.test.ts`, `web/src/lib/models/page/blockFields.test.ts`,
  `web/src/lib/editor/pageClipboard.test.ts`, `web/src/lib/app/page/viewSource.test.ts`,
  `web/src/lib/app/canvas/canvasViewObjects.test.ts`,
  `web/src/lib/components/page/PageSections.arrowKeys.browser.test.ts`, and
  `web/src/lib/components/page/PageSections.selection.browser.test.ts`.
