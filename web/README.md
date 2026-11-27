# planrs workspace

A Notion-like, one-page Vite + Svelte 5 + TypeScript front end for planrs.

## Page index and folders

Pages are ordinary planrs documents with `properties.content_type = "page"`.
The sidebar is driven by a **workspace-index** document, not by listing every
page directly.

The index document has a `tree` string section containing JSON:

```json
{
  "nodes": [
    {
      "name": "Workspace",
      "icon": "🏠",
      "filter": { "folder": "workspace" },
      "children": [
        {
          "name": "Projects",
          "icon": "🚀",
          "filter": { "folder": "workspace/projects" }
        }
      ]
    }
  ]
}
```

Each folder node must have a filter. The client fetches the active pages once
and evaluates every folder filter against each page’s properties, so the tree
costs one page query rather than one query per folder. These filters are
equivalent to server-side property queries, which the API also supports:

```graphql
query {
  documents(
    filterJson: "{\"folder\":\"workspace\",\"content_type\":\"page\"}"
  ) { items { id } }
}
```

A page appears under every folder whose filter it matches. The sidebar
deduplicates pages in tree order, so the first matching folder claims it.

When a page is created, it receives the active folder’s filter properties plus
`content_type=page`. For example, a page created while **Projects** is selected
gets `{"folder":"workspace/projects","content_type":"page"}`. A new page starts
with a single empty text section and no checklist.

After resolving the tree, the client fetches every active page. Pages that
match no folder filter are **orphaned** and are moved to the trash. This keeps
the index as the source of truth for which pages exist.

### Folder operations

Folder rows expose their actions in the context menu: create a sub-folder,
rename, change icon, and delete. Double-click a folder row to rename it inline;
leaving the rename input cancels the edit. New folders get a unique `folder`
filter key derived from the parent key and the folder name. Each folder also has
an optional `icon` in the index tree; click the folder emoji or use **Change
icon** in its context menu to pick one.

- Drag a page onto a folder to move it. The page’s properties are patched to
  the folder’s filter, and old filter keys that no longer apply are cleared.
- Drag a folder onto another folder to nest it, including its pages.
- Drop a folder on the **Pages** header to move it back to the top level.
- Dragging any item in a multi-selection moves the whole selection; folders are
  moved as subtrees and dropping a folder into itself or a descendant is a
  no-op.
- Deleting a folder removes its subtree. Pages that no longer match any folder
  filter are soft-deleted into the trash. The last root folder cannot be
  deleted.

The index tree is written back through the index document’s `tree` section, so
other tabs update live. The Dev tools tree editor remains available for bulk
edits.

### Folder view and breadcrumb

Clicking a folder opens a folder page instead of just highlighting it. The page
lists the folder’s direct subfolders as cards and all readable documents in
that folder, newest first. Opening a folder focuses its first document; Up/Down
move between the listed documents and Enter opens the focused one. Selecting a
card or document opens it, and **+ New page** creates a page in the open folder.
The topbar exposes the same share, copy-link, and delete actions as a document
page; copy uses the folder route and delete uses the folder confirmation flow.

The topbar breadcrumb mirrors the resolved index path, for example
**planrs / 🏠 Workspace / 🚀 Projects / 📊 Release tracker**. Folder crumbs are
clickable and reopen the folder page. Deep paths collapse their middle into an
ellipsis that expands inline. Every folder crumb also has a chevron menu listing
that folder’s documents, anchored below the chevron with a viewport-limited
height and scrolling. Copy buttons use the double-card icon; the chain icon is
reserved for relinking properties and view sources.

### Selection and bulk actions

- Ctrl/Cmd+click toggles an item, Shift+click selects a range, and Ctrl/Cmd+A
  selects every page and folder while focus is inside the sidebar tree. It does
  not select the page body.
- The selection toolbar can move selected pages to Trash, delete selected
  folders, duplicate the selection, or clear it. Duplicating a folder copies its
  subtree and pages into a sibling with a new filter key.
- Multiple selected items can be dragged together onto a folder or onto the
  **Pages** header.
- Destructive actions use an in-app confirmation dialog rather than the native
  browser prompt.

### Search and trash

- The sidebar search box filters the page tree in place as you type. Matching is
  fuzzy and covers page titles and folder names, keeps parent folders visible,
  and only considers pages the current session can read. It uses the local
  tree, cache, and auth model, so it works offline.
- **Trash** is a collapsible section at the bottom of the page tree, above the
  user/settings footer. Expanding it groups trashed pages by folder, shows
  when each page was deleted, and offers a one-click restore. Trashed pages can
  still be opened read-only from the panel.

