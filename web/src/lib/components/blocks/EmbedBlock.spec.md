# Embed Block Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: sandboxed HTTPS embed blocks (`embed`) in pages: accepting and validating
`https:` URLs and pasted `<iframe>` snippets, auto-normalizing known embed
providers, tolerant config parsing, online sandboxed iframe rendering with
configurable aspect ratio and height, offline fallback rendering, and read-only
viewer behavior.

Implemented by: `EmbedBlock.svelte` (setup/edit form, header controls using
`SegmentedControl.svelte`, shared `.icon-button` chrome, and `<Icon>`,
sandboxed iframe frame, same-origin block notice, and offline fallback),
`models/page/embed.ts` (`EmbedAspectRatio`, `EmbedProvider`,
`EmbedBlockConfig`, `isSameOriginUrl`, `parseEmbedConfig`,
`normalizeEmbedInput`, `embedHost`, `embedProviderLabel`),
`app/page/richBlocks.ts` (`setEmbedBlockConfig`), `styles/shell.css` (shared
`.icon-button` chrome), `styles/editor.css` (`:where(.rich-text-content) a`
prose link defaults), and `styles/embed-block.css` (card layout, container
queries, aspect-ratio frame, form controls, and offline state).

Related specs: [`PageSections.spec.md`](../page/PageSections.spec.md)
(`FR-SECTION`), [`LinkBlock.spec.md`](../media/LinkBlock.spec.md) (`FR-LINK`),
DR-0067 (tolerant block readers), DR-0083 (frontend architecture boundaries),
and DR-0099 (rich opaque page blocks).

## Context

Pages can embed external interactive content — such as videos, design frames,
and code sandboxes — as an opaque `embed` block stored under the `embed` record
key in `map:blocks` (DR-0099). Embeds must never accept non-HTTPS schemes,
embedded credentials, or raw HTML injection, must render inside a tightly
sandboxed `<iframe>` while online, and must render a static fallback card with
zero network requests while offline.

## Actors

- **Writer** — a member who can write the page (`canWrite` is `true`); configures
  new embed blocks, edits embed URLs and titles, and changes aspect ratio or
  custom height.
- **Reader** — anyone who can read the page without write permission (`canWrite`
  is `false`); views configured embeds and opens original URLs, without access
  to setup or editing controls.

## Definitions

- **Embed block** — a page block of type `embed` whose `embed` record stores
  `{ url, embedUrl, provider?, title?, aspectRatio?, height? }`.
- **Embed URL** — the normalized `https:` URL rendered as the iframe `src`
  (`embedUrl`), distinct from the original user-provided `url` when a known
  provider URL is rewritten to its player/embed endpoint.
- **Provider** — one of `youtube`, `vimeo`, `loom`, `codepen`, `figma`, or
  `generic`, determined by exact parsed hostname matching.
- **Aspect ratio** — the frame sizing preset: `16:9` (default), `4:3`, `1:1`, or
  `auto` (using an explicit pixel `height` between `160` and `900`).
- **Iframe snippet** — pasted HTML containing an `<iframe>` tag whose `src` and
  optional `title` attributes are extracted safely as text without live DOM
  injection.

## Functional requirements

### URL validation, snippet extraction, and normalization

- **FR-EMBED-001** When a writer submits an embed input, the system shall accept
  only `https:` URLs without embedded credentials (`username`, `password`, or
  userinfo `@` in the authority) and reject `http:`, `javascript:`, `data:`,
  `blob:`, `file:`, malformed, empty, or credentialed URLs with a clear
  validation error.
- **FR-EMBED-002** When a writer pastes an `<iframe>` HTML snippet into the
  embed input, the system shall extract its `src` URL and optional `title`
  attribute without injecting or parsing HTML into the live DOM, ignore raw HTML
  attributes such as `srcdoc`, and validate the extracted `src` under
  `FR-EMBED-001`.
