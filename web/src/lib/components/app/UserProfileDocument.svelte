<script lang="ts">
  import { onMount } from "svelte";
  import {
    accessState,
    rebuildAccessControl,
    refreshAccessRelations,
  } from "@/lib/app/core/access.svelte";
  import { connectionState, workspace } from "@/lib/app/core/connection.svelte";
  import { documentsState } from "@/lib/app/core/documents.svelte";
  import { noticesState } from "@/lib/app/core/notices.svelte";
  import { routingState } from "@/lib/app/core/routing.svelte";
  import {
    arrangeState,
    handleArrangePointerDown,
    handleArrangePointerUp,
    noteArrangeTarget,
  } from "@/lib/app/page/arrange.svelte";
  import {
    closeSelectedPage,
    connectDocument,
    pageDocumentState,
  } from "@/lib/app/page/pageDocument.svelte";
  import { isSectionContentEmpty } from "@/lib/app/page/pageSectionMutations";
  import { pageSectionsState } from "@/lib/app/page/pageSections.svelte";
  import type { DocumentId, UserId } from "@/lib/models/ids";
  import type { DocumentSummary, PageSectionEntry } from "@/lib/models/types";
  import PageBody from "./PageBody.svelte";

  interface Props {
    userId: UserId;
    shownName: string;
    isSelf: boolean;
  }

  let { userId, shownName, isSelf }: Props = $props();

  let loading = $state(true);
  let error = $state("");
  let documentId = $state<DocumentId | null>(null);
  let connectedDocumentId: DocumentId | null = null;
  let destroyed = false;
  let loadToken = 0;

  function errorText(value: unknown): string {
    if (value instanceof Error && value.message.trim() !== "") {
      return value.message;
    }
    return "Could not load profile page.";
  }

  function hasNonEmptyContent(sections: readonly PageSectionEntry[]): boolean {
    void pageDocumentState.snapshotVersion;
    return sections.some(
      (section) =>
        (section.type !== "text" && section.type !== "heading") ||
        !isSectionContentEmpty(section),
    );
  }

  function rememberProfileDocument(doc: DocumentSummary): void {
    documentsState.documentMetadata = {
      ...documentsState.documentMetadata,
      [doc.id]: doc,
    };
    documentsState.documentDeletedAt = {
      ...documentsState.documentDeletedAt,
      [doc.id]: doc.deleted_at,
    };
    accessState.hydratedDocuments = {
      ...accessState.hydratedDocuments,
      [doc.id]: doc,
    };
  }

  async function loadProfileDocument(): Promise<void> {
    const token = ++loadToken;
    loading = true;
    error = "";
    try {
      const doc = isSelf
        ? await workspace.ensureUserProfileDocument(userId)
        : await workspace.userProfileDocument(userId);
      if (destroyed || token !== loadToken) return;
      if (!doc) {
        documentId = null;
        connectedDocumentId = null;
        return;
      }
      rememberProfileDocument(doc);
      const hasOwnerRelation = accessState.accessRelations.some(
        (relation) =>
          relation.object_type === "document" &&
          relation.object_id === doc.id &&
          relation.relation === "owner",
      );
      if (isSelf && !hasOwnerRelation && connectionState.networkOnline) {
        await refreshAccessRelations(true);
        if (destroyed || token !== loadToken) return;
        rememberProfileDocument(doc);
      }
      rebuildAccessControl();
      documentId = doc.id;
      connectedDocumentId = doc.id;
      await connectDocument(doc.id);
      if (destroyed || token !== loadToken) return;
      if (!pageDocumentState.initialLoaded) {
        error =
          pageDocumentState.loadError ||
          noticesState.editorError ||
          "Could not load profile page.";
      }
    } catch (err) {
      if (destroyed || token !== loadToken) return;
      error = errorText(err);
    } finally {
      if (!destroyed && token === loadToken) {
        loading = false;
      }
    }
  }

  onMount(() => {
    void loadProfileDocument();
    return () => {
      destroyed = true;
      if (connectedDocumentId) {
        closeSelectedPage(connectedDocumentId);
        connectedDocumentId = null;
      }
    };
  });

  let ready = $derived(
    documentId !== null &&
      routingState.selectedId === documentId &&
      pageDocumentState.initialLoaded,
  );
  let showReadOnlyEmpty = $derived(
    !isSelf &&
      !loading &&
      !error &&
      (documentId === null ||
        (ready && !hasNonEmptyContent(pageSectionsState.pageSections))),
  );
</script>

<section
  class="profile-doc-section"
  aria-labelledby="user-profile-doc-title"
>
  <header class="profile-doc-head">
    <h2 id="user-profile-doc-title">Profile</h2>
    {#if isSelf}
      <span class="profile-doc-note muted small">Only you can edit</span>
    {/if}
  </header>

  {#if loading}
    <p class="profile-doc-status muted small">Loading profile page…</p>
  {:else if error}
    <div class="profile-doc-error">
      <p class="error small" role="alert">{error}</p>
      <button
        type="button"
        class="secondary small"
        aria-label={`Retry loading ${shownName}'s profile page`}
        onclick={() => void loadProfileDocument()}
      >
        Retry
      </button>
    </div>
  {:else if showReadOnlyEmpty}
    <p class="profile-doc-empty muted">
      Nothing added to this profile yet.
    </p>
  {:else if ready}
    <article
      class="page profile-doc-canvas"
      class:profile-doc-readonly={!accessState.pageCanWrite}
      class:reordering={arrangeState.pageReorderMode}
      aria-label={`${shownName}'s profile page`}
      onpointerdown={handleArrangePointerDown}
      onpointerup={handleArrangePointerUp}
      onfocusin={(event) => noteArrangeTarget(event.target)}
    >
      <PageBody />
    </article>
  {/if}
</section>

<style>
  .profile-doc-section {
    min-inline-size: 0;
  }

  .profile-doc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-block-end: 7px;
    border-block-end: 1px solid var(--border);
  }

  .profile-doc-head h2 {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .profile-doc-note {
    font-size: 12px;
  }

  .profile-doc-status,
  .profile-doc-empty {
    margin: 0;
    padding-block: 14px;
    padding-inline: 4px;
    font-size: 13px;
  }

  .profile-doc-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 4px;
  }

  .profile-doc-error p {
    margin: 0;
  }

  .page.profile-doc-canvas {
    inline-size: 100%;
    margin: 0;
    padding-block: 16px 48px;
    padding-inline: 36px 12px;
  }

  .page.profile-doc-canvas.profile-doc-readonly {
    padding-inline: 4px 12px;
  }

  .page.profile-doc-canvas.reordering {
    padding-inline: 52px;
  }

  @container view-layout (inline-size <= 520px) {
    .page.profile-doc-canvas {
      padding-inline: 28px 4px;
    }

    .page.profile-doc-canvas.profile-doc-readonly {
      padding-inline: 2px 4px;
    }
  }
</style>