### Renaming pages and context menus

- Double-click a page row to rename it inline, or choose **Rename page** from its
  context menu. Leaving the rename input cancels the edit.
- Page renames are written into the page’s reserved `properties` CRDT map, so the sidebar
  and any open tab update without opening the page.
- Right-click a page, a folder, a multi-selection, or the **Pages** header for
  a context menu. Every action has an icon; rename is the first entry, and
  share and delete actions sit at the bottom of the menu. Page and folder icons
  can be changed from the context menu with a searchable emoji picker; a page
  icon is the leading emoji in its name. Options are context-sensitive: for
  example,
  **New subfolder** is hidden while a subfolder input is already open there,
  and **Delete folder** is hidden
  for the last root folder.

### Why folders are not documents

Folders live in the single `workspace-index` document, not as one document per
folder. A page stores only a stable filter key such as
`folder: "workspace/projects"`; its display name and position live in the index
tree.

That means:

- Renaming or moving a folder writes **one** CRDT update to the index document
  and leaves every page untouched. The sidebar updates the folder name from the
  index event without fetching pages again.
- Moving a page writes its properties once (the page’s content document is not
  touched).
- Resolving the sidebar costs one active-pages query, followed by client-side
  filter evaluation for every folder.
- Deleting a folder is the exception: pages that no longer match any folder are
  soft-deleted into the trash, because they are now orphaned.

Adding folder documents and storing a reference on each page would not improve
rename cost; it would add one document and one WebSocket per folder and require
resolving folder documents to render names.

## Trash

Deleting is a soft delete:

```graphql
mutation { deleteDocument(id: "<page-uuid>") }
query {
  documents(
    filterJson: "{\"content_type\":\"page\"}"
    trashed: true
  ) { items { id title deletedAt } }
}
mutation { restoreDocument(id: "<page-uuid>") { id deletedAt } }
```

Trashed pages disappear from the tree and reject new updates. The **Trash**
button in the sidebar shows them with their deletion date and a Restore action.
The backend permanently purges trashed pages 30 days after deletion.

Restoring a page makes it visible in the sidebar again only if its properties
match a folder filter. Pages without a folder remain in the workspace page index
and can still be referenced or opened directly.

## Page template

Each page uses this immutable shape:

| Section | Type |
|---|---|
| `checklist` | array of page references |
| `scratch` | string (used by dev-tools stress tests) |

Page properties are not a shaped section. They live in a reserved `properties`
CRDT map at the document root, so each property is an independent map entry and
concurrent or offline edits merge per key. The page name is the `title`
property, including its leading emoji. There is no separate page icon section;
the page icon is the emoji at the start of the name. Changing the icon replaces
that prefix.

The page’s property table is collapsible from its **Properties** header. The
open/closed state is a single global preference, so collapsing it on one page
collapses it everywhere and survives reloads.

Page section layout is independent of the shape:

- `page_sections` is a reserved CRDT map keyed by section id. Each value is a
  generic section object.
- `page_section_order` is a CRDT array of section ids. Its index is the visual
  position.
- The snapshot combines both into a `page_sections` vector for the UI.
- Editing a section updates one map entry; reordering moves an id in the order
  array; adding or removing a section updates both.
- Section ids are client-generated UUIDv7 values. User, document, section,
  column, and local table-row ids use distinct branded TypeScript types.
- Sections have no title metadata. The UI derives a generic label from the
  section kind.
- The CRDT layer does not enumerate section kinds. `text`, `checklist`,
  `view`, and `table` are front-end interpretations for now.
- A page link is a typed reference property, not a special section.

The initial text section stores its HTML in the section value and mirrors edits
through a Yjs `XmlFragment` keyed by the section id. The checklist section is an
array of page references. Entries can be local checklist pages or a source
page's checklist entries.

`content_type`, `folder`, and `parent` are not stored in that map. They are
structural metadata outside the CRDT, so folder moves and permission checks stay
server-authoritative. All other properties can be changed while offline and
sync with the document CRDT.

Each checklist entry is a page reference with its own label and checked
property mapping:

```json
{
  "$ref": "<page-uuid>",
  "properties": {
    "label": "title",
    "done": "done"
  }
}
```