- **FR-EMBED-003** When normalizing a valid `https:` URL, the system shall match
  the parsed `url.hostname` strictly against exact provider hostnames (never
  substring or prefix matching) and rewrite recognized URLs to their embed
  endpoints while retaining the original `url`:
  - YouTube (`youtube.com`, `www.youtube.com`, `m.youtube.com`, `youtu.be`,
    `www.youtu.be`, `youtube-nocookie.com`, `www.youtube-nocookie.com`)
    `/watch?v=`, `youtu.be/<id>`, `/shorts/<id>`, `/embed/<id>`, and `/live/<id>`
    URLs shall normalize to `https://www.youtube-nocookie.com/embed/<id>`,
    preserving `t` or `start` timestamps as `?start=<seconds>`.
  - Vimeo (`vimeo.com`, `www.vimeo.com`, `player.vimeo.com`) video URLs shall
    normalize to `https://player.vimeo.com/video/<id>`.
  - Loom (`loom.com`, `www.loom.com`) `/share/<id>` and `/embed/<id>` URLs shall
    normalize to `https://www.loom.com/embed/<id>`.
  - CodePen (`codepen.io`, `www.codepen.io`) `/<user>/pen/<slug>` and embed URLs
    shall normalize to `https://codepen.io/<user>/embed/<slug>?default-tab=result`
    (preserving an explicit valid `default-tab` query value when already an
    embed URL).
  - Figma (`figma.com`, `www.figma.com`) `/file/...`, `/design/...`,
    `/proto/...`, `/board/...`, and `/embed?url=...` URLs shall normalize to
    `https://www.figma.com/embed?embed_host=planrs&url=<encoded-url>`.
  - Any other valid `https:` URL shall normalize as provider `generic` with
    `embedUrl` equal to the parsed URL string.
  - When the normalized `embedUrl` (such as an encoded Figma URL) exceeds
    `8,192` characters, normalization shall reject the input with
    `"Embed URL is too long."`.
- **FR-EMBED-004** When reading stored or untrusted embed block data, the system
  shall verify that both `url` and `embedUrl` parse as credential-free `https:`
  URLs, returning no configuration when either is invalid, and tolerantly drop
  any invalid optional `provider`, `aspectRatio`, `height` outside `160`–`900`,
  or empty/`> 200`-character `title` without mutating the stored input
  (DR-0067).

### Setup and editing

- **FR-EMBED-005** When an embed block has no valid configuration and `canWrite`
  is `true`, the block shall render a setup form with an explicitly labeled URL
  or `<iframe>` snippet input, an optional title input, and a submit button;
  pressing `Enter` shall not submit while IME composition is active
  (`isComposing` or `keyCode === 229`), and submitting an invalid value shall
  render an inline `role="alert"` error associated with the URL input via
  `aria-describedby` and keep focus on the URL input.
- **FR-EMBED-008** When a writer views a configured embed block, the block shall
  provide an aspect-ratio selector (`16:9`, `4:3`, `1:1`, `auto`) and, when
  `auto` is active, a height input constrained to `160`–`900` pixels, emitting
  the updated configuration via `onChange`.
- **FR-EMBED-009** When a writer activates the **Edit** control on a configured
  embed block, the block shall open an inline edit form prefilled with the
  current URL and title, allow saving changes while preserving the current
  aspect ratio and height, and allow cancelling (via **Cancel** or `Escape`)
  without modifying the block.

### Online, offline, and read-only rendering

- **FR-EMBED-006** When a configured embed block is rendered while online
  (`networkOnline` is `true`) and its target is not same-origin with the host
  application (`FR-EMBED-013`), the block shall render `embedUrl` in an
  `<iframe>` with
  `sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"`,
  `referrerpolicy="strict-origin-when-cross-origin"`, `loading="lazy"`,
  `allow="fullscreen; picture-in-picture"`, a descriptive `title`, and native
  iframe scrolling preserved.
- **FR-EMBED-007** When a configured embed block is rendered, the block shall
  show a compact header displaying an embed icon, a deduplicated title (showing
  the custom `title` paired with a subtle provider label or host when set, or
  the provider label for known providers / hostname for generic embeds when
  untitled — never duplicating a known provider label alongside its hostname),
  and an icon-only **Open original** link (`title="Open original"`, descriptive
  `aria-label`) targeting `url` in a new tab with `rel="noopener noreferrer"`
  and `referrerpolicy="no-referrer"`.
- **FR-EMBED-010** When a configured embed block is rendered while offline
  (`networkOnline` is `false`), the block shall not render any `<iframe>` in the
  DOM, shall retain the compact header (embed icon, deduplicated title, and
  icon-only **Open original** link), and shall render an offline fallback body
  showing an offline icon and
  `"Embedded content requires an internet connection."` without duplicating the
  header metadata or link.
