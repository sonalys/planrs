# DR-0004: One multiplexed WebSocket with reference-counted subscriptions

Status: accepted (2026-11-28)

## Context

A page view can need its own document, linked checklist items, table cells,
reference labels, presence, and access state at the same time. Opening one
WebSocket per document multiplies connections, session handling, and reconnect
logic. The transport also has to carry large CRDT updates and revoke writes
promptly when access changes.

## Decision

The client opens one WebSocket at `/api/ws` through a `DocumentHub` singleton.
Subscriptions are reference-counted groups keyed by `(documentId, mode)`, where
mode is `stream`, `document`, or `sections`. Document state starts as a full Yjs
update and later frames are incremental. Frames over 256 KiB are chunked with a
`YRSCHNK1` envelope. Persisted updates are acknowledged with `update_ack` so the
client can drop its queued copy.

The socket carries CRDT updates, awareness, document events, and access
snapshots. It does not carry general GraphQL queries or mutations; those stay on
`POST /api/graphql`. A write requires an active subscription and a current write
grant. The server rechecks access at most every two seconds and immediately
when relations change, then revokes subscriptions that lost read access.

## Consequences

- **Positive** — one connection and one session per client; shared replica for
  all modes of a document; natural reference counting; access revocation reaches
  live editors without polling.
- **Negative** — group lifecycle, grace timers, and replay coordination are
  complex; one connection carries unrelated document failures; chunking and
  acknowledgements need careful ordering; server memory holds per-document
  broadcast channels.
- **Invariants** — no general API over the socket (`FR-COLLAB-002`); writes are
  gated by subscription and grant (`FR-COLLAB-004`); queued offline updates are
  revalidated on reconnect (`FR-COLLAB-006`); awareness never grants writes
  (`FR-COLLAB-006`).
- **Follow-up** — the detailed frame protocol needs its own spec; today it is
  recoverable from router WebSocket tests and `web/src/lib/api/socket.test.ts`.

## Alternatives considered

- **One WebSocket per document** — rejected: connection and session explosion,
  duplicated reconnect logic.
- **GraphQL subscriptions over the same socket** — rejected: the document
  protocol needs binary frames, chunking, and acknowledgement that GraphQL
  subscriptions do not model well.
- **Polling or HTTP long-poll** — rejected: latency and write-revocation
  requirements.

## Code anchors

- `src/controller/ws_session.rs`, `ws_protocol.rs`, `events.rs`, `hub.rs` —
  socket upgrade, subscription modes, write
  revalidation, chunk assembly, access broadcasts.
- `web/src/lib/api/socket.ts` — hub, groups, grace timers, replay, cross-tab
  broadcast.
- `web/src/lib/api/chunks.ts` — chunk envelope.
- `web/src/lib/collab/awareness.ts` — presence payloads.
- Router WebSocket tests, `web/src/lib/api/socket.test.ts`,
  `socketOffline.test.ts`, `socketReconnect.test.ts` — evidence.
