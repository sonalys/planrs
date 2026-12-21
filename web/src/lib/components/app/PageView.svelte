<script lang="ts">
  import PageBody from './PageBody.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import PresenceAvatars from '@/lib/components/common/PresenceAvatars.svelte'
  import { getViewChrome } from '@/lib/components/navigation/viewChrome.svelte'
  import PageMeta from '@/lib/components/page/PageMeta.svelte'
  import PageSnapshotBanner from '@/lib/components/page/PageSnapshotBanner.svelte'
  import PageProperties from '@/lib/components/properties/PageProperties.svelte'
  import PageTitle from '@/lib/components/page/PageTitle.svelte'
  import PageToc from '@/lib/components/page/PageToc.svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import { activityName } from '@/lib/models/workspace/users'
  import { displayValue } from '@/lib/utils/format'
  import {
    accessState,
    canWriteReference,
    referenceDisplayAccess,
  } from '@/lib/app/core/access.svelte'
  import {
    arrangeState,
    handleArrangePointerDown,
    handleArrangePointerUp,
    noteArrangeTarget,
  } from '@/lib/app/page/arrange.svelte'
  import {
    anyPageAutomationErrored,
    openAutomations,
  } from '@/lib/app/automations/automations.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { connectionState } from '@/lib/app/core/connection.svelte'
  import { documentsState } from '@/lib/app/core/documents.svelte'
  import {
    layoutState,
    noteContentsState,
    setContentsOpen,
    toggleContents,
  } from '@/lib/app/core/layout.svelte'
  import {
    linkPreviewKey,
    linkPreviewPending,
  } from '@/lib/app/page/linkPreviews'
  import { membersState } from '@/lib/app/workspace/members.svelte'
  import {
    isFavorited,
    toggleFavorite,
  } from '@/lib/app/workspace/favorites.svelte'
  import {
    connectDocument,
    pageDocumentState,
  } from '@/lib/app/page/pageDocument.svelte'
  import {
    canTakeOrRestoreSnapshot,
    exitSnapshotView,
    openSnapshotsDialog,
    pageSnapshotsState,
    requestRestoreSnapshot,
  } from '@/lib/app/page/pageSnapshots.svelte'
  import {
    addPageProperty,
    beginPropertyRowEdit,
    changePropertyType,
    confirmRemovePageProperty,
    finishPropertyEdit,
    handlePropertyRowFocusOut,
    pagePropertiesState,
    renamePageProperty,
    savePropertyValue,
    startPropertyEdit,
    toggleProperties,
  } from '@/lib/app/page/pageProperties.svelte'
  import {
    focusFirstPageSection,
    moveFromPageHeader,
    pageSectionsState,
  } from '@/lib/app/page/pageSections.svelte'
  import {
    handleTitleValue,
    openPageIconPicker,
    pageTitleState,
    saveTitle,
  } from '@/lib/app/page/pageTitle.svelte'
  import {
    loadReferenceTarget,
    referencesState,
  } from '@/lib/app/page/references.svelte'
  import {
    copyPageLink,
    openDocumentReference,
    openPageFocus,
    openUserProfile,
  } from '@/lib/app/core/routing.svelte'
  import { canSharePage, shareCurrentPage } from '@/lib/app/workspace/share.svelte'
  import { sidebarActionsState } from '@/lib/app/workspace/sidebarActions.svelte'
  import {
    restoreTrashedPage,
    trashCurrentPage,
  } from '@/lib/app/workspace/trash.svelte'
  import { isIncomingShareSlotPickingOnPage } from '@/lib/app/workspace/incomingShare.svelte'
  import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
  import { flattenFolders } from '@/lib/models/workspace/folders'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'

  let { pageId }: { pageId: DocumentId } = $props()

  const folderNameMap = $derived(
    new Map(
      flattenFolders(workspaceIndexState.pageTree)
        .filter(
          (node) =>
            !isCollectionNode(node) && typeof node.filter.folder === 'string',
        )
        .map((node) => [node.filter.folder, node.name]),
    ),
  )

  const viewChrome = getViewChrome()
  const viewingSnapshot = $derived(
    pageSnapshotsState.viewing?.documentId === pageId
      ? pageSnapshotsState.viewing.snapshot
      : null,
  )
  const topbarActionsId = Symbol('page-view:topbar-actions')
  const topbarPresenceId = Symbol('page-view:topbar-presence')

  $effect(() => {
    if (!viewChrome || !layoutState.tocAvailable) return
    return viewChrome.registerTopbarActions(topbarActionsId, pageTopbarActions)
  })

  $effect(() => {
    if (!viewChrome) return
    return viewChrome.registerTopbarPresence(topbarPresenceId, pageTopbarPresence)
  })
