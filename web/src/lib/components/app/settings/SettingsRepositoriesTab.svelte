<script lang="ts">
  import "@/styles/settings.css";
  import { onMount, tick } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { FieldErrors } from "@/lib/components/app/plugins/fieldErrors.svelte";
  import type { Repository } from "@/lib/api/repositories";
  import { dialogsState } from "@/lib/app/core/dialogs.svelte";
  import {
    addRepository,
    loadRepositoriesPage,
    loadRepositoriesStatus,
    removeRepository,
    repositoriesState,
  } from "@/lib/app/repositories/repositories.svelte";

  interface Props {
    online?: boolean;
  }

  let { online = true }: Props = $props();

  const uid = $props.id();

  let urlInput = $state<HTMLInputElement | null>(null);
  let repoUrl = $state("");
  let addProblem = $state("");
  const repoErrors = new FieldErrors();
  const removeButtons = new Map<string, HTMLButtonElement>();
  let pendingFocusIndex: number | null = null;
  let mounted = true;

  const refreshBusy = $derived(
    repositoriesState.loading || repositoriesState.statusLoading,
  );
  const refreshDisabled = $derived(refreshBusy || !online);

  onMount(() => {
    mounted = true;
    if (online) {
      if (!repositoriesState.loaded && !repositoriesState.loading) {
        void loadRepositoriesPage();
      } else if (
        repositoriesState.items.length > 0 &&
        Object.keys(repositoriesState.statuses).length === 0 &&
        !repositoriesState.statusLoading
      ) {
        void loadRepositoriesStatus();
      }
    }
    return () => {
      mounted = false;
    };
  });

  let wasOffline = false;
  $effect(() => {
    if (!online) {
      wasOffline = true;
      return;
    }
    if (wasOffline) {
      wasOffline = false;
      if (!repositoriesState.loaded && !repositoriesState.loading) {
        void loadRepositoriesPage();
      }
    }
  });

  $effect(() => {
    if (dialogsState.confirmDialog !== null || pendingFocusIndex === null)
      return;
    const removedAt = pendingFocusIndex;
    pendingFocusIndex = null;
    void tick().then(() => {
      if (!mounted || dialogsState.confirmDialog !== null) return;
      const nextRepo =
        repositoriesState.items[removedAt] ??
        repositoriesState.items[removedAt - 1] ??
        null;
      const target = nextRepo ? removeButtons.get(nextRepo.id) : urlInput;
      if (target?.isConnected) target.focus();
    });
  });

  function registerRemoveButton(repositoryId: string) {
    return (node: HTMLButtonElement) => {
      removeButtons.set(repositoryId, node);
      return () => {
        if (removeButtons.get(repositoryId) === node) {
          removeButtons.delete(repositoryId);
        }
      };
    };
  }

  function handleRefresh(): void {
    if (refreshDisabled) return;
    void loadRepositoriesPage();
  }

  async function submitRepository(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    addProblem = "";
    if (!repoErrors.check(form)) return;
    repoErrors.clear();
    const problem = await addRepository(repoUrl);
    if (problem) {
      addProblem = problem;
      return;
    }
    repoUrl = "";
    repoErrors.clear();
  }

  function handleRemove(repository: Repository, rowIndex: number): void {
    removeRepository(repository, () => {
      pendingFocusIndex = rowIndex;
    });
  }
</script>

