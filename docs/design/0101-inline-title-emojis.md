# DR-0101: Inline Title Emojis and Clickable Emoji Drawers

Status: accepted (2026-12-12)

## Context

Previously, planrs treated document and folder emojis asymmetrically as separate fields:

- **Folders** stored a separate `icon?: string` field on `FolderBlock` in the `workspace-index` CRDT (`indexTree.spec.md`), propagated it onto `IndexNode` and `ResolvedFolder`, passed `icon` separately into `Breadcrumb`, `InlineForm`, `SidebarFolderRow`, and `FolderView`, and always fabricated `'📁'` when absent.
- **Documents (pages)** stored the emoji inside `properties.title`, yet `PageTitle.svelte` split it out into a separate `<button class="page-icon">` outside `<input class="page-title-input">`, fabricated `'📄'` whenever absent, prevented editing/backspacing/copying/pasting the emoji inside the title field, reset cleared icons to `'📄'`, and `CanvasBlock` (`FR-CANVAS-212`) similarly hid leading emojis when editing linked titles.
- Clicking a leading emoji to open the emoji drawer worked on `PageTitle` and sidebar folder rows, did not work on `FolderView` headers or sidebar page rows, and could not truly remove an emoji.

Users want both document titles and folder titles to work identically: any emoji is simply part of the title string (not its own field), and clicking that leading emoji with write access pops the emoji drawer to change or remove it.

