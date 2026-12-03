# Router Specification

Status: implemented (2026-12-03)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the hash route shape, the focused place the URL names while the user
works in a page, the browser tab title, and where the top bar sits. Breadcrumb and folder navigation behavior is still a gap (see
the gap register); this spec covers the route itself.

Implemented by: `router.ts`, `focusNavigation.ts`, and the route-sync effect
(`syncRouteHash` in `web/src/lib/app/routing.svelte.ts`); the top bar's place
in the app shell is `App.svelte` and `.app-shell`, `.topbar`, and `.main` in
`web/src/app.css`.

## Actors

- **Reader** and **Writer** — any user navigating the workspace; readers get the
  same routes without write controls.

## Definitions

- **Focus key** — stable identifier for the focused page area: a page section,
  a checklist entry, a table cell, or the page title.
- **Section anchor** — the `/s/<focus-key>` suffix of a page route.
- **Route focus key** — the focus key encoded in the section anchor.

## Route shape

- **FR-NAV-001** When the app opens a page, the system shall encode the folder
  key, the page id, and the focused place in the hash route, and shall parse
  that route back into the same folder, page, and focused place.

## Focus and the URL

- **FR-NAV-002** When focus enters a checklist entry, the system shall name the
  checklist's page section in the section anchor instead of the individual
  entry.
- **FR-NAV-003** While focus moves between controls inside the focused page
  section, the system shall keep that section's anchor in the URL, including
  when a control re-render leaves focus on the document body.

## Tab title

- **FR-NAV-004** When the place the app shows changes, the system shall set the
  browser tab title to that place's name followed by the product name, and to
  the product name alone on the signed-out screens.

## Top bar

- **FR-NAV-005** The top bar shall stay at the top of the page column across
  its full width, over the page's scrollbar too, the page shall scroll under
  the translucent bar, and the page's scrollbar shall show only below the bar
  instead of running beside it.

## Implementation notes

Canonical shapes:

```text
#/                                  no folder or page
#/w/<folder-key>                    folder
#/w/<folder-key>/p/<page-id>        page in a folder
#/p/<page-id>                       page without a folder key
.../p/<page-id>/s/<focus-key>       focused page area
```

The top bar is a sibling of the page's scroller (`.main`) in the same grid
cell of `.app-shell`, stacked above it; `.main` has a 44-pixel top padding so
the page starts below the bar. A classic scrollbar's top arrow lies under the
bar.

`syncRouteHash` only writes the hash when it differs from `location.hash`, so a
focus that already matches the URL does not touch history. Checklist entries
report their entry key for presence, while `routeFocusKeyFromTarget` maps that
key to the containing `[data-page-section]` for the URL.

## Acceptance criteria

- `FR-NAV-001` — `router.test.ts` round-trips folder, page, and focus through
  `routeHash` and `parseRoute`.
- `FR-NAV-002` — `focusNavigation.browser.test.ts` asserts a checklist entry
  target maps to its page section, while a section or table-cell key stays
  unchanged.
- `FR-NAV-003` — `focusNavigation.browser.test.ts` asserts focus retention for a
  body target and for focus-keyed controls, and clearing for an unrelated
  control outside the section.
- `FR-NAV-004` — `router.test.ts` asserts `tabTitle` for a named place and for
  no place; `syncTabTitle` in `routing.svelte.ts` passes the last breadcrumb label.
- `FR-NAV-005` — `appShell.browser.test.ts` lays out the shell with `app.css`
  at 1280 and 390 pixels wide and asserts the scroller runs from the top of
  the window under the 44-pixel bar, the bar spans the scroller's width and
  is what lies over the scrollbar's top, the bar is blurred, and the page
  starts below the bar and scrolls under it while the bar stays put. Running
  app: on "Feature tour" the text scrolls under the blurred bar and the
  scrollbar shows below it, wide and in a 390-pixel frame.
