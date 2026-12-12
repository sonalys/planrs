# DR-0102: Automation support for Comments and Poll blocks

Status: accepted (2026-12-12)

## Context

`DR-0099` introduced rich opaque page blocks including `comments` (with child
`comment` blocks storing `author`, `body`, `createdAt`, `editedAt`, `resolved`,
`replyTo`, `like:<userId>`, `dislike:<userId>`, and `react:<emoji>:<userId>` in
`map:fields`) and `poll` (with `poll` config `{ question, multiple, deadline,
deadlineRef, closed }` in `map:blocks` and child `poll_option` blocks storing
`label` and `vote:<userId>` in `map:fields`). `PollBlock` also supports
linking a poll's deadline to a property on the same page or another page via
`poll.deadlineRef = { $ref: DocumentId, property: string }`.

Document automations (`DR-0062`–`DR-0096`, `automations.spec.md`) previously
resolved only page properties, checklists, and tables. Members need full
automation parity for `comments` and `poll` blocks:

- Triggering on top-level comments added, replies added, reactions/likes/dislikes
  added or removed, poll votes added or removed, manual poll closure, and
  poll deadline arrival (including property-referenced deadlines).
- Reading typed event payloads and live block state in conditions, transforms,
  and plugin calls.
- Acting on comments (posting comments/replies, resolving/reopening comments)
  and polls (closing/reopening polls) from both device and server runs.

This decision governs CRDT change tracking (`LocalChanges::blocks`), automation
DSL trigger/handle/write semantics, a new SQL projection table for server-side
poll deadlines (`document_automation_poll_deadlines`), cross-document deadline
re-projection and authorization, and visual flow editor integration.

## Decision

1. **Reuse `<expression v="1">` block/field addresses with zero wire or XML
   version bump.**
   - A `comments` block (`ValueAt::Block`) resolves as an own-page
     `Handle::List` (`source.kind = "comments"`) whose members are its shown
     child `comment` blocks in `list:display-order` order. Each comment exposes
     `id`, `author`, plain-text `body`, `created_at`, `edited_at`, `resolved`
     (writable via `For each` `Set`), `reply_to`, `likes`, `dislikes`,
     `like_count`, `dislike_count`, `reactions`, and `reaction_count`.
   - `Append` to a `comments` block (`Write::append_comment`) accepts either a
     non-empty plain-text `string` body or `{ body: string, reply_to?: string }`
     (flattening replies-to-replies to the top-level parent per `FR-COMMENT-016`),
     validates a non-empty UUID `author` (`FR-COMMENT-014`) and body length
     `<= 4000` characters (`FR-COMMENT-008`), writes a fresh UUIDv7 child
     `comment` block with `author` from the acting user (device runs) or
     automation author (server runs) and `createdAt` from `now`, and records
     the author in `map:commenters` (`FR-COLLAB-088`). Setting `resolved =
     false` removes `map:fields[<id>|resolved]` (`FR-COMMENT-011`). Wholesale
     `Set` replacement of a `comments` list and writes to read-only comment
     fields are statically and dynamically refused.
   - A `poll` block (`ValueAt::Block`) resolves as an own-page `Handle::Object`
     (`source.kind = "poll"`) carrying `{ question, multiple, deadline, closed,
     total_votes, voter_count, voters, options }`, and each field also resolves
     individually via `ValueAt::Field` (`source.kind = "poll_field"`). Only
     `closed` (`Boolean`) is writable via `Set` (`Planned::PollClosed`),
     updating `map:blocks[pollId].poll.closed` (`true` when closed, omitted
     when reopened). All other poll fields are read-only.

2. **Block event triggers (`<chip>.<event>`) with typed `trigger` payloads.**
   - Rule headers (`dsl/header.rs`) recognize domain events on own-page
     `comments` and `poll` chips:
     - Comments (device): `comment_added`, `reply_added`, `reaction_added`,
       `reaction_removed`, `like_added`, `like_removed`, `dislike_added`,
       `dislike_removed` (plus standard list events).
     - Poll (device): `vote_added`, `vote_removed`, `closed`.
     - Poll (server): `deadline` (`Trigger::PollDeadline { handle, block }`,
       `runs_on_device() == false`, `needs_server == true`).
   - Every block event supplies a strongly typed `Type::Record` payload bound
     to `trigger` (`ScopeRule.trigger_payload`), extending the same mechanism
     and visual `TriggerNode` `payload` port used by plugin triggers (`DR-0093`).
     Compatible events share identical payload schemas (`comment_added` +
     `reply_added`; all 6 reaction/like/dislike events; `vote_added` +
     `vote_removed`; `closed` + `deadline`) so combining them in one rule
     retains the full typed payload.
   - `planrs-automation` stays pure and Yrs-free: device-side diffs for
     comments, replies, reactions/likes/dislikes, poll votes, and manual poll
     closure are evaluated purely from `stored`, `previous`, `members`, and
     `before`. `CrdtDocument` extends `Tracked` / `LocalChanges` with `blocks`
     (capturing `value_before` on `map:blocks` edits) to detect `poll.closed`
     `false -> true` transitions and synthesizes before/after `likes`,
     `dislikes`, `reactions`, and `options` snapshots from `LocalChanges.fields`
     and `LocalChanges.inside`. Deleting a comment never fires reaction removal
     triggers, and deleting a poll option never fires `vote_removed`.

