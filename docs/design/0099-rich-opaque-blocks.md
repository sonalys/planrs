# DR-0099: Rich opaque page blocks (poll, map, file, math, embed, comments)

Status: accepted (2026-12-11)

## Context

Pages support an ordered sequence of blocks in `map:blocks` and
`list:display-order` (DR-0058, DR-0060), where text and headings live in
`text:body` and every other block is an opaque widget rendered by
`PageBlockRenderer.svelte` inside a ProseMirror `widget` atom node (DR-0014,
DR-0068, DR-0086). Until now the opaque block kinds were `checklist`, `view`,
`table`, `canvas`, `image`, and `link`.

Users need six additional rich opaque page blocks:

- **Polls (`poll`)**: voting with per-option voter attribution, percentages,
  single/multi-choice mode, and optional voting deadline.
- **Map cards (`map`)**: interactive MapLibre GL JS + OpenFreeMap vector map
  with native light/dark styles, pin placement, and zoom online, and a
  coordinate/place card fallback offline (or when WebGL is unavailable).
- **File cards (`file`)**: arbitrary file uploads up to 50 MiB reusing blob
  storage (`FR-BLOB`, DR-0042, DR-0045, DR-0092) with thumbnails for images,
  file metadata, and downloads.
- **Math formulas (`math`)**: offline-ready LaTeX display equations rendered
  with KaTeX.
- **Sandboxed embeds (`embed`)**: HTTPS URL embeds (with auto-normalization for
  YouTube, Vimeo, Loom, CodePen, and Figma, plus safe `<iframe>` snippet URL
  extraction) rendered inside a sandboxed iframe online and a fallback card
  offline.
- **Comments (`comments`)**: an embedded page comment section showing author
  avatars, timestamps, edit/delete, and optional resolved state.

Two cross-cutting constraints shape the design:

1. **Authorization & offline CRDT parity (DR-0003, DR-0005, DR-0060)**:
   Document writes are enforced at the page document level via ReBAC
   (`can_write`). Concurrent votes on a poll and concurrent posts in a comment
   section must merge cleanly without last-writer-wins data loss, both online
   and offline, without introducing separate server endpoints or weakening
   ReBAC.
2. **Closed rich-text format & wire stability (DR-0068, FR-WS-016)**:
   `<rich-text v="1">` already permits any string `kind` on `<widget>` atoms,
   and `map:blocks` / `map:parents` / `map:fields` already support arbitrary
   opaque block records and child blocks (DR-0060, DR-0067). Adding opaque
   block types without modifying the rich-text element vocabulary avoids a
   WebSocket wire version bump.

Specs enabled: `PollBlock.spec.md` (`FR-POLL`), `MapBlock.spec.md` (`FR-MAP`),
`FileBlock.spec.md` (`FR-FILE`), `MathBlock.spec.md` (`FR-MATH`),
`EmbedBlock.spec.md` (`FR-EMBED`), `CommentsBlock.spec.md` (`FR-COMMENT`), and
`PageSections.spec.md` (`FR-SECTION`).

## Decision

1. **Six new `BlockType` members (`VIEWABLE = false`):**
   Add `poll`, `map`, `file`, `math`, `embed`, and `comments` to `BlockType` in
   `web/src/lib/models/page/blockType.ts`. None are offered in the view source
   picker (`isViewable === false`), matching `image` and `link`.