</script>

{#snippet pageTopbarPresence()}
  {#if pageDocumentState.awarenessUsers.length > 0}
    <PresenceAvatars
      users={pageDocumentState.awarenessUsers}
      onopenuser={openUserProfile}
    />
  {/if}
{/snippet}

{#snippet pageTopbarActions()}
  {#if layoutState.tocAvailable}
    <button
      type="button"
      class="icon-button borderless toc-toggle"
      class:active={layoutState.tocOpen}
      aria-expanded={layoutState.tocOpen}
      aria-controls="page-toc-panel"
      aria-label={layoutState.tocOpen ? 'Collapse contents' : 'Open contents'}
      aria-keyshortcuts="Control+]"
      title={`${layoutState.tocOpen ? 'Collapse contents' : 'Open contents'} (Ctrl+])`}
      onclick={toggleContents}
    >
      <Icon name="list" />
    </button>
  {/if}
{/snippet}

{#key pageId}
<div
  class="page-shell"
  class:toc-open={layoutState.tocAvailable && layoutState.tocOpen}
>
<article
  class="page"
  data-width={pagePropertiesState.documentWidth}
  class:reordering={arrangeState.pageReorderMode}
  class:share-placing={isIncomingShareSlotPickingOnPage(pageId)}
  onpointerdown={handleArrangePointerDown}
  onpointerup={handleArrangePointerUp}
  onfocusin={(event) => noteArrangeTarget(event.target)}
>
  {#if viewingSnapshot}
    <PageSnapshotBanner
      snapshot={viewingSnapshot}
      canWrite={canTakeOrRestoreSnapshot(pageId)}
      networkOnline={connectionState.networkOnline}
      restoring={pageSnapshotsState.restoringId === viewingSnapshot.id}
      activityName={(person) =>
        activityName(person, membersState.userDirectory)}
      onOpenUser={openUserProfile}
      onOpenSnapshots={() => void openSnapshotsDialog(pageId)}
      onRestore={() => requestRestoreSnapshot(pageId, viewingSnapshot)}
      onExit={() => void exitSnapshotView()}
    />
  {/if}

  {#if pageDocumentState.initialLoaded}
    <PageTitle
      value={pageTitleState.titleDraft.value}
      editable={accessState.pageCanWrite}
      onchange={handleTitleValue}
      oncommit={saveTitle}
      onenter={focusFirstPageSection}
      onarrowdown={(input) => moveFromPageHeader(input, 1)}
      onfocus={() => (pageTitleState.titleEditing = true)}
      oniconclick={openPageIconPicker}
    />
  {/if}

  {#if !pageDocumentState.initialLoaded}
    {#if pageDocumentState.loadError}
      <div class="page-loading page-load-error" role="alert">
        <span>{pageDocumentState.loadError}</span>
        <button
          type="button"
          class="secondary"
          onclick={() => void connectDocument(pageId)}
        >
          Retry
        </button>
      </div>
    {:else}
      <div class="page-loading">Loading page…</div>
    {/if}
  {:else}
    {#if !viewingSnapshot}
      <PageMeta
        pageActivity={documentsState.pageActivity}
        selectedDeletedAt={documentsState.selectedDeletedAt}
        session={authState.session}
        isAdmin={authState.isAdmin}
        {canWriteReference}
        selectedId={pageId}
        networkOnline={connectionState.networkOnline}
        {restoreTrashedPage}
        pageCanWrite={accessState.pageCanWrite}
        activityName={(person) =>
          activityName(person, membersState.userDirectory)}
        {openUserProfile}
        canSharePage={canSharePage(pageId)}
        bulkBusy={sidebarActionsState.bulkBusy}
        automationsErrored={Boolean(
          !documentsState.selectedDeletedAt && anyPageAutomationErrored(),
        )}
        favorited={isFavorited('document', pageId)}
        ontogglefavorite={() => void toggleFavorite('document', pageId)}
        onsharepage={shareCurrentPage}
        onopenautomations={openAutomations}
        onopensnapshots={() => void openSnapshotsDialog(pageId)}
        oncopypagelink={copyPageLink}
        ontrashpage={trashCurrentPage}
      />
    {/if}

    {#if pagePropertiesState.panelPageProperties.length > 0 || accessState.pageCanWrite}
      <PageProperties
        bind:propertyNameDraft={pagePropertiesState.propertyNameDraft}
        bind:newPropertyName={pageDocumentState.newPropertyName}
        bind:newPropertyType={pagePropertiesState.newPropertyType}
        bind:newPropertyValue={pagePropertiesState.newPropertyValue}
        bind:newPropertyReference={pagePropertiesState.newPropertyReference}
        properties={pagePropertiesState.panelPageProperties}
        schemaByName={pagePropertiesState.panelSchemaByName}
        folderNameByKey={(key) => folderNameMap.get(key) ?? null}
        pageCanWrite={accessState.pageCanWrite}
        propertiesOpen={pagePropertiesState.propertiesOpen}
        editingProperty={pagePropertiesState.editingProperty}
        linkOptions={referencesState.linkOptions}
        propertyUserOptions={pagePropertiesState.propertyUserOptions}
        propertyDocumentOptions={pagePropertiesState.propertyDocumentOptions}
        referenceValues={referencesState.referenceValues}
        referenceAccess={referenceDisplayAccess}
        onOpenDocument={(
          id: DocumentId,
          section: string | null | undefined,
          property: string | null | undefined,
        ) => void openDocumentReference(id, section, property)}
        onOpenUser={openUserProfile}
        {loadReferenceTarget}
        {toggleProperties}
        {beginPropertyRowEdit}
        {handlePropertyRowFocusOut}
        {finishPropertyEdit}
        {renamePageProperty}
        {changePropertyType}
        {savePropertyValue}
        {confirmRemovePageProperty}
        {startPropertyEdit}
        {addPageProperty}
        linkPreviewPending={(key) =>
          linkPreviewPending(linkPreviewKey(pageId, key))}
        onarrow={moveFromPageHeader}
      />
    {/if}

    {#if pageSectionsState.isTemplatePage}
      <PageBody />
    {:else}
      <section class="block legacy-block">
        <div class="block-heading">
          <span class="block-heading-icon">🧩</span>
          <span>Document</span>
        </div>
        <p class="muted">
          This document uses the <code>{pageDocumentState.snapshot.shape?.name ?? 'unknown'}</code>
          shape. The page controls above are available for documents with
          the <code>page</code> template.
        </p>
        <div class="legacy-sections">
          {#each Object.entries(pageDocumentState.snapshot.sections) as [section, value] (section)}
            <div class="legacy-section">
              <span class="legacy-section-name">{section}</span>
              <span class="legacy-section-value">{displayValue(value)}</span>
            </div>
          {/each}
        </div>
      </section>
    {/if}
  {/if}
</article>
<PageToc
  {pageId}
  sidebarOpen={layoutState.mobileSidebarOpen}
  open={layoutState.tocOpen}
  onopenchange={setContentsOpen}
  onstatechange={noteContentsState}
  onopen={(blockId, element) => openPageFocus(blockId, false, element)}
/>
</div>
{/key}
