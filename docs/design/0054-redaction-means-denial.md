# DR-0054: Redaction means a denial; a lost connection is not one

Status: accepted (2026-12-03); supersedes the offline rule of DR-0011. Its
checklist-entry rules (`FR-CHECK-063`–`065`) are withdrawn by
[DR-0068](0068-values-stored-in-our-own-format.md) package 6a-1b: no entry
is a document of its own, and an entry block is never redacted on its own
(`FR-CHECK-093`)

## Context

The redaction placeholder, `[Redacted]` with the reason "You do not have
access to this document.", tells the reader that they may not read the
target. DR-0011 made a target missing from the device's metadata `unknown`
rather than denied and resolved it on demand while online. Offline it kept
`unknown` redacted, because no authority could resolve it there.

Several paths showed that placeholder for things that were not denials:

- **Checklist entries.** A failed first read of an entry's page was treated
  as a refusal and redacted, whatever the cause: the wait for the
  subscription's first state timing out, a page not cached for offline use,
  or a closed connection. A server restart under an open page could redact
  every entry that had not answered yet.
- **Reference lookups.** When the on-demand lookup of an unknown target found
  the network gone, the workspace client answered it from the device's own
  copy. That copy knowing nothing of the page came back as `null`, the same
  answer as a server denial, so the target was remembered as denied. A
  remembered denial outranks the device's own access model until the access
  relations change (DR-0011), so the reference stayed redacted after the
  connection returned.
- **Unknown targets offline.** By DR-0011's rule, every reference, property
  value, linked table cell, and preview whose target the device did not know
  was redacted while offline.

A member reported it: when the connection drops, content should not turn
redacted; it should fall back to what the device holds. Asked about targets
the device holds nothing of, they decided that while the connection is
offline those show as not available.

The app already drew this line in two places. A table keeps its rows through
a dropped connection and redacts a row only when the server drops its
document (`FR-TABLE-087`, found by the server-restart stress run of
DR-0053). An image block says its image is not available offline rather than
redacting it (`FR-IMAGE-039`).

## Decision

- **Redaction is reserved for a denial.** A value is redacted only when the
  server refuses its document (`forbidden`, `not found`, a lookup answered
  with no document, or a subscription closed with `DOCUMENT_UNAVAILABLE`), or
  when the device's access model, built from the access relations and the
  saved offline access snapshot, denies read access. A closed or lost
  connection, a timeout, a network error, and a page that is not cached for
  offline use are transport outcomes and never redact.
- **A dropped connection keeps what is on screen.** A value already shown
  stays shown; its subscription comes back with the connection (DR-0004) and
  brings any change, or the server's refusal. A checklist entry that has not
  shown its values yet shows as not available offline while the connection is
  offline and stays loading while it is online (`FR-CHECK-063`,
  `FR-CHECK-064`, `FR-CHECK-065`). Checklist and table reads tell a refusal
  from a transport failure by recognising the server's refusal (its
  `forbidden` or `not found` answer, or a subscription closed with
  `DOCUMENT_UNAVAILABLE`) through one shared check, not by a list of
  transport failures, because transport failures come in many
  shapes (timeouts, fetch errors, close codes, cache misses) and any new one
  would otherwise redact again.
- **A target the device holds nothing of shows as not available offline.**
  While the connection is offline, a reference, property value, linked table
  cell, checklist entry, or preview whose target is not in the device's
  offline copy, and that the device's access model does not deny, shows
  `[Not available offline]` with the reason "This page is not available
  offline. It is shown once the connection returns." (`FR-ACCESS-012`). It is
  drawn muted, not with the redacted look. Only the label changes: the value
  stays hidden, no link is drawn, no subscription is opened, and the offline
  cache is not read for an id the access snapshot cannot vouch for, as DR-0011
  requires. The placeholder stands in for a value and is not content, so it is
  never saved into a page and a copy does not carry it (`FR-ACCESS-013`).
  When the connection returns, by either the browser coming back online or
  the server connection reopening, every target in this state is looked up
  again (`FR-ACCESS-015`) and DR-0011's online rule (`FR-ACCESS-007`)
  applies: the target is shown once the server confirms it, and redacted only
  on a denial.
- **An answer from the device's own copy is never remembered as a denial.**
  A lookup whose answer came from the device's copy rather than the server
  records nothing; the target is looked up again once the connection returns
  (`FR-ACCESS-011`, `FR-ACCESS-015`). Only the server's own answer is
  remembered as a denial.
- **A known denial still redacts offline.** A target the device's access
  model or a remembered server answer denies stays redacted while offline
  (`FR-ACCESS-014`), so DR-0011's invariant that a known denial always
  redacts holds on both sides of the connection.

This supersedes only DR-0011's sentence "Offline, `unknown` stays redacted"
and its invariant "offline unknown targets are redacted". The rest of DR-0011
stands.

## Consequences

- **Positive** — a reader can tell "you may not read this" from "this device
  cannot reach it now"; a dropped connection or a server restart no longer
  makes a page look as if access was revoked.
- **Positive** — nothing leaks: every hidden state still hides the value, and
  an unknown id still opens no subscription before the server confirms it.
- **Positive** — the connection returning heals everything without a reload
  or a change to the access relations.
- **Negative** — a target revoked while the device was offline, and never
  known to the device, shows as not available offline until the connection
  returns and only then as redacted. It shows nothing the reader did not
  already have: the reference itself is in a document they can read.
- **Negative** — every surface now has three hidden states (redacted, not
  available offline, loading) instead of two. A new surface that shows the
  redaction placeholder for any failed read brings the bug back; the offline
  outcome comes from `referenceVisibility` for references and from
  `entryRefused` for checklist reads.
