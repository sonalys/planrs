# OpenID Connect Sign-in Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../docs/specs/README.md).

Scope: signing in through an external OpenID Connect identity provider, as an
option next to password sign-in: the environment configuration, the browser
flow, how a provider identity finds or creates its account, how the
provider's groups set the account's workspace groups, and how the sign-in screen
offers or starts single sign-on.

Implemented by: `src/services/oidc.rs` (configuration, provider client, group
mapping rules), `src/controller/oidc.rs` (endpoints, accounts, group sync),
`src/ports/repository.rs` (`src/ports/repository/accounts.rs`) and the PostgreSQL (`src/adapters/postgres/users.rs`) and in-memory (`src/adapters/memory/accounts.rs`) user repositories
(identity links), `migrations/202612020001_user_identities.sql`,
`migrations/202612100001_multi_group_membership.sql`,
`web/src/lib/app/core/sso.ts`, `web/src/lib/app/core/auth.svelte.ts`,
`web/src/lib/app/boot.ts`, and
`web/src/lib/components/auth/SignInScreen.svelte`.

Related specs: [`product.spec.md`](../../docs/specs/product.spec.md)
(`FR-AUTH`, `FR-MEMBER`, `FR-API`), DR-0038, and DR-0094 (multi-group membership).

## Context

Self-hosted workspaces usually already have an identity provider (Authentik,
Keycloak, Authelia, Dex, Entra ID, Google). Single sign-on lets members use
that account, lets the provider decide who may join, and lets the provider's
groups decide each member's workspace groups. Workspace groups are what access
grants address (`group:<name>`), so groups synced from the provider work
directly for sharing across multiple overlapping teams. Why the flow, the
identity links, and the group sync rules are built this way is recorded in
DR-0038 and DR-0094.

## Actors

- **Visitor** — signs in through the provider, or with a password.
- **Operator** — configures single sign-on through environment variables.
- **Identity provider** — authenticates the visitor and asserts their
  identity, username, and groups in a signed ID token.

## Definitions

- **Identity** — the provider's issuer URL and the `sub` claim of its ID
  token. It never changes for one person at one provider, unlike a username.
- **Linked account** — the account an identity belongs to.
- **Pending sign-in** — the `state`, `nonce`, PKCE verifier, and return route
  of one single sign-on attempt, kept in a short-lived cookie in the browser
  that started it.
- **Group map** — `PLANRS_OIDC_GROUP_MAP`, an ordered list of
  `ProviderGroup=group` translations from provider group names to workspace
  group names.
- **Valid group name** — 1–64 lowercase ASCII letters, digits, `-`, and `_`, as
  a `group:` access subject requires, and not `public`.

## Functional requirements

### Configuration

- **FR-OIDC-001** When `PLANRS_OIDC_ISSUER` is unset or blank, the server
  shall offer no single sign-on, shall answer the single sign-on endpoints
  with `404`, and password sign-in shall work as before.
- **FR-OIDC-002** When `PLANRS_OIDC_ISSUER` is set, startup shall stop with an
  error naming the variable when `PLANRS_OIDC_CLIENT_ID` or
  `PLANRS_OIDC_REDIRECT_URL` is missing, or when any `PLANRS_OIDC_*` variable
  holds a value it cannot use: a URL that is not absolute `http` or `https`, a
  boolean other than `true`/`false`/`1`/`0`/`yes`/`no`/`on`/`off`, a group map
  entry without `=`, or a group or default group that is not a valid group name.
  Startup shall also stop when `PLANRS_OIDC_DISABLE_PASSWORD_LOGIN` is true
  while no issuer is set, since nobody could sign in.
- **FR-OIDC-003** Startup shall not wait for the identity provider. When the
  provider cannot be reached, a single sign-on attempt shall fail with a
  sign-in error, and the next attempt shall try the provider again.
- **FR-OIDC-004** `GET /api/auth/methods` shall be public and shall report
  whether single sign-on is available, the name to show for it
  (`PLANRS_OIDC_NAME`, default `SSO`), and whether the sign-in screen starts it
  automatically; it shall reveal no other configuration.
- **FR-OIDC-005** When `PLANRS_OIDC_ISSUER` is set and either removed role
  variable (`PLANRS_OIDC_ROLE_MAP` or `PLANRS_OIDC_DEFAULT_ROLE`) is non-empty,
  startup shall stop with an error naming the removed variable and its group
  replacement (`PLANRS_OIDC_GROUP_MAP` or `PLANRS_OIDC_DEFAULT_GROUP`) so
  upgraded deployments cannot silently lose group sync or admin mappings
  (DR-0094).

