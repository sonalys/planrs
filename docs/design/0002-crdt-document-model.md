# DR-0002: Yrs CRDT for content, server-authoritative structural metadata

Status: superseded by DR-0014 (2026-11-29)

## Context

Pages are edited concurrently, offline, and in small increments. The server also
needs to list, filter, and authorize documents without decoding every CRDT.
Structural fields such as a page's folder must not be merged like user content:
a stale offline edit must not silently move a page.

## Decision

Each document's content is a Yrs CRDT. A document defines a section shape and
stores typed section values (string, number, boolean, array, reference, date,
date-time, or a view definition); the WASM boundary passes those values as JSON
strings. A page keeps its ordered layout in a `page_sections` map plus a
`page_section_order` array, while its title and user-authored properties live in
the CRDT `properties` map. Checklist entries and linked table sources are
documents referenced by id; local table rows and cells live in the table
section.

Structural metadata (`content_type`, `folder`, `parent`) lives in the Postgres
JSONB `properties` column outside the CRDT and changes only through the
server-authoritative document-properties mutation. A projection of non-structural
properties into JSONB supports listings and filters. The server stores the latest
snapshot plus incremental updates; Yrs garbage-collects deleted blocks on commit.

## Consequences

- **Positive** — concurrent edits converge without a central lock; offline
  editing works; the server can filter and authorize from JSONB without
  replaying content; references stay stable when labels change.
- **Negative** — section values are merged at section granularity, so two
  concurrent rewrites of one array resolve to one complete value rather than a
  field-level merge; the section shape must be defined before writes; every
  client change needs WASM serialization.
- **Invariants** — structural metadata never enters the CRDT
  (`FR-DOC-001`); a page has at least one section; table cell identity is row
  key plus column id, never coordinates; a same-section rewrite converges to
  one value without duplicates (`FR-SYNC-006`).
- **Follow-up** — the editor/table/property specs are still gaps; their
  section-shape rules are currently recoverable only from tests.

## Alternatives considered

- **Operational transformation over rich text JSON** — rejected: more server
  state and a harder offline story than a CRDT.
- **Whole-document last-writer-wins JSON** — rejected: loses concurrent edits
  and produces large writes.
- **Relational rows for every block** — rejected: poor fit for rich text
  ranges and offline merge; the JSONB projection already answers filters.

## Code anchors

- `src/crdt.rs` — section shapes, `CrdtDocument`, page section commands.
- `src/workspace_core.rs` — native/WASM document and workspace composition.
- `src/adapters/postgres.rs` — snapshot and update persistence, JSONB projection.
- `web/src/lib/models/types.ts`, `pageFlow.ts`, `sectionCommands.ts` — client
  section model and flow rules.
- `tests/crdt_conflicts.rs`, `web/src/lib/api/crdtConflict.test.ts` — merge
  evidence.