Related specs: [`indexTree.spec.md`](../../web/src/lib/models/workspace/indexTree.spec.md), [`Sidebar.spec.md`](../../web/src/lib/components/navigation/Sidebar.spec.md), [`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md), [`accessibility.spec.md`](../../web/src/lib/components/common/accessibility.spec.md), [`CanvasBlock.spec.md`](../../web/src/lib/components/canvas/CanvasBlock.spec.md), [`TableBlock.spec.md`](../../web/src/lib/components/table/TableBlock.spec.md), [`workspaceSeed.spec.md`](../../web/src/lib/app/workspace/workspaceSeed.spec.md). Amends [DR-0060](0060-document-schema.md).

## Decision

1. **Single title string for both documents and folders (no separate `icon` field).**
   - `FolderBlock`, `IndexNode`, `ResolvedFolder`, `FolderChange`, `PageTemplateOptions`, and demo `PageSpec` drop their `icon` property. A folder block in `workspace-index` `map:blocks` holds `{ id, type: 'folder', name, filter }`.
   - Seeded starter folders embed their emojis directly in `name`: `'🏠 Workspace'`, `'🚀 Projects'`, `'🌐 Resources'`, and synthetic public `'🌐 Shared pages'`. Demo pages embed their emojis directly in `title`.
   - Because workspaces reseed after this change (same model as DR-0098), no SQL migration or legacy CRDT patch shims are added and `WIRE_VERSION` stays at `8` (no CRDT root or rich-text vocabulary changes per `FR-WS-017`). `cachedIndexTree()` safely ignores any stray `icon` field if present in stale `localStorage` caches.
   - `workspaceChildKey(tree, name)` matches folder names ignoring any leading emoji (`stripLeadingEmoji`), so demo seeding continues finding `Projects` and `Resources` regardless of their emoji.

2. **Grapheme-cluster leading-emoji helpers (`pageModel.ts`) with no fabricated fallbacks.**
   - `leadingEmoji(value)` segments with `Intl.Segmenter(undefined, { granularity: 'grapheme' })` (fallback `Array.from`), accepting an emoji grapheme (ZWJ sequences, regional-indicator flags, skin tones, variation selectors, keycaps) while rejecting plain digits/punctuation, incomplete indicators, and explicit text-presentation (`\uFE0E`).
   - `splitTitleEmoji(value)` returns `{ emoji: string | null, separator: string, text: string }` — returning `emoji: null` when absent rather than fabricating `'📄'` or `'📁'`.
   - `setTitleEmoji(title, emoji)` replaces/prepends the leading emoji when non-empty and removes it (plus its immediately following whitespace) when empty (`''`).
   - `glueLeadingIcon()` in `tableCells.ts` reuses `splitTitleEmoji()` so all emoji grapheme classes stay glued to the first word with `\u00A0` in narrow table cells.

3. **Editable pre-filled starter emojis on creation, clean headers when absent.**
   - Creating a new page starts its title as `"📄 Untitled"` as ordinary editable text in `properties.title`; clearing a page title to blank commits plain `"Untitled"`.
   - Creating a new folder pre-fills the sidebar `InlineForm` input with `"📁 "` with the caret placed at the end (no separate icon element in `InlineForm`), so typing appends immediately and Backspace removes the emoji.
   - Titles without a leading emoji render cleanly as plain text with no placeholder icon or hover "Add emoji" chrome on page or folder headers; writers add an emoji by typing/pasting, typing `:` in `PageTitle`, or choosing **Add emoji** / **Change emoji** in the sidebar context menu.

4. **Clickable leading emoji drawer across all writable title surfaces.**
   - **Open page header (`PageTitle.svelte`)**: one unified `<input class="page-title-input" value={value}>` holds the full title string (preserving `DR-0085` arrow-key retracing, `pageHeaderFocus.ts`, `selectPageTitleText()`, selection, copy/paste, backspace, and IME-safe `Enter`). When `editable && leadingEmoji`, a geometry-synced transparent overlay `<button class="page-title-emoji-trigger">` positioned over `.page-title-emoji-mirror` (shifted by `-scrollLeft`, inactive when scrolled out of view or while a range selection is active) opens the emoji drawer on click or keyboard activation. Typing `:` at caret `0` opens the drawer for the leading emoji; typing `:` after whitespace mid-title opens the drawer in caret-insert mode (`showRemove={false}`).
   - **Folder header (`FolderView.svelte`)**: drops `.folder-view-icon` and `.folder-card-icon`. Renders a single `<h2>` where the leading emoji is a clickable `<button class="folder-view-emoji">` for workspace admins (`authState.isAdmin`), and static text otherwise. Folder renaming remains in the sidebar.
   - **Sidebar folder & page rows (`SidebarFolderRow.svelte`, `Sidebar.svelte`)**: when writable (`isAdmin` for folders; signed-in writer of a non-trashed page for pages) and the title starts with an emoji, render the leading emoji as a sibling native `<button class="sidebar-emoji-btn">` (`>= 24×24` CSS pixel pointer target per `FR-SIDEBAR-065`, strictly non-nested, stopping propagation on click/dblclick) that opens the emoji drawer without navigating, selecting, or starting rename.
   - **Read-only gating & remove safety**: read-only viewers, guests, non-admins on folders, and trashed/schema-blocked pages never render interactive emoji triggers. In `EmojiPickerHost.svelte`, **Remove emoji** is offered only when a leading emoji exists and removing it leaves a valid folder name (non-empty text for `FR-INDEX-015`). When removing the emoji unmounts the trigger button, `emojiDrawer` restores focus to its `fallbackOpener` (the title input or row) so focus never drops to `document.body` (`FR-ASSISTIVE-021`).
   - **Breadcrumbs & Canvas**: folder breadcrumbs pass `label: folder.name` with no `icon` (matching pages and automatically including folder emojis in `document.title`). Canvas shapes linked to a page `title` (`FR-CANVAS-245`, amending `FR-CANVAS-212`) edit the full title string directly.

## Consequences

- **Positive** — Documents and folders share one consistent data model, one grapheme parser, and one inline-emoji UX across headers, sidebar, breadcrumbs, tab titles, canvas links, and pickers; users can freely edit, copy, paste, or delete title emojis as text or swap/remove them with one click.
- **Negative** — Existing pre-DR-0101 `workspace-index` CRDT snapshots storing separate `FolderBlock.icon` values require a reseed to display starter folder emojis cleanly.
- **Invariants** —
  - No `icon` property exists on `FolderBlock`, `IndexNode`, `ResolvedFolder`, or `PageTemplateOptions` (`FR-INDEX-022`).
  - `splitTitleEmoji` never fabricates `'📄'` or `'📁'` when a title has no leading emoji (`FR-ASSISTIVE-021`).
  - Sidebar rows never nest `<button>` inside `<button>` (`FR-SIDEBAR-089`).
  - Removing a folder's emoji can never produce an empty folder `name` (`FR-INDEX-015`).
  - `PageTitle` keeps a single `.page-title-input` `HTMLInputElement` so `DR-0085` arrow-key retracing and `pageHeaderFocus.ts` remain invariant (`FR-SECTION-155`).
- **Follow-up** — None; verified by unit, browser, and live-preview checks.

## Alternatives considered

- **Keep `FolderBlock.icon` and add a `document.icon` property** — rejected; directly contradicts the user goal that the emoji is part of the title rather than its own field, and prevents selecting/copying/editing/deleting the emoji inline.
- **Read-time CRDT migration shim (`foldLegacyFolderName` + `icon: null` patch)** — not needed because the workspace reseeds after merge (like DR-0098), keeping the code and specs simpler with zero dead migration paths.
- **Click hit-testing inside `<input>` without a trigger `<button>`** — rejected; loses native keyboard focusability, `:focus-visible` ring, hover cursor/highlight, accessible name, and reliable opener focus return (`FR-ASSISTIVE-017`/`021`).

## Code anchors

- `web/src/lib/models/page/pageModel.ts`, `web/src/lib/models/page/pageTitle.ts` — grapheme leading-emoji parsing, replacement, and title commit/shortcut helpers.
- `web/src/lib/models/workspace/indexTree.ts`, `web/src/lib/models/workspace/folders.ts`, `web/src/lib/collab/indexDocument.ts` — icon-free `FolderBlock`/`IndexNode`/`ResolvedFolder` and emoji-agnostic `workspaceChildKey`.
- `web/src/lib/app/core/emojiDrawer.svelte.ts`, `web/src/lib/app/page/pageTitle.svelte.ts`, `web/src/lib/components/app/EmojiPickerHost.svelte` — emoji drawer targeting, fallback focus return, write-access gating, and caret-insert mode.
- `web/src/lib/components/page/PageTitle.svelte`, `web/src/lib/components/workspace/FolderView.svelte`, `web/src/lib/components/navigation/SidebarFolderRow.svelte`, `web/src/lib/components/navigation/Sidebar.svelte`, `web/src/lib/components/forms/InlineForm.svelte` — unified inline-emoji title rendering and clickable triggers.
- `web/src/lib/models/page/pageModel.test.ts`, `web/src/lib/models/page/titleHelpers.test.ts`, `web/src/lib/components/page/PageTitle.test.ts`, `web/src/lib/components/workspace/FolderView.test.ts`, `web/src/lib/components/navigation/Sidebar.test.ts`, `web/src/lib/components/navigation/Sidebar.browser.test.ts`, `web/src/lib/models/workspace/indexTree.test.ts`, `web/src/lib/collab/indexDocument.test.ts`, `web/src/lib/app/core/emojiDrawer.test.ts`, `web/src/lib/components/canvas/CanvasBlock.test.ts` — tests proving the invariants.
