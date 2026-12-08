# DR-0047: Link previews made once by the pasting member and kept in the document

Status: accepted (2026-12-02); amended by [DR-0081](0081-workspace-crate-boundaries-and-wasm-facade.md) (2026-12-08): `is_public_address` moves to `crates/planrs-net` (re-exported by `crates/planrs-link-preview`)

## Context

Members paste links into pages, page properties, and table cells. A link
alone says little; a title, a description, and a thumbnail say what is behind
it. Someone has to fetch the linked page to learn them, and who fetches
decides who is exposed:

- **Signal** makes the preview on the sender's device, through a proxy, and
  sends it with the message. Recipients never contact the linked site, so a
  link planted by an attacker cannot reveal their address. Signal previews
  only `https` links, refuses links with credentials, raw IP addresses, or
  mixed-script host names, reads at most 1000 KiB of HTML and 1 MiB of image,
  and needs a title (`og:title` or `<title>`). Previews can be turned off and
  removed before sending.
- **Matrix MSC4095 ("bundled URL previews")** adopts the same model and notes
  that web clients cannot fetch other sites (CORS), so a web client asks its
  own server to fetch, uploads the thumbnail as persistent media, and bundles
  the result in the event. It warns that the fetcher must refuse non-public
  addresses, checking DNS before it connects.
- **Sable** (a Matrix web client) runs one Rust scraper crate on the device in
  its native apps and behind a server endpoint for its web app, and lets a
  message list which of its links are previewed.