### Sign-in flow

- **FR-OIDC-010** `GET /api/auth/oidc/login` shall redirect the browser to the
  provider's authorization endpoint for the authorization code flow, with
  PKCE (`S256`), a new random `state` and `nonce`, the configured scopes
  (`PLANRS_OIDC_SCOPES`, default `openid profile email`, always including
  `openid`), and the configured redirect URL, and shall keep the pending
  sign-in in an `HttpOnly`, `SameSite=Lax` cookie scoped to the single sign-on
  endpoints that expires after 10 minutes and is `Secure` like the session
  cookie.
- **FR-OIDC-011** The login request may name an app route to return to; the
  server shall keep it only when it is a hash route (`#/…`) short enough to
  store in the pending sign-in, shall check it again when the callback reads
  it back, and shall otherwise return to `#/`.
- **FR-OIDC-012** The callback shall refuse a response that arrives without a
  pending sign-in or whose `state` differs from the pending sign-in's, before
  contacting the provider and before acting on an error the response
  carries, and such a refusal shall leave the pending sign-in in place.
- **FR-OIDC-013** The callback shall accept an identity only from an ID token
  that the provider issued for the code, whose signature verifies against
  the provider's published keys, and whose issuer, audience, expiry, and
  `nonce` match the configuration and the pending sign-in.
- **FR-OIDC-014** When the provider publishes a userinfo endpoint, the server
  shall add the userinfo claims the ID token lacks to the ID token's claims,
  and shall refuse the sign-in with `provider` when the userinfo request fails
  or answers for a different `sub`, rather than continue with fewer groups.
- **FR-OIDC-015** A successful callback shall open a session the way a
  password sign-in does (`FR-AUTH-003`), clear the pending sign-in, and
  redirect to the return route.
- **FR-OIDC-016** When the provider answers with an error, or the callback
  refuses the sign-in for any reason, the server shall open no session, clear
  the pending sign-in the response was for, and redirect to the app with an
  `sso_error` query
  parameter of `cancelled` (the person declined at the provider), `expired`
  (no or mismatched pending sign-in), `not_allowed` (no account and new users
  are not allowed), `username_taken` (the username belongs to an account the
  identity may not take), `setup_required`, `provider` (the provider failed or
  its answer did not verify), or `server`.
- **FR-OIDC-017** While workspace setup is incomplete and password sign-in is
  enabled, single sign-on shall be refused with `setup_required`, so the first
  administrator is created by setup (`FR-WORKSPACE-002`).
- **FR-OIDC-018** Every single sign-on outcome shall be audited:
  `auth.login_succeeded` or `auth.login_failed` with `method = "oidc"` and the
  refusal reason, and `user.created`, `user.identity_linked`, or
  `user.updated` for the account changes it makes.

### Accounts

- **FR-OIDC-020** An identity shall belong to at most one account, and an
  account to at most one identity per issuer. A sign-in with a linked identity
  shall open its account's session even when the username at the provider
  has changed since.
- **FR-OIDC-021** When an identity has no live linked account and
  `PLANRS_OIDC_ALLOW_NEW_USERS` is true, the server shall create an account
  linked to it, named from the username claim (`PLANRS_OIDC_USERNAME_CLAIM`,
  default `preferred_username`, then `email`, then `sub`) with every
  character outside the username rule replaced by `_`, skipping a claim that
  would lose more than half of its characters that way, with the workspace
  viewer grant every new member gets, and with the groups chosen by
  `FR-OIDC-031`–`FR-OIDC-033`. When the name had to change to fit and is
  taken, the account shall get a short suffix derived from the identity.
- **FR-OIDC-022** When an identity has no live linked account and new users
  are not allowed, the server shall refuse the sign-in with `not_allowed`
  unless `FR-OIDC-023` links an existing account.
- **FR-OIDC-023** When an identity has no live linked account and a live
  account already has, unchanged, the name in its configured username claim,
  the server shall link the identity to that account only while
  `PLANRS_OIDC_LINK_EXISTING_USERS` is true and that account has no identity
  from the same issuer; otherwise it shall refuse the sign-in with
  `username_taken` and create no account. A name that had to change to fit,
  or one from the `email` or `sub` fallback, shall never link.
- **FR-OIDC-024** An account created by single sign-on shall have no password
  that any password sign-in can match, until its owner sets one.
- **FR-OIDC-025** When the account an identity was linked to has been
  deleted, the identity shall be treated as having no account.

### Group sync

