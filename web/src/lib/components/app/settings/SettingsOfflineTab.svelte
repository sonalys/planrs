<script lang="ts" module>
  import type {
    OfflineDocumentUsage,
    OfflinePagePolicy,
  } from "@/lib/storage/jsonCache";

  export interface OfflineStorageRow extends OfflineDocumentUsage {
    accessedAt: number;
    inRotation: boolean;
    isIndex: boolean;
    policy: OfflinePagePolicy;
    title: string;
  }
</script>

<script lang="ts">
  import { pwaState } from "@/lib/app/core/pwa.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import { formatBytes, formatTime } from "@/lib/utils/format";
  import { OFFLINE_DOCUMENT_LIMIT_OPTIONS } from "@/lib/storage/jsonCache";

  interface Props {
    networkOnline: boolean;
    offlineStorageLoading: boolean;
    offlineStoragePageCount: number;
    offlineStorageBytes: number;
    offlinePolicies: Record<string, OfflinePagePolicy>;
    offlineStorageQuota: { usage: number; quota: number } | null;
    offlineLimit: number;
    offlineStorageBusy: string | null;
    offlineStorageError: string;
    offlineStorageNotice: string;
    offlineStorageRows: OfflineStorageRow[];
    onLoadOfflineStorage: () => void;
    onSetOfflineLimit: (value: string) => void;
    onSetOfflinePolicy: (id: string, value: string) => void;
    onRemoveOfflinePage: (id: string) => void;
    onPruneUnusedOfflinePages: () => void;
    onConfirmClearOfflinePages: () => void;
  }

  let {
    networkOnline,
    offlineStorageLoading,
    offlineStoragePageCount,
    offlineStorageBytes,
    offlinePolicies,
    offlineStorageQuota,
    offlineLimit,
    offlineStorageBusy,
    offlineStorageError,
    offlineStorageNotice,
    offlineStorageRows,
    onLoadOfflineStorage,
    onSetOfflineLimit,
    onSetOfflinePolicy,
    onRemoveOfflinePage,
    onPruneUnusedOfflinePages,
    onConfirmClearOfflinePages,
  }: Props = $props();

  const uid = $props.id();
  const visibleRows = $derived(
    offlineStorageRows.filter(
      (entry) =>
        !entry.isIndex &&
        (entry.policy === "pinned" || entry.policy === "excluded"),
    ),
  );
</script>