Property paths resolve first in the referenced page’s `properties` map, then in
its shaped sections (for legacy checklist-item documents). New checklist pages
are ordinary `content_type: page` documents with `title` and `done` properties
and a `parent`; they do not need a folder or a sidebar entry to be referenced.
**+ Add** shows an inline draft row and only creates that page document once the
draft label is non-empty; leaving the draft empty discards it without creating a
page. The pencil on each row opens the entry editor for that item; the `#` action
beside **+ Add** opens the same editor for a new entry. The document field is a
searchable dropdown. Choose a readable page, then pick the label and checked
properties (or create a boolean property) to add it. The editor floats above
its anchor when there is not enough room below. Removing an entry added from an
existing page does not delete that page.
Drag an entry by its handle to reorder it, or focus the handle and press
Alt+↑/↓. Reordering writes only the page’s reference array, not the referenced
pages.

A view can also source another page’s checklist or table. Adding a View block
with `/view` and choosing a source renders the same block as the original,
including its title editor and rows. Checklist views keep using the checklist
reference annotation for compatibility. Table views store the link on the view
section:

```json
{"id":"<section-uuid>","type":"view","view":{"$ref":"<source-page-uuid>","section":"table"}}
```

A chain action in the block gutter reopens the source picker; the picker reads
the selected document and offers only the section types it actually has.
Choosing **Unlink** returns the view to local entries. Checklist
add/remove/reorder operations route back to the source section, using each
entry’s own property mapping. Table views render the source table read-only with
the same TanStack model and formatting.

A table is another generic `page_sections` entry. Columns are simple
definitions without sources. A row is identified by a `$ref` that is either a
linked page document or a local `local-row:<uuid>` key. Document-less local rows
are created immediately; a page document is only created when **New page** is
used from a cell’s link panel. There is no implicit row-title column; add a
document column (an empty `path`) or a property column if you want the row page
name or another attribute visible:

```json
{
  "columns": [{ "id": "<column-uuid>", "name": "Status", "type": "string" }],
  "rows": [{ "$ref": "<row-key>" }],
  "cells": {
    "<row-key>|<column-uuid>": {
      "$ref": "<page-uuid>",
      "path": "Status"
    }
  }
}
```

Each cell independently links the attribute it displays, so one row can surface
properties from several documents. An empty `path` and the `title` property both
render as a page reference to the source document; clicking the reference text
opens the document, while clicking elsewhere in the cell does not navigate.
`/table` adds a table block with a ghost column header (`+`) and a ghost row
(`+ New row`). Hovering a column header reveals a `+` handle on its right edge
to insert a column at that position; the trailing ghost `+` appends a column.
The ghost column header spans the whole header and its body cells hold the
per-row delete action on hover. Clicking a column header edits only its label
and type. Clicking an empty cell opens the same searchable page picker and
property picker used by checklist entries. Selecting a property links it;
leaving the property empty links the selected document itself. Property links
open the value editor inline, while document, `title`, and reference properties
render as page references. Clicking a linked value cell edits it; clicking
reference text opens the document; the chain icon re-links or unlinks the cell.
**+ New row** appends a document-less row immediately, so no empty page is
created while you decide what to put in it. The cell link panel offers **New
page** for a row that needs its own page; that page is created on demand and
turns the row into a page-backed row. Linked rows keep their existing pages when
removed, and pages created for a row are deleted with it. The front end uses
TanStack Table for the table model and renders headers and cells with Svelte
snippets.

The page section vector can be reordered by dragging a section handle or with
Alt+↑/↓. Reordering only moves the section id in `page_section_order`; section
contents are untouched. Adding a section writes its map entry and inserts its id
at the requested index. Removing it deletes both.

A **Contents** tab on the top-right lists the page’s heading sections. It is
docked to the main column below the topbar, so it stays visible while scrolling
and skips the scrollbar, and its list scrolls internally. Opening it pulls the
vertical tab left and reveals a flat, full-height panel to its right instead of
leaving the tab at the viewport edge. On desktop the panel shrinks the page
column; below the sidebar breakpoint it becomes an overlay with a backdrop and
closes after choosing an entry. The open/closed preference is shared across
documents. ToC entries update the page URL with a section focus, and arriving
from a section or ToC link briefly highlights the targeted block.

Hovering a page section reveals a `+` button at the end of its left-side drag
lane. It opens a local draft below that section. Typing plain text and pressing
Enter creates a text section; typing `/` at the beginning of the draft opens a
section-type menu for Text, Heading 1–3 (`/h1`, `/h2`, `/h3`), Checklist, View,
or Table. Choosing View replaces a local checklist block with a view block. The
view renders the same block as its source, with a chain action in the right
gutter to pick another checklist or table source. Nothing is written to the
page until the draft is committed, so cancelling the draft creates nothing.