3. **Dedicated poll-deadline parser matching `PollBlock` (`DR-0099`).**
   - A shared pure parser (`parse_poll_deadline_ms`) parses `YYYY-MM-DD` as
     end-of-UTC-day `(date + 1 day)T00:00:00.000Z`, timezone-aware ISO-8601 /
     RFC 3339 datetimes as exact UTC milliseconds, and timezone-naive ISO-8601
     datetimes as UTC; expiry holds iff `deadline_ms <= now`.
   - `deadlineRef` (`{ $ref: DocumentId, property: string }`, dot-path property
     traversal unwrapping `{ type, value }` wrappers for `date`/`datetime`/
     `datetime_tz`/`string`) takes strict precedence over static `deadline`.
     Missing, malformed, or redacted values yield `None` (never expired).

4. **Server-side poll-deadline projection (`document_automation_poll_deadlines`).**
   - Migration `migrations/202612120002_automation_poll_deadlines.sql` adds
     child table `document_automation_poll_deadlines (document_id,
     automation_id, block_id, source_document_id, source_property,
     deadline_at, fired_deadline_at)` with cascading FK to
     `document_automations`, a partial due index on unfired rows
     (`deadline_at IS NOT NULL AND (fired_deadline_at IS NULL OR
     fired_deadline_at <> deadline_at)`), and a partial index on
     `source_document_id`.
   - Using a child table rather than reusing `document_automations.next_run_at`
     allows one automation to combine schedules and/or multiple `#Poll.deadline`
     triggers without collision and tracks per-poll fire-once state cleanly.
   - `CrdtDocument` adds a server-only `page_blocks_changed` observer so
     `DocumentCache` re-projects automations on `map:blocks` or `properties`
     edits whenever the document holds poll-deadline automations (zero cost on
     rich-text typing).
   - Manual closure (`poll.closed == true`) clears `deadline_at` to `NULL` so
     closing early suppresses duplicate deadline firing while reopening before
     a future deadline re-arms it; reopening a closed poll *after* its deadline
     `T` has already passed (`T <= now`) treats `T` as already-past
     (`fired_deadline_at = deadline_at`, no retroactive fire per `FR-AUTO-066`).
     Likewise, a deadline already `<= now` when first learnt, restored from
     trash, or moved from an already-fired past deadline to another past
     deadline records `fired_deadline_at = deadline_at` so past deadlines never
     fire retroactively or double-fire. Conversely, shortening an
     **already-armed unfired** deadline (`old.deadline_at IS NOT NULL AND
     old.fired_deadline_at IS NULL`, whether static or via `deadlineRef`) to a
     timestamp `<= now` leaves `fired_deadline_at = NULL` so the trigger fires
     once on the next scheduler tick, just as future deadlines missed during
     server downtime fire once on recovery. Claiming advances
     `fired_deadline_at = deadline_at` atomically inside `FOR UPDATE SKIP
     LOCKED` before execution (`FR-AUTO-024`), and `document_automations` always
     retains a parent row (with nullable `next_run_at`/`schedule_error`) for
     poll-deadline-only automations, including across `clone_document` and batch
     creation.
   - Referenced `deadlineRef` propagation: whenever any document's `properties`
     change (CRDT update, property rename/delete, REST/GraphQL
     `update_document_properties`, document/clone/batch creation, or
     trash/restore), the repository refreshes referencing rows via the
     `source_document_id` index (implemented identically in Postgres and
     in-memory repositories). On the device, same-page `deadlineRef` property
     edits in `planrs-crdt` and readable cross-page `deadlineRef` property edits
     in `automationRunner.ts` reconstruct before-change properties so `#Poll ›
     Deadline` (`changed`) triggers and formulas observe the transition cleanly.
   - Authorization (`FR-ACCESS`, `FR-AUTO-022`): before executing a claimed
     cross-page deadline, `controller/automations.rs` verifies the automation's
     author has `can_write(document_id)` AND `can_read(source_document_id)`
     (failing without leaking the referenced date if revoked), re-validates the
     live resolved deadline, and injects the resolved UTC ISO timestamp into
     `run_poll_deadline_automation_with`. `GET /api/documents/{id}/automations`
     withholds deadline-derived `next_run_at` if the caller lacks read access
     to `source_document_id`.

