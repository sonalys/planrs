<script lang="ts">
  /*
   * FR-SEED-009–FR-SEED-011, FR-SEED-013: the main area of a workspace with no
   * pages. Only an administrator is offered the demo content.
   */
  interface Props {
    canSeed: boolean
    seeding: boolean
    error: string
    onseed: () => void
  }

  let { canSeed, seeding, error, onseed }: Props = $props()
</script>

<section class="empty-workspace workspace-empty" aria-labelledby="empty-workspace-title">
  <div class="empty-icon" aria-hidden="true">🗂️</div>
  <h2 id="empty-workspace-title">This workspace is empty</h2>
  {#if canSeed}
    <p class="muted">
      Add the demo content to explore pages, views, tables, checklists, a
      canvas, and sharing, or create your first page from the sidebar.
    </p>
    <button
      type="button"
      class="empty-workspace-action"
      onclick={onseed}
      disabled={seeding}
      aria-busy={seeding}
    >
      {seeding ? 'Adding demo content…' : 'Add demo content'}
    </button>
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}
  {:else}
    <p class="muted">
      There are no pages here yet. An administrator can add the first ones.
    </p>
  {/if}
</section>