Text sections are generic id/value entries in the `page_sections` map. Each
section ID is stable and sections are addressed by that ID directly. Sections
can be reordered or removed the same way. Section actions live behind a 3-dot
button in the right gutter; the button is always visible on touch and narrow
layouts, and opening it reveals a menu that stays put until an action is chosen,
the button is tapped again, or the user clicks elsewhere. Deleting a built-in
section removes it from the order after confirmation, while an empty text or
heading section deletes immediately. A page always keeps at least one section:
clearing the last text section leaves it in place as the page minimum, and
removing any other final section replaces it with an empty text section.

Headings are their own `heading` page sections with plain-text values and an
H1/H2/H3 level. They are edited with a single-line field, not the rich-text
editor. A compact menu inside the heading block shows the current level and
expands on hover to switch between H1, H2, and H3. Rich-text text sections no
longer support heading formatting. Checklist and table blocks do not have a
mandatory title: add a heading section above them when a visible title is
wanted.

Pressing Enter at the very end of a text or heading section creates a new text
section below it; Shift+Enter never does. Text and heading blocks therefore show
only the drag handle. Typing `/` at the start of a text section opens the same
section-type menu directly in the block: choosing a command removes the slash
query and inserts the chosen section after the text block, and a text block that
held only the command is removed afterwards.

Up/Down arrows move to the previous/next section when the caret is on the first
or last line of a text or heading section. Checklist labels move between
adjacent checklist entries first, falling back to the adjacent page section at
the ends. Table cells move to the cell above/below in the same column, falling
back to the adjacent section at the first/last row. Shift+Enter inserts a hard
line break in checklist labels and multiline table text cells; plain Enter
commits the entry or cell.

A page link is now a typed `reference` property, for example
`{"type":"reference","value":{"$ref":"<page-uuid>"}}`. The properties table
opens the target directly, so no special linked-page section or link card is
required.

Each page listed in the sidebar also keeps a lightweight section subscription for
`properties`. Renaming a page or changing its leading emoji in one browser tab
updates the sidebar in every other tab, even when that page is not open there.
The page context menu opens a searchable emoji picker.

### Properties table

Each page shows a table of CRDT-backed properties, including the page `title`.
Writable pages can add a property, choose its type, edit its value, and delete
it. Supported types are `string`, `url`, `reference` (another document),
`user` (a workspace member), `integer`, `float`, `date`, `list`, `dict`, and
`coordinates` (`lat, lng`). Reference values use a document picker and user
values use the workspace member directory. Lists expand into child rows with a
single shared item type. Dictionaries expand into editable entries whose values
are themselves typed properties, so dictionaries and lists can nest recursively.
Structural metadata such as `folder` and `content_type` is not shown in this
table and remains server-managed.

The document picker can reference a property directly. Nested dictionary
values appear as dot paths such as `meta.color` and are shown as
`Property · meta › color` in the picker. References carry
`property`/`properties` alongside `$ref`, subscribe to the target’s `properties`
section, and update their inline label when the value changes.

The first text section is a generic entry in `page_sections`. It is
edited with a lazily-loaded TipTap editor, stored as HTML in the section value,
and mirrored into the Yjs `XmlFragment` keyed by the section id. Formatting
controls appear as a floating bubble
menu when text is selected, including inline marks, lists, quotes,
code, a text-color palette, and link editing with separate label and URL
inputs. Headings are separate page sections, so rich text does not offer heading
formatting. Typing `#` opens a document picker, then a table picker for the chosen
document’s textual sections and properties. The selection is inserted as an
inline document reference. Typing `@` opens the workspace member picker and
inserts an inline user mention; the `@me` alias resolves to the signed-in
user. Mentions store the user id and render the current username, so renaming
a user updates every mention after the directory refreshes. Outgoing references
are extracted from the rendered rich text at runtime; they are not stored as a
page property. Referenced
sections keep live section subscriptions, so their inline labels update when the
target document section changes. Nested references inside referenced rich text
are resolved and subscribed recursively, with cycle and depth guards to prevent
infinite update loops. Pasting a URL, email address, or phone number creates a link
(`https://`, `mailto:`, or `tel:` respectively). Hovering a link shows the
target URL and a pointer cursor; clicking opens it in a new tab.

Folder icons are stored on the folder node in the workspace index tree, so
changing one writes only the index document and updates every connected tab.

### Live rich-text collaboration

