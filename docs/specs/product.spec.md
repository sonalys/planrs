# planrs Product Specification

Status: accepted (2026-12-10)

Scope: product-wide actors, workspace lifecycle, access model, collaboration,
offline guarantees, and deployment contract. Detailed feature behavior lives in
the specs listed in [`README.md`](README.md); this document states only the
cross-cutting requirements those specs depend on.

## Product intent

planrs is a collaborative, local-first workspace. A Rust server owns durable
state and authorization; a Svelte client keeps working offline through a shared
WebAssembly core. Users organize pages in a folder tree, edit rich content and
structured blocks together, and share documents or folders with workspace
members or public links.

## Actors

- **Visitor** — unauthenticated; can complete setup, log in, or accept an
  invitation, but cannot read workspace content.
- **Public link visitor** — unauthenticated holder of a public share link;
  resolves to the synthetic public principal and can only read explicitly granted
  documents.
- **Member** — authenticated non-administrator; belongs to one or more
  non-admin groups (such as `member`), can read the workspace index and
  the documents and folders granted to them or their groups, and write where
  they hold `editor` or `owner`.
- **Admin** — authenticated workspace administrator in the built-in `admin`
  group; can manage users, groups, and invitations, share any folder or
  document, and administer the workspace.
- **System** — startup and background maintenance; acts without a user principal
  and is never used to bypass request authorization.

## Capability map

| Capability | Requirements | Owning spec | Status |
| --- | --- | --- | --- |
| Workspace setup and identity | `FR-WORKSPACE`, `FR-AUTH` | this spec | accepted |
| Membership, groups, invitations | `FR-MEMBER` | this spec | accepted |
| Single sign-on, identity links, group sync | `FR-OIDC` | [`oidc.spec.md`](../../src/controller/oidc.spec.md) | implemented |
| Member profile and own account | `FR-PROFILE` | [`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md) | implemented |
| Documents, folders, and pages | `FR-DOC` | this spec; detailed spec pending | accepted |
| Empty workspace and demo seed | `FR-SEED` | [`workspaceSeed.spec.md`](../../web/src/lib/app/workspace/workspaceSeed.spec.md) | implemented |
| Trash and retention | `FR-TRASH` | this spec; detailed spec pending | accepted |
| Access control | `FR-ACCESS` | this spec; engine contract in [`crates/authz/README.md`](../../crates/authz/README.md) | accepted |
| Sharing documents and folders | `FR-SHARE`, `FR-GRAPHQL`, `FR-REL` | [`ShareDialog.spec.md`](../../web/src/lib/components/auth/ShareDialog.spec.md), [`relations.spec.md`](../../src/controller/relations.spec.md), [`workspaceSocket.spec.md`](../../web/src/lib/api/workspaceSocket.spec.md) | implemented |
| Sidebar navigation and ordering | `FR-SIDEBAR`, `FR-INDEX` | [`Sidebar.spec.md`](../../web/src/lib/components/navigation/Sidebar.spec.md), [`indexTree.spec.md`](../../web/src/lib/models/workspace/indexTree.spec.md) | implemented |
| Real-time collaboration | `FR-COLLAB`, `FR-WS` | this spec; frame protocol in [`websocket.spec.md`](../../src/controller/websocket.spec.md) | accepted |
| Presence and text carets | `FR-PRESENCE` | [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md) | implemented |
| Offline reads and queued writes | `FR-SYNC`, `FR-REL` | this spec; [`workspaceSocket.spec.md`](../../web/src/lib/api/workspaceSocket.spec.md) | implemented |
| Table row drag ordering | `FR-TABLE` | [`TableBlock.spec.md`](../../web/src/lib/components/table/TableBlock.spec.md) | implemented |
| Properties and typed values | `FR-PROP` | [`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md) | implemented |
| Page section arrangement preview | `FR-SECTION` | [`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md) | implemented |
| Notices in the bottom right corner | `FR-NOTICE` | [`NoticeStack.spec.md`](../../web/src/lib/components/app/NoticeStack.spec.md) | implemented |
| Loading placeholders | `FR-LOADING` | [`LoadingState.spec.md`](../../web/src/lib/components/page/LoadingState.spec.md) | implemented |
| Blob storage: upload, download, retention | `FR-BLOB` | [`blobs.spec.md`](../../src/controller/blobs.spec.md) | implemented |
| Image blocks | `FR-IMAGE` | [`ImageBlock.spec.md`](../../web/src/lib/components/media/ImageBlock.spec.md) | implemented |
| Link previews: the endpoint that makes them, link blocks, and link values | `FR-UNFURL`, `FR-LINK`, `FR-PROP` | [`link_previews.spec.md`](../../src/controller/link_previews.spec.md), [`LinkBlock.spec.md`](../../web/src/lib/components/media/LinkBlock.spec.md), [`properties.spec.md`](../../web/src/lib/models/page/properties.spec.md) | implemented |
| Canvas blocks | `FR-CANVAS` | [`CanvasBlock.spec.md`](../../web/src/lib/components/canvas/CanvasBlock.spec.md) | implemented |
| Checklist read-only, selection, copy, cut, and paste | `FR-CHECK` | [`ChecklistBlock.spec.md`](../../web/src/lib/components/checklist/ChecklistBlock.spec.md) | implemented |
| Editor and block content | `FR-EDITOR` | [`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md) (empty text section Backspace); remaining editor content is a gap | gap |
| Search and mentions | — | no requirement-ID spec yet | gap |
| Document automations | `FR-AUTO` | [`automations.spec.md`](../../crates/planrs-automation/automations.spec.md) | accepted |
| WebAssembly plugins called by automations | `FR-PLUGIN` | [`plugins.spec.md`](../../src/controller/plugins.spec.md) | implemented (proof of concept) |
| API and deployment | `FR-API` | this spec; [`README.md`](../../README.md) | accepted |

## Workspace lifecycle

- **FR-WORKSPACE-001** When a database has no accounts, startup shall report
  that setup is required and shall not generate credentials or seed users.
- **FR-WORKSPACE-002** The first visitor shall create the administrator account
  through `POST /api/setup`; concurrent setup attempts shall create exactly one
  administrator.
- **FR-WORKSPACE-003** Creating the first administrator shall grant `group:admin`
  the `admin` relation on the workspace (`FR-ACCESS-005`) before the
  account is stored, shall fail setup when it cannot, and shall create no
  documents; an administrator adds demo content from the client
  ([`workspaceSeed.spec.md`](../../web/src/lib/app/workspace/workspaceSeed.spec.md)).
- **FR-WORKSPACE-004** A workspace shall contain exactly one live
  `workspace-index` document; the storage layer shall enforce that uniqueness.
- **FR-WORKSPACE-005** Folder keys shall be UUID paths rooted at the workspace
  root; relation and folder-chain operations shall reject malformed or legacy
  keys.
- **FR-WORKSPACE-006** Workspace groups shall be named rows, with built-in
  `admin` and `member` groups seeded idempotently at startup; built-in `admin`
  shall be the only group that administers the workspace through the single
  relation `group:admin` -> `system:workspace#admin`, while `member` and all
  custom groups shall be non-admin groups (DR-0094).
- **FR-WORKSPACE-007** Folder keys shall contain at most 25 UUID segments and
  shall be stored and queried without leading or trailing slashes; deeper
  folder keys shall be rejected by access checks, document placement, and
  relation operations.

## Authentication and sessions

- **FR-AUTH-001** The server shall accept API, GraphQL, and WebSocket requests
  only from an authenticated session or the public principal, and shall
  authorize every request against that principal; setup, login, and invitation
  endpoints remain public by design.
- **FR-AUTH-002** Login shall set a session cookie only after password
  verification; passwords shall be bcrypt-hashed, never returned, and never
  logged.
- **FR-AUTH-003** A session shall last 30 days. The session cookie shall be
  `HttpOnly`, `SameSite=Lax`, scoped to `/`, and kept by the browser for 400
  days, well past its session, so a request after the session ended still
  presents it and is refused (`FR-AUTH-016`) rather than served as the public
  principal; it shall be `Secure` unless the operator explicitly opts out for
  plain-HTTP deployment.
- **FR-AUTH-004** Session tokens shall be stored hashed and shall be rejected
  after expiry or invalidation; deleting a user shall invalidate that user's
  sessions.
- **FR-AUTH-005** An unauthenticated public-link principal shall read only
  documents with a public grant and shall never write, even when a public
  `editor` grant exists.
- **FR-AUTH-006** The server shall enforce authorization on every request; the
  client-side gate is an affordance, not the authorization decision.
- **FR-AUTH-007** A login for a username that has no account shall be refused
  with the same response as a wrong password, after the same password
  verification work.
- **FR-AUTH-008** The server shall refuse a new password that is empty or
  longer than 71 bytes, the most bcrypt hashes in full, instead of storing a
  hash of its leading bytes.
- **FR-AUTH-009** Password hashing and verification shall run off the request
  executor, with a bound on how many run at once, so that login, setup, and
  invitation requests cannot stall other requests.
- **FR-AUTH-010** When setup is already complete, a setup request shall be
  refused before any password is hashed or any data is written.
- **FR-AUTH-011** When an account is removed, or its groups or password
  change, the server shall end that account's open connections. A password
  change shall also invalidate that account's sessions. When users change
  their own password, the session they made the change with, and its
  connections, shall stay valid throughout.
- **FR-AUTH-012** A logout request shall invalidate the session it was made
  with, leave the user's other sessions valid, and clear the session cookie;
  it shall answer the same way whether or not a session was presented.
- **FR-AUTH-013** Expired sessions shall be deleted from the store at least
  hourly.
- **FR-AUTH-014** A session shall be refused once its account's password has
  changed after the session was made, including a session made by a login
  whose password check was still running when the password changed.
- **FR-AUTH-015** A logout request shall end the open connections made with
  the session it invalidates, and shall leave the account's connections made
  with other sessions open.
- **FR-AUTH-016** A request that presents a session cookie belonging to no
  live session (expired, signed out, invalidated, or unknown) shall be refused
  with `401` and shall not be served as the public principal, except by the
  setup, login, logout, sign-in methods, single sign-on, and invitation code
  endpoints, which shall ignore such a cookie. The refusal shall leave the
  cookie in place; a request without a session cookie remains the public
  principal.
- **FR-AUTH-017** A WebSocket connection whose upgrade presents a session
  cookie belonging to no live session shall be closed with code `4401` before
  the server sends any message on it.
- **FR-AUTH-018** A logout request that asks to forget the device, comes from
  the app's own origin, and ends a live session shall also tell the browser to
  clear the site's storage (`Clear-Site-Data: "storage"`); no other logout
  shall, and none shall tell the browser to clear cookies, which would reach
  other sites under the same domain.
- **FR-AUTH-019** While an unauthenticated public-link visitor reads a public
  document, the client shall resolve user properties and mentions for members
  already named by that readable document's activity without requesting or
  exposing the workspace user directory, and shall clear guest-resolved
  identities when leaving public mode.

## Membership and groups

- **FR-MEMBER-001** Only administrators shall list, create, or delete users,
  list, create, or delete groups, and create, list, revoke, or archive
  invitations; a user may update their own profile, but only an administrator
  may change group memberships or manage another user.
- **FR-MEMBER-002** An invitation shall be single-use, expire seven days after
  creation, carry one or more administrator-chosen groups (defaulting to
  `["member"]`), and be revocable until used.
- **FR-MEMBER-003** Accepting a valid invitation shall create the member with
  all invited groups and open an authenticated session.
- **FR-MEMBER-004** Archiving an invitation shall hide it from the active list
  without deleting its history; revoking shall cancel it before use.
- **FR-MEMBER-005** Deleting a user shall be soft: the account, grants, document
  ownership, and activity shall be retained, the username shall become
  reusable, and the user shall disappear from listings and login.
- **FR-MEMBER-006** A user shall not delete their own account, and the last
  remaining account shall not be deleted.
- **FR-MEMBER-007** The last live user belonging to the `admin` group shall
  not be removed or stripped of the `admin` group, also when several such
  changes are made at the same time (DR-0094).
- **FR-MEMBER-008** *(amended by DR-0111)* An administrator shall be able to
  create a custom group via GraphQL `Mutation.createGroup(name)` of lowercase
  letters, digits, `-`, and `_` (at most 64 characters), other than `public`;
  custom groups shall never administer the workspace, and a name that is already
  a group shall be refused (DR-0094, DR-0111).
- **FR-MEMBER-009** Withdrawn (2026-12-10, DR-0094): built-in `admin` is now
  the only administrator group, so mutable custom role levels and
  `PATCH /api/roles/{name}` were removed. The ID is retired and is not reused.
- **FR-MEMBER-010** *(amended by DR-0111)* An administrator shall be able to
  delete a group other than built-in `admin` and `member` via GraphQL
  `Mutation.deleteGroup(name)` when no live account and no active invitation
  holds it; deleting it shall remove every grant addressed to `group:<name>`,
  and remove it from soft-deleted accounts and past invitations (assigning
  `member` if no group remains) (DR-0094, DR-0111).
- **FR-MEMBER-011** The settings members tab shall list the workspace groups
  with how many users hold each (labelled as `user` / `users`), keeping
  `Built in` on built-in rows without repeating `admin`/`member` as a duplicate
  badge, placing the `Create group` button to the right of the name input, and
  explaining why a built-in group (`Built-in groups cannot be deleted.`) or a
  group in use cannot be deleted in an accessible tooltip on the disabled
  delete button (DR-0094).
- **FR-MEMBER-012** *(amended by DR-0111)* Every live user shall belong to one
  or more workspace groups (defaulting to `["member"]`), and an administrator
  shall be able to assign or remove multiple groups per user via GraphQL
  `Mutation.updateUser` and the settings members tab, except removing `admin`
  from themselves or from the last live administrator (`FR-MEMBER-007`, DR-0094,
  DR-0111).
- **FR-MEMBER-013** ReBAC access control shall address group grants as
  `group:<name>` subjects and combine effective permissions across every group
  a user holds; only `group:admin` may grant workspace administration
  (`system:workspace#admin`) (`FR-ACCESS-005`, DR-0094).

## Documents and workspace structure

- **FR-DOC-001** Every document shall carry a JSONB `properties` object used for
  listings and filters; `content_type`, `folder`, and `parent` are structural
  metadata outside the CRDT and change only through the document-properties
  mutation.
- **FR-DOC-002** The workspace shall support `page`, `checklist`,
  `workspace-index`, and `blob` content types; a page is the ordinary
  user-authored document, and a `blob` document holds the metadata of one
  uploaded file ([`blobs.spec.md`](../../src/controller/blobs.spec.md)).
- **FR-DOC-003** A page shall keep its body in one `body` (`text:body`) Yjs fragment, and
  its title and user properties in the CRDT `properties` map. `page_blocks`
  shall remain the ordered seed and layout summary of block identity and
  opaque widget metadata, not the live text store. The page shall not keep a
  separate block map or order index; the body fragment order is the
  visible order.
- **FR-DOC-010** While a page is collaborative, editing a text block or heading
  or leaving its editor shall update the page's `body` (`text:body`) fragment and shall
  not rewrite that block's whole value.
- **FR-DOC-004** Creating a document shall require create access to the target
  folder; moving, updating, deleting, or restoring it shall require write access
  to the document and, for moves, the target folder.
- **FR-DOC-005** Every authenticated user shall be able to read the workspace
  index; writing it shall require an explicit `editor` or `owner` grant, or
  `admin` on the workspace (`FR-ACCESS-005`, DR-0039).
- **FR-DOC-006** A document the principal cannot read shall appear missing
  rather than forbidden, so the API does not reveal its existence.
- **FR-DOC-007** Every CRDT update shall be appended to the update log, with
  periodic snapshots and bounded-log compaction, so a restart can rebuild the
  latest state.
- **FR-DOC-008** Domain mutations shall emit audit events on the `audit`
  target, separate from session lifecycle events.
- **FR-DOC-009** The page-creation action shall be absent from the folder
  landing and sidebar context menus when the principal lacks create access to
  the target folder, rather than rendered disabled.