- **Negative** — a refusal the server sends in a shape the checklist reads do
  not recognise leaves the entry unloaded or not available offline instead of
  redacted. Its value stays hidden, so this fails toward showing less, not
  more.
- **Invariants** — redaction only on a server refusal or a denial by the
  device's access model (`FR-ACCESS-012`, `FR-CHECK-065`, `FR-TABLE-087`); a
  value already shown survives a dropped connection (`FR-CHECK-063`,
  `FR-TABLE-087`); no denial is remembered from the device's own copy
  (`FR-ACCESS-011`); a known denial always redacts, online and offline
  (`FR-ACCESS-014`); an unknown target is shown only after the server
  confirms it (`FR-ACCESS-007`).
- **The placeholder is drawn, never stored** — a reference not available
  offline draws its placeholder in place of the stored label and marks it,
  so the placeholder never reaches the page's content, and a copy keeps the
  reference while leaving the placeholder text out (`FR-ACCESS-013`).
- **Follow-up** — no test yet drives the browser's own return to the
  network end to end; the reconnect is covered at the level of the
  connection flag and each surface's resolver (`FR-ACCESS-015`).

## Alternatives considered

- **Keep redacting unknown targets offline (DR-0011)** — the reported bug: it
  tells the reader they lost access when only the connection is gone.
- **Show the device's cached copy of an unknown target offline** — fails open;
  DR-0011 rejected it because it leaks cached content after a revocation that
  the device has not seen.
- **Show the loading placeholder offline** — promises progress that cannot
  come while offline, and looks broken for as long as the device stays
  offline.
- **Remember the offline answer as a denial and clear it on reconnect** —
  still redacts while offline, and correctness then depends on every
  reconnect path clearing it; recording nothing is simpler and cannot stick.
- **Classify checklist read failures by a list of transport errors** — any
  transport failure not on the list redacts again; listing the server's
  refusal codes instead fails toward hiding the value without calling it a
  denial.

## Code anchors

- `web/src/lib/models/referenceAccess.ts` — `referenceVisibility` and its
  `offline` outcome.
- `web/src/lib/models/references.ts` — `OFFLINE_REFERENCE` and
  `OFFLINE_REASON`.
- `web/src/lib/app/access.svelte.ts` — `ensureReferenceMetadata` (a denial
  remembered only from the server's own answer), `referenceDisplayAccess`
  (`'offline'`), `referenceOfflineUnavailable`, and `syncReferenceTargets`;
  `web/src/lib/api/workspaceSocket.ts` — `callFrom` and `lookupDocument`,
  which say whether an answer came from the server.
- `web/src/lib/app/connection.svelte.ts` — `networkOnline` coming back by any
  path looks the targets up again (`FR-ACCESS-015`).
- `web/src/lib/api/socket.ts` — `isDocumentRefused`, the one check for a
  server refusal used by the hub, checklists, and tables.
- `web/src/lib/app/references.svelte.ts` — the not available offline label
  for references in text, labels that never hold it
  (`resolveReferenceLabel`), and page checklist entries judged by their
  subscription (`awaitChecklistEntry`);
  `web/src/lib/app/linkedChecklist.svelte.ts`,
  `web/src/lib/app/checklistItems.svelte.ts`, and
  `web/src/lib/components/view/viewPreviews.ts` — linked checklists and view
  previews.
- `web/src/lib/editor/offlinePlaceholder.ts` and the copy path in
  `web/src/lib/components/page/PageSections.svelte` — copying leaves the
  placeholder out.
- `web/src/lib/app/blockChecklists.svelte.ts` — `entryRefused` and the
  offline set of a checklist's entries; `web/src/lib/models/checklist.ts` and
  `checklistView.ts` — the entry's `offline` state.
- `web/src/lib/app/tableData.svelte.ts` (`tableDocOffline`),
  `tableCells.svelte.ts`, `canvas.svelte.ts` — rows, cells, and canvas
  objects not available offline.
- `web/src/lib/components/page/ChecklistRowContent.svelte`,
  `PropertyValueDisplay.svelte`, `web/src/lib/components/app/PageTableCell.svelte`,
  `PageViewTableCell.svelte`, `web/src/lib/components/editor/RichTextEditor.svelte`,
  and `.reference-offline`, `.property-reference-offline`, and
  `.offline-checklist-label` in `web/src/app.css` — how the state is drawn,
  at 4.5:1 contrast or more in both themes. (History: the checklist entry's
  offline label and `.offline-checklist-label` were removed with DR-0068
  package 6a-1b, when no entry was a document left, `FR-CHECK-093`.)
- `web/src/lib/models/referenceAccess.test.ts`,
  `web/src/lib/app/referenceMetadata.svelte.test.ts`,
  `web/src/lib/app/blockChecklists.svelte.test.ts`,
  `web/src/lib/app/linkedChecklist.svelte.test.ts`,
  `web/src/lib/app/referenceLabels.svelte.test.ts`,
  `web/src/lib/app/networkRestored.svelte.test.ts`,
  `web/src/lib/api/workspaceSocket.test.ts`,
  `web/src/lib/app/referenceAccessBatch.test.ts`,
  `web/src/lib/app/tableData.svelte.test.ts`,
  `web/src/lib/components/table/staleReferenceRedaction.test.ts`,
  `web/src/lib/components/page/ChecklistBlock.test.ts`,
  `web/src/lib/components/view/viewPreviews.test.ts`,
  `web/src/lib/editor/offlinePlaceholder.test.ts`,
  `web/src/lib/components/editor/RichTextEditor.test.ts` — evidence.