Rich-text sections are backed by Yjs `XmlFragment`s in the page document:
`<section-id>` for generic text sections and `checklist:<item-id>` for checklist
item labels. TipTap uses the `Collaboration`
extension bound to that fragment, so concurrent typing merges at the character
level instead of replacing the whole HTML string. Existing HTML/property values
are imported into an empty fragment once, guarded by a collaborative seed
claim, so opening two tabs at the same time does not duplicate legacy content.
The section value is still mirrored on blur for offline snapshots and
non-collaborative readers.

Cursors and selections use the Yjs awareness protocol. Each editor writes its
cursor to a section-specific awareness key (`cursor:<section-id>`,
`cursor:checklist:<item-id>`, etc.) and reads the same
key from every connected client. This lets several rich-text sections on one
page show independent remote cursors. Awareness user labels use the signed-in username. The server relays
awareness messages for the document; it does not persist them. Awareness
updates are discarded when a client disconnects or times out.

If the socket is offline, text edits still go through the normal Yjs update
queue and are replayed when the connection returns. Local updates are also
fanned out to other subscriptions in the tab and to other open tabs, so an
offline rename updates reference labels in other open pages immediately.
Awareness is re-sent and re-requested on reconnect.

The client opens a single physical WebSocket at `/api/ws` and multiplexes every
document subscription over it: the open page, workspace index, checklist item
documents, and reference labels. Subscriptions are refcounted per document and
mode; the hub keeps a small Yjs replica so a new subscriber can be served
without another full-state transfer. Binary frames carry the 16-byte document
id before the Yrs update or `YRSCHNK1` chunks.

### Sidebar layout

On desktop the sidebar has a resize handle on its right edge. Drag it, or focus
it and use ←/→ (Shift for larger steps), to resize between 200 and 520 px. The
width is stored in `localStorage` under `planrs:offline:sidebarWidth` and
restored on reload. Double-click the handle or press Home to reset it to 260 px.

Below 860 px the sidebar becomes an off-canvas drawer. The menu button in the
top bar opens it, and the backdrop, Escape key, close button, or selecting a
page/folder closes it. The page tree scrolls vertically and horizontally, so
deeply indented folders and long titles stay reachable instead of being clipped.

The sidebar footer shows the signed-in username, which is also the name shown
on collaboration cursors. Clicking a username — in the sidebar, page byline,
`@` mentions, presence list, share/user settings, or a `user` property — opens
that member’s profile at `#/u/<user-id>`. The profile loads two paginated
lists in parallel: **Recent activity** (documents they edited, newest touch and
update count) and **Created** (pages whose first update they authored). Both
lists only include pages that appear in the workspace index (a `folder`
property), so table rows and checklist child documents are skipped. Activity is
read from a per-member/per-page summary maintained with each update, so the
lists stay fast regardless of edit-history length. They also respect the
viewer’s access relations and load 20 rows at a time.
**Settings** opens a drawer with:

- **User** — change your username. It updates the sidebar, session, and live
  awareness identity immediately.
- **Users** — visible to admins only. List workspace users, add users, choose
  `admin` or `member` roles, edit usernames or reset passwords, and remove
  users. Removal is a soft delete: sessions are invalidated and the account
  disappears from login and listings, but the row, ownership, grants, and
  history are retained. You cannot remove your own user, change your own role,
  remove the last user, or demote/remove the last admin. `@` mentions and
  `user` property values resolve through the narrower workspace `users`
  GraphQL query, which includes admins and users with access to the workspace
  folder tree.

Pages and folders can be shared by admins. Use the Share button in the page top
bar, **Share page** in a page context menu, or **Share folder** in a folder
context menu. The dialog separates public and person-level grants:

- **Owner** shows the document author, who always keeps write access. The
  owner can transfer ownership to another member; a document always keeps an
  owner.
- **General access** chooses the public role: Restricted, anyone with the link
  can view or edit.
- **Role access** lists only roles that already have a grant, each editable or
  removable. Add a role from **Add role access** the same way as a person:
  choose who and the access level, then add. Admins are ordinary roles here;
  their workspace grants are inherited, not a hardcoded override.
- **Inherited from folders** shows read-only grants the object receives from
  its parent folder chain. Change those on the folder itself. A subject with a
  direct grant is not listed here, because the direct grant overrides whatever
  it would inherit.
- **People with direct access** shows only the explicit user grants for this
  object,
  including grants whose user is no longer in the cached member list, and lets
  each one be changed or removed.
- **Add people** searches the member directory by name after choosing the role
  to grant. The new grant appears in the direct list before saving.