planrs is a web app with its own server, documents are CRDTs synced to every
reader and cached offline (DR-0002, DR-0005), and binary data lives in the
blob store, readable through the documents that refer to it (DR-0042). The
behavior is specified in
[`link_previews.spec.md`](../../src/controller/link_previews.spec.md)
(`FR-UNFURL`), [`LinkBlock.spec.md`](../../web/src/lib/components/media/LinkBlock.spec.md)
(`FR-LINK`), and [`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md)
(`FR-PROP`).

## Decision

- **The member who adds a link makes its preview, once; readers never fetch
  it.** The preview is stored in the document next to the link and syncs
  through the CRDT like any other content. A reader's browser loads only the
  thumbnail, from `/api/blobs/{id}`, never the linked site. A preview is not
  refreshed when the site changes; a writer can ask for it again.
- **The server fetches, because the browser cannot.** `POST
  /api/link-previews?document={id}` with `{ "url" }` fetches the page and its
  image and answers the preview. It is the only way previews are made; the web
  app never tries to fetch the site itself. The server therefore sees every
  link a member previews (as a Matrix homeserver does); it does not log the
  link and keeps nothing but the thumbnail.
- **The fetch is guarded against reaching anything but the public web.** Only
  `https` on port 443, to a host name (never an IP address) with at least two
  labels, without credentials, at most 4096 characters. The server resolves
  the name itself and refuses the request when any address is not public
  unicast (loopback, private, link-local, carrier-grade NAT, unique local,
  multicast, documentation, reserved); the connection goes only to the
  addresses it checked, so DNS rebinding cannot swap them. Redirects are
  followed by hand, at most five, each target checked by the same rules.
  Environment proxies are ignored, no cookies are kept, the whole preview has
  ten seconds, at most eight previews are fetched at once, at most 1000 KiB of
  HTML are read (stopping at `</head>`), and an image may be at most 2 MiB
  and must be PNG, JPEG, GIF, or WebP by its own bytes, not only by its
  header. Every failure looks the same to the member, so the endpoint cannot
  be used to map the server's network.
- **The scraper is a network-free crate.** `crates/planrs-link-preview` holds
  the link rules, the address rules, the HTML metadata reader (`og:*`,
  `twitter:*`, `<title>`, `<meta name="description">`, touch icons), text
  limits, and image sniffing. It parses HTML with `lol_html`, which streams,
  stops early, and follows the page's declared charset. Entities are decoded
  with `html-escape`, because `lol_html` returns attribute and text values
  as they are written in the page. The server's
  `LinkPreviewFetcher` port has one adapter, built on `reqwest` with a
  resolver that applies the address rules. Like Sable's crate, the scraper
  could later run in the WASM core or a native shell without the server.
- **The thumbnail is a blob.** The server stores it in the blob store and
  creates a blob document for it with the member as owner and the named
  document as its first referrer, exactly as an upload does (`FR-BLOB`), so
  its readers can see it and retention removes it with its last referrer.
  Thumbnails are stored as fetched, not resized.
- **One link value everywhere.** A link is `{ href, display?, preview? }`,
  where `display` is `compact` or `preview` and `preview` is
  `{ title, description?, site?, image?: { blob } }`. A `url` property's value
  is this object, or `null` when empty; this replaces the former plain string
  value, with no compatibility reading of old values (the development
  database is reset). List and dictionary items of type `url` hold the same
  object.
- **In rich text, compact is a link and preview is a block.** A compact link
  is the existing Link mark. A previewed link is a page block of type `link`
  (an opaque widget, DR-0014) whose value is the link value without
  `display`. Switching converts one into the other. A link pasted alone on an
  empty line becomes a block; a link pasted into text stays a mark.
- **Anyone who can write a document can write any preview into it.** As in
  MSC4095, a preview is the writer's claim about the link, trusted as much as
  the page's text. The card is rendered as text, its `href` must be `http` or
  `https`, and its image is a blob id that the reader must be able to read.
- **The deployment can turn previews off.** `PLANRS_LINK_PREVIEWS=off`
  removes the endpoint; links then stay compact without a preview.

## Consequences

- **Positive** — Readers are never exposed to linked sites, previews look the
  same for everyone and offline, and opening a page costs no third-party
  request. Thumbnails reuse blob storage, its access rule, and its retention.
  The scraper can move to the client later without changing the format.
- **Negative** — The server makes outbound requests on members' behalf and
  learns which links they preview. Previews go stale. Each preview stores a
  new blob document, so asking again for the same link adds another one
  (the bytes are stored once). Copying a previewed link into another document
  must add that document as a referrer of the thumbnail, or its other readers
  see the card without the image. Old `url` values are not read.
- **Invariants** — Readers never contact a linked site (`FR-LINK-013`). The
  server never connects to a non-public address (`FR-UNFURL-011`,
  `FR-UNFURL-012`). A thumbnail is readable exactly by the readers of the
  documents that show it (`FR-UNFURL-031`, `FR-BLOB-022`).
- **Follow-up** — A per-member setting to stop making previews, a short-lived
  server cache shared by members, resizing thumbnails, per-member rate limits,
  site-specific scrapers (oEmbed, social posts), and running the scraper in
  the browser's WASM core where a fetch is allowed.

## Alternatives considered

- **The browser fetches first and the server is a fallback** — the browser can
  read almost no other site (CORS), so nearly every paste would cost a failing
  request and expose the member's address for nothing.
- **Each reader fetches the preview when the link is shown** (Matrix
  `/preview_url`, Sable's default) — every reader's view would reach the server
  and, through it, the site; previews would differ between readers and over
  time and would not work offline.
- **The server proxies the thumbnail on every view** (Sable's `og_` media ids)
  — the site would learn of every view, and images would break when the site
  changes them.
- **A separate `link` property type next to `url`** — two nearly identical
  link types to keep apart in pickers, conversions, and clipboard formats.
- **An inline link node holding the preview** — rejected in favour of a mark
  and a block, so a previewed link is a block of its own and the text keeps
  ordinary links.

## Code anchors

- `crates/planrs-link-preview/` — link rules, address rules, metadata reader,
  image sniffing.
- `src/ports/link_preview.rs`, `src/adapters/http_link_preview.rs` — the
  fetcher port and the guarded HTTP adapter.
- `src/controller/link_previews.rs` — the endpoint and the thumbnail blob.
- `src/main.rs` — `PLANRS_LINK_PREVIEWS`.
- `web/src/lib/models/link.ts` — the link value and its validation.
- `web/src/lib/components/page/LinkBlock.svelte`,
  `web/src/lib/components/page/LinkPreviewCard.svelte` — showing previews.
- `web/src/lib/models/properties.ts` — the `url` value.
- `src/controller/link_previews_tests.rs`, `crates/planrs-link-preview` unit
  tests, `web/src/lib/models/link.test.ts` — evidence.
