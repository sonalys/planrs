# DR-0036: The server removes a connection's awareness clients when it leaves

Status: accepted (2026-12-01)

## Context

The server relays awareness updates without reading them (DR-0004). When a
tab closed, its avatar, caret, canvas pointer, and canvas selection stayed on
everyone else's page until the Yjs awareness timeout of 30 seconds removed
the state, and the page did not redraw on that timeout, so the presence could
stay until some other update arrived. Writers expect someone who leaves to
disappear at once (`FR-PRESENCE-016`, `FR-PRESENCE-017`).

A closing tab cannot be relied on to announce that it is leaving: a crash, a
lost network, or a sleeping laptop sends nothing. The server is the only party
that always learns that a connection ended.

## Decision

- The server reads the header of each awareness update it relays (the Yjs
  awareness encoding: for each entry a client id, a clock, and the state as
  JSON) without keeping the state. It remembers, per document, which
  connection last published each client id and at which clock; an entry whose
  state is `null` forgets the client.
- When a connection closes, or drops its last subscription to a document
  (unsubscribing, or losing read access), the server relays, for each client
  id it still owns on that document, an ordinary awareness update with the
  same clock and a `null` state. Yjs removes a state on exactly that update,
  so clients need no new message and no protocol change.
- The registry relays each update while it holds its lock, so a removal and
  a later publish of the same client reach subscribers in the order the
  registry saw them.
- A client id published later through another connection belongs to that
  connection; the old connection's close removes nothing for it. This keeps a
  reconnecting tab on screen.
- On the client, a timed-out or removed remote state redraws presence like any
  remote update. A client that subscribes to a document again republishes its
  state with a new clock: Yjs keeps the clock of a removed state and ignores
  a state that comes back with the same one.
- Nothing is persisted; awareness stays an ephemeral relay
  (`NFR-PRESENCE-001`).

## Consequences

- **Positive** — a closed tab disappears for everyone as soon as the server
  sees the connection end, however the tab ended.
- **Positive** — older clients understand the removal, because it is a
  normal awareness update.
- **Negative** — the server parses every awareness update and holds a small
  map of client ids per document; a malformed update is relayed as before but
  not tracked.
- **Negative** — a client id is not authenticated: a client could publish
  another client's id and, by closing, remove it. Awareness was already
  unauthenticated (any client can publish any state), so this adds no new
  power.
- **Invariants** — awareness never grants writes (`FR-COLLAB-006`); a client
  still connected through another connection keeps its presence
  (`FR-PRESENCE-016`).

## Alternatives considered

- **The client removes itself on `pagehide`** — rejected as the only fix: it
  misses crashes and lost networks. It may be added later as an extra.
- **A new "client left" message** — rejected: every client would need to
  learn it, while the Yjs removal update already says the same thing.
- **A shorter awareness timeout** — rejected: more renewal traffic, and still
  not immediate.

## Code anchors

- `src/controller/awareness.rs` — the per-document owner registry, reading
  awareness updates, and encoding removals.
- `src/controller/events.rs` (`publish_awareness`, `release_awareness`,
  `release_all_awareness`), `src/controller/router.rs` (`AppState`).
- `src/controller/ws_session.rs` — release on unsubscribe, access loss, and
  close.
- `web/src/lib/collab/awareness.ts` (`awarenessChangePlan`),
  `web/src/lib/app/pageDocument.svelte.ts` — presence redrawn on timeout.
- `src/controller/tests.rs`, `src/controller/awareness.rs` (unit tests),
  `web/src/lib/collab/awareness.test.ts` — evidence.