- **FR-OIDC-030** While `PLANRS_OIDC_GROUP_SYNC` is true, every single sign-on
  shall set the account's workspace groups from the groups in the groups claim
  (`PLANRS_OIDC_GROUPS_CLAIM`, default `groups`), and the account shall keep
  those groups until its next single sign-on.
- **FR-OIDC-031** A provider group listed in `PLANRS_OIDC_GROUP_MAP` by its
  exact name shall translate to its mapped workspace group(s), and to no group
  when the mapped target is empty; a provider group not listed shall translate
  to the group of its ASCII-lowercased name (`Engineering` becomes
  `engineering`) when that name is a valid group name (at most 64 characters)
  and is not `admin`, and to no group otherwise, so only `PLANRS_OIDC_GROUP_MAP`
  can grant the `admin` group (DR-0094).
- **FR-OIDC-032** When the provider's groups claim translates to several
  workspace groups, the account shall receive all of those groups
  (deduplicated) rather than collapsing them to one (DR-0094).
- **FR-OIDC-033** When the groups claim translates to no workspace group, or
  group sync is off and the account is new, the account shall receive
  `PLANRS_OIDC_DEFAULT_GROUP` (default `member`).
- **FR-OIDC-034** Every workspace group resolved by single sign-on that does
  not yet exist shall be created automatically as a non-admin custom group
  (`FR-WORKSPACE-006`).
- **FR-OIDC-035** When the resolved groups would leave the workspace without a
  live user in the `admin` group (`FR-MEMBER-007`), the account shall keep its
  existing groups and the sign-in shall still succeed.
- **FR-OIDC-036** When single sign-on changes an existing account's groups, the
  account's open connections shall end (`FR-AUTH-011`).
- **FR-OIDC-037** While group sync is off, single sign-on shall not change an
  existing account's groups.
- **FR-OIDC-038** When single sign-on creates the first administrator
  (`FR-OIDC-062`) while `PLANRS_OIDC_GROUP_SYNC` is true, the account shall
  receive `admin` plus every workspace group resolved from the provider's
  groups claim (creating missing custom groups per `FR-OIDC-034`, without
  adding `PLANRS_OIDC_DEFAULT_GROUP` when the claim resolves no group).

### Name and picture

- **FR-OIDC-050** Every single sign-on shall set the account's first name,
  last name, and picture URL from the `given_name`, `family_name`, and
  `picture` claims, and shall clear each one whose claim is absent or empty,
  so the provider stays the source of the person's name and picture.
- **FR-OIDC-051** The server shall store a name trimmed and cut to 100
  characters, and a picture URL only when it is an absolute `https` or `http`
  URL of at most 2048 bytes; any other picture value shall clear the picture.
- **FR-OIDC-052** The account's first name, last name, and picture URL shall
  be part of the signed-in user (`me`), the member directory (`users`), and the
  administrator's user list, as `null` when unset. Accounts made without
  single sign-on have none.

### Single sign-on only

- **FR-OIDC-060** While `PLANRS_OIDC_DISABLE_PASSWORD_LOGIN` is true, the
  server shall refuse every password sign-in with `403` and the same answer
  for every username, without verifying a password, and
  `GET /api/auth/methods` shall report password sign-in as unavailable.
- **FR-OIDC-061** While password sign-in is disabled, the server shall refuse
  password setup, creating an invitation, and accepting one with `403`, since
  the password they set could never be used to sign in.
- **FR-OIDC-062** While password sign-in is disabled and setup is incomplete,
  the first single sign-on shall create the first administrator linked to its
  identity, with the starting administrator grants (`FR-WORKSPACE-003`),
  whether or not new users are allowed, and concurrent first sign-ins shall
  create exactly one administrator.
- **FR-OIDC-063** While password sign-in is disabled, the sign-in and setup
  screens shall offer only the single sign-on action, and `?login=password`
  shall not bring back a password form.

### Sign-in screen

- **FR-OIDC-040** While single sign-on is available, the sign-in screen shall
  offer a **Sign in with <name>** action, next to the password form, that
  starts single sign-on and returns to the current route.
- **FR-OIDC-041** While `PLANRS_OIDC_AUTO_REDIRECT` is true and the device is
  online, showing the sign-in screen shall start single sign-on without a
  click, unless the page was opened with `?login=password`, a single sign-on
  error is being shown, this tab started single sign-on automatically less
  than a minute ago, or someone signed out on this device since the last
  sign-in (`FR-SESSION-006`).
- **FR-OIDC-042** When the app opens with an `sso_error` query parameter, the
  sign-in screen shall show the message for that code, and the app shall drop
  the parameter from the address without changing the route.