2. **CRDT storage layout (DR-0060 & DR-0067):**
   - **Single-record opaque blocks (`map`, `file`, `math`, `embed`):**
     Store their normalized config under the matching record key (`map`, `file`,
     `math`, `embed`) in `map:blocks`, listed in `record_names` in
     `crates/planrs-crdt/src/blocks.rs` and `APP_BLOCK_KEYS` in
     `web/src/lib/models/page/blockFields.ts`. Tolerant readers drop invalid
     shapes without mutating stored data (DR-0067). `map` blocks may also store
     an optional `ref: { $ref: DocumentId, property: string }` linking their
     coordinates live to a page `coordinates` property via `references.svelte.ts`.
   - **Concurrent-merge child-block containers (`poll`, `comments`):**
     - A `poll` block stores poll metadata (`question`, `multiple?`,
       `deadline?`, `closed?`) under record key `poll` in `map:blocks`, and
       stores each option as a child block of type `poll_option` (`parent` =
       poll block id) whose fields live exclusively in `map:fields`
       (`all_fields_in_map("poll_option") = true`): `label` (string) and
       `vote:<userId>` (`true` when voted, deleted when unvoted). Concurrent
       votes by distinct members write disjoint `map:fields` keys and merge
       without loss.
     - A `comments` block stores section metadata (`title?`) under record key
       `comments` in `map:blocks`, and stores each comment as a child block of
       type `comment` (`parent` = comments block id) whose fields live
       exclusively in `map:fields` (`all_fields_in_map("comment") = true`):
       `author` (`UserId`), `body` (rich-text HTML or plain text), `createdAt`
       (ISO-8601 UTC string), `editedAt?` (ISO-8601 UTC string), `resolved?`
       (boolean), `replyTo?` (top-level comment `SectionId` for 1-level
       threads), `mentions?` (`[{ $user }]` indexed by `planrs-crdt`'s
       `mentioned_members()`), `like:<userId>` (`true` when liked, deleted when
       unliked), `dislike:<userId>` (`true` when disliked, mutually exclusive
       with `like:<userId>` per user and atomically cleared on switch), and
       `react:<emoji>:<userId>` (`true` when reacted, deleted when removed).
       Concurrent comments, likes, dislikes, and emoji reactions write disjoint
       blocks/keys and merge without loss.
     - Removing a `poll` or `comments` block cascades removal to its child
       blocks and their `map:fields` entries via `remove_block_trees`
       (`FR-COLLAB-037`).
   - **Access control:** Only principals with `can_write` on the page can vote,
     edit polls, post/edit/delete comments, or edit block settings; viewers see
     all six blocks read-only.

3. **Frontend dependencies (lazily loaded where heavy):**
   - Add **`katex`** (which ships built-in TypeScript declarations) for offline
     LaTeX display rendering in `MathBlock.svelte`, loaded dynamically on first
     math block render. Render strictly via
     `katex.render(latex, el, { displayMode: true, throwOnError: true, trust: false })`
     with a `throwOnError: false` fallback on syntax errors so untrusted LaTeX
     cannot inject scripts, links, or HTML attributes.
   - Add **`maplibre-gl`** for flat 2D Mercator OpenFreeMap vector rendering in
     `MapBlock.svelte`, loaded dynamically only when online. Light mode renders
     `https://tiles.openfreemap.org/styles/bright` and dark mode renders
     `https://tiles.openfreemap.org/styles/fiord` (reactively switched via
     `setStyle` without CSS tile inversion, with pitch/rotation disabled and
     any `fill-extrusion` 3D layers hidden on `style.load`). Offline — or when
     WebGL is unavailable — renders a static coordinate and place card with
     zero tile requests when offline.

4. **Sandboxed HTTPS embeds:**
   - `EmbedBlock.svelte` accepts only `https:` URLs (parsed with `new URL()`,
     rejecting `http:`, `javascript:`, `data:`, `file:`, and embedded
     credentials) and safely extracts `src`/`title` from pasted `<iframe>`
     snippets without injecting HTML into the live DOM.
   - Same-origin URLs (checked via `isSameOriginUrl` using `Origin.from` with a
     `new URL()` fallback rejecting opaque `"null"` origins) are rejected on
     submission and blocked from mounting an `<iframe>` on online render
     (showing a blocked notice alongside the external **Open original** link) so
     `allow-same-origin` iframes can never frame the host application.
   - Known hosts (`youtube.com`, `youtu.be`, `youtube-nocookie.com`,
     `vimeo.com`, `loom.com`, `codepen.io`, `figma.com`) are normalized to their
     embed URLs using exact parsed hostname matching (never substring checks).
   - Online renders `<iframe sandbox="allow-scripts allow-same-origin allow-presentation allow-popups" referrerpolicy="strict-origin-when-cross-origin" loading="lazy" allow="fullscreen; picture-in-picture">` with a descriptive `title` and native scrolling preserved; offline renders a static fallback body below the compact header.

5. **File cards reuse blob infrastructure:**
   - `FileBlock.svelte` and `fileUpload.svelte.ts` reuse `POST /api/blobs`,
     `queueBlobUpload`, `offlineBlobCache`, `addBlobReference`,
     `restoreMissingBlob`, and `snapshotBlobIds` (`FR-BLOB`, DR-0042, DR-0045,
     DR-0092) so uploads, downloads, copy/paste, page duplication, and offline
     resync work identically to `ImageBlock`.

## Consequences

- **Positive** — Full CRDT offline/online merge parity for concurrent poll votes
  and comments; zero WebSocket wire version or PostgreSQL schema changes; zero
  new server endpoints; lazy-loaded `katex` and `maplibre-gl` keep initial
  bundle cost unchanged for pages without math or map blocks; unified focus,
  selection tinting (DR-0086), arrow-key navigation (DR-0085), and clipboard
  support.