- **FR-EMBED-011** When `canWrite` is `false`, the block shall omit all setup,
  aspect-ratio, height, and edit controls, rendering configured embeds read-only
  and unconfigured or invalid embeds as a static unavailable state with no
  `<iframe>` or links.
- **FR-EMBED-012** The embed card shall adapt its header and form layout to its
  own inline width via container queries, preserve `:focus-visible` outlines,
  and support both light and dark color schemes through shared design tokens.
- **FR-EMBED-013** The system shall detect same-origin URLs via
  `isSameOriginUrl` using `Origin.from(...).isSameOrigin(...)` when available
  with a `new URL()` fallback that rejects opaque `"null"` origins: submitting a
  same-origin URL shall show an inline validation error without modifying the
  block, and rendering a stored same-origin embed while online shall never mount
  an `<iframe>`, instead showing a blocked notice alongside the header's
  external **Open original** link.
- **FR-EMBED-014** The embed block's header action controls (**Edit embed**
  using `<Icon name="pencil" />` and **Open original** using
  `<Icon name="external-link" />`) shall reuse the shared borderless neutral
  `.icon-button` chrome so both controls render in neutral `--muted` resting
  color, transition to `--text` on `--hover` with no hover underline even when
  mounted inside `.rich-text-content`, preserve `:focus-visible` outlines, and
  provide forced-colors system color fallbacks.

## Out of scope

- Raw HTML `srcdoc` embeds or custom script execution.
- Server-side oEmbed metadata fetching or thumbnail proxying.
- Rendering embed blocks as live view sources (`VIEWABLE = false`, DR-0099).

## Acceptance criteria

- `FR-EMBED-001`–`FR-EMBED-004`, `FR-EMBED-013` —
  `web/src/lib/models/page/embed.test.ts` verifies `normalizeEmbedInput`,
  `parseEmbedConfig`, `isSameOriginUrl`, `embedHost`, and `embedProviderLabel`:
  accepts valid `https:` URLs and `<iframe src="...">` snippets (with optional
  `title` and HTML entity decoding); rejects `http:`, `javascript:`, `data:`,
  `blob:`, `file:`, credentialed URLs, `srcdoc`-only snippets, overlong
  normalized embed URLs, and spoofed hostnames
  (`https://youtube.com.evil.example/watch?v=123`,
  `https://evil-vimeo.com/123`); checks exact same-origin comparison (including
  `Origin.from` and opaque `"null"` rejection); normalizes YouTube (including
  `t=1m30s`, `t=90`, `start=45`), Vimeo, Loom, CodePen, Figma, and generic HTTPS
  URLs; and tolerantly parses stored configs per DR-0067.
- `FR-EMBED-005`–`FR-EMBED-014` — `web/src/lib/components/blocks/EmbedBlock.test.ts`,
  `web/src/lib/components/blocks/EmbedBlock.browser.test.ts`,
  and `web/src/lib/components/page/PageSections.slashInsert.browser.test.ts`
  verify setup form submission (including keeping untouched empty setup forms
  quiet on implicit `Enter` after `/embed` slash insertion while validating
  explicit **Embed** clicks and post-input `Enter`), IME-safe `Enter` blocking
  (`isComposing` and `keyCode: 229`), always-mounted inline `aria-describedby`
  + `role="alert"` validation errors, same-origin submission rejection and
  online stored-embed blocking, sandboxed `<iframe>` attributes
  (`referrerpolicy="strict-origin-when-cross-origin"`) and descriptive `title`
  online, deduplicated compact header and uniform borderless neutral
  `.icon-button` actions (**Edit embed** `pencil` and `noopener noreferrer`
  **Open original** `external-link` rendering in neutral `--muted`/`--text`
  color with no hover underline even inside `.rich-text-content`, `FR-EMBED-014`),
  writer `SegmentedControl` aspect-ratio (`16:9`, `4:3`, `1:1`, `auto`) and
  custom height controls, inline edit and cancel flow with focus restore and
  IME-safe `Escape`, zero-`<iframe>` deduplicated offline fallback body, and
  read-only viewer rendering.