<div class="repos-shell">
  <header class="repos-toolbar">
    <div class="repos-toolbar-copy">
      <h3>Repositories</h3>
      <p class="muted small">
        Manage shared repositories for signed plugins and themes.
      </p>
    </div>
    <button
      type="button"
      class="secondary small refresh-btn"
      aria-disabled={refreshDisabled ? "true" : undefined}
      aria-busy={refreshBusy ? "true" : undefined}
      onclick={handleRefresh}
    >
      <Icon name="refresh" size={14} />
      <span>{refreshBusy ? "Checking repositories" : "Refresh"}</span>
    </button>
  </header>

  {#if repositoriesState.error && (online || repositoriesState.loaded || repositoriesState.items.length > 0)}
    <p class="error small" role="alert">{repositoriesState.error}</p>
  {/if}
  {#if repositoriesState.statusError && online && !repositoriesState.error}
    <p class="error small" role="alert">{repositoriesState.statusError}</p>
  {/if}
  <p class="muted small repos-notice" role="status">
    {repositoriesState.notice}
  </p>

  <section class="card settings-card">
    <form
      class="repo-add-form"
      aria-labelledby={`${uid}-add-repo`}
      novalidate
      onsubmit={(event) => void submitRepository(event)}
      {@attach repoErrors.attach}
    >
      <div>
        <h4 id={`${uid}-add-repo`}>Add a repository</h4>
        <p class="muted small">
          Paste the URL of a repository manifest. Plugins and themes are
          verified using their developer signing keys when you install or update
          them.
        </p>
      </div>
      <div class="repo-input-row">
        <div class="repo-field repo-url-field">
          <label for={`${uid}-repo-url`}>Repository URL</label>
          <span id={`${uid}-repo-url-hint`} class="muted small">
            HTTPS URL to a format-v1 repository manifest JSON.
          </span>
          <input
            bind:this={urlInput}
            id={`${uid}-repo-url`}
            name="url"
            type="url"
            data-label="the repository URL"
            required
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            enterkeyhint="done"
            placeholder="https://example.com/repository/index.json"
            bind:value={repoUrl}
            aria-invalid={repoErrors.shown.url ? "true" : "false"}
            aria-describedby={repoErrors.shown.url
              ? `${uid}-repo-url-hint ${uid}-repo-url-error`
              : `${uid}-repo-url-hint`}
          />
        </div>
        <button
          type="submit"
          disabled={repositoriesState.busy === "add" || !online}
        >
          {repositoriesState.busy === "add" ? "Adding" : "Add repository"}
        </button>
      </div>
      {#if repoErrors.shown.url}
        <p id={`${uid}-repo-url-error`} class="error small">
          <span class="visually-hidden">Error:</span>{" "}{repoErrors.shown.url}
        </p>
      {/if}
      {#if addProblem}
        <p class="error small" role="alert">
          The repository was not added: {addProblem}
        </p>
      {/if}
      <p class="visually-hidden" aria-live="polite">
        {repoErrors.announcement}
      </p>
    </form>
  </section>

  <section class="card settings-card">
    <div class="settings-card-head">
      <h4>
        Configured repositories
        {#if repositoriesState.items.length > 0}
          <Chip size="sm" tabular>{repositoriesState.items.length}</Chip>
        {/if}
      </h4>
    </div>

    {#if !repositoriesState.loaded && repositoriesState.items.length === 0 && repositoriesState.loading}
      <p class="muted small" role="status">Loading repositories</p>
    {:else if !repositoriesState.loaded && repositoriesState.items.length === 0 && (!online || repositoriesState.error)}
      <div class="empty-state-card">
        <div class="empty-state-icon">
          <Icon name="link" size={24} />
        </div>
        <h4>
          {!online
            ? "Repositories need a connection"
            : "Could not load repositories"}
        </h4>
        <p class="muted small">
          {!online
            ? "Reconnect to the server to view and manage repositories."
            : "Check your connection to the server and try again."}
        </p>
        <div class="empty-state-actions">
          <button
            type="button"
            class="small"
            disabled={!online || repositoriesState.loading}
            onclick={() => void loadRepositoriesPage()}
          >
            Try again
          </button>
        </div>
      </div>
    {:else if repositoriesState.items.length === 0}
      <p class="settings-empty">
        No repositories configured. Add a repository URL above to browse plugins
        and themes.
      </p>
    {:else}
      <ul class="repo-list" role="list">
        {#each repositoriesState.items as repository, rowIndex (repository.id)}
          {@const status = repositoriesState.statuses[repository.id] ?? null}
          {@const lastError = status?.last_error ?? repository.last_error ?? null}
          <li class="repo-row">
            <div class="repo-row-info">
              <div class="repo-row-title">
                <strong>{repository.name || repository.url}</strong>
                {#if status && !lastError}
                  <Chip size="sm" tabular>
                    {status.plugin_count}
                    {status.plugin_count === 1 ? "plugin" : "plugins"}
                  </Chip>
                  <Chip size="sm" tabular>
                    {status.theme_count}
                    {status.theme_count === 1 ? "theme" : "themes"}
                  </Chip>
                {:else if lastError}
                  <Chip tone="bad" size="sm">Unavailable</Chip>
                {:else if repositoriesState.statusLoading}
                  <Chip size="sm">Checking</Chip>
                {/if}
              </div>
              {#if status?.description}
                <p class="muted small repo-description">{status.description}</p>
              {/if}
              <span class="muted small mono repo-url-text">
                {repository.url}
              </span>
              {#if lastError}
                <p class="error small">{lastError}</p>
              {/if}
            </div>
            <button
              {@attach registerRemoveButton(repository.id)}
              type="button"
              class="secondary small danger-text"
              disabled={!online || repositoriesState.busy === repository.id}
              onclick={() => handleRemove(repository, rowIndex)}
            >
              Remove{" "}<span class="visually-hidden">
                the repository {repository.name || repository.url}
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>

<style>
  .repos-shell {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .repos-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .repos-toolbar-copy h3 {
    margin: 0;
  }

  .repos-toolbar-copy p {
    margin: 0.2rem 0 0;
  }

  .refresh-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .repos-notice {
    margin: 0;
  }

  .repos-notice:empty {
    display: none;
  }

  .repo-add-form {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .repo-add-form h4,
  .repo-add-form p {
    margin: 0;
  }

  .repo-add-form > div > p {
    margin-block-start: 0.2rem;
  }

  .repo-input-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.55rem;
  }

  .repo-url-field {
    flex: 1 1 18rem;
  }

  .repo-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .repo-field label {
    font-size: var(--text-sm, 0.875rem);
    font-weight: 500;
  }

  .repo-field input:is(:user-invalid, [aria-invalid="true"]) {
    border-color: var(--bad);
  }

  .repo-list {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: 1rem;
    row-gap: 0.6rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .repo-row {
    display: grid;
    grid-template-columns: subgrid;
    grid-column: 1 / -1;
    align-items: center;
    padding-block-start: 0.65rem;
    border-block-start: 1px solid var(--border);
  }

  .repo-row:first-child {
    padding-block-start: 0;
    border-block-start: 0;
  }

  .repo-row-info {
    grid-column: 1;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-inline-size: 0;
  }

  .repo-row > button {
    grid-column: 2;
    justify-self: end;
  }

  .repo-row-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }

  .repo-description {
    margin: 0;
  }

  .repo-url-text {
    overflow-wrap: anywhere;
  }

  .repo-row p {
    margin: 0.15rem 0 0;
  }

  .empty-state-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 0.45rem;
    padding: 1.5rem 1rem;
  }

  .empty-state-icon {
    display: grid;
    place-items: center;
    inline-size: 3rem;
    block-size: 3rem;
    border-radius: 12px;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--muted);
  }

  .empty-state-card h4,
  .empty-state-card p {
    margin: 0;
    max-inline-size: 32rem;
  }

  .empty-state-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-block-start: 0.35rem;
  }

  .danger-text {
    color: var(--bad);
  }
</style>