<section class="card settings-card">
  <div class="settings-card-head">
    <div>
      <h3>Offline storage</h3>
      <p class="muted small">
        Recently opened pages stay on this device, up to your limit.
      </p>
    </div>
    <button
      type="button"
      class="secondary small"
      onclick={() => void onLoadOfflineStorage()}
      disabled={offlineStorageLoading}
    >
      {offlineStorageLoading ? "Checking…" : "Refresh"}
    </button>
  </div>
  <div class="settings-rows">
    <div class="settings-row">
      <span>Connection</span>
      <span class="settings-status" class:online={networkOnline}>
        {networkOnline ? "Online" : "Offline — edits sync later"}
      </span>
    </div>
    <div class="settings-row">
      <span>Pages cached</span>
      <strong>{offlineStoragePageCount}</strong>
    </div>
    <div class="settings-row">
      <span>Offline data</span>
      <strong>{formatBytes(offlineStorageBytes)}</strong>
    </div>
    {#if Object.keys(offlinePolicies).length > 0}
      <div class="settings-row">
        <span>Page rules</span>
        <strong>{Object.keys(offlinePolicies).length}</strong>
      </div>
    {/if}
    {#if offlineStorageQuota && offlineStorageQuota.quota > 0}
      <div class="settings-row">
        <span>Site storage</span>
        <strong>
          {formatBytes(offlineStorageQuota.usage)} of {formatBytes(
            offlineStorageQuota.quota,
          )}
        </strong>
      </div>
    {/if}
    {#if pwaState.storagePersisted !== null}
      <div class="settings-row">
        <span>Storage protection</span>
        <strong>
          {pwaState.storagePersisted ? "Persistent" : "Browser-managed"}
        </strong>
      </div>
    {/if}
  </div>
  <div class="settings-limit">
    <label for={`${uid}-offline-limit`}>Keep the last</label>
    <Select
      id={`${uid}-offline-limit`}
      ariaLabel="Rotating offline pages limit"
      value={String(offlineLimit)}
      options={[
        ...OFFLINE_DOCUMENT_LIMIT_OPTIONS.map((option) => ({
          value: String(option),
          label: `${option} pages`,
        })),
        ...(!(OFFLINE_DOCUMENT_LIMIT_OPTIONS as readonly number[]).includes(
          offlineLimit,
        )
          ? [{ value: String(offlineLimit), label: `${offlineLimit} pages` }]
          : []),
      ]}
      onchange={onSetOfflineLimit}
    />
    <span>rotating pages offline</span>
  </div>
  <p class="muted small">
    “Always keep” pages are not counted toward the limit. Pages with unsynced
    edits stay until they reach the server, and the workspace index is kept so
    offline startup still works.
  </p>
</section>

<section class="card settings-card">
  <div class="settings-card-head">
    <div>
      <h3>Offline page rules</h3>
      <p class="muted small">
        Pages set to Always keep or Never cache. Pages left on Rotate are
        managed automatically.
      </p>
    </div>
    <button
      type="button"
      class="secondary small"
      onclick={() => void onPruneUnusedOfflinePages()}
      disabled={offlineStorageBusy !== null}
    >
      {offlineStorageBusy === "prune" ? "Pruning…" : "Prune unused"}
    </button>
  </div>
  {#if offlineStorageError}
    <p class="error small" role="alert">{offlineStorageError}</p>
  {/if}
  {#if offlineStorageNotice}
    <p class="muted small" role="status" aria-live="polite">
      {offlineStorageNotice}
    </p>
  {/if}
  {#if offlineStorageLoading}
    <p class="muted small">Checking local storage…</p>
  {:else if visibleRows.length === 0}
    <p class="settings-empty">No custom page rules set yet.</p>
  {:else}
    <ul class="offline-pages">
      {#each visibleRows as entry (entry.id)}
        <li class="offline-page-row">
          <div class="offline-page-info">
            <span class="offline-page-title">{entry.title}</span>
            <span class="offline-page-meta">
              <span>
                {formatBytes(entry.stateBytes + entry.pendingBytes)}
              </span>
              {#if entry.pendingCount > 0}
                <span class="settings-status">
                  {entry.pendingCount} unsynced
                </span>
              {:else if entry.isIndex}
                <span>Kept for offline startup</span>
              {:else if entry.policy === "excluded"}
                <span>Never cached</span>
              {:else if entry.policy === "pinned"}
                <span>Always kept</span>
              {:else if entry.inRotation}
                <span>
                  Last opened {formatTime(
                    new Date(entry.accessedAt).toISOString(),
                  )}
                </span>
              {:else}
                <span>Not in rotation</span>
              {/if}
            </span>
          </div>
          {#if !entry.isIndex}
            <div class="offline-page-actions">
              <Select
                ariaLabel={`Offline policy for ${entry.title}`}
                value={entry.policy}
                disabled={offlineStorageBusy !== null}
                options={[
                  { value: "auto", label: "Rotate" },
                  { value: "pinned", label: "Always keep" },
                  { value: "excluded", label: "Never cache" },
                ]}
                onchange={(value) => onSetOfflinePolicy(entry.id, value)}
              />
              {#if entry.stateBytes > 0 || entry.pendingBytes > 0}
                <button
                  type="button"
                  class="secondary small"
                  disabled={offlineStorageBusy !== null}
                  aria-label={`Remove offline copy of ${entry.title}`}
                  onclick={() => void onRemoveOfflinePage(entry.id)}
                >
                  {offlineStorageBusy === entry.id
                    ? "Removing…"
                    : "Remove copy"}
                </button>
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<section class="card settings-card">
  <div class="settings-card-head">
    <div>
      <h3>Clear offline copies</h3>
      <p class="muted small">
        Resets page rules. Pages with unsynced edits are kept so no work is
        lost.
      </p>
    </div>
    <button
      type="button"
      class="secondary small danger-text"
      onclick={onConfirmClearOfflinePages}
      disabled={offlineStorageBusy !== null}
    >
      {offlineStorageBusy === "clear" ? "Clearing…" : "Clear offline pages"}
    </button>
  </div>
</section>