- **FR-DOC-011** When a user duplicates a page, whether or not they can edit
  it, the system shall also copy every document that exists only as part of that page: its
  checklist entries, checklists pasted into it with their entries, and the
  rows of its tables. The duplicate shall refer to those copies, and to the
  same pages the original links to. The whole duplication shall be stored or
  not at all.
- **FR-DOC-012** When a property update gives a document a parent, the server
  shall require write access to that parent, and when an update would leave a
  placed document with neither a folder nor a parent, the server shall require
  an administrator, as creating a document there does.
- **FR-DOC-013** Only an administrator shall change a document's content type
  to or from `workspace-index` or `access-index`, or copy a document of either
  type.
- **FR-DOC-014** A paged listing shall end only when no readable document
  remains: documents the principal cannot read shall neither end the listing
  early nor be revealed by it, and no document shall be skipped or repeated
  across pages.
- **FR-DOC-015** A property update shall not make a document its own parent
  or place it under a document inside it.

## Trash and retention

- **FR-TRASH-001** Deleting a document shall be soft; trashed documents shall be
  excluded from ordinary listings but remain readable by authenticated
  principals that already had read access, and read-only for all of them.
- **FR-TRASH-002** Restoring a document shall require write access and shall
  make it writable and listed again.
- **FR-TRASH-003** The system shall permanently purge trashed documents,
  including descendants and access relations, 30 days after deletion through
  the background maintenance job.
- **FR-TRASH-004** A purge shall remove only documents that are themselves in
  the trash: a descendant that was restored, or moved under a trashed document
  while live, shall survive the purge of its ancestor.
- **FR-TRASH-005** Unauthenticated public-link principals shall never list or
  read trashed documents: trashed-document listings shall return empty to the
  public principal, and a trashed document shall appear missing to the public
  principal across document reads, activity queries, and subscriptions.

## Access control

- **FR-ACCESS-001** *(amended by DR-0103)* Relations shall carry `owner`,
  `viewer`, `editor`, `admin`, or `none` (revoking inherited access for a
  subject, or disabling parent inheritance when paired with the `inherit`
  subject).
- **FR-ACCESS-002** *(amended by DR-0103)* A relation shall identify a typed
  subject (a user UUID, `group:<name>`, the public wildcard `*`, or the
  inheritance policy subject `inherit`), a relation, and a `document`,
  `folder`, or `system` object.
- **FR-ACCESS-003** A document shall have at most one owner; ownership shall be
  transferred rather than removed, and an owner may manage sharing.
- **FR-ACCESS-004** *(amended by DR-0103)* Folder grants shall inherit to
  descendant documents and subfolders; a direct relation (`viewer`, `editor`,
  or `none`) on a document or subfolder shall take precedence over inherited
  access for that subject even when the inherited grant is stronger, a direct
  user relation shall override inherited group or folder access for that user
  (and direct user `none` shall also block same-object group grants), while
  same-object positive grants and unoverridden group grants shall combine with
  the strongest winning.
- **FR-ACCESS-005** *(amended by DR-0103)* Holding `admin` on the workspace
  system object, directly or through the built-in `admin` group
  (`group:admin`), shall by that one relation manage the workspace, write the
  workspace index, and write the workspace tree except where a document or
  subfolder breaks inheritance (`FR-ACCESS-017`) or explicitly overrides or
  revokes `group:admin` or the administrator's user subject (`FR-ACCESS-018`)
  (DR-0039, DR-0094, DR-0103).
- **FR-ACCESS-006** Access changes shall take effect on live subscriptions;
  writes queued or attempted after a downgrade or revocation shall be rejected.
- **FR-ACCESS-007** When a reference or linked table cell points at a target
  absent from the loaded workspace list, the system shall resolve the target on
  demand while online and render it once the server confirms read access, rather
  than treating the missing metadata as a denial; the value shall stay hidden
  until access is resolved.
- **FR-ACCESS-008** A cloned document shall keep the source author as its
  creator and updated-by author at creation, and shall copy the source's direct
  access relations; the cloning user shall not become its owner.
- **FR-ACCESS-009** The workspace index shall not inherit access from a folder
  or a parent document, and a document whose parent is the workspace index
  shall not inherit access from it.
- **FR-ACCESS-010** A `blob` document shall be readable by whoever can read
  one of the documents that reference it, and writable by nobody
  ([`blobs.spec.md`](../../src/controller/blobs.spec.md) `FR-BLOB-020`,
  `FR-BLOB-022`, DR-0042).
- **FR-ACCESS-011** When the system looks up a reference target the device
  does not know and the answer comes from the device's own copy instead of
  the server, the system shall not record the missing answer as a denial
  (DR-0054).
- **FR-ACCESS-012** While the connection to the server is offline, a
  reference, property value, linked table cell, checklist entry, or preview
  whose target is not in the device's offline copy and is not denied by the
  device's access model shall show as not available offline, with the
  target's value hidden, instead of redacted (DR-0054).
- **FR-ACCESS-013** When content that shows a target as not available
  offline is saved or copied, the system shall leave the not available
  offline text out of the saved page and the copy, and a reference in text
  shall keep its target (DR-0054).
- **FR-ACCESS-014** While the connection to the server is offline, a target
  the device's access model denies shall stay redacted (DR-0054).
- **FR-ACCESS-015** When the connection to the server returns, whether the
  browser comes back online or the server connection reopens, the system
  shall look up again every target shown as not available offline without a
  reload, and `FR-ACCESS-007` shall apply to it (DR-0054).
- **FR-ACCESS-016** When the device clears what it kept of pages and
  folders that are gone, it shall keep the relations it holds to anything
  else (the member's workspace admin relation), so a member's access is the
  same after a reload as before it.
- **FR-ACCESS-017** A document or subfolder shall be able to disable parent
  inheritance (`inherit = none`), excluding all ancestor folder and
  parent-document grants (including workspace administrator folder inheritance
  and future workspace members) so only the document's owner and explicit
  direct grants apply (DR-0103).
- **FR-ACCESS-018** A document or subfolder shall be able to revoke inherited
  access for an individual user, workspace group, or public link (`none`)
  without disabling inheritance for other subjects, while preserving access
  granted through other non-revoked groups or direct user grants (DR-0103).
- **FR-ACCESS-019** Disabling inheritance on a document (`inherit = none`)
  shall not disclose that document's identifier in relation snapshots or live
  broadcasts to principals who lack a direct grant on it, while immediately
  revoking active subscriptions and refreshing accessible listings (DR-0103).

## Real-time collaboration

- **FR-COLLAB-001** A client shall use one multiplexed WebSocket for document
  updates, awareness, document events, and access snapshots.
- **FR-COLLAB-002** The WebSocket shall not carry general API queries or
  mutations.
- **FR-COLLAB-003** Subscriptions shall support `stream`, `document`, and
  `sections` modes and shall be reference-counted per document and mode.
- **FR-COLLAB-004** A write shall require an active subscription and a current
  write grant; the server shall recheck access at most every two seconds and
  immediately when relations change.
- **FR-COLLAB-005** Persisted updates shall be acknowledged with `update_ack`;
  invalid messages shall produce a scoped error without closing unrelated
  subscriptions.
- **FR-COLLAB-006** Presence and awareness shall be relayed to subscribers,
  including read-only subscribers, and shall never grant write access.
- **FR-COLLAB-007** A `document` subscription event shall carry the actor and
  server timestamp of the persisted update it announces.
- **FR-COLLAB-008** While a `document` subscription is active, the client shall
  update the page's last editor and last edit time from each event instead of
  requesting document activity after every update.
- **FR-COLLAB-009** The client shall request document activity when a page
  opens and again after the subscription reconnects or reports a resync.
- **FR-COLLAB-010** Withdrawn (2026-11-30): the history view was removed with
  the developer tools drawer, and the client no longer requests document
  history. The ID is retired and is not reused.
- **FR-COLLAB-011** A repeated subscription for the same document and mode on
  one transport shall be acknowledged and shall replay the current state even
  when the server still holds the previous subscription.
- **FR-COLLAB-012** The client shall coalesce consecutive incremental document
  updates within a flush window and send one merged update per flush.
- **FR-COLLAB-013** The client shall flush coalesced document updates when the
  editor loses focus, the document becomes hidden or unloaded, or the
  collaboration session is torn down.
- **FR-COLLAB-014** When a document frame arrives while the client is still
  installing the first state of that subscription, the client shall apply it as
  an update after that state instead of treating it as another first state.
- **FR-COLLAB-015** When a document update arrives after the first state of an
  opening page but before the page has installed it, the client shall apply the
  update once the page is installed.
- **FR-COLLAB-016** The client shall take as the first state of a `stream` or
  `document` subscription only the document frame that follows the server's
  acknowledgement of that subscription. A document frame that arrives before
  the acknowledgement, such as an update still being relayed to an earlier
  subscription to the same document, shall not become that state, the state
  a later subscriber on the same device starts from, or the copy of the
  document the device keeps for offline use.
- **FR-COLLAB-017** A subscriber shall receive every update stored after the
  state its subscription starts from, including one stored while that state
  was being read, and shall not be sent again an update that state already
  holds. The same holds after the server resends the state to a subscriber
  that fell behind.
- **FR-COLLAB-018** For every complete document update a connection sends,
  the server shall answer exactly once, in the order it received the
  updates, naming the update by its update id: with `update_ack` when it
  stored the update, or with `update_rejected` when it did not. The update
  id is computed from the update itself, the same way by the client and the
  server: the CRDT id of the items it adds (each client's clock range), or,
  for an update that only deletes, a hash of its bytes. `update_rejected`
  shall carry the document, the update id, a message, and `retry`, which is
  false only when the server will never store that update as sent (no write
  grant, the document is gone or in the trash, the update cannot be read or
  would leave the document invalid, the update is over the size limit, or it
  would make the document too large, `FR-COLLAB-022`), and the server shall
  keep the connection's subscriptions open. An update that only lacks
  changes it builds on is not refused finally (`FR-COLLAB-021`). The client
  shall settle exactly the update an answer names (DR-0051, DR-0056).
- **FR-COLLAB-019** When the server stores a content update, it shall not
  check again any subscriber's access to the document: what access depends
  on (a document's content type, folder, and parent, and a blob's referrers)
  is kept outside the CRDT, and the paths that change it, and relation
  changes, start the checks (`FR-COLLAB-004`, DR-0053).
- **FR-COLLAB-020** When an update adds nothing the document does not
  already hold (a replay of stored changes, or an empty update), the server
  shall answer it with `update_ack` naming the document's newest event, and
  shall not store it, relay it to subscribers, count it as an edit, or make
  its sender the document's last editor (DR-0056).
- **FR-COLLAB-021** When an update depends on changes the server does not
  hold, the server shall answer it with `update_rejected` and `retry: true`,
  store nothing of it, and not report it as a server failure (DR-0056).
- **FR-COLLAB-022** The server shall refuse, with `retry: false`, an update
  or a command that would make the document's stored state larger than the
  largest update the server sends (256 MiB), store nothing of it, and go on
  serving the document as stored, so that every stored document can still be
  subscribed to (DR-0056).
- **FR-COLLAB-023** When a `stream` or `document` subscription names the
  state vector of what the device holds of the document as the server
  stored it, the server shall answer `subscribed` with `since` set and send
  only what that vector lacks; the browser shall apply it to that copy and
  use the whole result, and shall subscribe again without a vector when it
  no longer holds the copy or the answer does not fit it. A subscription
  that names no vector, one the server cannot read, one that holds nothing
  of the document, or one that holds what the server does not, shall be
  answered the whole state (DR-0058).
- **FR-COLLAB-024** The server shall record, for every CRDT client id an
  update or a command first writes under in a document, whose it is: the
  member's who sent the update, or the server's for its own edits. It shall
  refuse, with `retry: false` and before applying it, an update that adds
  items under a client id that is another's, or under one the document
  holds items of with nobody recorded, and shall store nothing of it. Items
  the document already holds are not added: an update that carries them,
  under whoever's client id, is not refused for them (DR-0058).
- **FR-COLLAB-025** A document's blocks shall be held by id, with a list of
  ids that orders them (DR-0060): a block shall be shown when the list
  names its id and the document holds a block under it, once, at the first
  place the list has its id. Writing a block, removing one, and moving one
  shall each name the block by its id; a move shall change only the list,
  so a change made to the block at the same time stays. A block one person
  removes while another changes it, or moves it, shall stay removed; when
  the other both changed and moved it, it is shown again as that person
  left it, as a block added anew is.
- **FR-COLLAB-026** Where a block lies inside another shall be held apart
  from the block, so moving a block and changing it at the same time both
  stay. A reader shall show at the top a block whose parent is not shown,
  and, when the parents of blocks close a loop, the block of the loop with
  the smallest id, the same on every device.
- **FR-COLLAB-027** A list of ids a document keeps shall be changed one id
  at a time (placing ids before another id or last, and removing an id),
  so two people changing the places of different ids both succeed; placing
  an id where it already is shall write nothing.
- **FR-COLLAB-029** Adding several blocks with where they lie, moving
  blocks inside another block or to the top at a place, and removing a
  block with every block inside it shall each be one update. A move shall
  leave a block where it is when the block or its new parent is not shown,
  and when the new parent is the block itself or lies inside it; changing
  fields of a block shall write nothing when the block is not shown.
- **FR-COLLAB-030** A document shall register the members it tags by the
  member's id, so two people tagging one member leave one entry;
  registering a member it already tags shall write nothing, and the server
  shall know, when it stores an update, whether the update changed who the
  document tags (DR-0060).
- **FR-COLLAB-031** When the server stores an update that changes who a
  document tags, it shall record, in the same commit, every member the
  document then tags, keeping for a member still tagged the time they were
  first tagged; a copied document, and one created with content, shall start
  with the members its stored state tags. A register entry that is not a
  member's id names nobody (DR-0061).
- **FR-COLLAB-032** After a member's device changes a document, it shall
  bring the document's register of the members it tags in line with the
  members the document mentions (in rich text, or as a value naming a
  member), registering each one mentioned and taking out each one no longer
  mentioned, and shall write nothing when the register already is in line
  (DR-0061).
- **FR-COLLAB-033** A block's fields (an entry's `checked`, `label`, and
  `indent`) shall be held one by one, apart from the block, so two people
  changing different fields of one block at once both keep their change
  (DR-0060).
- **FR-COLLAB-034** A block shall be read whole, as stored with its fields
  and the block it lies inside; a field written to a block someone else
  removed at the same time shall not be read, so the removal stays.
- **FR-COLLAB-035** The blocks inside a block (a checklist's entries) shall
  be read in their order, each whole.
- **FR-COLLAB-036** A page's blocks shall be the blocks at its top; what
  lies inside a block is read with that block, and placing, moving, or
  replacing a page block by its place counts the blocks at the top only.
- **FR-COLLAB-037** Removing a block shall remove what lies inside it,
  where each lay, and their fields, in one change, and setting a page's
  blocks shall keep what lies inside the blocks it keeps.
- **FR-COLLAB-038** The server and a device shall accept any plain value
  as a block's field, whatever its kind, within the limits of fields a
  block may have, the size of a field, and the shape of its key, and refuse
  an update that breaks those limits (DR-0067).
- **FR-COLLAB-039** A member mentioned in an entry's label shall be tagged
  by the document, as one mentioned in its text is (`FR-COLLAB-032`); the
  mention is read from the label's tree in the labels root, and characters
  in a field's text that spell a mention name nobody.
  *Amended with DR-0068 package 5 step 5d-2: a label is no field, and no
  field's HTML is read for mentions.*
- **FR-COLLAB-040** When a block is read whole, a field its type declares
  that holds a value of another kind, or is missing, shall read as its
  kind's zero value (an entry's `checked` false, `label` empty, `indent`
  0), and an entry's `page` that is no object, or names no page, shall
  read as pointing at nothing; the stored value shall be left as it is
  (DR-0067).
  *Its clause on an entry's `page` is withdrawn with `FR-CHECK-091`
  (DR-0068): no entry is read as pointing at a page (`FR-CHECK-092`).*
- **FR-COLLAB-041** When a block is read whole, each name shall have one
  source: `id`, `type`, and `parent` the block and where it lies; the
  fields its type declares (an entry's `checked`, `label`, and `indent`)
  its fields alone, a copy of such a name in the stored record ignored; the
  names its type keeps in its record (an entry's `page`, a text block's
  `value`) and any other name the stored record holds the record, never a
  field of the same name; and any other field shall be kept and read as it
  is stored (DR-0067).
  *Its clause on an entry's `page` is withdrawn with `FR-CHECK-091`
  (DR-0068): an entry's `page` is read from neither source
  (`FR-CHECK-092`).*
- **FR-COLLAB-042** A write that changes a block's type shall remove, in
  the same write, the fields the block's old type declares (DR-0067).
- **FR-COLLAB-028** A document shall register the documents it depends on
  by the target's id, each with how much of it a reader needs (the whole
  document, or its properties), so two people registering one target leave
  one entry; registering a target with the need it already has shall write
  nothing, and the server shall know, when it stores an update, whether the
  update changed the register (DR-0060).

### Tables as page blocks (DR-0060 stage 3)

These requirements extend `FR-COLLAB-033`–`042` to table `column` and `row`
blocks held inside a `table` block of the page (DR-0060 stage 3, amended
2026-12-07 for plain `row` blocks only and typed cell values in `map:fields`
until DR-0068 package 6).

- **FR-COLLAB-080** (DR-0060 stage 3) A table's `column` block shall declare
  `name` and `columnType` as separate string fields (reading as empty text
  when missing or of another kind, `FR-COLLAB-040`–`041`, and never storing
  the column's data type under the block's `type` key), so concurrent column
  renames, type changes, and reorders merge without losing each other's edit.
- **FR-COLLAB-081** (DR-0060 stage 3) A table's `row` block shall hold its
  cell values only as fields of the block and never in the block's record:
  adding or updating a `row` block with cell values shall write them as fields
  of the block in one update, and reading a `row` block whole shall read its
  cell values from its fields alone, ignoring any extra keys stored in its
  record (`FR-COLLAB-041`).
- **FR-COLLAB-082** (DR-0060 stage 3) When a write changes a `row` block's
  type to another block type, the system shall remove all of that block's
  fields in the same write (`FR-COLLAB-042`).
- **FR-COLLAB-083** (DR-0060 stage 3) When a write removes a `column` block
  while its parent table remains, the system shall remove that column's cell
  field from every sibling `row` block inside the same parent table in the
  same write, leaving other tables unchanged and removing any member mentions
  held only by those deleted cells (`FR-COLLAB-039`).
- **FR-COLLAB-084** (DR-0060 stage 3) When a write sets or removes fields
  across several shown blocks at once, the system shall validate every field
  write against the document's limits (`FR-COLLAB-038`) before applying any
  change, apply all of them in one atomic update, and write nothing when any
  field fails validation.

### Canvas objects as page blocks (DR-0060 stage 4)

These requirements extend `FR-COLLAB-033`–`042` and `FR-COLLAB-080`–`084` to
`canvas` blocks, `canvas_object` blocks, and canvas-hosted `checklist` and
`table` blocks stored inside a page's `canvas` block (DR-0060 stage 4).

- **FR-COLLAB-085** (DR-0060 stage 4) A `canvas` block shall store its `height`
  only in `map:fields` and never in the block's record: adding or updating a
  `canvas` block with `height` shall write it to `map:fields`, reading it whole
  shall read `height` only from `map:fields` (omitting `height` when absent and
  ignoring any `height` key in `map:blocks`), and changing a `canvas` block's
  type to a type other than `map` shall remove its `height` field in the same
  write (`FR-COLLAB-041`–`042`, `FR-COLLAB-091`).
- **FR-COLLAB-086** (DR-0060 stage 4) A `canvas_object` block shall hold all
  non-identity fields only in `map:fields` and never in the block's record:
  adding or updating a `canvas_object` block with fields shall write them to
  `map:fields` in one update, reading it whole shall ignore any extra keys
  stored in `map:blocks`, and changing a `canvas_object` block's type shall
  remove all of its existing fields in the same write (`FR-COLLAB-041`–`042`).
- **FR-COLLAB-087** (DR-0060 stage 4) When a `checklist` or `table` block
  carries any canvas object field (`shape`, `x`, `y`, `width`, `height`,
  `text`, `fill`, `stroke`, `text_color`, `font_size`, `stroke_width`,
  `stroke_style`, `arrow_style`, `corner`, `text_align`, `text_valign`,
  `scale`, `block`, `title`, `group`, `start`, `end`, `start_anchor`,
  `end_anchor`, `points`), adding or updating the block shall store those
  fields only in `map:fields`, reading it whole shall read them only from
  `map:fields` (emitting no unset canvas fields on top-level checklists or
  tables and ignoring any copy in `map:blocks`), and changing its type to a
  block type other than `canvas_object`, `checklist`, or `table` shall remove
  them in the same write (`FR-COLLAB-041`–`042`).

### Commenters register and projection (DR-0100)

- **FR-COLLAB-088** A document shall register the members who have commented
  on it by the member's id, so two people commenting leave one entry per
  member; registering a member already in the register shall write nothing,
  and the server shall know, when it stores an update, whether the update
  changed who has commented on the document (DR-0100).
- **FR-COLLAB-089** When the server stores an update that changes who has
  commented on a document, it shall record, in the same commit, every member
  the document's commenter register then names, keeping for a member still
  registered the time they were first recorded; a copied document, and one
  created with content, shall start with the members its stored commenter
  register names. A register entry that is not a member's id names nobody
  (DR-0100).
- **FR-COLLAB-090** After a member's device changes a document, it shall
  bring the document's commenter register in line with the authors of active
  (shown, non-deleted, non-orphaned, valid) comments under top-level
  `comments` blocks, registering each active commenter and taking out each
  member who no longer has an active comment, and shall write nothing when
  the register already is in line (DR-0100).

### Map objects as page blocks (DR-0104)

These requirements extend `FR-COLLAB-033`–`042` and `FR-COLLAB-085`–`086` to
`map` blocks and child `map_object` blocks stored inside a page's `map` block
(DR-0104).

- **FR-COLLAB-091** (DR-0104, amended by DR-0107) A `map` block shall store its
  `height` and optional display configuration fields (`basemap`, `mapTheme`,
  `projection`, `labels`, `buildings3d`, `terrain`, `tilt3d`, `pinLabels`,
  `scale`) only in `map:fields` and never in the block's record: adding or
  updating a `map` block with any of those fields shall write them to
  `map:fields`, reading it whole shall read them only from `map:fields`
  (omitting absent fields and ignoring any matching keys in `map:blocks`), and
  changing a `map` block's type shall remove map-only display fields in the same
  write (preserving `height` only when retyping between `map` and `canvas`,
  `FR-COLLAB-041`–`042`).
- **FR-COLLAB-092** (DR-0104) A `map_object` block shall hold all non-identity
  fields only in `map:fields` and never in the block's record: adding or
  updating a `map_object` block with fields shall write them to `map:fields` in
  one update, reading it whole shall ignore any extra keys stored in
  `map:blocks`, and changing a `map_object` block's type shall remove all of
  its existing fields in the same write (`FR-COLLAB-041`–`042`).

### Stored values (DR-0068)

Package 5 step 5d-2 accepts `FR-COLLAB-043`–`046`, `FR-COLLAB-049`–`050`,
`FR-COLLAB-052`, `FR-COLLAB-060`, `FR-COLLAB-063`–`064`, and
`NFR-RELIABILITY-031`: with them an entry's label is no field of its block
(`FR-COLLAB-033`, `FR-COLLAB-040`–`041`), `FR-COLLAB-039` reads mentions from
the label's tree, and `FR-SYNC-008` merges text in the body root `text:body`.
`FR-COLLAB-051` is withdrawn (legacy data is reseeded). Package 6a-3c accepts
`FR-COLLAB-065`–`067`, `FR-COLLAB-070`–`074`, and `NFR-RELIABILITY-040`–`041`,
counting `map:property-names` as properties under `NFR-RELIABILITY-024` and
`NFR-RELIABILITY-028`. The others (`FR-COLLAB-047`–`048`, `053`–`056`,
`058`–`059`, `061`–`062`, `075`–`076`, `078`–`079`, `NFR-RELIABILITY-033`–`039`)
remain proposed until their packages; when packages 6 and 8 accept their parts,
`FR-COLLAB-041` loses a text block's `value`, `NFR-RELIABILITY-020` refuses an
unsafe integer in the shared value roots as in properties, `NFR-RELIABILITY-021`
holds for a value written by path (a path written with the value it holds makes
no update), and `NFR-RELIABILITY-024` and `NFR-RELIABILITY-028` count the
shared value roots as properties.

- **FR-COLLAB-043** (DR-0068) planrs's writers (the editor and
  the core, also for a script or an automation) shall store rich text only
  in planrs's rich-text format: the element names, attributes, and mark
  keys the format lists, with the types it pins, every attribute whose
  default is a value and every key of a mark's value stored, and no name,
  attribute, or key an editor library adds.