- **Negative** — Page viewers cannot vote in polls or post comments until a
  future viewer-contribution permission model is designed; adding `katex` and
  `maplibre-gl` adds two runtime dependencies to `web/package.json` (and bundled
  KaTeX fonts under Vite assets); interactive vector maps and embeds require
  internet access (and WebGL for MapLibre) when rendered live.
- **Invariants** —
  - `crates/planrs-crdt/src/blocks.rs`, `web/src/lib/collab/pageBlocks.ts`,
    `web/src/lib/collab/blocksInside.ts`, and
    `web/src/lib/models/page/blockFields.ts` must agree on `record_names` /
    `APP_BLOCK_KEYS` and `all_fields_in_map` (`row`, `canvas_object`,
    `poll_option`, `comment`).
  - `EmbedBlock` never renders raw `srcdoc` HTML, non-`https:` iframe URLs, or
    same-origin iframes.
  - `MathBlock` always renders with `trust: false` and never writes untrusted
    strings to `innerHTML`.
  - `MapBlock` and `EmbedBlock` issue zero external network requests while
    `networkOnline === false`.
  - `snapshotBlobIds` and page blob reference helpers include `file` blocks
    alongside `image` and `link` blocks.
- **Follow-up** — Optional future enhancements: viewer-level commenting/voting
  roles, live views (`VIEWABLE = true`) of polls/comments, and canvas embedding
  for these block kinds.

## Alternatives considered

- **Storing poll votes and comments inside the parent block JSON record** —
  Rejected because `map:blocks` is last-writer-wins per block id; two concurrent
  voters or commenters would overwrite each other's contributions.
- **Server REST endpoints allowing viewers to vote/comment** — Rejected to keep
  the offline-first CRDT architecture and ReBAC document-write invariants intact
  (confirmed with the user).
- **`@tiptap/extension-mathematics` for inline math in `text:body`** — Rejected
  because adding an inline math node to `<rich-text v="1">` requires extending
  `planrs-richtext`, frozen fixtures, and raising `WIRE_VERSION`; an opaque
  `math` block with KaTeX satisfies display formulas cleanly with zero wire
  churn.
- **OpenStreetMap `<iframe>` embed or Leaflet raster tiles instead of MapLibre GL JS + OpenFreeMap** — Rejected in favor of MapLibre GL JS with high-contrast flat 2D OpenFreeMap vector styles (`bright` light / `fiord` dark) for interactive click-to-pin placement, panning/zooming, crisp vector rendering, and native dark-mode styling without CSS tile inversion (confirmed with the user).
- **Allowing arbitrary raw HTML `srcdoc` in Embed blocks** — Rejected to avoid
  unnecessary HTML/script injection surface; sandboxed HTTPS URL embeds with
  `<iframe>` tag `src` extraction cover video and app embeds safely.

## Code anchors

- `crates/planrs-crdt/src/blocks.rs` — `all_fields_in_map`, `record_names` for
  `poll`, `poll_option`, `map`, `file`, `math`, `embed`, `comments`, `comment`.
- `crates/planrs-crdt/src/tests/blocks.rs` — CRDT concurrent merge and cascade
  deletion tests for `poll_option` and `comment` blocks.
- `web/src/lib/models/page/{blockType,blockFields,poll,map,file,math,embed,comments,sectionCommands,pageModel}.ts`
  — pure types, tolerant normalizers, and domain logic.
- `web/src/lib/collab/{pageBlocks,blocksInside}.ts` — Yjs mirror of CRDT block
  and routed-field rules.
- `web/src/lib/app/page/{blockPolls.svelte,blockComments.svelte,fileUpload.svelte,sectionCommands.svelte,pageSections.svelte,pageSectionMutations}.ts`
  — CRDT mutations, offline upload queue, and blob reference tracking.
- `web/src/lib/api/documentBlobs.ts` — blob id extraction including `file`
  blocks.
- `web/src/lib/components/blocks/{PollBlock,MapBlock,MathBlock,EmbedBlock,CommentsBlock}.svelte`
  and `web/src/lib/components/media/FileBlock.svelte` — opaque block UI
  components and co-located `*.spec.md` specifications.
- `web/src/lib/components/page/{PageBlockRenderer,PageSections}.svelte` and
  `web/src/lib/components/app/PageBody.svelte` — page rendering and wiring.
- `web/src/styles/{blocks,poll-block,map-block,file-block,math-block,embed-block,comments-block}.css`
  — block styles and responsive container queries.