5. **Execution traces & visual flow editor.**
   - `TraceTriggerKind::PollDeadline` (`poll_deadline`) distinguishes server
     poll-deadline executions in `map:automation-traces` and `FlowTracePanel`.
   - `TriggerNode` exposes its `payload` output port and `SchemaBlock` preview
     for all 12 comments/poll block events, `ValueSourceNode` exposes `Add item`
     on `comments` references and `Set` on `Poll › Closed` references, and
     `automationRunner.ts` supports cross-page client runs for comments/poll
     blocks with actor attribution.

## Consequences

- **Positive** — Full parity for Comments and Poll blocks across DSL, WASM,
  local CRDT runs, cross-page client runs, server scheduled/deadline runs,
  plugins, traces, and the visual flow editor without bumping the wire protocol
  or `<expression v="1">` XML format.
- **Positive** — Separate child table cleanly supports multiple polls and mixed
  schedule/deadline automations, atomic fire-once claiming (`FOR UPDATE SKIP
  LOCKED`), and indexed cross-page `deadlineRef` reactivity.
- **Negative** — Cross-document property edits execute an extra indexed lookup
  against `document_automation_poll_deadlines` (empty partial-index fast path
  when no polls link to the edited page).
- **Invariants** — `FR-AUTO-013` (automation writes never re-trigger),
  `FR-AUTO-022` / `FR-ACCESS` (server checks author write access on the page
  and read access on any cross-page `deadlineRef` target; status endpoint never
  leaks unreadable deadlines), `FR-AUTO-064` (cross-automation and cross-rule
  loop detection includes comments and poll locations), `FR-AUTO-066` (past
  deadlines never fire retroactively), `FR-COMMENT-016` (1-level reply
  flattening), `FR-COLLAB-088` (commenter register kept in sync).
- **Follow-up** — Chained multi-hop `deadlineRef` (a property referencing a
  third page's property) is out of scope for server projection; direct 1-hop
  `deadlineRef` to same-page or another page's property (including nested dict
  dot-paths) is supported.

## Alternatives considered

- **Reusing `document_automations.next_run_at` for poll deadlines** — Rejected
  because a single automation could not hold both a schedule and a poll
  deadline (or two polls' deadlines), and claiming would not identify which
  poll fired or preserve per-poll `fired_deadline_at` state across unrelated
  edits.
- **Running poll deadline triggers on open clients** — Rejected because polls
  must trigger reliably when nobody has the page open, matching `schedule`
  (`DR-0062`, `DR-0064`), and must be eligible to invoke server plugins
  (`DR-0073`).
- **Exposing raw `like:*`/`react:*`/`vote:*` dynamic CRDT field keys directly
  in the DSL** — Rejected because user IDs and emoji characters in field keys
  would be unusable in visual flows and brittle across concurrent edits; typed
  block events with structured `trigger` payloads and normalized list/count
  fields integrate directly with `Unpack Fields`, conditions, and templates.

## Code anchors

- `crates/planrs-automation/automations.spec.md` — `FR-AUTO-300`–`FR-AUTO-308`.
- `crates/planrs-automation/src/{model.rs,rules.rs,rules/{check,exec}.rs,run.rs,analysis.rs,listing.rs,poll_deadline.rs,trace.rs,dsl/{header,scope,complete,document/service}.rs}` — handles, triggers, payloads, poll-deadline parser, static checks, and pure execution.
- `crates/planrs-crdt/src/{lib.rs,automations.rs}` — `Tracked::blocks` / `LocalChanges::blocks`, `page_blocks_changed`, comments/poll lookup/inputs/writes, and `run_poll_deadline_automation_with`.
- `crates/planrs-wasm/src/{crdt,automations}.rs` — actor attribution and WASM bridge.
- `migrations/202612120002_automation_poll_deadlines.sql`, `src/ports/repository/documents.rs`, `src/services/planning.rs`, `src/adapters/{document_cache,postgres/documents,memory/documents}.rs`, `src/controller/automations.rs` — server projection, cross-page reactivity, access control, and claiming/execution.
- `web/src/lib/{models,app,components/app}/automations/` — visual flow editor, value tree, compiler/decompiler, client runner, and trace panel.