Each direct grant can be set to:

- **Remove access** — remove the direct relation and fall back to inherited
  folder or parent access.
- **Can view** — read-only access.
- **Can edit** — read and write access.

Folder grants inherit to descendant folders and to pages with that folder
property. A direct grant on a page takes precedence over inherited folder or
parent access, so it can reduce or raise the effective role; removing the
direct grant falls back to inheritance. New pages created in a folder, and new
subfolders, automatically inherit those folder relations. Checklist documents
created by this frontend carry a `parent` document id and inherit the parent
page.

The page byline shows who created the page and who last updated it, using the
document update history. Active collaborators report awareness on the page and
appear as round avatars in the top bar. Their states expire automatically when
they disconnect.

Members see only readable documents in the sidebar. A viewer sees a
**Read-only** marker, cannot edit the title or rich text, and cannot add,
remove, or reorder sections. Checklist checkboxes are disabled when the item is
not writable. References to documents the viewer cannot read render as a blue
`[Redacted]` with an explanatory tooltip instead of the target's label.
Members can create pages only in folders where they have `editor` access.
Folder management and the Users settings tab are admin-only.

## Deep links and offline

The app uses hash routes so a deep link never depends on a server rewrite:

```text
#/                                  no folder or page selected
#/w/workspace                       the Workspace folder
#/w/workspace/projects              the Projects folder
#/w/workspace/projects/p/<page-id>  a page inside Projects
#/u/<user-id>                    a member profile
```

Clicking a page or folder writes the route with the History API. Refreshing
restores the same folder and page, and browser back/forward moves through the
visited pages. The last route is also cached in `localStorage`, so opening the
app at `/` restores the previous context.

The focused page section is part of the route too:

```text
#/w/workspace/projects/p/<page-id>/s/text
#/w/workspace/projects/p/<page-id>/s/<section-id>
#/w/workspace/projects/p/<page-id>/s/checklist%3A<item-id>
```

Focus changes use `replaceState`, so they do not fill history. Refreshing or
following a focused link restores the page and places the caret at the end of
that section. Each page section’s right-gutter action menu contains a clip
button that copies that section’s link and moves the current URL and focus to
it, next to the delete action. The clip button in the top bar copies the page
link without a focus segment and clears the section focus from the URL.

The app is local-first:

- A service worker caches the app shell and build assets. After one online
  load, the app and a deep link open with no network at all.
- Every document CRDT state received from the server is merged into IndexedDB.
  Pages, the workspace index, metadata, checklist items, and reference labels
  can all be read from that cache. Incoming updates are applied to the UI first;
  full-state writes are coalesced in memory and flushed after a short delay or
  on page hide, so typing does not perform an IndexedDB read/write per
  keystroke. Pending local updates are still written eagerly.
- Linked documents are part of the offline cache even when they are not in the
  sidebar rotation. The app follows reference targets, inline rich-text links,
  view sources, checklist entries, and table rows/cells, downloads their state
  while online, and keeps them in the persisted access snapshot. Section
  subscriptions (reference labels, checklist items, and table cells) render
  the cached value after a short grace period when the transport is unreachable,
  then replace it with the server value when the socket reconnects.
- Edits made while disconnected are applied to the local CRDT and stored as
  pending Yrs updates. When sockets reconnect, the server state is merged with
  the pending updates and the queue is replayed. The server acknowledges each
  persisted update, and only then is the pending entry removed.
- Every local mutation goes through the WASM document: shaped sections use
  `setSection`, properties use `setProperty` / `removeProperty`, and page
  layout uses `setPageSection`, `insertPageSection`, `removePageSection`, and
  `movePageSection`, all guarded by `canWriteReference()` before the update is
  queued. The WASM property map itself rejects structural keys (`content_type`,
  `folder`, `parent`), which never enter the CRDT.
- Page layout lives outside the `properties` map: a `page_sections` map keyed by
  section id and a `page_section_order` array of ids. These queue and merge as
  ordinary Yjs updates but are not projected into the JSONB property column.
  User properties remain independent per-key entries; `content_type`, `folder`,
  and `parent` stay outside the CRDT.
- The cached session and page/folder metadata are used to boot the workspace
  immediately; the server is validated in the background and becomes the
  source of truth again as sockets reconnect.
- The signed-in role and the user’s access relations are cached and loaded
  into the WASM `WasmAccessControl` from the shared `planrs-auth` crate. Offline
  page filtering and read-only gating use the same relationship model as the
  API. Relation snapshots are pushed over the WebSocket on connect and whenever
  an admin changes a grant, so there is no polling loop.
