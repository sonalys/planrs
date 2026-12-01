# DR-0038: OpenID Connect sign-in with group-to-role sync

Status: accepted (2026-12-01)

## Context

Accounts so far are local: a password set at setup, through an invitation, or
by an administrator. Self-hosted deployments usually run an identity provider
already and want members to use it, want the provider to decide who may join,
and want the provider's groups to decide what members can do. planrs has no
group entity: each account has exactly one workspace role, and access grants
address roles as `role:<name>` subjects (`FR-ACCESS-002`, DR-0003), so a role
already behaves as a group for sharing. The requirements are in
[`oidc.spec.md`](../../src/controller/oidc.spec.md) (`FR-OIDC`).

## Decision

- **One optional provider, configured only by environment.** Setting
  `PLANRS_OIDC_ISSUER` turns single sign-on on; every other `PLANRS_OIDC_*`
  variable has a default or is validated at startup, and an invalid value
  stops startup like any other configuration error (`FR-API-006`). Password
  sign-in stays available.
- **The `openidconnect` crate** performs discovery, the authorization code
  flow with PKCE, and ID token verification (signature against the provider's
  JWKS, issuer, audience, expiry, nonce). Its `reqwest` client is built with
  redirects disabled and a 10-second timeout. Provider metadata is discovered
  lazily on the first attempt and cached for an hour; a failed discovery is
  not cached, so the next attempt retries. A token whose key is unknown
  triggers one rediscovery, which picks up a rotated signing key.
- **A stateless pending sign-in.** The `state`, `nonce`, PKCE verifier, and
  return route travel in an `HttpOnly`, `SameSite=Lax` cookie scoped to
  `/api/auth/oidc`, valid for 10 minutes. The server keeps no table of
  attempts and a restart does not break one in flight. The cookie binds the
  attempt to the browser that started it, which is what `state` must prove
  against login CSRF.
- **Identities are links, not usernames.** A new `user_identities` table maps
  `(issuer, subject)` to an account, unique both ways per issuer. Usernames
  can change on either side; the link does not. Matching an existing account
  by username is a takeover risk whenever the provider lets people choose
  their username, so it happens only when the operator opts in with
  `PLANRS_OIDC_LINK_EXISTING_USERS`, only for an account that has no identity
  from that issuer yet, and only by the configured claim's exact value: a
  name changed to fit the username rule, or taken from the `email` or `sub`
  fallback, never links, and a new account under such a name gets a suffix
  derived from the identity instead.
- **Accounts made by single sign-on have no usable password.** The users
  table keeps a password hash per account, and sessions are bound to it
  (`FR-AUTH-014`), so such an account stores a random value that is not a
  bcrypt hash: no password verifies against it, sessions bind to it as usual,
  and the owner can still set a real password later.
- **Groups pick the one role.** With `PLANRS_OIDC_GROUP_SYNC` on, each sign-in
  translates the groups claim through `PLANRS_OIDC_ROLE_MAP` (`Admin=admin`),
  uses an unmapped group's own name when it is a valid role name of a role
  that does not administer (so a provider group named `admin` grants nothing
  without the map), prefers a role that administers the workspace, and
  falls back to
  `PLANRS_OIDC_DEFAULT_ROLE`. Roles that do not exist are created at level
  `member` (DR-0039), so a provider group never makes anyone an administrator
  unless an administrator gave that role the `admin` level or the map sends
  the group to `admin`. The sync goes through `update_user`, so the
  last-administrator rule (`FR-MEMBER-007`) and ending open connections on a
  role change (`FR-AUTH-011`) apply unchanged.
- **Setup stays first.** Single sign-on is refused until setup has created the
  first administrator, so the starting admin grants (`FR-WORKSPACE-003`) are
  never skipped by an account the provider created.
- **Single sign-on only, when asked.** `PLANRS_OIDC_DISABLE_PASSWORD_LOGIN`
  refuses password sign-in, password setup, and invitation acceptance, whose
  passwords could never be used. Setup then happens through the provider: the
  first single sign-on on an empty workspace becomes the administrator under
  the same once-only rule as password setup.
- **The provider owns the name and picture.** `given_name`, `family_name`, and
  `picture` are copied to the account at every single sign-on, bounded, and
  cleared when the provider stops sending them; the app shows them wherever it
  shows a person and offers no way to edit them.
- **The client decides auto-redirect.** `GET /api/auth/methods` tells the
  sign-in screen whether single sign-on exists and whether to start it
  automatically. Errors come back as an `sso_error` query parameter, outside
  the hash route, so the route the person started from survives the round
  trip.

## Consequences

- **Positive** — members sign in with the provider; the provider controls who
  joins (`PLANRS_OIDC_ALLOW_NEW_USERS`) and their role; grants to synced roles
  give group-based sharing without a new access subject type; no server state
  per attempt.
- **Negative** — one role per account means several groups collapse to one
  role, chosen by a fixed rule. A role an administrator assigns in planrs is
  overwritten at the next single sign-on while group sync is on. An account
  whose owner set a password keeps working with that password after the
  provider disables the person; administrators must delete the planrs account.
  Single sign-on adds `openidconnect` and, through it, `reqwest`, `oauth2`, and
  the RSA/ECDSA verification crates. The provider's TLS certificate must chain
  to a public root (`webpki-roots`); a private CA is not configurable yet.
- **Invariants** — no account is matched by username unless the operator
  opted in (`FR-OIDC-023`); an identity maps to one live account
  (`FR-OIDC-020`); single sign-on never removes the last administrator
  (`FR-OIDC-035`); `public` is never a synced role, since `Role::parse` treats
  it as the public principal.
- **Follow-up** — RP-initiated logout and a configurable CA bundle are not
  implemented. Pictures load from the provider's host, so they do not show
  offline.

## Alternatives considered

- **Real multi-group membership** — a groups entity, many groups per account,
  and group subjects in the share dialog. Much larger: storage, the ReBAC
  principal, the offline WASM core, and the share UI all change. Roles already
  serve as groups for grants.
- **Hand-written OIDC on `jsonwebtoken`** — fewer dependencies, but JWKS
  handling, algorithm checks, and nonce and audience rules are easy to get
  subtly wrong; the maintained crate is the safer default.
- **Server-side pending-sign-in table** — survives no better than a cookie,
  needs cleanup, and adds a write per attempt.
- **Link by username or email by default** — convenient for migrations, but
  lets anyone who can claim a username at the provider take the matching
  account, including an administrator's.

## Amendments

### 2026-12-01: unmapped groups match roles ignoring case

The decision above stands; this widens which unmapped groups match a role by
name. Providers usually name groups in title case (`Engineering`), while role
names are lowercase, so name matching without a map entry rarely fired. An
unmapped group now matches the role named by its ASCII-lowercased name
(`FR-OIDC-031`). Map entries still match a group's exact name, since the
operator copies them from the provider. The administrator rule is unchanged:
a group whose lowercased name is an administering role (`Admin`) is still
passed over unless the map names it.

## Code anchors

- `src/oidc.rs` — configuration, provider client, group-to-role and username
  rules.
- `src/controller/oidc.rs` — endpoints, pending-sign-in cookie, account
  provisioning, linking, and role sync.
- `migrations/202612020001_user_identities.sql`, `src/adapters/postgres.rs`,
  `src/adapters/memory.rs` — identity links.
- `web/src/lib/app/sso.ts` — when the sign-in screen redirects, and error
  messages.
- `src/controller/oidc_tests.rs` — the flow against a fake provider.
