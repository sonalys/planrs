# Specification index

Status: maintained (2026-11-30)

This is the entry point for every requirement question. Read the matching row,
then open only the spec section you need. Do not read the whole directory.
Known implementation gaps are listed under "Known drift" in
[`product.spec.md`](product.spec.md) and in the gap register below.

```sh
# List prefix, registry, and gap rows.
rg -n '^\| .*(FR-|NFR-)|^## ' docs/specs/README.md

# Find the owner of a requirement.
rg -n 'FR-SHARE-' docs/specs/README.md

# Find the spec for a file you are changing.
rg -n 'workspaceSocket\.ts|src/controller/router\.rs' docs/specs/README.md

# Read a spec's headings, then one requirement section.
rg -n '^## |^### ' web/src/lib/components/auth/ShareDialog.spec.md
```

Status vocabulary and writing rules live in [`../README.md`](../README.md).
Agent workflows for top-down and bottom-up questions live in
[`../../AGENTS.md`](../../AGENTS.md).

## Requirement prefixes

| Prefix | Scope | Owner |
| --- | --- | --- |
| `FR-WORKSPACE` | Setup, singleton workspace, folder keys, roles | [`product.spec.md`](product.spec.md) |
| `FR-AUTH` | Login, sessions, public principals, server enforcement | [`product.spec.md`](product.spec.md) |
| `FR-MEMBER` | Users, roles, invitations, soft deletion | [`product.spec.md`](product.spec.md) |
| `FR-DOC` | Document properties, content types, layout, persistence | [`product.spec.md`](product.spec.md) |
| `FR-TRASH` | Soft delete, restore, retention | [`product.spec.md`](product.spec.md) |
| `FR-ACCESS` | Relations, ownership, inheritance, admin grants | [`product.spec.md`](product.spec.md) |
| `FR-COLLAB` | WebSocket, subscriptions, write gating, awareness | [`product.spec.md`](product.spec.md) |
| `FR-PRESENCE` | Presence, carets, and touch text activation | [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md) |
| `FR-SYNC` | IndexedDB cache, offline parity, CRDT convergence | [`product.spec.md`](product.spec.md) |
| `FR-API` | Single origin, migrations, configuration | [`product.spec.md`](product.spec.md) |
| `FR-GRAPHQL` | Server relation GraphQL API | [`relations.spec.md`](../../src/controller/relations.spec.md) |
| `FR-SHARE` | Share dialog behavior | [`ShareDialog.spec.md`](../../web/src/lib/components/auth/ShareDialog.spec.md) |
| `FR-PROFILE` | Member profile and the own-profile account section | [`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md) |
| `FR-OIDC`, `NFR-OIDC` | OpenID Connect sign-in, identity links, group-to-role sync, sign-in screen redirect | [`oidc.spec.md`](../../src/controller/oidc.spec.md) |
| `FR-SESSION` | Signing out, an ended session keeping unsent changes, another account on the device | [`session.spec.md`](../../web/src/lib/app/session.spec.md) |
| `FR-ASSISTIVE` | Modal dialog focus and dismissal, signed-out form naming, button contrast | [`accessibility.spec.md`](../../web/src/lib/components/common/accessibility.spec.md) |
| `FR-SIDEBAR` | Sidebar selection, drag, reorder, layout | [`Sidebar.spec.md`](../../web/src/lib/components/navigation/Sidebar.spec.md) |
| `FR-DRAG` | Shared drag gesture and preview layer | [`touchDrag.spec.md`](../../web/src/lib/drag/touchDrag.spec.md) |
| `FR-SECTION` | Ordered opaque page blocks and opt-in single page root | [`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md) |
| `FR-LOADING` | Skeleton placeholders for loading block content | [`LoadingState.spec.md`](../../web/src/lib/components/page/LoadingState.spec.md) |
| `FR-CHECK` | Checklist entry read-only, selection, copy, cut, and paste | [`ChecklistBlock.spec.md`](../../web/src/lib/components/page/ChecklistBlock.spec.md) |
| `FR-BLOB`, `NFR-BLOB` | Blob upload, download, and references; blob documents; storage deduplicated by hash; retention | [`blobs.spec.md`](../../src/controller/blobs.spec.md) |
| `FR-IMAGE` | Image blocks: inserting, uploading, showing, and copying | [`ImageBlock.spec.md`](../../web/src/lib/components/page/ImageBlock.spec.md) |
| `FR-CANVAS` | Canvas block: objects as documents, drawing controls, linked properties, pointers, full screen | [`CanvasBlock.spec.md`](../../web/src/lib/components/canvas/CanvasBlock.spec.md) |
| `FR-PROP` | Property types, editing, list and dictionary editing, rendering, and table cells | [`properties.spec.md`](../../web/src/lib/models/properties.spec.md) |
| `FR-EDITOR` | Empty text section Backspace, headings, and selection formatting | [`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md) |
| `FR-SEED` | Empty-workspace state, the administrator's demo action, demo documents and access fixtures | [`workspaceSeed.spec.md`](../../web/src/lib/app/workspaceSeed.spec.md) |
| `FR-REL` | Relation transport, cache, offline outbox | [`workspaceSocket.spec.md`](../../web/src/lib/api/workspaceSocket.spec.md) |
| `FR-INDEX` | Workspace-index ordering fields | [`indexTree.spec.md`](../../web/src/lib/models/indexTree.spec.md) |
| `FR-NAV` | Hash routes and focused-place URL sync | [`router.spec.md`](../../web/src/lib/navigation/router.spec.md) |
| `NFR-RELIABILITY` | Durable persistence and recovery | [`product.spec.md`](product.spec.md) |
| `NFR-OBS` | Tracing, audit, session lifecycle | [`product.spec.md`](product.spec.md) |
| `NFR-COMPAT` | Remote/local parity and schema compatibility | [`product.spec.md`](product.spec.md) |
| `NFR-PRESENCE` | Ephemeral presence and caret retention | [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md) |
| `NFR-SEED` | Demo seeding only into an empty workspace, in one all-or-nothing batch | [`workspaceSeed.spec.md`](../../web/src/lib/app/workspaceSeed.spec.md) |
| `NFR-CANVAS` | One write per canvas gesture | [`CanvasBlock.spec.md`](../../web/src/lib/components/canvas/CanvasBlock.spec.md) |

Reserved for gap specs (do not reuse for another area): `FR-TABLE`,
`FR-WS`, `FR-OFFLINE`, `FR-SEARCH`,
`FR-AUTHZ`, `FR-STORE`. Each prefix has one primary
owner; a capability row may reference related prefixes. `FR-OFFLINE` is
reserved for storage and cleanup detail that refines `FR-SYNC`, and `FR-WS`
owns frame/acknowledgement protocol only while broad socket behavior stays in
`FR-COLLAB`.

## Spec registry

| Spec | Area | Prefixes | Status | Primary code anchors | Verification |
| --- | --- | --- | --- | --- | --- |
| [`product.spec.md`](product.spec.md) | Product-wide requirements | `FR-WORKSPACE`, `FR-AUTH`, `FR-MEMBER`, `FR-DOC`, `FR-TRASH`, `FR-ACCESS`, `FR-COLLAB`, `FR-SYNC`, `FR-API`, `NFR-*` | accepted | `src/controller/`, `src/ports/`, `src/adapters/`, `crates/planrs-auth/`, `crates/planrs-local-graphql/`, `web/src/lib/api/`, `web/src/lib/collab/updateBatcher.ts` | Router, repository, onboarding, ReBAC, socket, and offline suites; `updateBatcher.test.ts`; `web/scripts/check-unsafe-json.mjs`; see the verification table in the spec |
| [`relations.spec.md`](../../src/controller/relations.spec.md) | Server relation GraphQL API | `FR-GRAPHQL` | implemented | `src/controller/graphql.rs`, `src/controller/workspace.rs`, `src/ports/repository.rs`, `src/adapters/postgres.rs`, `crates/planrs-local-graphql/src/lib.rs` | `src/controller/tests.rs` relation tests; local GraphQL tests |
| [`ShareDialog.spec.md`](../../web/src/lib/components/auth/ShareDialog.spec.md) | Sharing UI | `FR-SHARE` | implemented | `ShareDialog.svelte`, `ShareOptions.svelte`, `share.svelte.ts`, `AppOverlays.svelte` | `ShareDialog.test.ts`, `workspaceSocket.test.ts`, router relation tests |
| [`oidc.spec.md`](../../src/controller/oidc.spec.md) | OpenID Connect sign-in: environment configuration, browser flow, accounts linked to provider identities, provider groups choosing the workspace role, and the sign-in screen's single sign-on action and auto-redirect | `FR-OIDC`, `NFR-OIDC` | implemented | `src/oidc.rs`, `src/controller/oidc.rs`, `src/ports/repository.rs`, `src/adapters/postgres.rs`, `src/adapters/memory.rs`, `migrations/202612020001_user_identities.sql`, `sso.ts`, `auth.svelte.ts`, `boot.ts`, `SignInScreen.svelte` | `src/oidc.rs` unit tests, `src/controller/oidc_tests.rs` (fake provider), `tests/postgres_repository.rs`, `sso.test.ts`, `AuthScreens.test.ts`; running-app check listed in the spec |
| [`session.spec.md`](../../web/src/lib/app/session.spec.md) | Session end on the device: signing out and clearing the device's workspace data, keeping unsent changes through an expired or revoked session until the same account signs in again, and another account signing in on the device | `FR-SESSION` | implemented | `session.svelte.ts`, `offline.ts`, `auth.svelte.ts`, `boot.ts`, `sso.ts`, `connection.svelte.ts`, `socket.ts`, `workspaceSocket.ts`, `pageProperties.svelte.ts`, `Sidebar.svelte`, `SettingsPage.svelte`, `SignInScreen.svelte`; server `src/controller/session.rs`, `ws_session.rs` | `session.svelte.test.ts`, `workspaceSocket.test.ts`, `offline.test.ts`, `socketReconnect.test.ts`, `client.test.ts`, `sso.test.ts`, `Sidebar.test.ts`, `SettingsPage.test.ts`, `AuthScreens.test.ts`, `src/controller/tests.rs`; running-app check listed in the spec |
| [`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md) | Member profile, and changing your own username and password from it | `FR-PROFILE` | implemented | `UserProfile.svelte`, `AccountSettings.svelte`, `SettingsPage.svelte`, `Sidebar.svelte`, `members.svelte.ts`, `auth.svelte.ts`, `App.svelte` | `UserProfile.test.ts`, `AccountSettings.test.ts`, `SettingsPage.test.ts`, `Sidebar.test.ts`; running-app check listed in the spec |
| [`accessibility.spec.md`](../../web/src/lib/components/common/accessibility.spec.md) | App shell accessibility | `FR-ASSISTIVE` | implemented | `modalDialog.ts`, `ConfirmDialog.svelte`, `ShareDialog.svelte`, `SetupScreen.svelte`, `InvitationScreen.svelte`, `authForm.ts`, `app.css` | `ConfirmDialog.test.ts`, `ShareDialog.test.ts`, `AuthScreens.test.ts`; running-app checks listed in the spec |
| [`Sidebar.spec.md`](../../web/src/lib/components/navigation/Sidebar.spec.md) | Sidebar interaction | `FR-SIDEBAR` | implemented | `Sidebar.svelte`, `AppSidebar.svelte`, `workspaceTree.svelte.ts`, `sidebarSelection.svelte.ts`, `sidebarActions.svelte.ts`, `sidebarDrag.svelte.ts`, `indexTree.ts` | `folders.test.ts`, `indexTree.test.ts`, browser sidebar suites |
| [`workspaceSocket.spec.md`](../../web/src/lib/api/workspaceSocket.spec.md) | Relation transport and offline queue | `FR-REL` | implemented | `workspaceSocket.ts`, `workspaceCore.ts`, `graphql.ts`, `workspaceQueue.ts` | `workspaceSocket.test.ts`, router relation tests, local GraphQL tests |
| [`indexTree.spec.md`](../../web/src/lib/models/indexTree.spec.md) | Workspace-index ordering | `FR-INDEX` | implemented | `indexTree.ts`, `folders.ts` | `indexTree.test.ts`, `folders.test.ts` |
| [`router.spec.md`](../../web/src/lib/navigation/router.spec.md) | Hash routes, focused-place URL sync, and tab title | `FR-NAV` | implemented | `router.ts`, `focusNavigation.ts`, `routing.svelte.ts` | `router.test.ts`, `focusNavigation.browser.test.ts` |
| [`properties.spec.md`](../../web/src/lib/models/properties.spec.md) | Typed properties (including colours, the colour field and its picker popup), boolean display/editing, focus indicators in the page properties table, list and dictionary editing, and table cell values | `FR-PROP` | implemented | `properties.ts`, `compoundValues.ts`, `colorSpace.ts`, `properties.spec.md` neighbours, `PageProperties.svelte`, `PropertyValueEditor.svelte`, `ListValueEditor.svelte`, `DictValueEditor.svelte`, `PropertyValueDisplay.svelte`, `ColorPicker.svelte`, `ColorField.svelte`, `ReferenceValuePicker.svelte`, `ReferencePicker.svelte`, `TableColumnEditorPanel.svelte`, `TableCellSetupPanel.svelte`, `tableCells.ts`, `pageProperties.svelte.ts`, `PageTableCell.svelte`, `PageViewTableCell.svelte` | `properties.test.ts`, `compoundValues.test.ts`, `colorSpace.test.ts`, `ColorPicker.test.ts`, `ColorField.browser.test.ts`, `PropertyValueDisplay.test.ts`, `PropertyValueEditor.test.ts`, `ListValueEditor.test.ts`, `ListValueEditor.browser.test.ts`, `DictValueEditor.test.ts`, `DictValueEditor.browser.test.ts`, `PageBlocks.test.ts`, `propertyTable.browser.test.ts`, `tableCells.test.ts`, `cellEditorSurface.test.ts`, `focusNavigation.browser.test.ts` |
| [`TableBlock.spec.md`](../../web/src/lib/components/table/TableBlock.spec.md) | Table row drag ordering, inline cell editing (focus, commit, cancel, invalid drafts, Tab), the cell editor surface for narrow cells, column widths remembered on the device, the column header menu and header drag, adding rows and columns, column names, keyboard reordering and navigation, wide-table layout, full-width tables with the row grip in the page margin, linked view cell focus, row-height cell fill, read-only table views, table/view cell references, which table a row document belongs to, which cells link to a page, which cells can be linked by hand, and changing a column type (convert, start empty, or unlink the rows) | `FR-TABLE` | implemented | `TableBlock.svelte`, `LocalTableView.svelte`, `LinkedTableView.svelte`, `ViewTableCell.svelte`, `TableColumnEditorPanel.svelte`, `TableColumnMenu.svelte`, `ColumnResizer.svelte`, `ViewTableBlock.svelte`, `PropertyValueDisplay.svelte`, `tableCells.ts`, `deepClone.ts`, `cellEditorSurface.ts`, `cellEditSaves.svelte.ts`, `columnResize.svelte.ts`, `columnWidths.ts`, `focusNavigation.ts`, `virtualSections.ts` (section host mounting), `PageSections.svelte`, `tableCells.svelte.ts`, `tableRows.svelte.ts`, `tableColumns.svelte.ts`, `tableData.svelte.ts`, `cellSetup.svelte.ts`, `PageTableCell.svelte`, `PageViewTableCell.svelte`, `PageTableColumnHeader.svelte`, `PageTableRowActions.svelte`, `PageTableAddColumn.svelte`, `PageTableColumnEditor.svelte`, `PageTableCellSetup.svelte`, `pageClipboard.ts`, `.table-cell`, `.table-cell-editor`, `.table-column-values`, `.data-table` and `.table-add-row` in `app.css` | `PropertyValueDisplay.test.ts`, `tableCells.test.ts`, `cellSetup.svelte.test.ts`, `tableColumns.svelte.test.ts`, `pageClipboard.test.ts`, `staleReferenceRedaction.test.ts`, `deepClone.test.ts`, `cellEditorSurface.test.ts`, `cellEditorSurface.browser.test.ts`, `cellEditSaves.test.ts`, `columnWidths.test.ts`, `LinkedTableView.test.ts`, `LocalTableView.test.ts`, `PageSections.test.ts`, `PageSections.selection.browser.test.ts`, `TableBlock.test.ts`, `TableBlock.browser.test.ts`, `TableColumnEditorPanel.browser.test.ts`, `TableColumnMenu.test.ts`, `ViewTableCell.browser.test.ts`, `focusNavigation.browser.test.ts`, `virtualSections.hosts.test.ts`, `pageBlocks.browser.test.ts` |
| [`touchDrag.spec.md`](../../web/src/lib/drag/touchDrag.spec.md) | Drag gestures and preview overlay | `FR-DRAG` | implemented | `touchDrag.ts`, `dragPreview.ts`, `dragImage.ts`, `boot.ts` | `touchDrag.test.ts`, `touchDrag.browser.test.ts`, `dragPreview.test.ts`, `dragImage.test.ts` |
| [`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md) | Ordered page blocks, one `page-body` root, no arrangement mode, views of one block of another page and their source picker with previews, and copying, removing, and pasting whole blocks | `FR-SECTION` | implemented | `PageSections.svelte`, `PageSectionHost.svelte`, `ViewSourceEditorPanel.svelte`, `virtualSections.ts`, `pageClipboard.ts`, `clipboardHtml.ts`, `clipboardCommands.ts`, `tableClone.ts`, `pageSections.svelte.ts`, `sectionCommands.svelte.ts`, `sectionDrag.svelte.ts`, `viewSource.svelte.ts`, `pageHistory.ts`, `PageBody.svelte`, `PageViewSourceEditor.svelte`, `undoTimeline.ts`, `viewSources.svelte.ts`, `sectionContent.ts`, `ViewCanvas.svelte`, `ViewTextContent.svelte`, `ViewBlockPreview.svelte`, `viewPreviews.ts` | `PageSections.test.ts`, `viewSource.test.ts`, `viewSources.test.ts`, `sectionContent.test.ts`, `ViewTextContent.test.ts`, `ViewBlockPreview.test.ts`, `ViewSourceEditorPanel.test.ts`, `PageSections.flow.browser.test.ts`, `PageSections.selection.browser.test.ts`, `PageSections.view.browser.test.ts`, `PageSections.structure.browser.test.ts`, `pageClipboard.test.ts`, `clipboardHtml.test.ts`, `clipboardCommands.test.ts`, `tableClone.test.ts`, `PageSections.touchScroll.browser.test.ts`, `virtualSections.test.ts`, `crdtConflict.test.ts` |
| [`LoadingState.spec.md`](../../web/src/lib/components/page/LoadingState.spec.md) | Skeleton placeholders for loading content | `FR-LOADING` | implemented | `ChecklistBlock.svelte`, `ReferencePicker.svelte`, `app.css` | `ChecklistBlock.test.ts`, `ReferencePicker.test.ts` |
| [`ChecklistBlock.spec.md`](../../web/src/lib/components/page/ChecklistBlock.spec.md) | Checklist entry read-only, references, selection, clipboard, and read-only live views, and which checklist an entry belongs to | `FR-CHECK` | implemented | `ChecklistBlock.svelte`, `PageSections.svelte`, `RichTextEditor.svelte`, `checklist.ts`, `checklistView.ts`, `checklistClipboard.ts`, `pageClipboard.ts`, `richTextSelection.ts`, `selectionStops.ts`, `tableCells.ts`, `deepClone.ts`, `checklistItems.svelte.ts`, `checklistEntries.svelte.ts`, `checklistEntryEditor.svelte.ts`, `checklistPaste.ts`, `checklistReorder.svelte.ts`, `blockChecklists.svelte.ts`, `linkedChecklist.svelte.ts` | `checklist.test.ts`, `checklistPaste.test.ts`, `checklistView.test.ts`, `checklistClipboard.test.ts`, `deepClone.test.ts`, `ChecklistBlock.test.ts`, `ChecklistBlock.awareness.browser.test.ts`, `ChecklistBlock.clipboard.browser.test.ts`, `ChecklistBlock.toolbar.browser.test.ts`, `ChecklistBlock.focus.browser.test.ts`, `PageSections.selection.browser.test.ts`, `PageSections.view.browser.test.ts`, `PageSections.structure.browser.test.ts`, `selectionStops.test.ts`, `tableCells.test.ts` |
| [`blobs.spec.md`](../../src/controller/blobs.spec.md) | Blob storage: upload of files up to 50 MiB, download by blob document id, read access through referring documents, read-only blob documents, bytes stored once by SHA-256 on the filesystem, and retention | `FR-BLOB`, `NFR-BLOB` | implemented | `src/controller/blobs.rs`, `src/controller/router.rs`, `src/controller/access.rs`, `src/controller/documents.rs`, `crates/planrs-auth/src/lib.rs`, `src/ports/blob_store.rs`, `src/adapters/filesystem_blobs.rs`, `src/ports/repository.rs`, `src/adapters/postgres.rs`, `src/adapters/memory.rs`, `src/telemetry.rs`, `src/main.rs` | `src/controller/blobs_tests.rs`, `crates/planrs-auth/tests/rebac.rs`, `src/adapters/filesystem_blobs.rs` tests, `tests/postgres_repository.rs`; running-app check listed in the spec |
| [`ImageBlock.spec.md`](../../web/src/lib/components/page/ImageBlock.spec.md) | Image blocks: the **Image** slash command, pasting and dropping image files (also without a caret in the page text), uploading online and queued offline through a pending blob document, the download states, selecting, focusing, keyboard moves, copying as PNG plus the block, the download button, and referencing pasted and duplicated images | `FR-IMAGE` | implemented | `ImageBlock.svelte`, `imageUpload.svelte.ts`, `blobQueue.ts`, `offline.ts`, `workspaceSocket.ts`, `client.ts`, `sectionCommands.ts`, `sectionCommands.svelte.ts`, `RichTextEditor.svelte`, `PageSections.svelte`, `virtualSections.ts`, `pageClipboard.ts`, `types.ts`, `pageModel.ts`, `.image-block` in `app.css` | `imageUpload.test.ts`, `blobQueue.test.ts`, `offline.test.ts`, `session.svelte.test.ts`, `ImageBlock.test.ts`, `pageClipboard.test.ts`, `ImageBlock.browser.test.ts`, `ImageBlock.offline.browser.test.ts`; running-app check listed in the spec |
| [`CanvasBlock.spec.md`](../../web/src/lib/components/canvas/CanvasBlock.spec.md) | Canvas block: objects that are documents, Excalidraw-style tools, arrows with path dots, connection points, and right-angle turns, selection, resize, the right-click property editor (colours, border, corners, text alignment), named inks with light and dark variants instead of a colour picker, grid and dark sheet, zoom and pan, properties linked to other documents, other people's pointers, selections, and views (follow a person), and animated full screen with the page's avatars | `FR-CANVAS`, `NFR-CANVAS` | implemented | `CanvasBlock.svelte`, `CanvasLinkPanel.svelte`, `PageCanvas.svelte`, `canvas.ts`, `canvas.svelte.ts`, `canvasObjects.ts`, `tableData.svelte.ts`, `PageSections.svelte`, `virtualSections.ts`, `sectionCommands.ts`, `sectionCommands.svelte.ts`, `awareness.ts`, `pageDocument.svelte.ts`, `deepClone.ts`, `pageClipboard.ts`, `pageSections.svelte.ts`, `ColorPicker.svelte`, `ColorField.svelte` (the value editor), `ViewBlockPreview.svelte` (miniature inks), `PresenceAvatars.svelte`, `ViewCanvas.svelte`, `icons.ts`, `App.svelte` (registers the deleted-link effect), `.canvas-*` in `app.css` | `canvas.test.ts`, `canvasInks.test.ts`, `canvasObjects.test.ts`, `CanvasBlock.test.ts`, `CanvasBlock.browser.test.ts`, `ColorPicker.test.ts`, `ColorField.browser.test.ts`, `ViewBlockPreview.test.ts`, `awareness.test.ts`, `deepClone.test.ts`, `pageClipboard.test.ts`, `sectionCommands.test.ts`, `virtualSections.test.ts`, `viewSource.test.ts`, `viewSources.test.ts`; running-app checks listed in the spec |
| [`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md) | One `page-body` rich-text root, empty text section Backspace, replacing a selection that spans sections, selection formatting toolbar, and opaque section nodes | `FR-EDITOR` | implemented | `RichTextEditor.svelte`, `richTextBubbleMenus.ts`, `richTextSelection.ts`, `virtualSections.ts`, `PageSections.svelte`, `pageSections.svelte.ts`, `PageBody.svelte` | `RichTextEditor.browser.test.ts`, `RichTextEditor.flow.browser.test.ts`, `RichTextEditor.flow.collab.test.ts`, `richTextSelection.test.ts`, `PageSections.flow.browser.test.ts`, `PageSections.navigation.browser.test.ts`, `PageSections.selection.browser.test.ts`, `PageSections.crossSection.browser.test.ts`, `ChecklistBlock.toolbar.browser.test.ts`, `virtualSections.test.ts` |
| [`workspaceSeed.spec.md`](../../web/src/lib/app/workspaceSeed.spec.md) | Empty-workspace state, the administrator-only demo action, the demo documents, the all-features gallery, and read-only/redacted fixtures | `FR-SEED`, `NFR-SEED` | implemented | `demoWorkspace.ts`, `workspaceSeed.svelte.ts`, `EmptyWorkspace.svelte`, `workspaceIndex.svelte.ts`, `workspaceLoad.ts`, `App.svelte` | `demoWorkspace.test.ts`, `EmptyWorkspace.test.ts`, `seedPages.test.ts`; running-app check listed in the spec |
| [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md) | Presence, carets, one ordered selection report, and touch text activation | `FR-PRESENCE` | implemented | `awareness.ts`, `selectionReport.ts`, `caretActivation.ts`, `textSelectionState.ts`, `textSelection.ts`, `ChecklistRowContent.svelte`, `presence.svelte.ts`, `pageDocument.svelte.ts`, `RichTextEditor.svelte` | `awareness.test.ts`, `selectionReport.test.ts`, `caretActivation.test.ts`, `RichTextEditor.caret.browser.test.ts`, `ChecklistBlock.awareness.browser.test.ts`, `textSelectionState.browser.test.ts`, `socket.test.ts` |