- Pages rotate through an **offline cache of recently opened documents**.
  Opening a page moves it to the newest end of the rotation, and the oldest
  pages are evicted once the configured limit (default 30) is exceeded, so
  the pages you were just using stay available without an explicit download
  step. Pages with unsynced edits are never evicted. Each page can override the
  rotation with a per-page rule: **rotate** with recent pages (the default),
  **always keep** (pin it into the offline set and download it even when it is
  not recent), or **never cache** (exclude it and remove its cached copy once
  unsynced edits have reached the server; structural metadata may remain when
  an included descendant needs it to resolve inheritance). Rules can be set from the page
  toolbar’s offline menu, the page context menu, or the cached-page list in
  **Settings → Offline**. While disconnected only the effective offline set
  (and ancestors needed for inheritance) is exposed. The rotation, rules,
  relation snapshot, and document/ancestor metadata are persisted in an
  `offlineAccess` record so the WASM model can authorize reads and writes
  without a server. **Settings → Offline** also lists cached pages with their
  sizes, lets you change the rotation limit, remove individual copies, prune
  pages outside the rotation, or clear the offline cache. Clearing resets the
  per-page rules, keeps pages with unsynced edits, and keeps the workspace
  index.
- Workspace reads go through `WorkspaceClient` in
  `web/src/lib/workspaceSocket.ts`. The remote adapter posts GraphQL queries
  and mutations to `POST /api/graphql`; the local adapter executes the same schema
  in the unified WASM `WorkspaceCore`. UI code does not branch on
  online/offline.
- The unified core composes Yrs CRDT documents, the GlueSQL portable SQL
  projection, the ReBAC access model, and Juniper. It is seeded from cached
  documents/relations, its bincode snapshot is stored in IndexedDB, and it is
  restored on reload. A TypeScript cache fallback is kept for browsers where
  the core cannot initialize. The service worker precaches the main WASM binary
  so the core is available offline.
- Share relation changes work offline too. They are applied optimistically and
  stored in a last-writer-wins outbox (`workspaceMutations`), coalesced per
  `subject/object` tuple, then replayed through the same socket on reconnect.
  The server validates each edit; rejected edits are dropped and the
  authoritative relation snapshot replaces the optimistic state. The last
  server snapshot for each shared object is cached, and the member list is
  cached too, so an offline share dialog still lists the people and grants it
  last saw. If there is no cached snapshot yet, the dialog says so instead of
  presenting an empty list as if every grant had been removed.
- A salted device-local credential verifier is created by the WASM core after
  an online login. If the network is unavailable, the cached user can sign
  in with the last verified password and open the cached workspace. The API
  still enforces the real session and ReBAC tuples on every request when the
  server is reachable.
- Public share links open without an user while the API is reachable. Guests
  get only the public pages, never the workspace index, and cannot manage users
  or sharing. An unavailable link always shows the same message whether the
  page is unreadable or missing. Relation changes can be made offline: they enter
  the last-writer-wins outbox, update the local WASM model optimistically, and
  are validated by the server when the connection returns. The authoritative
  snapshot then replaces the optimistic state. Storing the relation set itself
  in a shared CRDT access document remains the next step.

The connection dot in the sidebar footer is orange while a page is operating
from the offline cache. Operations that allocate or remove server documents
(creating a page or checklist item, deleting/restoring pages, emptying the
trash, and duplicating) still need a connection; they show a short notice
instead of pretending to succeed. Editing existing content, reordering blocks
and checklist entries, editing titles and text sections, and folder tree changes
(admins) work offline.

## Run it

The container image builds the frontend and serves it from the API process, so
the workspace and the `/api` routes share one origin:

```sh
make up-build
```

Open <http://localhost:3000> and log in with the bootstrap user printed in the
server log.

For frontend development, start the backend with `docker compose up --build` and
then start Vite:

```sh
cd web
bun install
bun run dev
```

Open <http://localhost:5173>. The Vite proxy forwards `/api` to
`127.0.0.1:3000`, including the `/api/ws` upgrade, so the session cookie stays on
one origin and no CORS configuration is needed. The backend sets a `Secure`
cookie, which browsers accept on `localhost`.

`public/sw.js` is registered on load. Online requests stay network-first so
development is never stale; after assets have been fetched once they are
available from the cache when the network or local servers are down. A
production build also emits `sw-assets.json` so lazy chunks (including the
rich-text editor) are precached on install.

