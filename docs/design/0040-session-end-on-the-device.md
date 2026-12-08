# DR-0040: Session end on the device

Status: accepted (2026-12-01)

## Context

The web app keeps a signed-in member's workspace on the device so it works
offline: cached pages and their pending edits in IndexedDB, and in local
storage the cached session, access lists, the offline sign-in verifier, and
four queues of unsent changes (page creations, trash changes, relation edits,
property patches). Two ways for a session to end were not designed:

- **Signing out.** The server could end a session (`FR-AUTH-012`), but the app
  offered no way to ask, and nothing removed the device's copy of the
  workspace. With single sign-on auto-redirect on, the sign-in screen would
  send the member straight back to the provider, which signs them in again.
- **Expiry or revocation while offline.** A cookie whose session had ended
  was served silently as the public user, on HTTP and on the WebSocket. A
  device coming back online therefore replayed its queues as the public user,
  every replay path treated the refusals as permanent and deleted the entries
  (a refused page creation also deleted that page's pending edits), and the
  public user's grants overwrote the member's cached access. Queued changes
  record no author, so had another account signed in instead, they would have
  been sent under that account.

The requirements are in [`session.spec.md`](../../web/src/lib/app/core/session.spec.md)
(`FR-SESSION`) and `FR-AUTH-015`–`FR-AUTH-018` in the product spec.

## Decision

- **An ended session is refused, not downgraded.** A request that presents a
  session cookie belonging to no live session gets `401`, except at the
  endpoints that work signed out (setup, login, logout, sign-in methods, single
  sign-on, invitation codes). A WebSocket that presents one is accepted and
  closed at once with code `4401`, because a browser cannot read the status of
  a refused upgrade. A request without a cookie is still the public user.
- **The cookie outlives its session.** A session lasts 30 days, but the
  cookie is kept for 400 days, the most browsers allow. A cookie that expired
  with its session would vanish at the same moment, and a tab left open
  across the expiry would then send cookieless requests that are served as
  the public user: the very replay this record prevents (`FR-AUTH-003`).
- **The cookie stays until it is replaced.** The `401` does not clear the
  cookie. If it did, the next request of a concurrent burst would go out
  without a cookie, be served as the public user, and could replay or prune
  the queues after all. A new sign-in replaces the cookie; a logout clears it.
  A visitor who is not signed in and presents an ended session asks the
  server to clear it (logout) and continues as the public user.
- **Nothing is replayed or replaced without a live session.** While the
  session has ended, the app keeps every queue, treats a `401` or `4401`
  refusal as "keep and stop", not as a rejection, and does not apply the
  public user's grants over the member's. Replay resumes when the same account
  signs in again, by password or single sign-on; queues and the page store are
  already durable, and the typing batcher is flushed before single sign-on
  leaves the page.
- **The device has one owner.** The device records the account whose data it
  holds. When a different account signs in, the owner's queued changes are
  never sent: with unsent changes the new account chooses between discarding
  them and signing out; without any, the old account's data is deleted before
  the new workspace loads. Tagging every queue entry with its author was not
  needed, since a device holds one account's data at a time.
- **Signing out clears the device.** Sign out needs a connection, because only
  the server can clear the `HttpOnly` cookie. It warns when unsent changes
  would be lost, then calls logout asking to forget the device: the response
  carries `Clear-Site-Data: "storage"` (`FR-AUTH-018`), so the browser itself
  removes local storage, IndexedDB, the Cache API, and the service worker for
  the origin. The client then deletes everything the app stored anyway, for
  browsers that ignore the header, and reloads into the sign-in screen with
  `?signed_out=1`. The server also ends the connections made with that
  session (`FR-AUTH-015`); the app ignores the resulting `4401` while it signs
  out. A local `signedOut` mark, recorded again from the address at boot
  because browsers do not promise when they apply the header, stops single
  sign-on from starting automatically, in every tab, until the next sign-in
  (`FR-SESSION-008`), and its `storage` event takes the other tabs to the
  sign-in screen.
- **Nothing private in the HTTP cache, so no `"cache"` directive.** Every API
  response says `Cache-Control: no-store` (`FR-API-008`). Measured in
  Chromium, `Clear-Site-Data: "cache"` held the logout response for about
  eight seconds while it walked the whole HTTP cache; with `"storage"` alone
  the sign-out reloads in under 200 ms.
- **Only the member's own sign-out wipes the device.** The header is sent
  only when the logout ended a live session and, where the browser sends
  `Sec-Fetch-Site`, came from the app's origin. A cross-site form posting to
  the logout carries no `SameSite=Lax` cookie, so it can neither end the
  session nor clear the device's unsent changes.
- **No `"cookies"` directive.** `Clear-Site-Data: "cookies"` clears cookies of
  the whole registrable domain, which on a self-hosted `planrs.example.com`
  would sign the person out of `auth.example.com` and every other app there.
  The session cookie is cleared with `Set-Cookie` as before. Only the explicit
  sign-out asks to forget the device; the other paths that log out (the other
  account choosing to keep the owner's changes, a visitor's stale cookie)
  keep the device data.
- **The provider session is left alone.** Signing out of planrs does not sign
  the person out of the identity provider (RP-initiated logout stays out of
  scope, `oidc.spec.md`); signing in again with single sign-on may need no
  password.

## Consequences

- **Positive** — a member can sign out and leave nothing readable on a shared
  device; offline work survives an expired or revoked session and syncs after
  signing in again; one account's changes are never sent as another's; the
  client can tell an ended session from a public visitor.
- **Negative** — a member who signs out loses unsent changes after a warning,
  and their next visit downloads the workspace again. A device with an ended
  session sees `401`s until someone signs in or out, so a stale cookie costs a
  public visitor one extra request. Sign out is unavailable offline.
- **Invariants** — no queue entry is sent without a live session of the
  device's owner; a `401`/`4401` refusal never deletes a queue entry or a
  pending edit; the public user's grants never replace a signed-in member's
  cached access.
- **Follow-up** — RP-initiated logout; a server-side "sign out everywhere".

## Alternatives considered

- **Keep the public downgrade and check `me` before replaying.** Needs every
  replay trigger (socket open, browser `online`, access snapshot, boot) to
  wait on one request, and still lets the socket deliver the public user's
  grants. A refusal the server states is simpler to honor everywhere.
- **Clear the cookie with the `401`.** Lets a stale-cookie visitor continue
  without a logout call, but reopens the race above for the member whose
  queues are at stake.
- **Keep the device's data on sign out.** Faster to come back to, but leaves
  the workspace readable to the next person at the browser.
- **Block a different account until the owner syncs.** Safest for the owner's
  work, but can lock a shared device.

## Code anchors

- `src/controller/session.rs` — `recover_session` refuses ended sessions;
  `logout` ends that session's connections.
- `src/controller/ws_session.rs` — the `4401` close.
- `web/src/lib/app/session.svelte.ts` — sign out, device owner, ended session.
- `web/src/lib/api/offline.ts` — clearing the device's workspace data.
- `web/src/lib/app/auth.svelte.ts`, `boot.ts`, `sso.ts` — sign-in, boot, and
  auto-redirect around an ended session.
