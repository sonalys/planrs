# Sidebar Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: sidebar selection, keyboard focus and movement, drag-and-drop
movement, manual ordering, drop feedback, the empty-folder row layout, and the
footer's sync indicator.

Implemented by: `Sidebar.svelte` (shell, search, page rows, trash panel, and
resizer), `SidebarFolderRow.svelte` (folder rows, collapse toggle, icon button,
inline rename, and drag targets), `SidebarFooter.svelte` (user profile trigger,
connection/sync indicator, signed-in actions, and guest appearance toggle),
`sidebarKeyboard.ts` (`Ctrl+[` focus entry/return, Escape/focusout handling,
and tree arrow-key helpers), the sidebar orchestration in
`web/src/lib/app/` (`workspaceTree.svelte.ts`, `sidebarSelection.svelte.ts`,
`sidebarActions.svelte.ts`, `sidebarDrag.svelte.ts`), `AppSidebar.svelte`, and
the ordering model in `indexTree.ts` / `folders.ts`. The name field of a
rename or a new folder: `InlineForm.svelte` and `.inline-input` in
`web/src/app.css`. The sync indicator:
`syncProgress.svelte.ts` (dot or ring, and the ring's fill),
`connection.svelte.ts` (counting unsent changes as they change), the change
notice in `offline.ts` / `workspaceQueue.ts`, `SidebarFooter.svelte`, and
`.connection-dot` in `web/src/app.css`.

Related specs: [indexTree.spec.md](../../models/workspace/indexTree.spec.md) (persisted
page order), [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-ACCESS`), and [ShareDialog.spec.md](../auth/ShareDialog.spec.md)
for the folder dialog actions.

## Actors

- **Admin** — may drag folders, pages, and reorder them.
- **Member** — may drag pages they can write.
- **Guest** — may select and navigate but not drag.

## Functional requirements

### Selection

- **FR-SIDEBAR-001** A plain click on a page or folder shall navigate to that
  entry and clear multi-selection.
- **FR-SIDEBAR-002** Ctrl/Cmd-click shall toggle the clicked entry in the
  current multi-selection.
- **FR-SIDEBAR-003** Shift-click shall select the contiguous range from the
  previous anchor to the clicked entry.
- **FR-SIDEBAR-004** Ctrl/Cmd+A inside the page list shall select every visible
  page and every visible folder.
- **FR-SIDEBAR-005** Starting a drag on an entry that is part of the current
  multi-selection shall drag the whole selection.
- **FR-SIDEBAR-006** The selection toolbar shall remain available while the
  toolbar itself has focus.
- **FR-SIDEBAR-009** Starting a drag on an entry outside the current
  multi-selection shall drag only that entry.
- **FR-SIDEBAR-015** Starting a drag shall not change the sidebar
  multi-selection.
- **FR-SIDEBAR-063** The sidebar shall mark the page the app is showing as the
  current page, visually and for assistive technology.
- **FR-SIDEBAR-064** While the settings page is shown, the sidebar shall mark no
  page as current.

### Exiting multi-selection

- **FR-SIDEBAR-010** Pressing Escape while the sidebar has focus shall clear
  multi-selection.
- **FR-SIDEBAR-011** Pressing Escape elsewhere in the application shall clear a
  sidebar multi-selection after higher-priority overlays have handled Escape.
- **FR-SIDEBAR-012** When focus leaves the sidebar, the system shall clear
  multi-selection.
- **FR-SIDEBAR-013** Moving focus into a context menu, dialog, or the selection
  toolbar shall **not** clear selection, because those surfaces act on it.
- **FR-SIDEBAR-014** Closing the mobile sidebar through its close button or
  backdrop shall clear multi-selection.

### Keyboard

- **FR-SIDEBAR-076** When a member presses Ctrl+[ outside the sidebar, the
  system shall move focus to the current page's row in the
  sidebar (else the selected folder's row, else the first row), opening the
  sidebar first on a narrow screen. When the member presses Ctrl+[ inside
  the sidebar, or Escape there with nothing multi-selected, the system shall
  return focus, with the caret, to where it was before (else to the page
  text) and close a narrow screen's sidebar. The sidebar toggle shall name
  the shortcut.
- **FR-SIDEBAR-077** While focus is on a page or folder row, ArrowDown and
  ArrowUp shall move focus to the next and previous shown row, Home and End
  to the first and last, and Enter shall open the row as a click does
  (`FR-SIDEBAR-001`).
- **FR-SIDEBAR-078** While focus is on a folder row with pages or folders in
  it, ArrowRight shall expand the folder when it is collapsed and ArrowLeft
  shall collapse it when it is expanded.

### Drag movement

- **FR-SIDEBAR-020** Dragging a page onto the middle of a folder row shall move
  the page into that folder.
- **FR-SIDEBAR-021** Dragging a folder onto the middle of another folder row
  shall nest the folder under the target and append it as the last child.
- **FR-SIDEBAR-022** Dragging folders onto the Pages header shall move them to
  the top level.
- **FR-SIDEBAR-023** A folder shall never be moved into itself or one of its
  descendants.
- **FR-SIDEBAR-024** Dragging pages onto a page shall move them before or after
  the target page according to the pointer position.
- **FR-SIDEBAR-025** Dragging pages onto a page in another folder shall first
  move them into that folder, then insert them at the requested position.
- **FR-SIDEBAR-026** Dropping a group onto one of its own members shall be a
  no-op.
- **FR-SIDEBAR-027** A page dropped on one of its own position neighbours shall
  be a no-op.

### Reordering folders

- **FR-SIDEBAR-030** Dragging a folder near the top edge of a folder row shall
  insert the dragged folder before the target among its siblings.
- **FR-SIDEBAR-031** Dragging a folder near the bottom edge of a folder row
  shall insert the dragged folder after the target among its siblings.
- **FR-SIDEBAR-032** Dragging the middle of a folder row shall nest rather than
  reorder.
- **FR-SIDEBAR-033** Multi-folder drags shall preserve the folders' current
  visual order.
- **FR-SIDEBAR-034** Folder order shall be persisted by the workspace-index
  `nodes`/`children` array order.

### Reordering pages

- **FR-SIDEBAR-040** Dragging a page near the top of another page row shall
  insert it before that page.
- **FR-SIDEBAR-041** Dragging a page near the bottom of another page row shall
  insert it after that page.
- **FR-SIDEBAR-042** Page order shall be persisted on the matching index node's
  `order` array.
- **FR-SIDEBAR-043** Pages listed in `order` shall render in that order; pages
  not listed shall follow in descending `updated_at` order.
- **FR-SIDEBAR-044** Changing page order shall be treated as a tree structure
  change and shall re-resolve the sidebar.

### Drop feedback

- **FR-SIDEBAR-050** While a folder or page can be inserted before a row, the
  row shall show a horizontal insertion line above it.
- **FR-SIDEBAR-051** While a folder or page can be inserted after a row, the
  row shall show a horizontal insertion line below it.
- **FR-SIDEBAR-052** While an entry can be dropped inside a folder, the folder
  row shall show the existing accent highlight.
- **FR-SIDEBAR-053** Drop feedback shall clear when the drag ends, is cancelled,
  or dropped.

### Row layout

- **FR-SIDEBAR-060** The collapse button and the empty-folder spacer shall use
  the same display, flex basis, width, minimum width, and height.
- **FR-SIDEBAR-061** A folder with no visible pages or children shall reserve
  the collapse-control width so its icon and title stay horizontally aligned
  with folders that have a collapse chevron.
- **FR-SIDEBAR-065** The folder collapse button and sidebar row leading-emoji
  buttons (`FR-SIDEBAR-089`) shall each offer a pointer target of at least 24
  by 24 CSS pixels without changing where the chevron, emoji, and title sit in
  the row.
- **FR-SIDEBAR-079** While a page or folder is being renamed in the sidebar,
  its name field shall span the width of the page list without the row's
  indent, at any depth, so the rename never makes the page list scroll
  sideways.
- **FR-SIDEBAR-080** While a new folder is being named in the sidebar, its
  name field shall stand at the indent of the folder's place and take the
  free width of its row, and shall never by its own width make the page
  list scroll sideways.
- **FR-SIDEBAR-081** A new folder being named deeper than the sidebar is
  wide shall make the page list scroll sideways, as the rows around it do,
  with its name field at least eight characters wide.
- **FR-SIDEBAR-082** When naming a page or folder in the sidebar ends, the
  page list shall return to the sideways scroll it had when the naming
  began.
- **FR-SIDEBAR-062** When the sidebar uses a synthetic public folder without a
  page filter, the system shall list only standalone pages and shall omit
  checklist items and pages created only to back a table row.

### Trash and guest footer

- **FR-SIDEBAR-083** When no member is signed in, the sidebar shall hide the
  trash section and its restore actions, and the app shall not request trashed
  documents and shall clear any in-memory trash list.
- **FR-SIDEBAR-084** The sidebar trash list shall include only standalone
  trashed pages (omitting child documents placed under a parent page such as
  table rows or checklist entries) and shall show a trashed page's restore
  button only when the signed-in member has write access to that page.
- **FR-SIDEBAR-085** While no member is signed in, the sidebar footer shall
  offer a two-state appearance toggle that switches to the opposite of the
  currently rendered color scheme and removes the stored override when
  returning to the system color scheme.
- **FR-SIDEBAR-086** The sidebar trash toggle, user row avatar, and footer
  menu actions shall share a uniform leading icon slot so the avatar center,
  menu icon centers, and row labels align vertically.
- **FR-SIDEBAR-087** The sidebar shall not render a standalone "New page"
  action button above the search bar; page creation remains available from the
  folder landing and context menus.
- **FR-SIDEBAR-088** When the sidebar footer connection status popover opens,
  its horizontal position shall stay within the viewport and never clip past
  the left edge even when the sidebar is resized narrower than the popover, and
  it shall dismiss when focus leaves the control or the user clicks outside it.
- **FR-SIDEBAR-089** (DR-0101) When a sidebar folder row (for workspace admins)
  or page row (for signed-in writers of a non-trashed page) begins with an
  emoji grapheme in its title, the sidebar shall render that leading emoji as a
  non-nested sibling native `<button>` (`>= 24×24` CSS pixel pointer target per
  `FR-SIDEBAR-065`) whose click opens the emoji drawer anchored to that button
  without navigating, selecting, or entering inline rename; viewers, guests,
  non-admins on folders, and rows whose title has no leading emoji shall render
  no emoji trigger button.
- **FR-SIDEBAR-090** (DR-0101) Creating a new folder in the sidebar shall
  pre-fill the inline input with `"📁 "` and place the caret at the end (with
  no separate icon element) so typing appends immediately and Backspace removes
  the emoji; renaming a folder shall edit its full `name` string (including any
  leading emoji) in `InlineForm` with IME-safe `Enter` submission.

### Sync indicator

The indicator sits beside the member's name in the sidebar footer and opens
the connection popover. "Unsent changes" are the ones the popover counts:
page edits, image uploads and image references, pages created or moved to or
from the trash, property changes, and access changes made on this device that
the server has not stored yet.

- **FR-SIDEBAR-066** With no ring showing (FR-SIDEBAR-067), the indicator
  shall be a filled dot, in the online colour while connected and in the
  muted colour while connecting or offline.
- **FR-SIDEBAR-067** While connected, when unsent changes have been waiting
  for 400 milliseconds, the indicator shall become a hollow ring one and a
  half times the dot's diameter.
- **FR-SIDEBAR-068** The ring shall fill clockwise from the top in proportion
  to the changes sent since the device last had none waiting, out of those
  sent plus those still waiting; a change queued while the ring shows shall
  add to the changes still waiting.
- **FR-SIDEBAR-069** When the last unsent change is sent while the ring
  shows, the ring shall fill completely and then shrink back into the filled
  dot.
- **FR-SIDEBAR-070** Unsent changes that are all sent within 400 milliseconds
  of the first of them being queued shall leave the dot unchanged.
- **FR-SIDEBAR-071** While connecting or offline, the indicator shall be the
  dot of FR-SIDEBAR-066 whatever is waiting; when the connection returns with
  changes still waiting, FR-SIDEBAR-067 shall apply from that moment, counting
  progress from the changes then waiting.
- **FR-SIDEBAR-072** When the member prefers reduced motion, the indicator
  shall change between dot and ring, and the ring's fill shall change, without
  an animated transition.
- **FR-SIDEBAR-073** The indicator's accessible name shall state the
  connection state and the number of unsent changes, kept current while the
  popover is closed, including changes queued or sent by the device's other
  tabs.
- **FR-SIDEBAR-074** The connection popover's status shall show a new number
  of unsent changes once that number has held for one second, so a run of
  changes is announced once; on opening, the popover shall show the number
  last counted.
- **FR-SIDEBAR-075** When the device's storage cannot be read, the indicator,
  its accessible name, and the popover shall keep what they last showed
  rather than report that everything is synced.

## Acceptance criteria

- `web/src/lib/models/workspace/indexTree.test.ts` covers `order` parsing, validation, and
  structural comparison.
- `web/src/lib/models/workspace/folders.test.ts` covers manual page ordering before
  recency and appending unlisted pages. It also covers `FR-SIDEBAR-062`: a
  synthetic unfiltered public folder omits checklist items and table-owned rows.
- `FR-SIDEBAR-005` and `FR-SIDEBAR-009` — `sidebarDrag.test.ts` covers the drag
  ids for selected and unselected entries.
- `FR-SIDEBAR-015` — the drag starters in `sidebarDrag.svelte.ts` only assign the drag
  payload and leave selection state untouched.
- `FR-SIDEBAR-063` — `Sidebar.test.ts` asserts the current-page mark on the
  selected page row only.
- `FR-SIDEBAR-064` — `AppSidebar.svelte` passes no selected page to the sidebar while
  settings are open; verified in the running app.
- `FR-SIDEBAR-065` — verified in the running app: both buttons measure 24 by
  24 CSS pixels and the row geometry matches the previous layout.
- `FR-SIDEBAR-079`–`FR-SIDEBAR-082` — `Sidebar.browser.test.ts` renders the
  sidebar in a 254-pixel column with the app's styles and measures, in a
  real browser, that renaming a page or folder, shallow or deeply nested,
  shows the field across the list without the indent and without sideways
  scrolling; that naming a new folder keeps its indent, fills its row, and
  does not scroll; that a new folder nested deeper than the sidebar still
  scrolls it with room for eight characters in the field; and that a list
  scrolled sideways to a deep row is scrolled back there once its rename
  ends. The rename forms in `Sidebar.svelte` and `SidebarFolderRow.svelte`
  carry no indent, the
  `.inline-input` rule in `app.css` keeps the field's own width out of the
  row's minimum, and `InlineForm.svelte` restores the list's scroll.
- `FR-SIDEBAR-066`–`FR-SIDEBAR-071` — `syncProgress.svelte.test.ts` covers the
  dot, the ring after 400 ms, no ring for changes sent sooner, the fill share
  with changes queued meanwhile, the full ring before it shrinks, the next run
  starting empty, a count that is not a number, and the dot while offline
  with a fresh count on reconnect; its app cases follow a queued image upload
  from the ring back to the dot, run the watch as an effect through a lost
  and returned connection, stop counting once the watch is cleaned up, and
  count again, less often while the count holds, what changed without a
  notice. `Sidebar.test.ts` covers the dot's connection colour and the ring's
  class and fill. Verified in the running app: queued changes open the ring,
  which fills as they are sent and shrinks back into the dot; offline it
  stays the grey dot, and the ring starts empty once the connection returns.
- `FR-SIDEBAR-072` — `.connection-dot` in `web/src/app.css` sets its shape and
  fill transitions only under `prefers-reduced-motion: no-preference`;
  verified in the running app.
- `FR-SIDEBAR-073` — `Sidebar.test.ts` covers the indicator's accessible name;
  `syncProgress.svelte.test.ts` covers the count kept current with the popover
  closed and every change heard while a count runs, and `offline.test.ts`
  ("the unsent change notice") covers the notice every queue gives when it
  changes. The other tabs hear it over a `BroadcastChannel`
  (`notifyUnsentChange` in `offline.ts`).
- `FR-SIDEBAR-074` — `syncProgress.svelte.test.ts` ("lets the popover status
  settle before it changes").
- `FR-SIDEBAR-075` — `syncProgress.svelte.test.ts` ("keeps what it showed
  when the device storage cannot be read").
- `FR-SIDEBAR-076` — `Sidebar.test.ts` presses Ctrl+[ with the caret in a
  page text outside the sidebar: focus moves to the current page's row;
  Ctrl+[ again returns focus and the caret; on a narrow screen the shortcut
  opens and closes the drawer; Escape with nothing selected goes back, and
  with a multi-selection only clears it; the shortcut does nothing while the
  sidebar is hidden. `Topbar.svelte` names the shortcut on the toggle.
  Running app: Ctrl+[ from the page text focuses "Feature tour" in the
  sidebar and returns with the caret where it was, wide and in a 390-pixel
  frame, where it also opens the drawer after it has slid in far enough to
  take focus, closes the contents drawer, and returns to the page text when
  it came from a contents entry that has since closed.
- `FR-SIDEBAR-077`, `FR-SIDEBAR-078` — `Sidebar.test.ts` and
  `sidebarKeyboard.test.ts` move with
  ArrowUp, ArrowDown, Home, and End over the shown rows, skipping rows of a
  collapsed folder, open a page with Enter, and expand and collapse a
  folder with ArrowRight and ArrowLeft.
- `FR-SIDEBAR-083`, `FR-SIDEBAR-084`, `FR-SIDEBAR-085` — `Sidebar.test.ts`
  asserts the trash section is absent for guests, restore buttons show only for
  writable trashed pages, and the guest footer appearance toggle switches
  schemes and reverts to system; `trash.svelte.test.ts` asserts `loadTrash`
  skips server queries and clears state for guests, filters out child documents
  with a `parent` property, and computes per-page restore permission.
- `FR-SIDEBAR-086` — `Sidebar.browser.test.ts` renders the sidebar with the
  app's styles and measures that the trash icon, user avatar, and footer action
  icons share the same horizontal center and that their labels align on the
  same left edge for both signed-in and guest views.
- `FR-SIDEBAR-087` — `Sidebar.test.ts` asserts that the sidebar renders no
  standalone "New page" button.
- `FR-SIDEBAR-088` — `Sidebar.browser.test.ts` opens the connection status
  popover in a narrow sidebar (`180px`) and verifies its left edge remains
  non-negative inside the viewport without clipping, and dismisses when blurred
  or clicked outside.
- `FR-SIDEBAR-089`, `FR-SIDEBAR-090` — `Sidebar.test.ts`,
  `Sidebar.browser.test.ts`, and `InlineForm.test.ts` verify clickable leading
  emoji buttons on writable folder and page rows (non-nested DOM, `>= 24×24`
  pointer target, stopPropagation without navigating/renaming), read-only and
  no-emoji omission, `"📁 "` pre-fill with caret at end for new folders, full
  folder name inline rename, and IME-safe Enter handling.
- Other sidebar selection and drag requirements are exercised through the
  sidebar orchestration in `web/src/lib/app/` and the folder tree tests; browser-only
  pointer behavior remains covered by the existing browser test suite.

## Out of scope

- Folder access and share-dialog behavior: [ShareDialog.spec.md](../auth/ShareDialog.spec.md).
- Index document persistence format: [indexTree.spec.md](../../models/workspace/indexTree.spec.md).
- Page content and editor behavior: product spec (`FR-DOC`).

## Open questions

- Should page and folder entries participate in one mixed manual order? The
  current model keeps pages before child folders, so entries are reorderable
  within their own kind.