Log in with the bootstrap user printed in the server log, or any user
already in the development database.

### Storybook and interaction tests

Storybook covers the menus and editors whose touch behavior differs from a
normal click:

```sh
cd web
bun run storybook       # http://localhost:6006
bun run build:storybook # static site in storybook-static/
bun run test:browser    # real Chromium hit-testing tests
```

The browser tests use `@vitest/browser` with Playwright. They open menus,
assert that every option is rendered, and click options through the browser's
real hit testing so an overlapping backdrop, stale layer, or wrong z-index
fails the test instead of silently sending the click to another element.
Set `CHROMIUM_PATH` to choose a browser binary; otherwise the tests use
`/usr/bin/chromium-browser` or Playwright's bundled Chromium.

## First run

Server onboarding seeds the demo workspace when it creates the bootstrap admin,
including the index document and its pages. The client only creates an index
document as a fallback for a workspace that does not have one yet. The seeded
workspace contains:

- **Welcome to planrs** in `workspace`
- **Project hub** in `workspace/projects`, with a live checklist view sourced
  from **Launch checklist**
- **Feature tour** and **Launch checklist** in `workspace/projects`
- **Release tracker** in `workspace/projects`, with table rows backed by the
  launch and project pages and user-defined Title, Status, and Due columns; the
  Title cells link the row documents themselves, while Status and Due link
  their properties
- **Shared resources** in `workspace/resources`

The demo covers multiple text sections, a linked checklist view, a document-backed
table with per-cell property links, inline page and property references, all
property types, and folder-level sharing. The
Resources folder is public to anyone who has the link, so guests can open the
shared page but not workspace-only pages. The welcome page is selected on first
load.

The database uses one baseline migration; recreate the Postgres volume when
the pre-release schema changes instead of carrying legacy rows forward. The
client stores a data-version marker and drops older workspace caches once, then
reloads the workspace from the server. A unique partial index in PostgreSQL
allows exactly one active `workspace-index` document.

## Dev tools

The **Dev tools** button opens a drawer with:

- The page-index tree editor. Saving the JSON rewrites the index document’s
  `tree` section; the sidebar and orphan cleanup update from the resulting
  document event.
- A manual “Move orphans to trash” action.
- Section inspector with `defineShape`, `setSection`, `getSection`, `snapshot`, raw
  JSON validation samples, and the WASM snapshot.
- Subscription modes: unsubscribed binary stream, document events, and sections
  only.
- Live reference debugging and paginated event history.
- Stress checks using the hidden `scratch` section, including a 320 KiB update
  that exercises `YRSCHNK1` chunk reassembly in both directions.
- Protocol log with every JSON and binary frame.

Timing is informational: reconnecting proves persistence, not O(1) lookup
complexity.

## API properties

Document properties are created and changed through GraphQL:

```graphql
mutation {
  createDocument(
    propertiesJson: "{\"content_type\":\"page\",\"folder\":\"workspace/projects\"}"
  ) { id properties }
}

mutation {
  updateDocumentProperties(
    id: "<id>"
    propertiesJson: "{\"folder\":\"workspace/projects\"}"
  ) { id properties }
}
```

`documents(filterJson: "...")` matches string document properties. Properties
are stored in a JSONB column with a GIN index on the server and mirrored into
the local core's SQL projection. Page section layout is written through the
reserved CRDT `properties` map instead. `deleteDocument` soft-deletes into the
trash; `restoreDocument` restores it.

The workspace read path, document activity/history, document mutations, relation
mutations, `me`, and the user directory are served by `POST /api/graphql`. Login and
user administration remain REST; the legacy REST document/access routes were
removed.

## WASM package

The unified package lives in `src/wasm` and contains the CRDT document API, the
access model, and the `WorkspaceCore` storage/GraphQL engine. Rebuild it after
changing Rust code:

```sh
bun run build:wasm
```

It runs `cargo build --target wasm32-unknown-unknown --release` and
`wasm-bindgen --target web --typescript`. The service worker precaches the
binary for offline use. The installed `wasm-bindgen` must match the crate
version in `Cargo.lock` (currently 0.2.130).

## Checks

```sh
bun run check        # svelte-check + tsc, including unused locals/parameters
bun run lint         # Biome lint
bun run lint:dead    # Knip: unused files, exports, types, and dependencies
bun run test         # jsdom unit and component tests
bun run test:browser # Chromium menu open/select and z-index tests
bun run build
bun run build:storybook
```

`make verify` runs the full check set, the production web build, the browser
interaction tests, and the Storybook build.
