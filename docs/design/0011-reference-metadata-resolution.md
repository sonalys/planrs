# DR-0011: On-demand reference metadata resolution

Status: accepted (2026-11-29); the offline rule for unknown targets is
superseded by DR-0054 (2026-12-03): offline, a target the device does not
know shows as not available offline instead of redacted, and a lookup
answered from the device's own copy is not remembered as a denial

## Context

The server filters the document list by readability before returning it, and
the client resolves reference, checklist, and table-cell access from that local
metadata with the shared ReBAC engine (`DR-0003`). A page that is readable but
absent from the local snapshot — because it was created in another tab, by
another user, or after the list was fetched — therefore had no metadata at all.

The redaction rules treated that missing metadata exactly like a denial: the
table cell and property render paths hid the value as `[Redacted]`. The page
list is only refetched at boot, after a short freshness window, or when access
relations change, so a long-lived tab kept the false denial until a reload
rebuilt the list. That is the `[Redacted]`-until-reload incident.

## Decision

Missing metadata is `unknown`, not `unreadable`. The reference access resolver
returns one of `readable`, `unreadable`, `unknown`, or `unavailable` (WASM
core missing).

While online, the client resolves an `unknown` target through the existing
server-authorized single-document query. The value stays hidden until the query
resolves, so a denied target never renders as a link and no subscription is
opened for an id the local snapshot cannot vouch for. The server remains the
authority: a returned summary adds the page to the local metadata and renders
it; a null answer records the target as denied and redacts it. Offline,
`unknown` stays redacted because there is no authority to resolve it. A missing
WASM core keeps the previous fail-open behavior.

A server denial is authoritative over a stale local `readable` decision until
the access snapshot changes. The client memoizes reference decisions per
target; dropping that memo bumps a reactive generation that render consumers
read, so a decision can never stick after the authorization inputs or the
hydrated metadata change.

## Consequences

- **Positive** — a readable page is no longer redacted just because its metadata
  is stale; the fix also covers table cells, page properties, and rich-text
  reference annotations because they all share the resolver.
- **Positive** — the server still decides access; the client never renders a
  target the server refuses, and an unknown id never opens a subscription or
  reads the offline cache.
- **Positive** — the table subscription now redacts on a forbidden or fatal
  close instead of only relying on the local snapshot.
- **Negative** — an unknown target costs one document query per tab per target,
  plus one metadata entry held in memory; denied targets are cached until the
  access snapshot changes, and transient failures back off for 30 seconds.
- **Negative** — a stale target stays `[Redacted]` for one metadata round trip
  before it renders.
- **Invariants** — a known denial always redacts; offline unknown targets are
  redacted; `unknown` is never written to the trusted local authorization
  snapshot until the server confirms the page (`FR-ACCESS-001`,
  `FR-ACCESS-007`).
- **Follow-up** — prune hydrated and denied entries when the page list is
  refetched, and cover the online hydration path with a browser test once the
  app has one.

## Alternatives considered

- **Refetch the whole document list when a target is unknown** — correct but
  unbounded: a workspace with thousands of pages pays a full paginated list for
  one reference, and an unreadable target would keep triggering refetches.
- **Keep unknown targets visible while the fetch runs** — turns a missing
  metadata entry into a clickable link and opens a subscription before the
  server authorizes the id.
- **Fail open for unknown targets offline too** — leaks cached content after a
  revocation when no server is available to check.
- **Keep treating missing metadata as denied** — preserves the incident; a
  readable page stays redacted until a reload.
- **Trust the reference's presence in the CRDT** — presence does not imply read
  access after a revoke.

## Code anchors

- `web/src/lib/models/referenceAccess.ts` — access-kind classification and the
  visibility policy.
- `web/src/lib/app/access.svelte.ts` — `referenceAccess`, `ensureReferenceMetadata`,
  `referenceDisplayAccess`, `tableDocumentReadable`, and the memoized
  `referenceAccessCache` generation.
- `web/src/lib/components/page/PropertyValueDisplay.svelte` — renders a
  reference unless the caller reports it unreadable.
- `web/src/lib/components/table/tableCells.ts` — cell redaction contract.
- `web/src/lib/models/referenceAccess.test.ts`,
  `web/src/lib/components/table/staleReferenceRedaction.test.ts`,
  `web/src/lib/components/page/PropertyValueDisplay.test.ts` — evidence.