- **FR-COLLAB-044** (DR-0068) A checklist entry's label shall
  have one stored source, the page's labels root under the entry's id; no
  field shall hold a copy of it.
- **FR-COLLAB-061** (proposed, DR-0068) A page's text and heading blocks
  shall have one stored source, the page's body root; no block record shall
  hold a copy of their content, and nothing shall fill the body from
  records.
- **FR-COLLAB-045** (DR-0068) The plain text of rich text, the
  members it mentions, and the documents it references shall be read from
  the stored tree by the core, with the same result in the browser, on the
  device, and on the server, and never by parsing HTML.
- **FR-COLLAB-046** (DR-0068) When a writer hands rich text as
  text, the core shall read it as rich text only when it is a
  `<rich-text v="1">` document, and otherwise as literal characters, markup
  included.
- **FR-COLLAB-047** (proposed, DR-0068) The items of a list or dictionary
  value shall be held one by one in the document's shared value roots, keyed
  by the value's path and ordered by a shared list of paths, with the
  property holding the value's type alone; no value, label, or item shall
  have a root of its own.
- **FR-COLLAB-048** (proposed, DR-0068) When a writer (an automation, a
  script, the property editor, the core itself) hands the core a whole value
  for a property, a field, or a text, the core shall write only what differs
  from the stored value, and nothing when they are equal.
- **FR-COLLAB-049** (DR-0068) When plain text is written over rich
  text, the core shall change only the range that differs, keeping the marks
  and elements of every character outside it.
- **FR-COLLAB-050** (DR-0068) An element, attribute, or mark key
  the format does not list that is already stored (another client wrote it)
  shall be kept as stored and never removed or renamed by a core write that
  does not remove the block holding it.
- **FR-COLLAB-063** (DR-0068) An element the format does not list
  shall read as its text.
- **FR-COLLAB-064** (DR-0068) An attribute or a mark the format
  lists that holds a value of another type shall read as its default.
