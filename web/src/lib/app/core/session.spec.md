# Session End on the Device Specification

Status: implemented (2026-12-13)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: what the web app does with the workspace kept on the device when a
session ends: signing out, a session that expired or was revoked while the
device held unsent changes, and another account signing in on a device that
holds someone else's data. The server side of ending a session is in the
product spec (`FR-AUTH-012`, `FR-AUTH-015`–`FR-AUTH-018`).

Implemented by: `web/src/lib/app/core/session.svelte.ts` (sign out, device owner,
ended session), `web/src/lib/api/offline.ts` (clearing the device),
`web/src/lib/app/core/auth.svelte.ts`, `web/src/lib/app/core/access.svelte.ts`,
`web/src/lib/app/boot.ts`, `web/src/lib/app/core/sso.ts`,
`web/src/lib/app/core/connection.svelte.ts`, `web/src/lib/api/client.ts`,
`web/src/lib/api/graphql.ts`, `web/src/lib/api/socket.ts`,
`web/src/lib/api/workspaceSocket.ts`,
`web/src/lib/app/page/pageProperties.svelte.ts`,
`web/src/lib/components/navigation/Sidebar.svelte`,
`web/src/lib/components/app/SettingsPage.svelte`, and
`web/src/lib/components/auth/SignInScreen.svelte`.

Related specs: [`product.spec.md`](../../../../../docs/specs/product.spec.md)
(`FR-AUTH`, `FR-SYNC`), [`oidc.spec.md`](../../../../../src/controller/oidc.spec.md)
(`FR-OIDC-041` auto-redirect),
[`workspaceSocket.spec.md`](../../api/workspaceSocket.spec.md) (`FR-REL-034`,
`FR-REL-036`), and DR-0040.

## Context

The app keeps the signed-in member's workspace on the device so it works
offline, including queues of changes not yet sent. Until now nothing let a
member sign out, nothing removed that copy, and a device whose session had
ended while offline replayed its queues as the public user, which refused
and deleted them. Why the app and the server behave as below is recorded in
DR-0040.

## Actors

- **Member** — the person signed in on the device, or whose session ended.
- **Other account** — a different person who signs in on the same device.

## Definitions

- **Device data** — everything the app stores in the browser: the cached
  session, access lists, cached pages and their pending edits, the offline
  sign-in verifier, the unsent-change queues, caches derived from them, and
  preferences. Only the signed-out mark (`FR-SESSION-006`) and the
  non-sensitive appearance override (`FR-SESSION-009`) are not device data.
- **Unsent changes** — queued page creations, trash changes, relation edits,
  property patches, appearance updates (`FR-REL-044`), queued blob uploads and
  references, and pending page edits not yet acknowledged by the server.
- **Ended session** — the device's session cookie belongs to no live
  session: the server answers `401` (`FR-AUTH-016`) or closes the WebSocket
  with `4401` (`FR-AUTH-017`).
- **Device owner** — the account whose device data the device holds.

## Functional requirements

### Signing out

- **FR-SESSION-001** While a member is signed in, the sidebar footer and the
  user tab of Settings shall offer a **Sign out** action.
- **FR-SESSION-002** While the device cannot reach the server, **Sign out**
  shall be unavailable, shall stay reachable by keyboard and assistive
  technology, and shall say that signing out needs a connection.
- **FR-SESSION-003** When the device holds unsent changes, **Sign out** shall
  say how many changes will be lost and shall sign out only after the member
  confirms.
- **FR-SESSION-004** Signing out shall end the session on the server and ask
  it to have the browser clear the site's storage and cache (`FR-AUTH-012`,
  `FR-AUTH-018`), then delete the device data itself, for browsers that do
  not honor that, and show the sign-in screen.
- **FR-SESSION-005** When the server does not confirm the sign-out, the app
  shall keep the member signed in and the device data in place, and shall say
  that signing out failed.
- **FR-SESSION-006** After someone signs out on the device, the sign-in
  screen shall not start single sign-on automatically, in any tab, until the
  next sign-in on the device succeeds.
- **FR-SESSION-007** When the member signs out in one tab, the app's other
  open tabs on the device shall show the sign-in screen.
- **FR-SESSION-008** Signing out shall end on the sign-in screen at the app's
  start route, and that screen shall not start single sign-on automatically,
  even when the browser cleared the site's storage after the app recorded the
  sign-out.
- **FR-SESSION-009** Signing out shall preserve an explicit light or dark
  appearance preference across the browser storage clear and reload, without
  preserving any workspace or account data, and shall remove any temporary
  query parameter used to carry it from the address on load.

### Ended session

- **FR-SESSION-010** When the session ends while a member is signed in, the
  app shall show the sign-in screen with the member's username filled in, the
  password empty, and,
  when the device holds unsent changes, say how many will sync after signing
  in.
- **FR-SESSION-011** While the session has ended, the app shall send none of
  the device's unsent changes and shall keep all of them, including changes
  the server refused because the session had ended.
- **FR-SESSION-012** While the session has ended, the app shall keep the
  member's cached access and pages, and shall not replace them with what the
  public user may see.
- **FR-SESSION-013** When the device owner signs in again, by password or
  single sign-on, the app shall send the unsent changes in their usual order
  (`FR-SYNC-011`).
- **FR-SESSION-014** When the session has ended and the device holds unsent
  changes, the app shall show the sign-in screen rather than the public view
  of a publicly readable page.
- **FR-SESSION-015** Before single sign-on leaves the app, the app shall store
  the edits made so far, so they are among the unsent changes after the
  return.
- **FR-SESSION-016** When a visitor who is not signed in presents an ended
  session, the app shall ask the server to clear it and continue as the
  public user.