## Code anchor map

Use this when starting from a changed file. Rows are intentionally coarse; the
owning spec has the exact requirement IDs.

| Code area | Owning spec | Design record |
| --- | --- | --- |
| `src/controller/` (one module per concern, see DR-0033; routes in `router.rs`, tests in `tests.rs`) | product (`FR-WORKSPACE`, `FR-AUTH`, `FR-MEMBER`, `FR-DOC`, `FR-TRASH`, `FR-COLLAB`, `FR-API`), relations (`FR-GRAPHQL`) | DR-0003, DR-0004, DR-0006, DR-0008, DR-0033 |
| `src/controller/onboarding.rs`, `src/controller/setup.rs`, `src/seed.rs` | product (`FR-WORKSPACE`, `FR-MEMBER`) | DR-0003, DR-0035 |
| `src/controller/roles.rs`, `src/controller/roles_tests.rs`, `migrations/202612020002_role_levels.sql`, `web/src/lib/components/auth/RoleManager.svelte` | roles and role levels: product (`FR-WORKSPACE-006`, `FR-MEMBER-007`–`011`, `FR-ACCESS-005`) | DR-0003, DR-0039 |
| `src/oidc.rs`, `src/controller/oidc.rs`, `src/controller/oidc_tests.rs`, `migrations/202612020001_user_identities.sql`, `web/src/lib/app/sso.ts`, `web/src/lib/components/auth/SignInScreen.svelte` | single sign-on (`FR-OIDC`, `NFR-OIDC`) in [`oidc.spec.md`](../../src/controller/oidc.spec.md); product (`FR-AUTH`, `FR-MEMBER`, `FR-API`) | DR-0038 |
| `web/src/lib/models/demoWorkspace.ts`, `web/src/lib/app/workspaceSeed.svelte.ts`, `web/src/lib/components/page/EmptyWorkspace.svelte` | empty workspace and demo seed (`FR-SEED`, `NFR-SEED`) in [`workspaceSeed.spec.md`](../../web/src/lib/app/workspaceSeed.spec.md) | DR-0035, DR-0037 |
| `src/controller/blobs.rs`, `src/controller/blobs_tests.rs`, `src/ports/blob_store.rs`, `src/adapters/filesystem_blobs.rs` | blob storage (`FR-BLOB`, `NFR-BLOB`) in [`blobs.spec.md`](../../src/controller/blobs.spec.md); product (`FR-DOC`, `FR-TRASH`, `FR-API`) | DR-0042, DR-0043 |
| `web/src/lib/components/page/ImageBlock.svelte`, `web/src/lib/app/imageUpload.svelte.ts`, `web/src/lib/api/blobQueue.ts`, `.image-block` in `web/src/app.css` | image blocks (`FR-IMAGE`) in [`ImageBlock.spec.md`](../../web/src/lib/components/page/ImageBlock.spec.md) | DR-0014, DR-0042, DR-0043 |
| `src/ports/repository.rs`, `src/adapters/postgres.rs`, `src/adapters/postgres_copy.rs`, `src/adapters/memory.rs` | product (`FR-DOC`, `FR-TRASH`, `FR-ACCESS`, `FR-SYNC`, `NFR-RELIABILITY`) | DR-0002, DR-0006, DR-0022 |
| `src/crdt.rs`, `src/workspace_core.rs` | product (`FR-DOC`, `FR-SYNC`, `FR-COLLAB`) | DR-0001, DR-0002 |
| `crates/authz/` | product (`FR-ACCESS`) | DR-0003 |
| `crates/planrs-auth/` | product (`FR-ACCESS`, `FR-AUTH`) | DR-0003, DR-0039 |
| `crates/planrs-local-graphql/` | product (`FR-SYNC`, `NFR-COMPAT`), relations | DR-0001, DR-0005 |
| `src/telemetry.rs` | product (`NFR-OBS`) | — |
| `web/src/App.svelte`, `web/src/lib/app/boot.ts`, `web/src/lib/components/app/` (`AppSidebar.svelte`, `AppTopbar.svelte`, `AppOverlays.svelte`, `WindowEvents.svelte`, `PageView.svelte`, `PageBody.svelte`) | App shell, startup, and the views that bind the domain modules to components; product (`FR-SYNC`, `FR-COLLAB`, `FR-ACCESS`) | DR-0001, DR-0028 |
| `web/src/lib/app/auth.svelte.ts`, `members.svelte.ts`, `settings.svelte.ts`, `workspaceLoad.ts`, `sso.ts` | member profile and own account (`FR-PROFILE`) in [`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md); single sign-on screens (`FR-OIDC-040`–`063`) in [`oidc.spec.md`](../../src/controller/oidc.spec.md); signing out and ended sessions (`FR-SESSION`) in [`session.spec.md`](../../web/src/lib/app/session.spec.md); product (`FR-AUTH`, `FR-MEMBER`) | DR-0003, DR-0028, DR-0038, DR-0039, DR-0040 |
| `web/src/lib/app/session.svelte.ts` | signing out, the device owner, and an ended session (`FR-SESSION`) in [`session.spec.md`](../../web/src/lib/app/session.spec.md); product (`FR-AUTH-012`, `FR-AUTH-015`–`018`, `FR-SYNC`) | DR-0040 |
| `web/src/lib/app/share.svelte.ts`, `access.svelte.ts` | sharing (`FR-SHARE`) in [`ShareDialog.spec.md`](../../web/src/lib/components/auth/ShareDialog.spec.md); product (`FR-ACCESS`) | DR-0003, DR-0008, DR-0011 |
| `web/src/lib/app/workspaceIndex.svelte.ts`, `workspaceTree.svelte.ts`, `sidebarSelection.svelte.ts`, `sidebarActions.svelte.ts`, `sidebarDrag.svelte.ts`, `duplicate.ts`, `trash.svelte.ts`, `pageCreate.svelte.ts`, `layout.svelte.ts`, `dialogs.svelte.ts` | sidebar (`FR-SIDEBAR`) in [`Sidebar.spec.md`](../../web/src/lib/components/navigation/Sidebar.spec.md); index ordering (`FR-INDEX`) in [`indexTree.spec.md`](../../web/src/lib/models/indexTree.spec.md); product (`FR-TRASH`) | DR-0009, DR-0016 |
| `web/src/lib/app/routing.svelte.ts` | routes and tab title (`FR-NAV`) in [`router.spec.md`](../../web/src/lib/navigation/router.spec.md) | — |
| `web/src/lib/app/pageDocument.svelte.ts`, `presence.svelte.ts`, `connection.svelte.ts`, `documents.svelte.ts`, `offline.svelte.ts`, `notices.svelte.ts` | presence (`FR-PRESENCE`) in [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md); product (`FR-SYNC`, `FR-COLLAB`) | DR-0001, DR-0004, DR-0005, DR-0018, DR-0021 |
| `web/src/lib/app/pageSections.svelte.ts`, `sectionCommands.svelte.ts`, `sectionDrag.svelte.ts`, `arrange.svelte.ts`, `viewSource.svelte.ts`, `viewSources.svelte.ts`, `pageHistory.ts`, `pageTitle.svelte.ts`, `web/src/lib/components/view/`, `web/src/lib/components/app/ViewCanvas.svelte`, `web/src/lib/editor/sectionContent.ts` | page blocks (`FR-SECTION`) in [`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md); editor (`FR-EDITOR`) in [`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md) | DR-0014, DR-0026, DR-0037 |
| `web/src/lib/app/checklistItems.svelte.ts`, `checklistEntries.svelte.ts`, `checklistEntryEditor.svelte.ts`, `checklistPaste.ts`, `checklistReorder.svelte.ts`, `blockChecklists.svelte.ts`, `linkedChecklist.svelte.ts` | checklists (`FR-CHECK`) in [`ChecklistBlock.spec.md`](../../web/src/lib/components/page/ChecklistBlock.spec.md) | DR-0017, DR-0020, DR-0023 |
| `web/src/lib/app/pageProperties.svelte.ts`, `references.svelte.ts`, `tableCells.svelte.ts`, `tableRows.svelte.ts`, `tableColumns.svelte.ts`, `tableData.svelte.ts`, `cellSetup.svelte.ts` | properties and table cell values (`FR-PROP`) in [`properties.spec.md`](../../web/src/lib/models/properties.spec.md); tables (`FR-TABLE`, including a column type change in `tableColumns.svelte.ts`) in [`TableBlock.spec.md`](../../web/src/lib/components/table/TableBlock.spec.md) | DR-0011, DR-0023, DR-0043 |
| `web/src/lib/components/common/modalDialog.ts`, `ConfirmDialog.svelte`, `web/src/lib/components/auth/SetupScreen.svelte`, `InvitationScreen.svelte`, `authForm.ts` | modal dialogs and signed-out forms (`FR-ASSISTIVE`) in [`accessibility.spec.md`](../../web/src/lib/components/common/accessibility.spec.md) | — |
| `web/src/lib/models/properties.ts`, `compoundValues.ts`, `referenceAccess.ts`, `web/src/lib/components/page/PageProperties.svelte`, `PropertyValueEditor.svelte`, `ListValueEditor.svelte`, `DictValueEditor.svelte`, `PropertyValueDisplay.svelte`, `ReferenceValuePicker.svelte` | properties and typed values (`FR-PROP`) in [`properties.spec.md`](../../web/src/lib/models/properties.spec.md); product (`FR-ACCESS`) | DR-0002, DR-0003, DR-0011 |
| `web/src/lib/api/workspaceSocket.ts`, `workspaceQueue.ts`, `workspaceCore.ts`, `graphql.ts`, `offline.ts`, `socket.ts` | relation transport (`FR-REL`), product (`FR-SYNC`, `FR-COLLAB`) | DR-0004, DR-0005, DR-0008 |
| `web/src/lib/api/offlineLinks.ts`, `web/public/sw.js` | product (`FR-SYNC`) | DR-0005 |
| `web/scripts/check-unsafe-json.mjs` | product (`FR-SYNC`) | DR-0005 |
| `web/src/lib/models/indexTree.ts`, `folders.ts` | index ordering (`FR-INDEX`), sidebar (`FR-SIDEBAR`) | DR-0002, DR-0009 |
| `web/src/lib/models/pageFlow.ts` | gap: editor flow (`FR-EDITOR`) | DR-0002 |
| `web/src/lib/components/page/PageSectionHost.svelte`, `web/src/lib/editor/virtualSections.ts` | opaque widgets in the page body (`FR-SECTION`, `FR-EDITOR`) | DR-0013, DR-0014, DR-0019 |
| `web/src/lib/components/auth/ShareDialog.svelte`, `ShareOptions.svelte` | share dialog (`FR-SHARE`) | DR-0003, DR-0005, DR-0008 |
| `web/src/lib/components/auth/UserProfile.svelte`, `AccountSettings.svelte`, `SettingsPage.svelte` | member profile and own account (`FR-PROFILE`) in [`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md); product (`FR-MEMBER`) | DR-0003 |
| `web/src/lib/components/navigation/Sidebar.svelte` | sidebar (`FR-SIDEBAR`); footer name opens the own profile (`FR-PROFILE-004`) | DR-0002 |
| `web/src/lib/components/editor/`, `web/src/lib/editor/` | page body collaboration (`FR-EDITOR-016`), empty text section Backspace, and single selection toolbar (`FR-EDITOR`) in [`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md); gap: remaining editor content (`FR-EDITOR`) | DR-0002, DR-0004, DR-0019 |
| `web/src/lib/components/page/PageSections.svelte`, `web/src/lib/drag/dragImage.ts`, `web/src/lib/drag/dragPreview.ts` | ordered block rendering and the absence of arrangement mode (`FR-SECTION`) in [`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md); empty text block Backspace (`FR-EDITOR`) in [`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md); cross-block checklist selection and paste (`FR-CHECK`) in [`ChecklistBlock.spec.md`](../../web/src/lib/components/page/ChecklistBlock.spec.md); gap: remaining block content and flow (`FR-EDITOR`) | DR-0010, DR-0014, DR-0018, DR-0019 |
| `web/src/lib/components/page/ChecklistBlock.svelte`, `web/src/lib/components/page/ReferencePicker.svelte`, `web/src/lib/components/page/ChecklistRowContent.svelte`, `web/src/lib/models/checklistView.ts`, `.skeleton` in `web/src/app.css` | checklist editing (`FR-CHECK`) in [`ChecklistBlock.spec.md`](../../web/src/lib/components/page/ChecklistBlock.spec.md); loading state (`FR-LOADING`) in [`LoadingState.spec.md`](../../web/src/lib/components/page/LoadingState.spec.md) | DR-0020, DR-0023 |
| `web/src/lib/components/table/`, `web/src/lib/table/`, `.table-cell`, `.data-table` and `.table-add-row` in `web/src/app.css` | table row drag ordering, inline cell editing, the cell editor surface, column widths, the column header menu, rows and columns, keyboard navigation, wide-table layout, full-width tables with the row grip in the page margin, linked view cell focus, row-height cell fill, and changing a column type (`FR-TABLE`) in [`TableBlock.spec.md`](../../web/src/lib/components/table/TableBlock.spec.md); property values and boolean cell rendering (`FR-PROP`) in [`properties.spec.md`](../../web/src/lib/models/properties.spec.md); checklist paste into a cell (`FR-CHECK`) in [`ChecklistBlock.spec.md`](../../web/src/lib/components/page/ChecklistBlock.spec.md); gap: other table editing | DR-0002, DR-0010, DR-0023, DR-0043 |
| `web/src/lib/components/canvas/`, `web/src/lib/components/app/PageCanvas.svelte`, `web/src/lib/models/canvas.ts`, `web/src/lib/app/canvas.svelte.ts`, `.canvas-*` in `web/src/app.css` | canvas block (`FR-CANVAS`) in [`CanvasBlock.spec.md`](../../web/src/lib/components/canvas/CanvasBlock.spec.md); typed property values (`FR-PROP`) | DR-0014, DR-0023, DR-0029, DR-0030, DR-0031, DR-0034, DR-0044 |
| `web/src/lib/drag/touchDrag.ts`, `web/src/lib/drag/dragPreview.ts` | drag gestures and preview (`FR-DRAG`) in [`touchDrag.spec.md`](../../web/src/lib/drag/touchDrag.spec.md) | DR-0010 |
| `web/src/lib/collab/` | presence and the unified selection report (`FR-PRESENCE`), pointers, selections, and views inside a canvas (`FR-CANVAS-060`–`FR-CANVAS-066`), coalesced document updates (`FR-COLLAB-012`–`FR-COLLAB-013`) | DR-0004, DR-0018, DR-0021, DR-0029 |
| `web/src/lib/navigation/` | routing and focused-place URL sync (`FR-NAV`) in [`router.spec.md`](../../web/src/lib/navigation/router.spec.md); gap: breadcrumb and folder navigation (`FR-NAV`) | DR-0001 |
| `Makefile`, `.gitea/workflows/ci.yml` | product (`FR-API`) | — |

## Gap register

Areas below have implemented behavior and tests but no requirement-ID spec yet.
When changing one, read its tests to recover the current contract, then write
the listed spec as part of the change. Do not treat the test file as a
permanent substitute.

| Area | Current evidence | Next spec |
| --- | --- | --- |
| Editor content beyond empty-section Backspace, slash commands, rich text | `web/src/lib/components/editor/*.test.ts`, `web/src/lib/editor/*.test.ts`, `web/src/lib/models/pageFlow.test.ts` | extend `web/src/lib/components/editor/RichTextEditor.spec.md` (`FR-EDITOR`) |
| Tables, local and linked views | `web/src/lib/components/table/*.test.ts`, `web/src/lib/table/` tests | extend `web/src/lib/components/table/TableBlock.spec.md` (`FR-TABLE`) for editing, cell bindings, and linked views; typed property values are covered by [`properties.spec.md`](../../web/src/lib/models/properties.spec.md) (`FR-PROP`) |
| WebSocket protocol details | Router WebSocket tests, `web/src/lib/api/socket.test.ts` | `src/controller/websocket.spec.md` (`FR-WS`) |
| Offline storage and service worker | `web/src/lib/api/offline.test.ts`, `offlineLinks.test.ts`, `web/public/sw.js` | `web/src/lib/api/offline.spec.md` (`FR-OFFLINE`) |
| Routing, breadcrumb, folder navigation | `web/src/lib/navigation/*.test.ts`, `Breadcrumb.test.ts` | extend `web/src/lib/navigation/router.spec.md` (`FR-NAV`) for breadcrumb and folder behavior |
| Search, pickers, mentions | `SearchPicker.test.ts`, `ReferencePicker` tests | `web/src/lib/components/common/SearchPicker.spec.md` (`FR-SEARCH`) |
| Generic ReBAC engine | `crates/authz/README.md`, `tests/semantics.rs`, `tests/fixtures/` | `crates/authz/spec.md` (`FR-AUTHZ`) |
| Repository persistence and compaction | `src/adapters/memory.rs` tests, `src/adapters/postgres.rs` | `src/adapters/repository.spec.md` (`FR-STORE`) |

## Running evidence

- Rust: `cargo test -p planrs <test-name-filter>` (or
  `cargo test --workspace --all-targets` for the full suite).
- Web: `cd web && bun run test <path>`; browser-only tests use
  `cd web && bun run test:browser`.
- Cache-boundary guard: `make web-cache`.
- Docs structure: `make spec-check`.

## Adding or changing a spec

1. Copy [`template.md`](template.md) to the feature's module directory as
   `<module>.spec.md`.
2. Assign the next unused ID in the area's prefix; never renumber existing IDs.
3. Add a registry row, a code-anchor row, and remove the gap-register row if
   the new spec fills one.
4. Update the owning product capability row if the new spec becomes the owner.
5. Add acceptance criteria that point at test files, and tag tests with the
   requirement ID.
6. Run `make spec-check`. It validates structure, not behavior; the cited tests
   remain the behavioral gate.
