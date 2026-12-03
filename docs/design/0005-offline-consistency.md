# DR-0005: Offline cache, last-writer-wins outbox, and write-gated replay

Status: accepted (2026-11-28); CRDT replay amended by DR-0051 (2026-12-03):
the device sends an update it holds whatever it believes about its write
grant, and the server's answer settles it

## Context

The workspace must open and remain editable without a network. Sharing also
changes access, which is not CRDT content and must not be replayed blindly.
The client needs a bounded cache rather than downloading the whole workspace,
and it must not resurrect writes after access is revoked.

## Decision

The browser maintains a bounded offline set in IndexedDB (`planrs-offline`):
cached documents, pending CRDT updates, and the binary workspace snapshot used
by the WASM core. Documents enter the set by recency, can be pinned or excluded,
and linked dependencies (references, checklist items, view sources, table cells)
are retained with their source. A service worker precaches the shell and lazy
assets; navigation is network-first, `/assets/` is cache-first, and `/api/` is
never cached.

Reads and relation edits go through the shared transport facade. It uses the
remote GraphQL endpoint when online and falls back to the local WASM core on a
network error. Relation edits are queued in a last-writer-wins outbox keyed by
`(subject, object type, object id)` and replayed in order; rejected edits are
dropped and reported. Structural property patches use a separate FIFO queue.

CRDT updates are optimistic and persisted locally, but replay requires a current
write grant. After access is downgraded or revoked, the queued update is
rejected rather than applied. Operations that require the server, such as page
creation, trash, and history, fail with a clear offline error instead of
inventing a local result.

## Consequences

- **Positive** — reading and editing survive disconnects; the cache is bounded
  and policy-driven; relation edits collapse to the latest intent; revoked
  access cannot be bypassed with a queued write.
- **Negative** — two queues (CRDT and relations) plus a property queue need
  ordering discipline; IndexedDB schema changes need cleanup; offline feature
  coverage is narrower than online; service-worker updates can serve stale
  shells until reload.
- **Invariants** — the server remains authoritative (`FR-COLLAB-004`); the
  outbox is LWW per tuple (`FR-REL-035`); replay is in order (`FR-REL-036`);
  the local transport supports the same operations as remote for supported
  features (`FR-SYNC-002`); cache cleanup never removes a pinned document.
- **Follow-up** — add a service-worker/offline reload test and an
  `offline.spec.md` before expanding offline-only features.

## Alternatives considered

- **Cache everything** — rejected: unbounded storage and stale access data.
- **Replay CRDT updates without rechecking access** — rejected: revoked users
  could persist writes.
- **Queue every mutation, including creates and deletes** — rejected: id
  allocation, folder placement, and trash semantics need the server.
- **Rely on the service worker alone** — rejected: it caches assets, not
  workspace data or CRDT state.

## Code anchors

- `web/src/lib/api/offline.ts` — IndexedDB stores, rotation, policies, cleanup.
- `web/src/lib/api/offlineLinks.ts` — linked-document closure.
- `web/src/lib/api/workspaceQueue.ts` — LWW relation outbox.
- `web/src/lib/api/workspaceSocket.ts` — transport selection, fallback, replay.
- `web/src/lib/api/socket.ts` — pending update replay and write gating.
- `web/public/sw.js`, `web/vite.config.ts` — shell precache and strategy.
- `web/src/lib/api/offline.test.ts`, `workspaceSocket.test.ts`,
  `socketReconnect.test.ts` — evidence.