- **FR-SESSION-017** When the connection returns, or a member signed in while
  offline, the app shall confirm with the server that the device owner is
  still signed in before sending any unsent change; an answer as the public
  user or as another account shall count as an ended session.
- **FR-SESSION-018** When the server confirms the signed-in member after a
  WebSocket or network reconnect and the account's groups, username, or profile
  changed, the app shall update the cached session and rebuild client access
  control so grants for newly assigned groups take effect without reloading.

### Another account

- **FR-SESSION-020** When an account other than the device owner signs in,
  the app shall send none of the device owner's unsent changes.
- **FR-SESSION-021** When an account other than the device owner signs in
  and the device holds unsent changes, the app shall say whose and how many
  they are, and shall either delete the device data and open the new
  account's workspace, or sign out keeping the device data, as the person
  chooses. When the app cannot count the unsent changes, it shall offer the
  same choice and say that the device may hold some.
- **FR-SESSION-022** When an account other than the device owner signs in
  and the device holds no unsent changes, the app shall delete the device
  data, and drop everything it holds in memory from the previous account,
  before showing the new account's workspace.
- **FR-SESSION-023** When another account signs in in another tab on the
  device, a tab still showing the previous account shall reload, and shall
  write nothing more of the previous account on its way out.

## Implementation notes

- The device owner is stored with the device data (`deviceOwner`: user id and
  username) at every sign-in. A device from before this change takes it from
  the cached session, else from the offline sign-in verifier; a device with
  neither has no owner, and the next sign-in becomes it. It cannot be derived
  at sign-in time alone: an ended session clears the cached session, and a
  single sign-on member has no offline verifier.
- The signed-out mark is a local-storage key outside the device data
  (`planrs:signedOut`), so clearing the device does not remove it, and its
  `storage` event reaches the other tabs (`FR-SESSION-007`).
- Signing out reloads the page after clearing, so no in-memory copy of the
  workspace survives. The signed-out mark is written after the logout
  response, since `Clear-Site-Data: "storage"` removes local storage too.
- The reload goes to the app root with `?signed_out=1` (`FR-SESSION-008`), plus
  `&color_scheme=light` or `&color_scheme=dark` when an explicit appearance
  override was active (`FR-SESSION-009`): browsers do not promise when they
  apply `Clear-Site-Data`, so the URL carries both the sign-out mark and the
  non-sensitive color-scheme override past it. Boot records the mark and
  restores the explicit appearance override from the parameters, keeps single
  sign-on from starting, and drops both parameters from the address without
  changing the route or any unrelated query parameters.
- Only the explicit **Sign out** asks the server to clear site data. Signing
  out from the other-account choice (`FR-SESSION-021`) and clearing an ended
  session's cookie for a visitor (`FR-SESSION-016`) use a plain logout, so
  they keep the device data.
- Clearing the device stops every later write from this page (`cacheJson`,
  state flushes, pending-update saves, opening the database) until it
  reloads, so `pagehide` flushes and timers cannot recreate what was deleted.
  A tab that reloads because of another tab stops its writes first.
- `FR-SESSION-022` reloads after clearing: module state loaded for the
  previous account cannot be trusted to reset in place.
- The offline **Sign out** uses `aria-disabled` rather than `disabled`, so it
  stays focusable and its explanation can be read, and the app ignores
  activation while it is unavailable.
- A `401` from HTTP or GraphQL and a `4401` WebSocket close both count as an
  ended session; replay paths keep the entry and stop instead of dropping it.

## Out of scope

- Signing out at the identity provider (`oidc.spec.md`).
- Signing out every session of an account at once.
- Editing while the session has ended; the sign-in screen replaces the
  workspace until the member signs in again.

## Acceptance criteria

- `FR-AUTH-015`–`FR-AUTH-018` — `src/controller/tests.rs` (logout ends its
  session's connections; ended sessions get `401` outside the signed-out
  endpoints; the WebSocket closes with `4401`; only a logout that asks to
  forget the device carries `Clear-Site-Data`, without `"cookies"`).
- `FR-SESSION-001`–`FR-SESSION-009` — `session.svelte.test.ts` (sign-out
  steps, failure, offline, unsent-change count, cleared keys, signed-out
  mark, appearance override preservation across sign-out and cross-tab reload),
  `theme.svelte.test.ts` (restoring explicit `color_scheme` from a signed-out
  reload URL and two-state toggling), `Sidebar.test.ts` and
  `SettingsPage.test.ts` (the action), and `sso.test.ts` (no automatic start
  after a sign-out).
- `FR-SESSION-010`–`FR-SESSION-018` — `session.svelte.test.ts`,
  `boot.test.ts`, `access.svelte.test.ts`,
  `workspaceSocket.test.ts`, and `offline.test.ts` (refusals because the
  session ended keep every queue entry and pending edit; the public grants do
  not replace cached access; confirmed reconnects refresh changed groups,
  username, and profile and rebuild client access control), `socketReconnect.test.ts` (a `4401` close stops
  reconnecting until a sign-in resumes it), `client.test.ts` (logout, and a
  GraphQL `401` read as an ended session), `AuthScreens.test.ts` (the sign-in
  notice).
- `FR-SESSION-020`–`FR-SESSION-023` — `session.svelte.test.ts` (another
  account never replays the owner's queue; the choice; silent clearing),
  `socket.test.ts` (pending page edits wait for a confirmed owner), and
  `cleanup.test.ts` (pruning keeps a page with pending edits).
- Running-app check: sign out from the sidebar returns, without a delay, to
  the sign-in screen at the start route with the signed-out mark set, no
  IndexedDB database, and no workspace data in local storage (only what the
  signed-out sign-in screen itself writes); with an expired session and
  queued offline edits, signing in again syncs them.