- **FR-OIDC-043** The setup and invitation screens, and public link visitors,
  shall never be redirected to the provider.
- **FR-OIDC-044** While the server cannot be reached, the sign-in screen shall
  offer the sign-in methods the server reported last, and it shall ask again
  when the connection returns; an automatic start shall replace the sign-in
  screen in the browser history, so going back from the provider does not
  start it again.

## Non-functional requirements

- **NFR-OIDC-001** The provider's HTTP client shall not follow redirects, and
  every provider request shall time out after 10 seconds, so a misbehaving
  provider can neither redirect the server elsewhere nor hold a request.
- **NFR-OIDC-002** The client secret, codes, tokens, `state`, `nonce`, and
  the PKCE verifier shall never be logged, including in the query strings
  request traces record, nor returned to the browser except as the protocol
  requires.

## Out of scope

- Signing out at the provider (RP-initiated logout); signing out of planrs
  ends only the planrs session (`FR-AUTH-012`).
- Changing an account's username to follow the provider after it is created.
- Several providers at once.
- Joining through an invitation with single sign-on; with password sign-in
  disabled, new members join through `PLANRS_OIDC_ALLOW_NEW_USERS`.

## Acceptance criteria

- `FR-OIDC-002`, `FR-OIDC-005`, `FR-OIDC-031`–`FR-OIDC-033`, `FR-OIDC-021` (username
  rule) — unit tests in `src/services/oidc/tests.rs` (`src/services/oidc.rs`) parse every variable, refuse invalid
  values and the removed `PLANRS_OIDC_ROLE_MAP` / `PLANRS_OIDC_DEFAULT_ROLE`
  variables, resolve all mapped and unmapped non-admin groups through the group
  map, fall back to the default group, and make usernames fit the rule.
- `FR-OIDC-001`, `FR-OIDC-003`, `FR-OIDC-004`, `FR-OIDC-010`–`FR-OIDC-018`,
  `FR-OIDC-020`–`FR-OIDC-025`, `FR-OIDC-030`, `FR-OIDC-031`,
  `FR-OIDC-032`–`FR-OIDC-038` — `src/controller/oidc_tests.rs` runs the
  whole flow against a fake identity provider that signs real RS256 ID
  tokens: new accounts, linked returns, opt-in linking, refusals, deleted
  accounts, forged or stale `state`, a wrong `nonce`, a wrong signature,
  provider errors, an unreachable provider, userinfo claims, multi-group sync
  with auto-created groups, ReBAC admin and multi-group document/folder
  enforcement across synced groups, explicit-map-only `admin`, initial
  SSO-only administrator group sync, the last administrator, and ended
  connections.
- `NFR-OIDC-002` — `src/services/oidc.rs` keeps the secret out of `Debug`;
  `src/telemetry.rs` redacts secret query parameters in request traces.
- `FR-OIDC-060`–`FR-OIDC-062` — `src/controller/oidc_tests.rs` refuses
  password sign-in, setup, and invitation acceptance, reports the methods,
  and bootstraps the first administrator through the fake provider,
  including two concurrent first sign-ins.
- `FR-OIDC-063` — `sso.test.ts` and `AuthScreens.test.ts` show only the
  single sign-on action on the sign-in and setup screens.
- `FR-OIDC-050`–`FR-OIDC-052` — `src/controller/oidc_tests.rs` signs in with
  and without name and picture claims and reads them back through `me`, the
  directory, and the user list; `src/services/oidc/tests.rs` unit tests bound names and
  refuse non-HTTP picture URLs.
- `FR-OIDC-020`, `FR-OIDC-025`, `FR-OIDC-030`, `FR-OIDC-034`, `FR-OIDC-035` (storage) — `tests/postgres_repository.rs` (`tests/postgres_repository/accounts_sessions.rs`)
  links identities, persists multi-group sync with canonical ASCII ordering for
  hyphenated/underscored group names, and enforces the last-administrator lock
  in PostgreSQL when `PLANRS_TEST_DATABASE_URL` is set.
- `FR-OIDC-040`–`FR-OIDC-044` — `web/src/lib/app/core/sso.test.ts` decides when
  the sign-in screen redirects, which message an error code shows, and
  which methods it remembers;
  `web/src/lib/components/auth/AuthScreens.test.ts` renders the single
  sign-on action.
- Running-app check: with a local provider configured, the sign-in screen
  shows **Sign in with <name>**, a click returns signed in to the starting
  route, and with auto-redirect on, opening the app goes straight to the
  provider and `?login=password` shows the password form.