- **FR-COLLAB-051** (DR-0068) Text stored before the format in a
  root of the old layout (a page body under its old root and names, an
  entry's own label root) shall not be read or bound, and the page that
  holds it shall open, take edits, and never be blocked or broken by it.
  *Withdrawn: legacy data is reseeded (DR-0068, "Settled with package 5
  step 5d-2").*
- **FR-COLLAB-062** (proposed, DR-0068) A block record's HTML copy of its
  text shall not be read: a block whose text the body does not hold reads
  as empty until written.
- **FR-COLLAB-052** (DR-0068) When the core reads rich text from
  XML or ProseMirror JSON input, it shall turn an element the format does
  not list into its text and drop an attribute or a mark the format does
  not list, before it writes anything.
- **FR-COLLAB-053** (proposed, DR-0068) When a writer repairs a body
  section or a label that holds content the format does not list, the core
  shall replace only that section's or that label's content with its plain
  text, in one update and one step of the page's history.
- **FR-COLLAB-054** (proposed, DR-0068) A path of the shared value roots
  shall be read only when every ancestor holds a header of a kind that can
  hold it (a list item under a list, a key under a dictionary); anything
  else under a path shall be ignored.
- **FR-COLLAB-055** (proposed, DR-0068) An item or entry whose path the
  shared order list does not name shall not be shown.
- **FR-COLLAB-056** (proposed, DR-0068) An element of the shared order list
  that is not a string, or holds a segment with an invalid escape, shall be
  skipped by readers.
- **FR-COLLAB-057** Withdrawn (2026-12-04), before acceptance: no list or dictionary is stored whole
  under a property id; `FR-COLLAB-079` reads a header that holds `value`
  (DR-0068 (e)).
- **FR-COLLAB-058** (proposed, DR-0068) Writing a list or dictionary header
  where none was, or one of another kind, shall remove everything under its
  path in the same update.
- **FR-COLLAB-059** (proposed, DR-0068) A write to a list or dictionary
  value shall remove, in the same update, the order-list elements under that
  value's path that name no stored item and every occurrence but the first
  of a path named more than once; a move or a removal of an item shall
  remove every occurrence of its path.
- **FR-COLLAB-060** (DR-0068) When a plain-text write changes
  characters that a mention or a reference shows, the core shall remove that
  mention or reference whole and store the new characters as plain text.
- **FR-COLLAB-065** (DR-0068) A user property of a page shall be
  stored under its id: its value or header in `map:properties`, its items
  under `p/<id>/` in the shared value roots, and its name and creation time
  in `map:property-names`.
- **FR-COLLAB-066** (DR-0068) When a property of a page is
  created, the core shall give it the id derived from the page's id and the
  trimmed name, as DR-0068 (l) pins the bytes, the namespace, and the trim,
  unless that id is taken on the writing device (its names root holds an
  entry under it, a tombstone included), and a random id then.
- **FR-COLLAB-067** (DR-0068) An entry of `map:property-names`
  that is no tombstone and holds no `name` that is a string, non-empty once
  trimmed, shall read as a property named by its id.
- **FR-COLLAB-068** Withdrawn (2026-12-04), before acceptance: moved to
  `FR-CHECK-089`–`090` in
  [`ChecklistBlock.spec.md`](../../web/src/lib/components/checklist/ChecklistBlock.spec.md)
  (DR-0068).
- **FR-COLLAB-069** A `ref` element shall store an
  optional string attribute `path` beside `property`, an empty one being
  absent.
- **FR-COLLAB-070** (DR-0068) A rename of a property shall write
  only its entry in `map:property-names`.
- **FR-COLLAB-071** (DR-0068) A property shall be read only when
  `map:properties` holds a value or header under its id and
  `map:property-names` holds an entry under its id that is no tombstone.
- **FR-COLLAB-072** (DR-0068) A create of a property shall write
  its names entry and its value or header in one update.
- **FR-COLLAB-073** (DR-0068) A removal of a property shall, in
  one update, replace its names entry with a tombstone and delete its value
  or header, every path under `p/<id>/`, and those paths' elements of the
  shared order list.
- **FR-COLLAB-074** (DR-0068) A names entry's `created` that is
  not a finite number of at least 0 shall read as absent.
- **FR-COLLAB-075** (proposed, DR-0068) A `ref`'s `property` shall be
  resolved as the id of a property of the page its `doc` names.
- **FR-COLLAB-076** (proposed, DR-0068) A `ref`'s `path` shall be read as a
  JSON Pointer of dictionary keys below its property, and a malformed one
  (non-empty without a leading `/`, a `~` followed by anything but `0` or
  `1`, or more than 32 segments) shall name no value.
- **FR-COLLAB-077** The references read from a value
  shall carry each `ref`'s `path`, each distinct page, block, property, and
  path once.
- **FR-COLLAB-078** (proposed, DR-0068) A `ref`'s `path` without a
  `property` shall be ignored.
- **FR-COLLAB-079** (proposed, DR-0068) A list or dictionary header that
  holds a `value` shall be read by its items, the `value` ignored.

## Offline and synchronization

- **FR-SYNC-001** The browser shall persist a workspace snapshot containing the
  SQL projection, CRDT states, and access state in IndexedDB.
- **FR-SYNC-002** The client shall expose one workspace transport for online
  and offline reads and relation edits; operations that require the server
  shall fail with a clear offline error instead of making callers choose a
  transport.
- **FR-SYNC-003** Offline reads shall be served from the cached workspace and
  cached linked documents; the service worker shall precache the app shell and
  lazy assets.
- **FR-SYNC-004** Offline relation edits shall be queued last-writer-wins and
  replayed when the connection returns; rejected edits shall be dropped and
  reported. A refusal because the session ended is not a rejection: the edit
  stays queued (`FR-SESSION-011`).
- **FR-SYNC-005** The local GraphQL schema shall match the server shape for
  every operation the offline client supports.
- **FR-SYNC-006** Concurrent opaque block rewrites shall converge through the
  CRDT; a same-block rewrite performed concurrently shall resolve to one
  complete value without duplicates.
- **FR-SYNC-007** Cached arrays shall be validated before use; a missing or
  non-array cached value shall be treated as an empty array rather than
  reaching a component as malformed data.
- **FR-SYNC-008** Concurrent text and heading edits shall merge as operations
  within the page's `body` (`text:body`) fragment; a burst of keystrokes shall be
  persisted as merged updates rather than as a whole-block replacement.
- **FR-SYNC-009** The server shall create or clone a document under a UUIDv7
  id supplied by the client, shall return the existing document when the same
  caller repeats the request, and shall refuse an id that names a document the
  caller does not own (for a creation) or cannot read (for a clone).
- **FR-SYNC-010** While offline, creating a document, or cloning one whose
  state is cached, shall produce a document that is usable at once on that
  device.
- **FR-SYNC-011** When the connection returns, the client shall replay queued
  creations in the order they were made, before queued property patches and
  content updates, and shall then send the content written to each document
  meanwhile. No content update of any document shall be sent while a queued
  creation is still waiting to be replayed, so a document change never
  reaches the server before a document it names.
- **FR-SYNC-012** When the server refuses a queued creation, the client shall
  remove that document's local copy and tell the user, unless the refusal is
  because the session ended (`FR-SESSION-011`).
- **FR-SYNC-013** A document that is queued for creation shall not be
  subscribed on the server, and its sockets shall serve the local copy.
- **FR-SYNC-014** The server shall create and clone several documents in one
  request, each under a UUIDv7 id supplied by the client and unique within the
  request, applying the operations in order, so that an operation may name an
  earlier one of the same request as its parent or as its clone source, with
  the same placement, authorship, and access rules as creating or cloning
  each document alone, and with the one further placement that
  `FR-SYNC-030` allows.
- **FR-SYNC-015** When any operation of such a request is malformed, not
  permitted, or cannot be stored, the server shall store nothing from the
  request: no document, no content, no activity, and no access relation.
- **FR-SYNC-016** When an operation of such a request carries a content
  update, the server shall apply it to the new document as an edit by the
  caller, and shall refuse the request when the update cannot be applied.
- **FR-SYNC-017** When the first document of such a request already exists,
  the server shall store nothing and shall return the stored documents if the
  caller owns each created one and can read each cloned one, and shall refuse
  the request otherwise.
- **FR-SYNC-018** The server shall refuse such a request that holds more than
  500 operations.
- **FR-SYNC-019** While offline, moving a cached page to the trash shall take
  effect on that device at once and shall be replayed to the server on
  reconnect, after queued creations.
- **FR-SYNC-020** While offline, the trash shall list the pages that were in
  it when it was last read online together with the pages trashed on that
  device, and restoring one shall take effect at once; a trash change and its
  opposite that were both made offline shall cancel out without reaching the
  server.
- **FR-SYNC-021** When the server does not apply a queued trash change, the
  client shall drop it, continue with the rest of the queue, and tell the user
  unless the page is simply gone; a refusal because the session ended keeps
  the change and the rest of the queue (`FR-SESSION-011`).
- **FR-SYNC-022** While offline, a user who may create pages in a folder shall
  be able to create a page there and to duplicate a page whose content is
  cached; both shall appear in the page list at once and reach the server on
  reconnect.
- **FR-SYNC-023** The offline workspace shall load for a user whose grants
  include ones that are neither document nor folder grants.
- **FR-SYNC-030** When an operation of such a request clones a document the
  caller can read and names as its parent an earlier operation of the same
  request that is itself a clone, the server shall accept that placement
  whether or not the caller can write the earlier copy, so that a page the
  caller can only read is copied together with the documents that are part of
  it.
- **FR-SYNC-031** When an operation of such a request creates a document and
  names as its parent an earlier operation that clones a document the caller
  cannot write, the server shall refuse the request.
- **FR-SYNC-032** When a clone operation of such a request carries a content
  update, the server shall apply it whether or not the caller can write the
  source or the copy, and the copy's owner and direct grants shall still be
  those of its source.
- **FR-SYNC-033** The offline workspace shall load for a user whose grants
  include a relation the client does not recognise.
- **FR-SYNC-034** When a newer version of the app opened in another tab has
  upgraded the device's offline storage, the app shall stop writing to it
  and shall tell the member to reload the page to keep saving changes on the
  device; when an older tab keeps the storage from being upgraded, the app
  shall tell the member to close or reload that tab.
- **FR-SYNC-035** The client shall keep every local document update on the
  device until the server answers it with `update_ack` or with a final
  `update_rejected`; an update whose answer did not arrive, because the tab
  closed, the connection dropped, or the session ended, shall be sent again
  when the document is next subscribed, so the device reaches the outcome the
  server gives (DR-0051).
- **FR-SYNC-036** When the server refuses an update with `retry` set, the
  client shall keep the update, keep showing it, and send it again later.
- **FR-SYNC-037** When the server finally refuses an update, the client shall
  discard it and every later update to the same document made on the device,
  show that document as the server has it together with the device's
  remaining updates, keep the document's subscriptions open, and tell the
  user that changes could not be saved. When the device holds the state the
  server confirmed for that document, it shall do so at once, without
  waiting for the server (DR-0051).
- **FR-SYNC-038** When the server finally refuses a queued creation, the
  client shall also discard, as in `FR-SYNC-037`, every update that names the
  refused document; when a creation fails because the server could not store
  it, the client shall keep it queued and try again later.
- **FR-SYNC-039** A local edit to a document shall show at once in every view
  of that document in the tab, without waiting for the server, and an update
  or section value from the server shall not show the document as it was
  before an edit the server has not answered yet.
- **FR-SYNC-040** When the server refuses a subscription to a document
  because the document is gone, in the trash, or not readable, the client
  shall treat every update to that document still on the device as finally
  refused (`FR-SYNC-037`), so the device does not keep it forever; a
  refusal because the session ended is not such a refusal
  (`FR-SESSION-011`).
- **FR-SYNC-041** When a document is subscribed again and the device holds
  updates to it that the server has not answered, the client shall send them
  whatever it believes about its write access, so that the server's answer
  settles each one: one refused because write access was taken away is
  dropped from the device at once and the document shows as the server has
  it (`FR-SYNC-037`), instead of staying on the device unanswered.
- **FR-SYNC-042** When the client downloads the documents an open page links
  to for offline use, it shall request the documents of one link level
  together, up to 256 at a time, and wait for all of them before it requests
  the documents they link to, instead of requesting them one after another
  (DR-0053).
- **FR-SYNC-043** The client shall send a document's unanswered updates in
  the order they were made on the device: it shall send an update only when
  every older unanswered update of that document it knows of awaits its
  answer on the same connection, sending the older ones first when it may,
  and shall otherwise hold the update (while the device's stored updates of
  the document are still unread, while an update the server refused for now
  waits to be sent again, or while stored updates may not be sent at all) and
  send it with the document's next replay, which sends them oldest first
  (DR-0056).
- **FR-SYNC-044** The device shall keep, for every document whose copy it
  stores, the members the copy's register tags, with when the device first
  saw each tagged, updated with the stored copy whether the change came from
  this device, another tab, or the server, and removed with the copy
  (DR-0061).
- **FR-SYNC-045** In Settings → Offline, the page list shall display only
  documents explicitly configured as **Always keep** (`pinned`) or **Never
  cache** (`excluded`), omitting documents left on default **Rotate** (`auto`)
  and the internal workspace index so default rotation does not spam the list,
  while preserving cached-page totals, storage usage, and rotation-limit
  controls.
- **FR-SYNC-046** The device shall keep, for every document whose copy it
  stores, the members the copy's commenter register names, with when the
  device first saw each recorded, updated with the stored copy whether the
  change came from this device, another tab, or the server, and removed with
  the copy (DR-0100).
- **FR-SYNC-047** Production offline precaching and lazy workspace views
  (including Settings and Member Profile) shall remain reliable offline: the
  service worker shall precache every asset in `/sw-assets.json` (including
  `.mjs` workers) with bounded concurrency and retry, reject HTML fallback
  responses on `/assets/*`, match fingerprinted `/assets/*` entries without
  `Vary` mismatches, stage replacement-build shell and manifest updates until
  activation so an active session's cached shell is never clobbered while an
  update waits (`FR-NOTICE-021`), fail installation rather than installing an
  incomplete precache when required manifest assets cannot be cached, and
  repair any missing manifest assets on demand when online; the client shall
  preload core lazy workspace views when idle and on reconnect, leave offline
  `vite:preloadError` rejections uncaught by the build-update watcher, and
  show an accessible recovery fallback with retry and back actions instead of
  a blank main pane if a lazy view fails to load (auto-retrying once back
  online).

## API and deployment

- **FR-API-001** One origin shall serve the built frontend, REST under `/api`,
  GraphQL at `/api/graphql`, and the WebSocket at `/api/ws`.
- **FR-API-002** The frontend shall use hash routes and the server shall fall
  back to `index.html` for non-API paths so deep links need no rewrite rules.
- **FR-API-003** Startup shall run database migrations before serving traffic.
- **FR-API-004** When no built frontend is present, the server shall serve the
  API routes only.
- **FR-API-005** Configuration shall be environment-driven: `DATABASE_URL`,
  `PLANRS_ADDR`, `PLANRS_WEB_DIR`, `PLANRS_COOKIE_SECURE`,
  `PLANRS_DB_MAX_CONNECTIONS`, `PLANRS_DOCUMENT_CACHE_CAPACITY` (how many
  documents the server holds in memory, default 256),
  `PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS` (the flush interval of
  `NFR-RELIABILITY-010`, default 5), `PLANRS_DOCUMENT_IDLE_SECS` (how long an
  unused document stays in memory, `NFR-RELIABILITY-014`, default 300),
  `PLANRS_BLOB_DIR`
  ([`blobs.spec.md`](../../src/controller/blobs.spec.md)),
  `PLANRS_LINK_PREVIEWS`
  ([`link_previews.spec.md`](../../src/controller/link_previews.spec.md)), the
  `PLANRS_OIDC_*` single sign-on variables
  ([`oidc.spec.md`](../../src/controller/oidc.spec.md)), and the standard
  OpenTelemetry variables.
- **FR-API-006** Startup shall wait for a database that is still starting or
  not yet reachable, and shall stop at once on a failure that waiting cannot
  fix, such as rejected credentials, an invalid configuration value, or a
  failed onboarding.
- **FR-API-007** A database statement issued for a request shall be bounded in
  time, as shall waiting for a lock or for a pooled connection, so one stuck
  statement cannot hold a document or the pool indefinitely.
- **FR-API-008** Every API response shall tell the browser not to store it
  (`Cache-Control: no-store`) unless its handler sets another policy, so no
  workspace data stays in the browser's HTTP cache after a sign-out.
- **FR-API-009** Fingerprinted frontend assets under `/assets/` shall carry
  `Cache-Control: public, max-age=31536000, immutable`, while the HTML shell
  (`/`, `/index.html`, and the SPA fallback for unmatched non-API paths),
  `/sw.js`, and `/sw-assets.json` shall carry `Cache-Control: no-cache` so new
  deploys are picked up on revalidation without disabling the browser's
  back-forward cache; `/api/*` responses retain `FR-API-008` (`no-store`).
- **FR-API-010** When pre-compressed Brotli (`.br`) or Gzip (`.gz`) variants
  exist alongside built frontend assets, the server shall negotiate and serve
  them based on `Accept-Encoding` (preferring Brotli over Gzip) with the
  matching `Content-Encoding` header and `Vary: accept-encoding`, falling back
  to the uncompressed asset when neither encoding is accepted or present.

## Non-functional requirements

- **NFR-RELIABILITY-001** A CRDT update shall be durably persisted before it is
  acknowledged; after restart the server shall rebuild state from the latest
  snapshot plus the retained update tail.
- **NFR-RELIABILITY-002** The server shall refuse a document update that would
  leave the document's structure invalid, including a change made inside a
  nested value, or that depends on changes the server does not hold, and shall
  store nothing for it.
- **NFR-RELIABILITY-004** A document's author and creation time shall not
  change when its update log is compacted, and a clone made afterwards shall
  still name the source's original author.
- **NFR-RELIABILITY-005** Reading a document while it is being updated shall
  never cause a stored update to be skipped by later reads.
- **NFR-RELIABILITY-006** Reading a document shall succeed whenever its
  stored state can be read, even when storing a newer snapshot of it fails.
- **NFR-RELIABILITY-003** The server shall keep live-subscription state only
  for documents and subjects that currently have a subscriber.
- **NFR-RELIABILITY-007** Reading or updating a document the server holds in
  memory shall not read the document's stored state.
- **NFR-RELIABILITY-008** When the server holds more documents in memory than
  `PLANRS_DOCUMENT_CACHE_CAPACITY`, it shall let go of the least recently used
  documents that no request is using and that have no unstored updates, until
  it holds no more than that number; a document with unstored updates shall
  become eligible once a flush has stored them.
- **NFR-RELIABILITY-009** The server shall not let go of a document whose
  stored snapshot or modification time lacks updates it holds; when storing
  them fails, it shall keep the document and store it at a later flush.
- **NFR-RELIABILITY-010** While the server runs, it shall store the snapshot
  and modification time of every document it holds with unstored updates at
  least once every `PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS` seconds.
- **NFR-RELIABILITY-011** When the server shuts down, it shall store the
  snapshot and modification time of every document it holds with updates
  acknowledged before the shutdown began, before it exits, giving up after 30
  seconds; an update it does not store is rebuilt from the update log at the
  next start.
- **NFR-RELIABILITY-012** An update's log entry, the document's listing
  properties and author, and the editor's activity summary shall be stored
  together, before the update is acknowledged.
- **NFR-RELIABILITY-013** A purged document shall not be served from memory,
  and its state shall not be stored again, also when a new document later
  takes its id.
- **NFR-RELIABILITY-014** When a document the server holds in memory has been
  neither read nor updated for `PLANRS_DOCUMENT_IDLE_SECS` seconds, the server
  shall let go of it at the end of the next flush that leaves it with no
  unstored updates, unless a request is using it.
- **NFR-RELIABILITY-015** For each update the server accepts, it shall store
  and relay only the changes that update adds to the document (the items it
  adds and the deletions it makes), never the document's other deletions or
  changes it cannot yet apply; an update the shared core makes for local
  edits shall likewise hold only the deletions those edits made (DR-0056).
- **NFR-RELIABILITY-016** When an update cannot be read, or skips changes of
  a writer whose earlier changes the server does not hold, the server shall
  refuse it without letting go of the document it holds in memory, so the
  next read or update does not read the document's stored state.
- **NFR-RELIABILITY-017** A document the server loads shall hold no changes
  waiting on changes it does not have: the server shall drop any such
  changes its stored state carries when it loads it, and log that it did.
- **NFR-RELIABILITY-018** The edits the server itself makes to a document it
  holds in memory (the `define_shape` and `set_section` commands) shall be
  made under one CRDT client identity for as long as it holds that copy, not
  under a new identity per edit; a command the server refuses before it
  changes anything shall not make the server let go of the document
  (DR-0056).
- **NFR-RELIABILITY-019** Sending a document's state to a subscriber shall
  encode the copy the server holds in memory once, without building,
  validating, or encoding another copy of the document, and the
  subscriptions and resyncs that read the document before it next changes
  shall share that one encoding.
- **NFR-RELIABILITY-020** The server shall refuse an update that leaves in a
  document's shape, sections, or properties an integer that no JavaScript
  number holds exactly, and the shared core shall refuse to write one; a
  browser reading such a value could not serialize the document. A document
  that already holds one shall still load.
- **NFR-RELIABILITY-021** Writing a section, a property, or a shape the
  value the document already holds shall change nothing and make no update.
- **NFR-RELIABILITY-022** Before the server decodes an update a client
  sends, it shall read the update without recursion and refuse it finally,
  storing nothing and keeping the connection, when a value in it nests lists
  or maps more than 32 deep, when the shared types it adds would lie more
  than 100 deep in the document, or when it holds content the product never
  writes (a sub-document, a hook, an item placed by itself, a clock past the
  largest one). The update id shall come from that reading, so an update
  from a connection nobody is signed in on never reaches the CRDT decoder
  (DR-0056).
- **NFR-RELIABILITY-023** When the CRDT library fails while it reads or
  applies an update, the server shall refuse that update finally, let go of
  the copy of the document it applied it to, and go on serving the
  connection and, from its stored state, the document (DR-0056).
- **NFR-RELIABILITY-025** A document shall hold only what its grammar
  allows (DR-0058). The name of a root starts with its kind and is at most
  128 bytes: `map:<name>` is a map whose entries are plain values,
  `list:<name>` a list whose elements are plain values, and `text:<name>`
  rich text, which holds elements and texts. The server shall refuse,
  before it applies it, an update that puts anything in a root of another
  kind of name, a value of the wrong kind in a root, or a shared type
  anywhere but in rich text, also when the shared type names no root
  because it is placed beside an item the document holds. The server shall
  tell a root's kind by its name alone, whatever follows the kind.
- **NFR-RELIABILITY-026** The server shall relay a stored update to its
  subscribers without copying the update's bytes.
- **NFR-RELIABILITY-027** The one-off writes a tab makes to a document
  shall be made under one CRDT client identity for as long as the tab keeps
  that document's writer: they run one at a time, each on a copy that holds
  the tab's earlier writes to the document and the server's current state;
  a write the server finally refuses, a write that fails, and a rollback of
  the document on the device make the tab let go of that writer.
- **NFR-RELIABILITY-029** A document shall have at most 65,536 roots; the
  server shall refuse an update that makes one more.
- **NFR-RELIABILITY-030** Reading, loading, serving, and merging a
  document shall never fail, nor stop the core or the server, because of
  what a block's field or record holds; an update shall be refused only for
  the document's limits (DR-0067).
- **NFR-RELIABILITY-028** When the browser merges into its copy of a
  document an update the server stored, or one its own editor made, it shall
  not copy the document to do so, and it shall read the document's snapshot
  again only when the update changed something outside rich text (the
  shape, a section, a property, or the page's blocks).
- **NFR-RELIABILITY-024** When a stored change touches no property of the
  document, the server shall leave the document's listing properties as
  stored instead of rebuilding and rewriting them; a change to a value
  nested in a property is a change to that property.
- **NFR-RELIABILITY-031** (DR-0068) No text, rich text, or stored
  tree a member writes shall make the core's rich-text parser, serializer,
  or diff stop the core or the server: malformed input, or input nested
  deeper than the place it is written allows, reads whole as literal text,
  and input over the size limit is refused with nothing stored. Measured by
  seeded randomized tests that never panic.
- **NFR-RELIABILITY-032** Parsing rich text shall take
  time linear in its size.
- **NFR-RELIABILITY-039** (proposed, DR-0068) Diffing a list or rich text
  shall stop at 1,000 edits, writing the part between the common start and
  end as a removal and an insertion beyond that, so a write's time is
  bounded by its size and that cap.
- **NFR-RELIABILITY-033** (proposed, DR-0068) A write that changes one
  item, one key, or one run of characters of a value shall make an update
  whose size is bounded by that change, not by the value. Measured by
  asserting update byte sizes.
- **NFR-RELIABILITY-034** (proposed, DR-0068) Repeated writes to one value
  shall grow the encoded document by a bounded amount: 1,000 edits of one
  item, not 1,000 times the value.
- **NFR-RELIABILITY-037** (proposed, DR-0068) Removing a list item or a
  dictionary entry shall leave, after garbage collection, at most its path's
  length plus 64 bytes in the encoded document, whatever it held.
- **NFR-RELIABILITY-038** (proposed, DR-0068) Moving a list item shall add
  at most its path's length plus 64 bytes to the encoded document, and
  shall not delete and insert its content again.
- **NFR-RELIABILITY-035** (proposed, DR-0068) The number of a document's
  roots shall not grow with the number of its values, list items, dictionary
  entries, or labels.
- **NFR-RELIABILITY-036** (proposed, DR-0068) Composing and diffing list and
  dictionary values shall walk their paths without recursion and never stop
  the core, whatever the shared value roots hold, and shall ignore a path
  more than 32 segments below its property. Measured by seeded randomized
  tests over arbitrary keys and order elements.
- **NFR-RELIABILITY-040** (DR-0068) Renaming a property shall
  write an update whose size does not grow with the property's value.
- **NFR-RELIABILITY-041** (DR-0068) Reading a page's properties
  by id, or projecting them by name, shall take time linear in the number
  of its properties; listing them by id in their order (oldest first) shall
  add no more than one comparison sort, n·log n in the number of its
  properties.
- **NFR-RELIABILITY-042** (DR-0060 stage 3) On a page holding a table of 100
  rows and 10 columns of mixed value types, a single cell edit and a row
  addition, removal, or reorder shall produce an update whose byte size is
  proportional to that change rather than the whole table, and 100 repeated
  edits of one cell shall keep the encoded document size bounded.
- **NFR-RELIABILITY-043** While at least one WebSocket session is open, the
  server shall keep its PostgreSQL connection pool pre-warmed up to its warm
  target (default 10, clamped to `PLANRS_DB_MAX_CONNECTIONS`), preserving warm
  connections across brief reconnects within its idle grace window; when no
  WebSocket sessions remain open and the pool is idle past that window, the
  server shall close idle connections down to zero rather than pinning them
  open.
- **NFR-OBS-001** The server shall emit OpenTelemetry traces for HTTP, GraphQL,
  repository, CRDT, ReBAC, and WebSocket work, and shall include the active
  `trace_id` and `span_id` in console logs.
- **NFR-OBS-002** Traces and logs shall identify a request by its route
  template and shall not record the values of path parameters.
- **NFR-OBS-003** (DR-0088) When OTLP export is enabled, the server shall
  select the transport from `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` /
  `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL` and `OTEL_EXPORTER_OTLP_PROTOCOL`
  (`grpc` by default, or `http/json` and `http/protobuf`), and shall fail
  startup on any unknown protocol value.
- **NFR-OBS-004** (DR-0088) HTTP responses from `trace_http` shall carry a
  `Server-Timing` header reporting request duration (`app;dur=...`) and, when
  an active OpenTelemetry span context is valid, a W3C `traceresponse` header
  identifying that trace and span.
- **NFR-OBS-005** (DR-0088) `graphql.request` spans shall record the operation
  name (`graphql.operation.name`, never variables) and error count
  (`graphql.errors.count`); `ws.message` spans shall record the client message
  variant in `kind` and the target `document_id`; `document_cache.flush` shall
  record `written` and `failed`; and `automations.tick` shall record `claimed`,
  `stored`, and `failed`.
- **NFR-COMPAT-001** The remote and local transports shall expose the same
  operation set, and server schema changes shall keep existing client
  selections working when the specification allows it.

## Verification

Feature-level acceptance criteria live in the owning specs. Product-level
evidence is concentrated in these suites:

| Area | Evidence |
| --- | --- |
| Setup, auth, membership | [`src/controller/tests.rs`](../../src/controller/tests.rs) (`src/controller/tests/auth_users.rs`) tests; [`src/services/onboarding.rs`](../../src/services/onboarding.rs) tests; password rules (`FR-AUTH-007`–`009`) in [`src/services/password.rs`](../../src/services/password.rs) |
| Groups and multi-group membership (`FR-WORKSPACE-006`, `FR-MEMBER-007`–`008`, `FR-MEMBER-010`–`013`, `FR-ACCESS-005`) | [`src/controller/groups_tests.rs`](../../src/controller/groups_tests.rs) (create custom non-admin group, delete with grants, in-use/built-in refusals), multi-group membership and last-admin tests in [`src/controller/tests/auth_users.rs`](../../src/controller/tests/auth_users.rs) and [`tests/postgres_repository/accounts_sessions.rs`](../../tests/postgres_repository/accounts_sessions.rs) (PostgreSQL only), multi-group fan-out and single-admin-group tests in [`crates/planrs-auth/tests/rebac.rs`](../../crates/planrs-auth/tests/rebac.rs); settings UI in [`GroupManager.test.ts`](../../web/src/lib/components/auth/GroupManager.test.ts), [`GroupChipInput.test.ts`](../../web/src/lib/components/auth/GroupChipInput.test.ts), [`members.svelte.test.ts`](../../web/src/lib/app/workspace/members.svelte.test.ts), [`SettingsPage.test.ts`](../../web/src/lib/components/app/SettingsPage.test.ts) |
| Storage, retention, sessions (`FR-TRASH-004`, `FR-AUTH-012`–`013`, `FR-API-006`–`007`, `NFR-RELIABILITY-004`–`005`) | [`tests/postgres_repository.rs`](../../tests/postgres_repository.rs) (`tests/postgres_repository/`), which runs only when `PLANRS_TEST_DATABASE_URL` names a PostgreSQL database |
| Demand-driven database connection pool (`NFR-RELIABILITY-043`) | [`src/adapters/postgres/pool/tests.rs`](../../src/adapters/postgres/pool/tests.rs) (deterministic virtual-clock state-machine tests over a fake pool backend: warm-up on first session, immediate release of existing idle connections during slow top-ups, acquire-error and warm-timeout handling without busy-looping, staying warm across reconnects within the idle grace window, reconnecting mid-drain, draining to zero after the grace window, cold startup drain to zero, checked-out connection past `idle_timeout`, trimming excess idle connections during periodic background ticks while draining to zero when idle, mid-warm cancellation on session close, periodic warm top-up after connection rotation, `warm_connections = 0`, and clean shutdown on lifecycle drop or pool close); [`src/adapters/postgres/tests.rs`](../../src/adapters/postgres/tests.rs) (`pool_defaults_and_setting_values`); [`src/controller/tests/websocket.rs`](../../src/controller/tests/websocket.rs) (WebSocket upgrade/close demand tracking, with wire-mismatch and ended-session refusals leaving demand unchanged); and [`tests/postgres_repository/pool.rs`](../../tests/postgres_repository/pool.rs) against PostgreSQL when `PLANRS_TEST_DATABASE_URL` is set |
| Live-subscription state (`NFR-RELIABILITY-003`) | [`src/controller/hub.rs`](../../src/controller/hub.rs) tests |
| Hot-document cache and write-back (`NFR-RELIABILITY-001`, `005`–`014`, `FR-API-005`) | the unit tests of [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs) ([`src/adapters/document_cache/tests.rs`](../../src/adapters/document_cache/tests.rs)), against a fake store (reads and writes served from memory, least recently used eviction skipping documents in use and documents with unstored updates until a flush stores them, idle documents stored and let go while recently used and busy ones stay, a write-back merging the log events its copy lacks, a write-back over another process's snapshot dropping its copy, the flush task outliving a panicking tick, write-back after a failed write, a refused update leaving nothing in memory, a stale copy reloaded, purged documents dropped); the write-back cases of [`tests/postgres_repository.rs`](../../tests/postgres_repository.rs) (`tests/postgres_repository/documents_cache.rs`: an acknowledged update survives a restart without a flush, a write-back stores an update committed while it waited, two servers appending at once lose no update, an update behind another server's write-back marks the snapshot behind, a trashed document refuses updates, a timed-out write-back is retried, eviction and the idle release store the snapshot, the listing projection and activity are stored with the update, a purged document is not written back), which run only when `PLANRS_TEST_DATABASE_URL` names a PostgreSQL database; the settings parsers in [`src/main.rs`](../../src/main.rs) |
| Documents, trash, properties | [`src/controller/tests.rs`](../../src/controller/tests.rs) (`src/controller/tests/documents.rs`, including `public_principals_never_list_or_read_trashed_documents` for `FR-TRASH-005`, parent-inherited listing tests for `FR-DOC-014`, and folder/property validation tests for `FR-WORKSPACE-007`), [`src/controller/blobs_tests.rs`](../../src/controller/blobs_tests.rs) (`FR-TRASH-005` trashed blob referrer denial), and [`src/adapters/memory/tests.rs`](../../src/adapters/memory/tests.rs) tests; guest activity user resolution (`FR-AUTH-019`) in [`members.svelte.test.ts`](../../web/src/lib/app/workspace/members.svelte.test.ts) |
| Page-creation affordances | [`FolderView.test.ts`](../../web/src/lib/components/workspace/FolderView.test.ts), [`Sidebar.test.ts`](../../web/src/lib/components/navigation/Sidebar.test.ts) |
| Checklist editing and clipboard | [`ChecklistBlock.test.ts`](../../web/src/lib/components/checklist/ChecklistBlock.test.ts), [`ChecklistBlock.clipboard.browser.test.ts`](../../web/src/lib/components/checklist/ChecklistBlock.clipboard.browser.test.ts) |
| Access model (`FR-ACCESS-001`–`006`, `FR-ACCESS-017`–`019`) | [`crates/planrs-auth/tests/rebac.rs`](../../crates/planrs-auth/tests/rebac.rs) (including `FR-WORKSPACE-007` deep folder path bounds, `FR-ACCESS-017` inheritance breaks, and `FR-ACCESS-018` per-subject `none` overrides across users, groups, admins, and public links), [`crates/authz/tests/semantics.rs`](../../crates/authz/tests/semantics.rs), [`src/controller/tests/websocket_access.rs`](../../src/controller/tests/websocket_access.rs) (`FR-ACCESS-006`, `FR-ACCESS-019` descendant revocation, private-document live revocation without UUID leakage, and read revalidation), [`src/controller/tests/graphql_relations.rs`](../../src/controller/tests/graphql_relations.rs) (`FR-WORKSPACE-005`, `FR-WORKSPACE-007`, `FR-GRAPHQL-005`, `FR-GRAPHQL-007`, `FR-GRAPHQL-027`–`028`) |
| Reference redaction and not available offline (`FR-ACCESS-007`, `FR-ACCESS-011`–`FR-ACCESS-015`) | `FR-ACCESS-011`: [`referenceMetadata.svelte.test.ts`](../../web/src/lib/app/core/referenceMetadata.svelte.test.ts) (a lookup answered from the device's copy records no denial, even when the connection is back by the time it answers; a server denial is recorded) and [`workspaceSocket.test.ts`](../../web/src/lib/api/workspaceSocket.test.ts) (a call says whether its answer came from the server). `FR-ACCESS-012`: [`referenceAccess.test.ts`](../../web/src/lib/models/page/referenceAccess.test.ts) (an unknown target offline is hidden as not available offline), [`staleReferenceRedaction.test.ts`](../../web/src/lib/components/table/staleReferenceRedaction.test.ts) (a linked cell and a reference value unknown offline show "[Not available offline]" with its reason, no value, no link, and no redaction; back online the target is asked for, shown once confirmed, and redacted on a denial), [`tableData.svelte.test.ts`](../../web/src/lib/app/page/tableData.svelte.test.ts) (a table row unknown while offline is marked not available offline, not redacted, and opens no subscription), [`viewPreviews.test.ts`](../../web/src/lib/app/page/viewPreviews.test.ts) (in a view preview, a table cell unknown offline shows as not available offline), and [`RichTextEditor.test.ts`](../../web/src/lib/components/editor/RichTextEditor.test.ts); the placeholder text meets 4.5:1 contrast in both themes (`.reference-offline` in `web/src/styles/editor.css` and `.property-reference-offline` in `web/src/styles/checklist.css`). `FR-ACCESS-013`: [`offlinePlaceholder.test.ts`](../../web/src/lib/editor/offlinePlaceholder.test.ts) and [`RichTextEditor.test.ts`](../../web/src/lib/components/editor/RichTextEditor.test.ts) (copying a reference not available offline keeps the reference and leaves out the placeholder text, which is never written into the page), [`referenceLabels.svelte.test.ts`](../../web/src/lib/app/page/referenceLabels.svelte.test.ts) (a label holding a nested reference not available offline is never produced, so it cannot be stored). `FR-ACCESS-014`: [`referenceAccess.test.ts`](../../web/src/lib/models/page/referenceAccess.test.ts) (a target the server or the device's access model denies stays redacted offline), [`referenceLabels.svelte.test.ts`](../../web/src/lib/app/page/referenceLabels.svelte.test.ts) (a denied nested target is redacted inside a label). `FR-ACCESS-015`: [`networkRestored.svelte.test.ts`](../../web/src/lib/app/core/networkRestored.svelte.test.ts) (the connection coming back by any path, without an access rebuild, looks the targets up again). Checklist entries in [`ChecklistBlock.spec.md`](../../web/src/lib/components/checklist/ChecklistBlock.spec.md) `FR-CHECK-093` (an entry block is read with its page; `FR-CHECK-063`–`FR-CHECK-065` withdrawn with `FR-CHECK-089`) |
| Collaboration and sync | Router WebSocket tests (document event actor/timestamp); [`web/src/lib/api/socket.test.ts`](../../web/src/lib/api/socket.test.ts), [`web/src/lib/api/offline.test.ts`](../../web/src/lib/api/offline.test.ts), [`web/src/lib/collab/updateBatcher.test.ts`](../../web/src/lib/collab/updateBatcher.test.ts) |
| Offline document creation (`FR-SYNC-009`–`018`) | `documents_can_be_created_and_cloned_under_client_chosen_ids` and, for the batch operation (`FR-SYNC-014`–`018`), `document_batch_creates_a_list_and_clones_entries_into_it`, `document_batch_clones_an_earlier_operation`, `document_batch_stores_nothing_when_an_operation_is_refused`, `replaying_a_document_batch_returns_the_stored_documents`, `document_batch_rejects_malformed_requests`, and `graphql_applies_a_document_batch` in [`src/controller/tests.rs`](../../src/controller/tests.rs), run against the in-memory adapters; the rows the PostgreSQL batch writer copies in the `batch_rows_*` tests of [`src/adapters/postgres/tests.rs`](../../src/adapters/postgres/tests.rs) and their encoding in [`src/adapters/postgres/copy.rs`](../../src/adapters/postgres/copy.rs); the PostgreSQL batch writer in [`tests/postgres_document_batch.rs`](../../tests/postgres_document_batch.rs) (stored rows, all-or-nothing on a storage failure, bytes and text that need escaping, a 500-operation batch), which runs only when `PLANRS_TEST_DATABASE_URL` names a PostgreSQL database and is skipped otherwise; the "documents made offline" suite in [`workspaceSocket.test.ts`](../../web/src/lib/api/workspaceSocket.test.ts); the queued-creation cases in [`socket.test.ts`](../../web/src/lib/api/socket.test.ts) (a document queued for creation is served locally; while any creation is queued no document's content is sent and the page is not shown offline, and the held content is sent once the queue is empty, also when another tab empties it); for `FR-SYNC-011`, the replay-order case of [`workspaceSocket.test.ts`](../../web/src/lib/api/workspaceSocket.test.ts), which sees the queued creation, then the page update held for it, then the image upload; verified in the running app with the network cut: entries added, checked, edited, removed, and a checklist pasted and reordered offline appear in a second session after reconnecting |
| Update answers, durable outcomes, rollback (`FR-COLLAB-018`, `FR-SYNC-035`–`041`) | `binary_updates_get_one_answer_each_in_order` and `update_rejected_says_whether_to_retry` in [`src/controller/tests.rs`](../../src/controller/tests.rs) (plain, chunked, refused, invalid, over-limit, and broken-off updates, each answer naming the update id); `an_update_is_named_by_the_clock_range_it_adds`, `a_merged_update_names_each_client_in_order`, `a_delete_only_update_is_named_by_its_hash`, and `bytes_that_are_not_an_update_have_no_crdt_id` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs); [`updateId.test.ts`](../../web/src/lib/api/updateId.test.ts) (the core's id equals Yjs `parseUpdateMeta` for updates made by Yjs and by the core); and `error_code_tests` in [`src/controller/graphql.rs`](../../src/controller/graphql.rs) (every GraphQL error carries its `extensions.code`, `INTERNAL` for a failure to store); the "update answers" suite of [`socket.test.ts`](../../web/src/lib/api/socket.test.ts) (answers settle exactly the update they name, in whatever order they come, and an unknown id is ignored; an update that only deletes is matched by its hash id; an update over the size limit is refused without being sent; a record kept until a durable answer and sent again after a reconnect, a retryable refusal kept, a final refusal rolling the document back to the server's state and dropping later records, the device at state A pushing B and receiving C before B is refused ending at A + C at once, without asking the server again, in the writer, the page, a sections view, and a later subscriber, also with an earlier stored B0 kept, a later B2 discarded, a later update D, and when write access was taken away before B was sent; the rolled-back copy stored with the discard, so a closed tab never shows the refused edit; the rollback marker for a document the tab held no confirmed state of; a rollback kept when the tab closes so the next session shows no stale copy and ends at A + C, a rollback reaching the other tabs, a refused subscription discarding the document's records while an error answering a command keeps them, writes refused after the document is dropped or while it is rolled back, the records of documents no view holds sent once allowed, sections served from the replica); [`replicas.test.ts`](../../web/src/lib/api/replicas.test.ts) (writes show at once, outcomes, a refused creation rolling back a write that requires it and discarding its own changes while still queued, writes refused once the document is dropped); the creation cases of [`workspaceSocket.test.ts`](../../web/src/lib/api/workspaceSocket.test.ts) (the error code read from the server's answer, a server failure keeps a queued creation and tells the member once after repeated failures, a refusal without a failure code drops it); [`offline.test.ts`](../../web/src/lib/api/offline.test.ts) (update keys ordered across a clock step back and a reload); [`connectionRefusals.test.ts`](../../web/src/lib/app/core/connectionRefusals.test.ts) (the notice names the document, a claimed refusal is not repeated) |
| What an update adds, replays, and missing predecessors (`FR-COLLAB-020`–`021`, `NFR-RELIABILITY-015`–`017`, DR-0056) | `a_delta_carries_only_the_deletions_its_update_made`, `recorded_edits_carry_only_their_own_deletions`, `an_update_that_adds_nothing_is_a_no_op`, `an_update_that_skips_clocks_is_refused_without_changing_the_document`, `an_update_built_on_another_clients_missing_item_is_refused`, `restoring_drops_updates_parked_for_missing_predecessors`, and `a_refused_update_leaves_the_document_and_its_recorded_edits` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) (a stored update holds only its own deletions on a document with many, also for the shared core's local edits; a replay and an empty update add nothing; a skipped clock or a deletion of items never received is refused before anything is applied; pending data is dropped on load); `undecodable_bytes_keep_the_cached_document`, `an_update_missing_its_predecessors_is_refused_and_keeps_the_cache`, `a_replayed_update_is_answered_without_storing_anything`, and `a_refused_update_leaves_the_cached_state_as_stored` in [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs) (no reload after an unreadable or gapped update, no append for a replay, a refusal after applying still lets go of the copy); `a_replayed_update_records_no_event_activity_or_editor` in [`src/adapters/memory.rs`](../../src/adapters/memory.rs); `a_replayed_update_is_acknowledged_without_being_stored_or_relayed` and `an_update_missing_its_predecessors_is_rejected_for_now` in [`src/controller/tests.rs`](../../src/controller/tests.rs) (the ack names the newest event and no subscriber is sent the replay; `retry: true`, nothing stored, and the update is stored once its predecessor is); `a_refused_update_keeps_why_it_was_refused` in [`src/ports/error.rs`](../../src/ports/error.rs); the `MissingPredecessors` case of `a_refusal_carries_a_code_of_its_kind` in [`src/controller/graphql.rs`](../../src/controller/graphql.rs) |
| Updates bounded before they are decoded, and a failing CRDT library contained (`NFR-RELIABILITY-022`–`023`, DR-0056) | the tests of [`crates/planrs-crdt/src/update_skim.rs`](../../crates/planrs-crdt/src/update_skim.rs) (the reader's clock ranges equal the Yrs decoder's for every kind of content, garbage-collected and skipped ranges included; a value nested 2,000,000 deep is refused without recursion; the depth of new types is counted through parents and through siblings; sub-documents, hooks, items placed by themselves or by each other, a client listed twice, an integer longer than 64 bits, and broken bytes are refused); `shared_types_nest_no_deeper_than_the_limit_across_updates`, `updates_yrs_cannot_read_safely_are_refused_before_it_reads_them`, and `a_panic_inside_yrs_refuses_the_update_and_leaves_nothing_to_wait_on` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) (90 nested types are stored and validated, 20 more below them are refused; a wrapping clock and a self-placed item are refused; a panic becomes a final refusal); `an_update_nested_too_deep_is_refused_and_the_connection_goes_on` in [`src/controller/tests.rs`](../../src/controller/tests.rs); [`updateId.test.ts`](../../web/src/lib/api/updateId.test.ts) (the id the reader gives equals Yjs `parseUpdateMeta`); `a_refused_update_leaves_the_cached_state_as_stored` in [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs) |
| Blocks by id, where they lie, lists of ids, the register, and trees of blocks, and the members a document tags (`FR-COLLAB-025`–`030`, DR-0060) | `blocks_written_by_id_merge`, `a_block_lies_inside_another_and_loops_are_opened`, `ids_move_in_a_list_one_at_a_time`, `a_document_registers_what_it_depends_on_once`, `blocks_are_added_moved_and_removed_as_trees`, and `a_document_registers_the_members_it_tags_once` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs): two copies that each add a block, rename and move one block, remove a block the other changes, move two blocks into each other, and place different ids in a list hold the same result once they hold each other's updates; a write that changes nothing makes no update |
| Blocks' fields, blocks inside blocks, and the page's blocks at the top (`FR-COLLAB-033`–`039`, DR-0060 stage 2) | `fields_of_one_block_are_written_one_by_one_and_merge`, `a_block_removed_while_another_changes_its_fields_stays_removed`, `the_page_blocks_are_the_blocks_at_the_top`, `removing_a_block_removes_what_lies_inside_it_with_their_fields`, `the_server_accepts_fields_within_their_limits`, and `a_mention_in_an_entrys_label_tags_the_member` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) (a tick and a new label of one entry on two copies both stay, two entries added both stay, an entry removed while another ticks it stays removed); `a_root_holds_only_what_its_name_says` in [`crates/planrs-crdt/src/update_skim.rs`](../../crates/planrs-crdt/src/update_skim.rs); [`pageBlocks.test.ts`](../../web/src/lib/collab/pageBlocks.test.ts) (the page's blocks at the top and a checklist's entries inside it, placing by the place among the blocks at the top, a checklist removed with its entries and fields in one update and brought back on undo, set page blocks keeping what lies inside) |
| Blocks read tolerantly (`FR-COLLAB-038`, `FR-COLLAB-040`–`042`, `NFR-RELIABILITY-030`, DR-0067) | `a_field_of_another_kind_reads_as_its_zero_value` (a tick, label, and indent of another kind merged from a peer are accepted and read as false, empty, and 0, the stored value left, and a whole-block write of the block read so succeeds), `a_field_never_hides_what_the_block_holds` (a field `value` on a text block does not hide its text, and writing the block shows the edit), `an_entrys_page_is_never_read` (a field `page` on an entry, and a `page` in its record whatever it holds, are read in none of `block`, `blocks_inside`, and the entries an automation reads, `FR-CHECK-092`), `retyping_a_block_drops_its_old_fields` (`patch_block`, `set_block`, and `set_page_block`), `a_number_a_writer_stores_reads_back_as_written` (a number in a field reads back as the very number written, `serde_json`'s `float_roundtrip`), and `no_field_value_stops_a_read_or_a_merge` (a seeded generator of arbitrary values in every field and record of entry, checklist, view, and text blocks, merged as a peer's updates, then read, encoded and restored, merged as trusted, run through automations, and searched for mentions) in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs); `the_server_accepts_fields_within_their_limits` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) (a field of another kind accepted); [`blocksInside.test.ts`](../../web/src/lib/collab/blocksInside.test.ts) (the browser's reader takes each name from the same source) |
| Tables as page blocks (`FR-COLLAB-080`–`084`, `NFR-RELIABILITY-042`, DR-0060 stage 3) | In [`crates/planrs-crdt/src/tests/tables.rs`](../../crates/planrs-crdt/src/tests/tables.rs) (`crates/planrs-crdt/src/blocks.rs`): `table_column_blocks_declare_name_and_column_type_and_merge_concurrent_edits` (`FR-COLLAB-080`), `table_row_blocks_keep_cells_solely_in_fields` (`FR-COLLAB-081`), `retyping_a_row_block_drops_all_existing_fields` (`FR-COLLAB-082`), `removing_a_column_block_cleans_sibling_row_cells_and_mentions_atomically` (`FR-COLLAB-083`), `set_blocks_fields_updates_multiple_blocks_atomically_and_rejects_invalid_writes` (`FR-COLLAB-084`, exported through `setBlocksFields` in [`web/src/lib/api/wasm.ts`](../../web/src/lib/api/wasm.ts)), and `hundred_by_ten_mixed_type_table_scales_with_proportional_updates_and_bounded_growth` (`NFR-RELIABILITY-042`: 100×10 mixed-type table single-cell/add/remove/reorder update sizes proportional to the change, bounded growth over 100 repeated edits, and in-write aggregations); JS↔WASM replica and web parity in [`blocksInside.test.ts`](../../web/src/lib/collab/blocksInside.test.ts) (`reads table column and row blocks from map:fields identically to the WASM core`), [`pageBlocks.test.ts`](../../web/src/lib/collab/pageBlocks.test.ts) (`stores column/row fields in map:fields, drops stale row fields on retype, and cleans sibling row cells on column removal`), and [`tableBlocks.test.ts`](../../web/src/lib/app/page/tableBlocks.test.ts) (`reads and edits a 100x10 mixed-type table with proportional single-cell updates and atomic column cleanup`) |
| Canvas objects as page blocks (`FR-COLLAB-085`–`087`, DR-0060 stage 4) | In [`crates/planrs-crdt/src/tests/canvas.rs`](../../crates/planrs-crdt/src/tests/canvas.rs) (`crates/planrs-crdt/src/blocks.rs`): `canvas_block_height_lives_solely_in_fields_and_drops_on_retype` (`FR-COLLAB-085`), `canvas_object_blocks_keep_all_fields_in_map_fields_and_merge_concurrently` (`FR-COLLAB-086`), `retyping_a_canvas_object_block_drops_all_existing_fields` (`FR-COLLAB-086`), `canvas_checklist_and_table_blocks_route_canvas_fields_through_map_fields_and_preserve_descendants` (`FR-COLLAB-087`), `removing_canvas_and_object_trees_cleans_fields_and_descendants_atomically`, and `canvas_object_updates_stay_proportional_to_the_edited_object`; JS↔WASM replica parity in [`blocksInside.test.ts`](../../web/src/lib/collab/blocksInside.test.ts) and [`pageBlocks.test.ts`](../../web/src/lib/collab/pageBlocks.test.ts) |
| Map objects as page blocks (`FR-COLLAB-091`–`092`, DR-0104) | In [`crates/planrs-crdt/src/tests/blocks.rs`](../../crates/planrs-crdt/src/tests/blocks.rs) (`crates/planrs-crdt/src/blocks.rs`): `map_block_height_lives_solely_in_fields_and_drops_on_retype` (`FR-COLLAB-091`), `map_object_blocks_keep_all_fields_in_map_fields_merge_concurrently_and_cascade_delete` (`FR-COLLAB-092`), and `server_apply_delta_accepts_map_objects_and_rejects_oversized_fields` (`FR-COLLAB-091`–`092`); JS↔WASM replica parity in [`blocksInside.test.ts`](../../web/src/lib/collab/blocksInside.test.ts) and [`pageBlocks.test.ts`](../../web/src/lib/collab/pageBlocks.test.ts) |
| Where a member is tagged: the register follows the mentions a device writes, the server and the device project it (`FR-COLLAB-031`–`032`, `FR-SYNC-044`, DR-0061) | `the_register_follows_the_members_a_document_mentions` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) (a mention in rich text and a member as a nested property value are registered, deleting the mention takes the member out, a register in line writes nothing, and the server is told the register changed); "the members the page tags" in [`pageDocument.svelte.test.ts`](../../web/src/lib/app/page/pageDocument.svelte.test.ts) (registered a while after the last edit, nothing more when in line, and at once when the page closes), "registers the members a write leaves the document mentioning" in [`documentSockets.test.ts`](../../web/src/lib/api/documentSockets.test.ts) and [`replicas.test.ts`](../../web/src/lib/api/replicas.test.ts); `who_a_document_tags_is_stored_only_when_the_register_changed` in [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs), `batch_rows_carry_final_values_and_merge_rows_that_share_a_key` in [`src/adapters/postgres.rs`](../../src/adapters/postgres.rs), and `who_a_document_tags_is_stored_with_the_update_that_changes_it` in [`tests/postgres_repository.rs`](../../tests/postgres_repository.rs) (tagged, retagged keeping the first time, untagged, a property change leaving them, a copy and a batch document, after a restart, and trash leaving a document out); `a_profile_lists_the_documents_that_tag_a_member_and_the_caller_may_read` in [`src/controller/tests.rs`](../../src/controller/tests.rs); the `FR-SYNC-044` cases of [`offline.test.ts`](../../web/src/lib/api/offline.test.ts) |
| Where a member has commented: the register follows active comments a device writes, the server and the device project it (`FR-COLLAB-088`–`090`, `FR-SYNC-046`, DR-0100) | `a_document_registers_the_members_who_commented_once` and `the_register_follows_active_comments_and_ignores_deleted_or_orphaned_ones` in [`crates/planrs-crdt/src/tests/core.rs`](../../crates/planrs-crdt/src/tests/core.rs) (active top-level comments, replies, and resolved comments are registered; deleting comments, removing the parent `comments` block, concurrently orphaned comments, retyped/malformed comments, and votes/reactions are excluded; idempotent writes and `take_commenters_changed`); "the members who commented on the page" in [`pageDocument.svelte.test.ts`](../../web/src/lib/app/page/pageDocument.svelte.test.ts), [`blockComments.svelte.test.ts`](../../web/src/lib/app/page/blockComments.svelte.test.ts), [`documentSockets.test.ts`](../../web/src/lib/api/documentSockets.test.ts), and [`replicas.test.ts`](../../web/src/lib/api/replicas.test.ts); `who_commented_on_a_document_is_stored_only_when_the_register_changed` in [`src/adapters/document_cache/tests.rs`](../../src/adapters/document_cache/tests.rs), `batch_rows_carry_final_values_and_merge_rows_that_share_a_key` in [`src/adapters/postgres/tests.rs`](../../src/adapters/postgres/tests.rs), and `who_commented_on_a_document_is_stored_with_the_update_that_changes_it` in [`tests/postgres_repository/automations_mentions.rs`](../../tests/postgres_repository/automations_mentions.rs); `a_profile_lists_the_documents_where_a_member_commented_and_the_caller_may_read` in [`src/controller/tests/graphql_relations.rs`](../../src/controller/tests/graphql_relations.rs); the `FR-SYNC-046` cases of [`offline.test.ts`](../../web/src/lib/api/offline.test.ts) |
| The device keeps a member's workspace admin relation when it clears stale caches (`FR-ACCESS-016`) | "drops stale and deleted-user relations" in [`cleanup.test.ts`](../../web/src/lib/api/cleanup.test.ts): relations to pages and folders that are gone, and every relation of a removed member, are dropped; the member's `system` relation stays |
| The document grammar, client ids, and subscriptions by state vector (`FR-COLLAB-023`–`024`, `NFR-RELIABILITY-025`–`029`, DR-0058) | `a_root_holds_only_what_its_name_says` in [`crates/planrs-crdt/src/update_skim.rs`](../../crates/planrs-crdt/src/update_skim.rs) (a root of any name after its kind accepts that kind; a root of no kind or of a kind alone, a keyed entry of a list or of rich text, an element of a map, a plain value or a string in rich text's root, a shared type in a map or a list, a nested map, list, or fragment, and a name over 128 bytes are refused) and `a_shared_type_is_never_an_entry_of_a_map` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) (also when it takes the place of an entry or follows an element, in the core's roots and in roots the core knows nothing of, refused before anything is applied; next to an element of rich text it is accepted); `a_document_holds_a_bounded_number_of_roots` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs); [`RichTextEditor.roots.collab.test.ts`](../../web/src/lib/components/editor/RichTextEditor.roots.collab.test.ts) (the page body and a checklist label bind to `text:` roots and no other root holds rich text); `a_crdt_client_is_the_member_who_first_wrote_under_it` in [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs) (another member's update under a client id, a replay of it, an update under the server's, and one under a client the stored state holds with nobody recorded are refused before the document is touched; what the document already holds, the whole state included, is answered and stores nothing whoever sends it; owners survive a reload; a server edit whose copy drew a member's client id is made on a new copy), `an_update_under_another_members_crdt_client_is_refused` in [`src/controller/tests.rs`](../../src/controller/tests.rs), `a_replayed_update_records_no_event_activity_or_editor` in [`src/adapters/memory.rs`](../../src/adapters/memory.rs), and `a_crdt_client_stays_its_members_across_a_restart` in [`tests/postgres_repository.rs`](../../tests/postgres_repository.rs); `a_subscription_naming_what_the_device_holds_gets_only_the_rest` in [`src/controller/tests.rs`](../../src/controller/tests.rs) and `a_load_naming_what_the_reader_holds_returns_the_rest` in [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs) (bytes that are no vector, an empty vector, and one ahead of the server get the whole state every reader shares) and the "subscriptions that name what the device holds" suite of [`socket.test.ts`](../../web/src/lib/api/socket.test.ts) (the vector is the confirmed copy's and leaves out unanswered edits; a partial answer, also in chunks, leaves every reader the whole document; a partial answer without a copy or one that does not fit subscribes again without a vector; `sections` subscriptions and rolled-back documents name none); [`documentSockets.test.ts`](../../web/src/lib/api/documentSockets.test.ts) (writes in a row and at once share one client and run one at a time, two documents use two, a final refusal, a failed write, and a rollback of another socket's edit start a new one, a failing write does not block the next); `a_trusted_merge_tells_typing_from_a_change_of_structure` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) and "tells typing from a change of the block list" in [`pageBlocks.test.ts`](../../web/src/lib/collab/pageBlocks.test.ts) (typing reports no change of structure, a property, a block, and a move do, and a repeated update does not) |
| A document's size limit and its listing projection (`FR-COLLAB-022`, `NFR-RELIABILITY-024`, DR-0056) | `a_change_that_would_make_the_document_too_large_is_refused` and `the_listing_projection_is_stored_only_when_a_property_changed` in [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs) (an update and a command over the limit are refused finally, nothing is appended, the stored state is served, and a change that fits is stored; a section edit and a command carry no projection, a property edit and an edit inside a nested property value do) |
| The server's own edits, reads, and values (`NFR-RELIABILITY-018`–`021`, DR-0056) | `edits_made_on_one_copy_share_one_client_and_carry_only_their_change`, `writing_the_value_a_key_holds_makes_no_update`, `integers_no_javascript_number_holds_are_refused`, `json_values_keep_integers_floats_and_nesting`, `restoring_in_one_transaction_matches_applying_updates_one_by_one`, `page_blocks_round_trip_in_order_whatever_their_number`, and `the_cached_shape_follows_updates_to_the_shape` in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs); `commands_on_a_cached_document_share_one_client_and_store_only_their_edit`, `a_refused_command_keeps_the_cached_document_and_stores_nothing`, `a_command_that_changes_nothing_stores_nothing`, `a_load_hands_out_the_cached_state_without_reading_the_store`, and `reads_share_one_encoding_until_the_document_changes` in [`src/adapters/document_cache.rs`](../../src/adapters/document_cache.rs); `a_command_stores_only_its_edit_and_a_refused_one_nothing` in [`src/adapters/memory.rs`](../../src/adapters/memory.rs); `websocket_section_commands_are_stored_under_one_crdt_client` in [`src/controller/tests.rs`](../../src/controller/tests.rs) |
| Unanswered updates sent oldest first (`FR-SYNC-043`, DR-0056) | the "update order" suite of [`socket.test.ts`](../../web/src/lib/api/socket.test.ts) (an update goes at once and alone while the older ones await their answer; after a reconnect, before the state arrives, the older ones go first and nothing is sent twice; an update waits behind one refused for now and both go in order when it is sent again; an update waits until the device's stored ones are read and goes after them; another tab's older update goes before this tab's; an update made while a replay reads the device goes after the older ones; an update waits behind stored ones until the owner is confirmed; an update held for unread stored ones reads them itself and is sent without a state arriving; an update that adds nothing is neither stored nor sent) and [`pageDocument.svelte.test.ts`](../../web/src/lib/app/page/pageDocument.svelte.test.ts) (typing the editor still coalesces is sent before a structural change made after it) |
| Deep copies of read-only documents (`FR-SYNC-030`–`032`) | `document_batch_deep_copies_a_read_only_page` (a reader copies a page with its checklist, entries, and table row: every copy mirrors its source's direct grants, the reader owns and can write none of them, and the reader's updates to the page and the list are stored) and `document_batch_refuses_a_creation_under_a_read_only_copy` in [`src/controller/tests.rs`](../../src/controller/tests.rs), run against the in-memory adapters |
| Deep page duplication (`FR-DOC-011`) | [`deepClone.test.ts`](../../web/src/lib/collab/deepClone.test.ts) plans the page, its checklist entries, a pasted list with its entries, and the row document made for its table, and leaves linked pages, a view of another page's pasted list, and a row document made for another table shared; verified in the running app: duplicating such a page sends one `ApplyDocumentBatch`, and ticking, renaming, and editing the copy's entries and row leaves the original unchanged after a reload |
| Access checks around content updates (`FR-COLLAB-019`, `FR-COLLAB-004`) | `a_content_update_makes_no_subscriber_check_access_again` and `a_burst_of_edits_checks_write_access_once_per_window` (one batch check for the documents of the connection whose two-second window passed) and `a_write_check_covers_a_bounded_batch_of_due_documents` (at most 256, writable ones and the longest unchecked first) in [`src/controller/tests.rs`](../../src/controller/tests.rs); the multi-session stress run in DR-0053 |
| Offline download a link level at a time (`FR-SYNC-042`) | [`offline.svelte.test.ts`](../../web/src/lib/app/core/offline.svelte.test.ts): a page, its checklist list and table rows, then the list's entries, each level requested together and released together, the next level only after the whole level arrived; a level of 300 requested 256 then 44 |
| Offline settings explicit-rule list (`FR-SYNC-045`) | [`SettingsPage.test.ts`](../../web/src/lib/components/app/SettingsPage.test.ts) and [`offline.svelte.test.ts`](../../web/src/lib/app/core/offline.svelte.test.ts): Settings → Offline omits default `Rotate` (`auto`) pages and the workspace index from the page list, displaying only `Always keep` (`pinned`) and `Never cache` (`excluded`) pages while keeping cached count and storage totals intact |
| Offline precaching and lazy route resilience (`FR-SYNC-047`) | [`swAssets.test.ts`](../../web/src/lib/api/swAssets.test.ts) (bounded-concurrency precaching with retry, manifest validation/version matching, install failure on uncached required assets, `.mjs` manifest inclusion, versioned staged replacement shell and manifest promotion on activate without clobbering the active shell, `/sw-assets.json` fetch bypass, HTML fallback rejection on `/assets/*`, `ignoreVary` matching, and `ENSURE_CACHED` cache repair); [`appUpdate.svelte.test.ts`](../../web/src/lib/app/core/appUpdate.svelte.test.ts) (offline `vite:preloadError` leaves default unprevented and online recovery triggers `ENSURE_CACHED`); [`lazyComponent.svelte.test.ts`](../../web/src/lib/utils/lazyComponent.svelte.test.ts) (speculative preload, active load failure/undefined-module guard, and retry); [`LazyRouteFallback.test.ts`](../../web/src/lib/components/app/LazyRouteFallback.test.ts) (centered `ViewLayout` fallback with isolated `role="status"` message, online/offline copy, and Retry/Back actions); [`SettingsPage.test.ts`](../../web/src/lib/components/app/SettingsPage.test.ts) (non-admin `users`/`plugins` tab fallback) |
| Offline storage upgrades (`FR-SYNC-034`) | the upgrade, `stale`, and `blocked` cases of [`offline.test.ts`](../../web/src/lib/api/offline.test.ts) and the reload warning in [`connection.svelte.test.ts`](../../web/src/lib/app/core/connection.svelte.test.ts) |
| Offline pages and trash (`FR-SYNC-019`–`023`) | the trash cases of the "documents made offline" suite in [`workspaceSocket.test.ts`](../../web/src/lib/api/workspaceSocket.test.ts); `core_imports_a_workspace_whose_relations_include_a_system_grant` (also `FR-SYNC-033`) in [`crates/planrs-wasm/src/workspace_core/tests.rs`](../../crates/planrs-wasm/src/workspace_core/tests.rs); verified in the running app with the network cut: a page created, a page duplicated with its entries, a page trashed, a page trashed online restored, and a trash-then-restore pair, all visible in a second session after reconnecting |
| Rich text parsed in linear time (`NFR-RELIABILITY-032`, DR-0068) | In [`crates/planrs-richtext/tests/linear.rs`](../../crates/planrs-richtext/tests/linear.rs), with no clock read, so nothing can flake: `parsing_work_is_linear_in_the_input` (the parser counts its work: every token, every byte it passes over, every frame of its stack it looks at, every byte of marks it copies onto a run, every attribute it types, and the `conform` and depth walk of its depth check; for long text with character references, many sibling blocks, many runs at the deepest level allowed, many runs under 64 nested marks, many attributes, a document malformed at its very end, literal text, references that never end, and one link over many runs, the work each added byte costs is the same from 700 to 1,400 repetitions as from 1,400 to 11,200, and never more than 64 per byte); `a_mark_copied_onto_runs_past_the_budget_is_refused` (a 128 KB link over 20,000 runs is refused within its work bound, the parser no longer copying marks past the budget); `the_canonical_form_fits_the_size_limit_and_reads_back` (what parses has a canonical form within the size limit that reads back as the value, and a mark over runs that elements part is spelled once); `diffing_work_is_linear_in_what_it_reads` (the diff's counted work is linear for a link removed from many runs, a long link over a long run, one changed character, one changed block, and bold over alternate words); `formatting_many_words_at_the_size_limit_is_linear` (the edits of bold over alternate words, up to a value at the size limit, are addressed and performed in linear counted work); `a_large_mark_of_one_stored_run_is_read_once` (a 100 KB link of one stored run is read once against many new runs); and `input_over_the_size_limit_is_not_parsed_at_all`; with `adversarial_inputs_stay_within_their_bounds` in [`crates/planrs-richtext/tests/robustness.rs`](../../crates/planrs-richtext/tests/robustness.rs) (depth, list item chains, mark nesting, long attribute values, large character references, and many blocks at and past their bounds stay within a linear work bound) |
| Stored values accepted with DR-0068 package 5 step 5d-2 (`FR-COLLAB-043`–`046`, `FR-COLLAB-049`–`050`, `FR-COLLAB-052`, `FR-COLLAB-060`, `FR-COLLAB-063`–`064`, `NFR-RELIABILITY-031`) | The crate's tests named in the row below, through the core's WASM build in [`richTextFixtures.test.ts`](../../web/src/lib/api/richTextFixtures.test.ts), now against the editor's own schema; [`formatConformance.test.ts`](../../web/src/lib/editor/formatConformance.test.ts) (every canonical value fixture loads as its stored tree and binds writing nothing; commands, input rules, paste, and re-sync leave a canonical tree checked by `is_canonical_v1`, `FR-COLLAB-043`); [`formatSchema.test.ts`](../../web/src/lib/editor/formatSchema.test.ts) (the schema names only the format's names, no `--<hash>` mark key, constraints lenient on read and checked where the editor writes) and [`formatWriteCheck.ts`](../../web/src/lib/editor/formatWriteCheck.ts) run on every editor transaction in both Vitest suites (`web/src/test/setup.ts`, `web/src/test/browser-setup.ts`, throwing on misfits under tests and repairing + logging in the app); [`crates/planrs-crdt/src/tests/labels.rs`](../../crates/planrs-crdt/src/tests/labels.rs) (`a_label_is_read_from_the_labels_root_only`, `a_label_written_as_a_field_is_written_over_the_label`, `an_automation_writes_plain_text_over_a_rich_label`, `FR-COLLAB-044`, `FR-COLLAB-049`) |
| Stored values, proposed or landed earlier (`FR-COLLAB-047`–`048`, `053`–`056`, `058`–`059`, `061`–`062`, `NFR-RELIABILITY-033`–`039`; earlier packages for `FR-COLLAB-043`–`046`, `049`–`050`, `052`, `060`, `063`–`064`, `NFR-RELIABILITY-031`, DR-0068) | Tests to come with the record's packages (and `FR-COLLAB-051` withdrawn, legacy data is reseeded): the frozen fixtures under [`fixtures/rich-text/v1/`](../../fixtures/rich-text/v1/) and their manifest (landed with package 2: checked by `make spec-check` through `scripts/check-fixtures.sh`, append-only from package 5, and by [`crates/planrs-richtext/tests/fixtures.rs`](../../crates/planrs-richtext/tests/fixtures.rs), where every fixture reads as its tree, spells its canonical form and reads it back, is its stored JSON both ways, and is canonical v1 unless it holds unknown or misfit content; landed with package 3: the same fixtures through the core's WASM build in [`richTextFixtures.test.ts`](../../web/src/lib/api/richTextFixtures.test.ts), which gives the native goldens, its canonical form byte for byte, and a value's ProseMirror JSON passing the editor's schema in package 5); landed with package 4a, the bridge between Yrs and the tree, [`crates/planrs-crdt/src/rich_text_bridge.rs`](../../crates/planrs-crdt/src/rich_text_bridge.rs) (`read`, strict or tolerant as `Embeds` says; `write_edits`, `write_tree`, and `write_plain`, each checked whole before its first change; used by checklist labels in package 5): in [`crates/planrs-crdt/src/rich_text_bridge/tests.rs`](../../crates/planrs-crdt/src/rich_text_bridge/tests.rs), `every_fixture_stored_in_yrs_reads_as_its_tree` (each fixture's stored shape written into a Yrs root, a body's `section`, or a label's `doc` as its metadata says), `a_value_nested_past_127_levels_is_not_read`, `an_embed_or_a_foreign_child_is_a_misfit` (an attribute holding a shared type among them), `a_strict_read_refuses_a_text_holding_anything_but_strings`, `a_mark_whose_value_reads_as_null_is_no_mark`, `numbers_read_as_javascript_holds_them`, `a_hostile_tree_is_read_without_recursion` (10,000 nested elements and a value 1,000 arrays deep on a 256 KiB stack), `every_value_fixture_round_trips_through_a_written_tree`, `edits_are_performed_as_on_the_tree`, `plain_text_over_rich_text_keeps_what_it_does_not_change` (`FR-COLLAB-049`), `an_update_is_proportional_to_the_change` (evidence-in-waiting of `FR-COLLAB-048`), `a_refused_write_leaves_nothing_pending` (edits worked out against another tree refused as stale among them), `a_value_an_update_cannot_carry_is_kept_but_never_reinserted`, `a_unit_of_unknown_depth_takes_no_insert`, and `concurrent_writes_merge`; the unit, round-trip, and seeded never-panic tests of the crate `planrs-richtext` (landed with package 1: [`crates/planrs-richtext/tests/`](../../crates/planrs-richtext/tests/) `format.rs`, `read.rs`, `diff.rs`, and `robustness.rs`), with XML and ProseMirror JSON input naming unknown elements, attributes, and marks (`FR-COLLAB-045`–`046`, `FR-COLLAB-049`–`050`, `FR-COLLAB-052`, `FR-COLLAB-063`–`064`, `NFR-RELIABILITY-031`); a Repair of a misfit section and of a misfit label in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) (`FR-COLLAB-053`); value-root reader tests in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) over items under a header of another kind, paths the order list does not name, order elements that are no string or hold a bad escape, a header holding `value` read by its items (`FR-COLLAB-079`), a new header over stale items, and a seeded generator of arbitrary keys and order elements, and a write sweeping dead and repeated order elements (`FR-COLLAB-054`–`056`, `FR-COLLAB-058`–`059`, `NFR-RELIABILITY-036`); a plain-text write over a mention's label (`FR-COLLAB-060`); diffs of 5,000-item lists past the edit cap, and the byte budget of 100 items removed and moved (`NFR-RELIABILITY-037`–`039`); tests in [`crates/planrs-crdt/src/lib.rs`](../../crates/planrs-crdt/src/lib.rs) that two copies adding and changing different items of one list or dictionary merge, that a whole-value write equal to the stored one makes no update and one item changed makes an update bounded by it, that 1,000 edits of one item and 100 items added and removed keep the encoded size bounded, and that a document's roots stay two for any number of values (`FR-COLLAB-047`–`048`, `NFR-RELIABILITY-033`–`035`); `RichTextEditor.roots.collab.test.ts` (labels in one root with no field copy, `FR-COLLAB-044`; a body only in its root with no record copy and no fill, `FR-COLLAB-061`); and a block whose record holds only an HTML copy read as empty (`FR-COLLAB-062`, package 8) |
| A `ref`'s `path` and the references read with it (`FR-COLLAB-069`, `FR-COLLAB-077`, DR-0068) | In [`crates/planrs-richtext/tests/fixtures.rs`](../../crates/planrs-richtext/tests/fixtures.rs): `the_ref_fixtures_carry_their_paths` over the frozen fixtures `atom-ref-path` (a `ref` to a property with and without `path`), `atom-ref-path-escaped`, `atom-ref-path-malformed` (stored as written), `atom-ref-path-limits` (32 segments, 33, and a trailing `~`, stored as written), `atom-ref-path-without-property`, and `tolerated-ref-path-empty` (an empty one absent), each also read, spelled, and stored both ways by the round-trip tests over every fixture, and `names_json_is_the_vocabulary` (`names.json` lists `path` and states that `property` holds a property id) (`FR-COLLAB-069`); in [`crates/planrs-richtext/tests/read.rs`](../../crates/planrs-richtext/tests/read.rs): `a_path_is_stored_as_written_and_spelled_in_every_form` (canonical XML, ProseMirror JSON, and the stored shape both ways; an empty one absent) (`FR-COLLAB-069`), and `references_carry_each_distinct_path_once` (two refs to two keys of one property are two references, two to one key one, the whole property a third) (`FR-COLLAB-077`) |
| Properties by id (`FR-COLLAB-065`–`067`, `FR-COLLAB-070`–`074`, `NFR-RELIABILITY-040`–`041`, accepted with DR-0068 package 6a-3c; proposed: `FR-COLLAB-075`–`076`, `FR-COLLAB-078`, a `ref` by id, with package 6a-4, and `FR-COLLAB-079`, a header holding `value`, with package 6) | Accepted with package 6a-3c (2026-12-05), which declares a page from its row wherever a copy of it is built, on the server (`PAGES_BY_ID` on) and in the browser ([`pageDeclaration.ts`](../../web/src/lib/api/pageDeclaration.ts)), and moves the properties table to ids ([`pageProperties.svelte.test.ts`](../../web/src/lib/app/page/pageProperties.svelte.test.ts), "the properties of a page read by id": a create in one update under its derived id, `FR-COLLAB-066`, `FR-COLLAB-072`; a rename keeping the id, `FR-COLLAB-070`; an entry with no name shown by its id, `FR-COLLAB-067`; a removal, `FR-COLLAB-073`); the evidence below, landed with packages 6a-2 to 6a-3b, now holds for every page. The crate's reading of a `path` landed with package 2 ([`read.rs`](../../crates/planrs-richtext/tests/read.rs): `a_path_names_dictionary_keys_or_no_value`, `a_path_is_read_only_beside_a_property`); the requirements are accepted with the resolution of package 6a. Package 6a, in [`crates/planrs-crdt/src/property_ids.rs`](../../crates/planrs-crdt/src/property_ids.rs): the layout of a created property (`FR-COLLAB-065`) and of a renamed one, whose update holds only its names entry (`FR-COLLAB-070`) and does not grow over a large value (`NFR-RELIABILITY-040`); the derived-id function against its frozen fixture, a create beside a taken id (a renamed property, a tombstone, an entry readers skip) drawing another (`FR-COLLAB-066`); a create as one update (`FR-COLLAB-072`); a removal as one update leaving a tombstone, and a removal merged with a concurrent rename, with a concurrent value edit, and with both (`FR-COLLAB-071`, `FR-COLLAB-073`); a seeded generator of names entries of any shape, `created` NaN, infinite, negative, a string, or a BigInt among them (`FR-COLLAB-067`, `FR-COLLAB-074`); a `ref` resolved by id through a rename (`FR-COLLAB-075`), paths well-formed and malformed (no leading `/`, `~2`, a `~i` segment, 33 segments) (`FR-COLLAB-076`), and a `path` without `property` (`FR-COLLAB-078`); a header holding `value` read by its items (`FR-COLLAB-079`); reading and projecting 1,000 properties in counted work (`NFR-RELIABILITY-041`). Package 6a-2 landed the core, which nothing calls until 6a-3, so these stay proposed: [`crates/planrs-crdt/src/property_ids.rs`](../../crates/planrs-crdt/src/property_ids.rs) (the names root `map:property-names`, `trim_property_name`, `derived_property_id` under the namespace `3bc97b97-d2d8-5c47-b0c6-48f98cb33459`, `create_property`, `rename_property`, `set_property_value`, `remove_property_by_id` with the `p/<id>/` removal marked for package 6, `properties_by_id`, `project_by_name`), its WASM exports in [`crates/planrs-wasm/src/crdt.rs`](../../crates/planrs-wasm/src/crdt.rs); in [`crates/planrs-crdt/src/property_ids/tests.rs`](../../crates/planrs-crdt/src/property_ids/tests.rs): `a_create_writes_its_names_entry_and_its_value_in_one_update` (`FR-COLLAB-065`, `FR-COLLAB-072`), `a_names_root_change_is_a_change_of_the_properties` (the root registered and live on the server, `FR-COLLAB-065`), `a_random_id_that_cannot_be_drawn_is_an_error`, `derived_ids_match_the_frozen_vectors`, `a_name_is_trimmed_of_white_space_and_the_byte_order_mark_and_never_normalized`, `a_create_beside_an_entry_readers_skip_draws_a_random_id`, `a_create_under_a_renamed_propertys_first_name_makes_another_property`, and `a_create_after_a_removal_makes_a_new_property` (`FR-COLLAB-066`), `a_names_entry_is_read_tolerantly`, `a_created_stored_as_a_bigint_reads_as_its_number_only_when_a_number_holds_it`, `a_javascript_clock_that_is_no_time_stores_no_created`, and `a_seeded_generator_of_names_entries_never_stops_the_core` (nested shared types among the entries and values) (`FR-COLLAB-067`, `FR-COLLAB-074`), `a_rename_writes_only_its_names_entry_and_keeps_created` (`FR-COLLAB-070`), `a_rename_update_does_not_grow_with_the_value` (`NFR-RELIABILITY-040`), `only_a_property_both_roots_hold_under_its_id_is_read`, `a_removal_leaves_a_tombstone_and_deletes_the_value_in_one_update`, `a_removal_meeting_a_rename_and_a_value_edit_from_one_device_follows_client_order`, `a_removal_meeting_a_rename_and_a_value_edit_from_two_devices_follows_the_renamers_order`, and `a_create_meeting_a_concurrent_removal_follows_client_order` (`FR-COLLAB-071`, `FR-COLLAB-073`), `reading_and_projecting_a_thousand_properties_takes_linear_work` (the read linear, the listing's order a sort's comparisons counted beside it; `NFR-RELIABILITY-041`); in [`crates/planrs-crdt/tests/conflicts.rs`](../../crates/planrs-crdt/tests/conflicts.rs): `a_removal_meeting_a_concurrent_rename_keeps_the_property_removed`, `a_removal_meeting_a_concurrent_value_edit_keeps_the_property_removed`, and `a_removal_meeting_a_rename_and_a_value_edit_from_one_device_ends_one_of_two_ways` (`FR-COLLAB-071`, `FR-COLLAB-073`). Package 6a-3a landed the core's page mode, dark until a loader declares a page (6a-3b, 6a-3c), so these stay proposed: `declare_page` and `reads_properties_by_id` in `property_ids.rs`, the readers by name through the projection, a rename and a removal told as changes by name (`FR-COLLAB-070`), and the `take_properties_changed` flag read by the browser's workspace core, which rebuilds a row's properties only when they changed; `a_declared_page_reads_by_name_through_the_counted_projection` (`NFR-RELIABILITY-041`) and `a_declared_page_tells_its_changes_by_name` in [`crates/planrs-crdt/src/property_ids/tests.rs`](../../crates/planrs-crdt/src/property_ids/tests.rs), `a_property_removed_leaves_the_row`, `a_rebuilt_row_keeps_the_keys_only_the_row_holds`, `a_rebuilt_row_keeps_a_blobs_keys_only_for_a_blob`, and `an_import_makes_the_next_update_rebuild_the_row` (`FR-SYNC-003`, live now) in [`crates/planrs-wasm/src/workspace_core/tests.rs`](../../crates/planrs-wasm/src/workspace_core/tests.rs) |
| Sharing | Specs linked in the capability map |
| Static asset caching and pre-compression (`FR-API-008`–`010`) | `api_responses_are_never_stored_by_the_browser`, `static_assets_and_shell_carry_the_expected_cache_control`, and `precompressed_frontend_assets_are_negotiated_by_accept_encoding` in [`src/controller/tests.rs`](../../src/controller/tests.rs) (`src/controller/tests/static_assets.rs`) |
| Observability and OTLP correlation (`NFR-OBS-001`–`005`, DR-0088) | [`src/telemetry.rs`](../../src/telemetry.rs) tests (route template labeling, query secret redaction, OTLP protocol parser, `traceresponse` and `Server-Timing` response headers); [`src/controller/graphql.rs`](../../src/controller/graphql.rs) (`graphql_operation_name_is_extracted_without_variables`); [`src/controller/tests/tracing.rs`](../../src/controller/tests/tracing.rs) (WebSocket root spans, message variant `kind` and `document_id`, awareness/relay filtering); ephemeral receiver & aspect query engine tests in [`web/scripts/agent-otel.test.ts`](../../web/scripts/agent-otel.test.ts) and [`scripts/agent-otel.test.sh`](../../scripts/agent-otel.test.sh) |
| Deployment | [`README.md`](../../README.md), [`Makefile`](../../Makefile), `.gitea/workflows/ci.yml` |

## Known drift (2026-12-01)

The following behavior does not yet satisfy the requirement above. Treat the
requirement as authoritative and fix the code, not the requirement. Add a
regression test with the requirement ID when fixing.

- `NFR-RELIABILITY-001` — the PostgreSQL suites
  (`tests/postgres_repository.rs`, `tests/postgres_document_batch.rs`, and the
  authz conformance suite) skip unless `PLANRS_TEST_DATABASE_URL`
  (`AUTHZ_POSTGRES_URL` for authz) names a database. The CI job provides one;
  a local `make check` still skips them without it.
- Detailed requirement-ID specs for the remaining editor content, block content,
  search, and the WebSocket protocol are still missing; see the gap register in
  [`README.md`](README.md).
- The pre-release database baseline is recreated rather than migrated across
  development data models; revisit before the first production release.
