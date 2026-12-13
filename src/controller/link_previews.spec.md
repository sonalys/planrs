# Link Preview Endpoint Specification

Status: implemented (2026-12-02)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: the HTTP endpoint that fetches a linked web page for a member, reads
its title, description, site name, and image, stores the image as a blob, and
answers the preview; which links and addresses it may fetch; its limits; and
the switch that turns it off.

Implemented by: `crates/planrs-net/src/lib.rs` (public-address SSRF rules),
`crates/planrs-link-preview/` (link rules, re-exported address check,
metadata reader, image sniffing), `src/ports/link_preview.rs` (fetcher port),
`src/adapters/http_link_preview.rs` (guarded HTTP fetcher),
`src/controller/link_previews.rs` (endpoint and thumbnail blob),
`src/controller/blobs.rs` (shared blob creation), `src/controller/router.rs`
(route), and `src/main.rs` (configuration).

Related specs: [`blobs.spec.md`](blobs.spec.md) (`FR-BLOB`, the thumbnail's
storage, access, and retention),
[`LinkBlock.spec.md`](../../web/src/lib/components/media/LinkBlock.spec.md)
(`FR-LINK`, link blocks in pages),
[`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md)
(`FR-PROP`, link values in properties and table cells), and DR-0047.

## Context

A browser cannot read other sites' pages, so the web app asks the server to
fetch a link's page once, when a member adds the link; the preview is then
kept in the document and readers never fetch anything (DR-0047). Fetching a
URL a member chose, from inside the server's network, must never reach
anything but the public web.

## Actors

- **Member** — a signed-in user who can write the document the link is added
  to.
- **Linked site** — the web server named by the link and by its image.

## Definitions

- **Preview** — `{ url, title, description, site, image }` read from a page:
  the requested link, the page's title, its description or `null`, its site
  name, and its thumbnail blob or `null`.
- **Previewable link** — an absolute `https` URL without a user name or
  password, at most 4096 characters, whose host is a domain name (not an IP
  address) of at least two non-empty labels, and whose port is absent or 443.
- **Public address** — an IP address that is not unspecified, loopback,
  private (`10/8`, `172.16/12`, `192.168/16`), carrier-grade NAT
  (`100.64/10`), link-local (`169.254/16`, `fe80::/10`), unique local
  (`fc00::/7`), multicast, broadcast, documentation, benchmarking
  (`198.18/15`), reserved (`0/8`, `240/4`), IETF protocol assignment
  (`192.0.0/24`, `2001::/23`), 6to4 relay or prefix (`192.88.99/24`,
  `2002::/16`), or an IPv4-mapped or NAT64 address of any of these.
- **HTML limit** — 1000 KiB (1,024,000 bytes).
- **Image limit** — 2 MiB (2,097,152 bytes).

## Functional requirements

### Request

- **FR-UNFURL-001** *(amended by DR-0111)* When a member calls GraphQL
  `Mutation.previewLink(documentId, url)`, the server shall fetch the link and
  return `{ url, title, description, site, image }`, where `image` is `null` or
  `{ id, mediaType, size }` of the thumbnail's blob document (retiring legacy
  `POST /api/link-previews`).
- **FR-UNFURL-002** *(amended by DR-0111)* The server shall refuse requests
  without a session (`FORBIDDEN`) and fetch nothing.
- **FR-UNFURL-003** *(amended by DR-0111)* The `documentId` shall be one the
  member can write: a missing or malformed `documentId` gets `BAD_REQUEST`, a
  document the member can only read gets `FORBIDDEN`, and one that does not
  exist or that they cannot read gets `NOT_FOUND`. The server shall decide this
  before it fetches anything, and check it again before it creates the
  thumbnail's blob document.
- **FR-UNFURL-004** When the request carries a `Sec-Fetch-Site` header other
  than `same-origin` or `none`, the server shall answer `403` and fetch
  nothing.
- **FR-UNFURL-005** *(amended by DR-0111)* When `url` is not a previewable
  link, the server shall return `BAD_REQUEST` and fetch nothing. The link's
  fragment shall be dropped before it is fetched and in the answered `url`.

### Where the server may connect

- **FR-UNFURL-010** The server shall fetch with `GET`, without cookies,
  credentials, or the member's request headers, ignoring proxy settings from
  the environment.
- **FR-UNFURL-011** Before connecting, the server shall resolve the host
  itself and shall refuse the fetch when any resolved address is not a public
  address; it shall connect only to the addresses it checked.
- **FR-UNFURL-012** The server shall follow at most five redirects, and only
  to previewable links, each checked by `FR-UNFURL-011` before it connects.
  A sixth redirect, or one to a link that is not previewable, ends the fetch.
- **FR-UNFURL-013** When the page cannot be previewed for any reason
  (refused address, connection failure, timeout, an answer other than `2xx`,
  a media type other than `text/html` or `application/xhtml+xml`, or no
  title), the server shall answer `422` with the same body for every reason
  and create nothing.

### Reading the page

- **FR-UNFURL-020** The server shall read at most the HTML limit of the page
  and stop reading at the end of its `<head>`. It shall decode the page with
  the charset of its `Content-Type`, or of its `<meta charset>` when the header
  names no charset the server can decode HTML in, and as UTF-8 otherwise.
- **FR-UNFURL-021** The title shall be the first non-blank of `og:title`,
  `twitter:title`, and `<title>`. The description shall be the first non-blank
  of `og:description`, `twitter:description`, and
  `<meta name="description">`, or `null`. The site shall be `og:site_name`,
  or else the host without a leading `www.`.
- **FR-UNFURL-022** Each text shall have runs of whitespace collapsed to one
  space, control characters and text-direction marks (`U+200E`, `U+200F`,
  `U+202A`–`U+202E`, `U+2066`–`U+2069`) removed, and surrounding space
  trimmed, and shall
  be cut to at most 300 characters for the title, 1000 for the description,
  and 100 for the site.
- **FR-UNFURL-023** The image link shall be the first of `og:image:secure_url`,
  `og:image`, `og:image:url`, `twitter:image`, `twitter:image:src`, and the
  `apple-touch-icon` link that, resolved against the page's final URL, is a
  previewable link; a candidate that is not one is skipped. Only a previewable
  link shall be fetched as the image.

### The thumbnail

- **FR-UNFURL-030** The server shall keep the image only when it was answered
  `2xx`, is no larger than the image limit, and its bytes are a PNG, JPEG,
  GIF, or WebP image; its media type shall be the one its bytes show. Any
  other image, or a failure fetching it, shall give a preview whose `image`
  is `null`.
- **FR-UNFURL-031** The server shall store a kept image in the blob store and
  create a blob document for it exactly as an upload for the request's
  `document` does (`FR-BLOB-004`, `FR-BLOB-007`): the member is its owner and
  the document its first referrer.
- **FR-UNFURL-032** When creating the blob document fails, the server shall
  answer with an error and leave no blob document from that request.

### Configuration

- **FR-UNFURL-040** *(amended by DR-0111)* `PLANRS_LINK_PREVIEWS` shall turn
  link previews on (`on`, the default) or off (`off`). While it is off,
  `Mutation.previewLink` shall return `NOT_FOUND` and fetch nothing. Any other
  value shall stop the server at startup (`FR-API-006`).

## Non-functional requirements

- **NFR-UNFURL-001** A preview shall take at most ten seconds, from the first
  connection to the answer. When the time runs out while the page is read,
  the server answers `422` (`FR-UNFURL-013`); when it runs out while the image
  is read, the server answers the preview without an image
  (`FR-UNFURL-030`). Each connection attempt shall take at most five seconds.
- **NFR-UNFURL-002** At most eight previews shall be fetched at once across the
  server; further requests wait for one to finish, within their own time
  limit.
- **NFR-UNFURL-003** Request traces and logs shall not contain the requested
  link, its host, or the image link (`NFR-OBS-002`), at any log level.
- **NFR-UNFURL-004** The server shall hold at most the HTML limit and the image
  limit of a fetch in memory.

## Out of scope

- A cache shared between members, and refreshing previews when a site
  changes; each request fetches again.
- Resizing or re-encoding thumbnails.
- Site-specific scrapers (oEmbed, social posts), video, and audio.
- Previews of `http` links, intranet links, and allow lists for them.
- A per-member switch to stop making previews; rate limits per member.

## Acceptance criteria

- `FR-UNFURL-001`–`FR-UNFURL-005`, `FR-UNFURL-013`, `FR-UNFURL-030`–
  `FR-UNFURL-032`, `FR-UNFURL-040` — `src/controller/link_previews_tests.rs`
  drives the route through the full HTTP stack with a fake fetcher, the
  in-memory repositories, and a temporary blob store.
- `FR-UNFURL-005` (link rules), `FR-UNFURL-011` (address rules),
  `FR-UNFURL-020`–`FR-UNFURL-023`, `FR-UNFURL-030` (sniffing) —
  `crates/planrs-net` and `crates/planrs-link-preview` unit tests.
- `FR-UNFURL-010`–`FR-UNFURL-013`, `NFR-UNFURL-001`, `NFR-UNFURL-004` —
  `src/adapters/http_link_preview/tests.rs`: the resolver refuses non-public
  addresses, redirects are checked and counted, bodies are capped, and a
  local test server stands in for a site.
- `FR-UNFURL-040` — `src/main.rs` unit test for the setting.
- `NFR-UNFURL-003` — checked by review: errors and `PreviewableLink`'s
  `Debug` never show the link, the handler's span records no fields, and
  `src/telemetry.rs` keeps the HTTP client's libraries at `info`, below which
  they name hosts; the running-app check finds no linked host in the server
  log at the `debug` level.
- Running-app check: pasting `https://github.com` alone on an empty line of a
  page shows a card with the site's title and image; another member who can
  read the page sees the same card without the server fetching the site again.
