<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { Draft } from '@/lib/forms/draft.svelte'
  import { displayValue, formatTime, logTone, updateBytes } from '@/lib/utils/format'
  import type { ResolvedFolder } from '@/lib/models/folders'
  import type { DocumentId } from '@/lib/models/ids'
  import type { ReferenceState } from '@/lib/models/referenceState'
  import type { LogEntry } from '@/lib/api/socket'
  import {
    SIMPLE_SECTION_TYPES,
    SECTION_TYPES,
    sectionTypeLabel,
    type HistoryEvent,
    type ModeKind,
    type SimpleSectionType,
    type Snapshot,
    type WatchedSection,
    type WhoAmI,
  } from '@/lib/models/types'

  interface Props {
    snapshot: Snapshot
    initialLoaded: boolean
    selectedId: DocumentId | null
    editorError: string
    session: WhoAmI | null
    indexId: DocumentId | null
    indexStatus: string
    indexError: string
    indexReady: boolean
    indexDocument: unknown
    indexTreeDraft: Draft<string>
    treeError: string
    treeResolving: boolean
    resolvedPageIds: DocumentId[]
    orphanStatus: string
    orphanRunning: boolean
    creatingPage: boolean
    selectedFolder: ResolvedFolder | null
    canCreateFolderKey: (key: string | null | undefined) => boolean
    onclose: () => void
    onRefreshWorkspace: () => void
    onNewPage: () => void
    onCleanupOrphans: () => void
    onSaveIndexTree: () => void
    onResolveTree: () => void

    shapeName: string
    shapeSections: Array<{ name: string; type: SimpleSectionType }>
    valueDraft: Draft<string>
    selectedSection: string
    rawJson: boolean
    refTarget: string
    refSection: string
    showRawSnapshot: boolean
    rawSnapshot: string
    onDefineShape: () => void
    onSelectSection: (name: string) => void
    onResetDraft: () => void
    onSetSection: () => void
    onReadSectionWasm: () => void
    onReadSectionServer: () => void
    onTakeSnapshot: () => void

    mode: ModeKind
    sectionNames: string
    deltaCount: number
    documentEventCount: number
    sectionEventCount: number
    watchedSections: Record<string, WatchedSection>
    onChangeMode: (kind: ModeKind) => void
    onReconnect: () => void

    references: ReferenceState[]
    onSelectPage: (id: DocumentId) => void

    history: HistoryEvent[]
    historyCursor: string | null
    historyLoading: boolean
    historyError: string
    onLoadHistory: (cursor: string | null, append: boolean) => void

    stringSections: string[]
    stressSection: string
    stressCount: number
    stressRunning: boolean
    largeRunning: boolean
    stressStatus: string
    largeStatus: string
    onRunManyUpdates: () => void
    onRunLargeUpdate: () => void

    logEntries: LogEntry[]
    onClearLog: () => void
  }

  let {
    snapshot,
    initialLoaded,
    selectedId,
    editorError,
    session,
    indexId,
    indexStatus,
    indexError,
    indexReady,
    indexDocument,
    indexTreeDraft,
    treeError,
    treeResolving,
    resolvedPageIds,
    orphanStatus,
    orphanRunning,
    creatingPage,
    selectedFolder,
    canCreateFolderKey,
    onclose,
    onRefreshWorkspace,
    onNewPage,
    onCleanupOrphans,
    onSaveIndexTree,
    onResolveTree,
    shapeName = $bindable('page'),
    shapeSections = $bindable([]),
    valueDraft,
    selectedSection = $bindable(''),
    rawJson = $bindable(false),
    refTarget = $bindable(''),
    refSection = $bindable(''),
    showRawSnapshot,
    rawSnapshot,
    onDefineShape,
    onSelectSection,
    onResetDraft,
    onSetSection,
    onReadSectionWasm,
    onReadSectionServer,
    onTakeSnapshot,
    mode,
    sectionNames = $bindable(''),
    deltaCount,
    documentEventCount,
    sectionEventCount,
    watchedSections,
    onChangeMode,
    onReconnect,
    references,
    onSelectPage,
    history,
    historyCursor,
    historyLoading,
    historyError,
    onLoadHistory,
    stringSections,
    stressSection = $bindable(''),
    stressCount = $bindable(20),
    stressRunning,
    largeRunning,
    stressStatus,
    largeStatus,
    onRunManyUpdates,
    onRunLargeUpdate,
    logEntries,
    onClearLog,
  }: Props = $props()
</script>

  <div
    class="drawer-backdrop"
    role="presentation"
    onclick={onclose}
  ></div>
  <aside class="dev-drawer" aria-label="Developer tools">
    <div class="drawer-header">
      <div>
        <h2>Dev tools</h2>
        <p class="muted small">
          Protocol, section inspector, history, and stress checks.
        </p>
      </div>
      <button class="drawer-close" onclick={onclose}>
        <Icon name="close" size={18} />
      </button>
    </div>

    <div class="drawer-content">
      <details class="card instructions">
        <summary>Setup and acceptance checks</summary>
        <div class="instruction-body">
          <p>Start PostgreSQL and the Axum server, then the Vite page:</p>
          <pre>docker compose up --build
cd web
bun install
bun run dev</pre>
          <p>
            Open <code>http://localhost:5173</code>. The Vite proxy forwards
            <code>/login</code>, <code>/whoami</code>, <code>/documents</code> and
            <code>/ws</code> to <code>127.0.0.1:3000</code>.
          </p>
          <p>
            The WASM package is generated into <code>web/src/wasm</code>.
            Rebuild it with <code>bun run build:wasm</code>.
          </p>
        </div>
      </details>

      <section class="card workspace-card">
        <div class="card-head">
          <h2>Workspace</h2>
          <button
            class="secondary"
            onclick={() => onRefreshWorkspace()}
            disabled={treeResolving}
          >
            Resolve folders
          </button>
        </div>
        <p class="muted small">
          The sidebar follows the page index document. Each folder is a backend
          property filter resolved on the client.
        </p>
        {#if indexError}
          <p class="error">{indexError}</p>
        {/if}
        {#if orphanStatus}
          <p class="muted small">{orphanStatus}</p>
        {/if}
        <div class="row wrap">
          <button onclick={() => onNewPage()} disabled={creatingPage ||
            !selectedFolder ||
            !canCreateFolderKey(selectedFolder.filter.folder)}>
            New page
          </button>
          <button
            class="secondary"
            onclick={() => onCleanupOrphans()}
            disabled={orphanRunning || !indexReady}
          >
            Move orphans to trash
          </button>
        </div>
        {#if session}
          <p class="muted small">Signed in as <code>{session.user_id}</code>.</p>
        {/if}
      </section>

      <section class="card index-card">
        <div class="card-head">
          <h2>Page index</h2>
          <span class="pill">{indexStatus}</span>
        </div>
        <p class="muted small">
          The index document defines folders. Every folder filter is queried
          with <code>GET /documents?property=value&amp;content_type=page</code>.
          Pages that match no folder are moved to trash.
        </p>
        {#if indexId}
          <p class="muted small">Index document: <code>{indexId}</code></p>
        {/if}
        {#if treeError}
          <p class="error">{treeError}</p>
        {/if}
        <label>
          Tree JSON
          <textarea
            bind:value={indexTreeDraft.value}
            rows="10"
            spellcheck="false"
            placeholder={'{"nodes":[{"name":"Workspace","filter":{"folder":"<root-uuid>"}}]}'}
          ></textarea>
        </label>
        <div class="row wrap">
          <button onclick={onSaveIndexTree} disabled={!indexDocument}>Save tree</button>
          <button
            class="secondary"
            onclick={() => onResolveTree()}
            disabled={treeResolving}
          >
            Resolve filters
          </button>
        </div>
        <p class="muted small">
          {resolvedPageIds.length} page(s) matched.
          {#if treeResolving}Resolving…{/if}
        </p>
      </section>

      <section class="card inspector-card">
        <div class="card-head">
          <h2>Section inspector</h2>
          {#if selectedId}
            <code class="doc-id">{selectedId}</code>
          {/if}
        </div>
        {#if editorError}
          <p class="error">{editorError}</p>
        {/if}
        {#if !selectedId}
          <p class="muted">Select a page to inspect its CRDT sections.</p>
        {:else if !initialLoaded}
          <p class="muted">Waiting for initial Yrs state…</p>
        {:else if !snapshot.shape}
          <div class="define-shape">
            <h3>Define the document shape</h3>
            <p class="muted">
              The shape is immutable. Section types:
              <code>{SECTION_TYPES.map(sectionTypeLabel).join(', ')}</code>.
            </p>
            <label>
              Shape name
              <input bind:value={shapeName} placeholder="page" />
            </label>
            <div class="shape-sections">
              {#each shapeSections as row, index (index)}
                <div class="shape-section-row">
                  <input bind:value={row.name} placeholder="section name" />
                  <select bind:value={row.type}>
                    {#each SIMPLE_SECTION_TYPES as type (type)}
                      <option value={type}>{type}</option>
                    {/each}
                  </select>
                  <button
                    class="secondary"
                    onclick={() => {
                      shapeSections = shapeSections.filter((_, item) => item !== index)
                    }}
                    disabled={shapeSections.length === 1}
                  >
                    Remove
                  </button>
                </div>
              {/each}
            </div>
            <div class="row">
              <button
                class="secondary"
                onclick={() => {
                  shapeSections = [...shapeSections, { name: '', type: 'string' }]
                }}
              >
                Add section
              </button>
              <button onclick={onDefineShape}>defineShape</button>
            </div>
          </div>
        {:else}
          <div class="shape-summary">
            <div>
              <span class="muted small">shape</span>
              <strong>{snapshot.shape.name}</strong>
            </div>
            <div class="section-chips">
              {#each Object.entries(snapshot.shape.sections) as [section, type] (section)}
                <span class="chip"><code>{section}</code> {sectionTypeLabel(type)}</span>
              {/each}
            </div>
          </div>

          <div class="section-editor">
            <div class="row">
              <label>
                Section
                <select
                  value={selectedSection}
                  onchange={(event) => onSelectSection(event.currentTarget.value)}
                >
                  {#each Object.entries(snapshot.shape.sections) as [section, type] (section)}
                    <option value={section}>{section} ({sectionTypeLabel(type)})</option>
                  {/each}
                </select>
              </label>
              <label class="checkbox">
                <input type="checkbox" bind:checked={rawJson} />
                Raw JSON
              </label>
              <button class="secondary" onclick={onResetDraft}>Load current</button>
            </div>

            {#if rawJson}
              <label>
                Value JSON
                <textarea
                  bind:value={valueDraft.value}
                  rows="4"
                  spellcheck="false"
                  placeholder={'null, {"nested": true}, "2026-02-30"'}
                ></textarea>
              </label>
              <div class="row wrap">
                <span class="muted small">Invalid-value samples:</span>
                <button class="secondary small" onclick={() => (valueDraft.value = 'null')}>null</button>
                <button class="secondary small" onclick={() => (valueDraft.value = '{"nested":true}')}>
                  embedded object
                </button>
                <button class="secondary small" onclick={() => (valueDraft.value = '"2026-02-30"')}>
                  invalid date
                </button>
                <button
                  class="secondary small"
                  onclick={() => (valueDraft.value = '"2026-11-24T21:00:00"')}
                >
                  datetime without TZ
                </button>
              </div>
            {:else if snapshot.shape.sections[selectedSection] === 'reference'}
              <div class="row">
                <label>
                  Target document ID
                  <input bind:value={refTarget} placeholder="document UUID" />
                </label>
                <label>
                  Target section (optional)
                  <input bind:value={refSection} placeholder="displayName" />
                </label>
              </div>
              <p class="muted small">
                Stored as <code>{'{"$ref":"<document-uuid>","section":"<section>"}'}</code>;
                no version is added.
              </p>
            {:else if snapshot.shape.sections[selectedSection] === 'boolean'}
              <label>
                Value
                <select bind:value={valueDraft.value}>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'array'}
              <label>
                Value JSON array
                <textarea
                  bind:value={valueDraft.value}
                  rows="3"
                  spellcheck="false"
                  placeholder={'["one", 2, {"$ref":"<document-uuid>","section":"title"}]'}
                ></textarea>
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'number'}
              <label>
                Value
                <input type="number" step="any" bind:value={valueDraft.value} />
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'date'}
              <label>
                Value
                <input type="date" bind:value={valueDraft.value} />
              </label>
            {:else if snapshot.shape.sections[selectedSection] === 'datetime_tz'}
              <label>
                Value (RFC 3339 with timezone)
                <input bind:value={valueDraft.value} placeholder="2026-11-24T21:00:00+01:00" />
              </label>
            {:else}
              <label>
                Value
                <input bind:value={valueDraft.value} />
              </label>
            {/if}

            <div class="row wrap">
              <button onclick={onSetSection}>setSection</button>
              <button class="secondary" onclick={onReadSectionWasm}>getSection (WASM)</button>
              <button class="secondary" onclick={() => onReadSectionServer()}>
                get_section (server)
              </button>
              <button class="secondary" onclick={onTakeSnapshot}>snapshot</button>
            </div>
          </div>

          <div class="sections-table">
            <table>
              <thead>
                <tr><th>Section</th><th>Type</th><th>Value</th></tr>
              </thead>
              <tbody>
                {#each Object.entries(snapshot.shape.sections) as [section, type] (section)}
                  <tr>
                    <td><code>{section}</code></td>
                    <td>{sectionTypeLabel(type)}</td>
                    <td>
                      {#if section in snapshot.sections}
                        <span class="value">{displayValue(snapshot.sections[section])}</span>
                      {:else}
                        <span class="muted">absent</span>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>

          {#if showRawSnapshot}
            <details open>
              <summary>WASM snapshot</summary>
              <pre class="snapshot">{rawSnapshot}</pre>
            </details>
          {/if}
        {/if}
      </section>

      <section class="card subscriptions">
        <div class="card-head">
          <h2>Subscriptions</h2>
          {#if selectedId}
            <button
              class="secondary"
              onclick={() => {
                if (selectedId) onReconnect()
              }}
            >
              Reconnect
            </button>
          {/if}
        </div>
        <div class="row wrap">
          <label class="radio">
            <input
              type="radio"
              name="mode"
              checked={mode === 'stream'}
              onchange={() => onChangeMode('stream')}
            />
            Binary stream
          </label>
          <label class="radio">
            <input
              type="radio"
              name="mode"
              checked={mode === 'document'}
              onchange={() => onChangeMode('document')}
            />
            Document events
          </label>
          <label class="radio">
            <input
              type="radio"
              name="mode"
              checked={mode === 'sections'}
              onchange={() => onChangeMode('sections')}
            />
            Sections only
          </label>
        </div>
        {#if mode === 'sections'}
          <label>
            Sections (comma separated)
            <input bind:value={sectionNames} placeholder="title, intro" />
          </label>
          <button class="secondary" onclick={() => onChangeMode('sections')}>
            Re-subscribe
          </button>
        {/if}
        <p class="muted small">
          Changing mode reconnects so the full initial state is reloaded. The
          unsubscribed binary stream has no metadata; document events pair a
          JSON event ID with each binary delta; section mode sends no binary
          deltas after the initial state.
        </p>
        <div class="counters">
          <span>document deltas: <strong>{deltaCount}</strong></span>
          <span>document events: <strong>{documentEventCount}</strong></span>
          <span>section events: <strong>{sectionEventCount}</strong></span>
        </div>
        {#if Object.keys(watchedSections).length > 0}
          <table>
            <thead>
              <tr><th>Section</th><th>Event</th><th>Value</th></tr>
            </thead>
            <tbody>
              {#each Object.entries(watchedSections) as [section, watched] (section)}
                <tr>
                  <td><code>{section}</code></td>
                  <td>#{watched.id}</td>
                  <td>
                    {#if watched.present}
                      <span class="value">{displayValue(watched.value)}</span>
                    {:else}
                      <span class="removed">removed</span>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </section>

      <section class="card references">
        <h2>References</h2>
        {#if references.length === 0}
          <p class="muted">
            No reference sections point at another document. Set a
            <code>reference</code> section to
            <code>{'{"$ref":"<target-uuid>"}'}</code>.
          </p>
        {:else}
          {#each references as reference (reference.key)}
            <div class="reference-row">
              <div class="reference-head">
                <div>
                  <strong>
                    {reference.sourceSection}{reference.sourceIndex !== null
                      ? `[${reference.sourceIndex}]`
                      : ''}
                  </strong>
                  <span class="muted">→</span>
                  <code>{reference.targetId}</code>
                  {#if reference.sections.length > 0}
                    <span class="muted">.</span>
                    <code>{reference.sections.join(', ')}</code>
                  {/if}
                </div>
                <div class="row">
                  <span
                    class="pill small"
                    class:good={reference.status === 'live'}
                    class:warn={reference.status === 'connecting'}
                    class:bad={reference.status === 'error' || reference.status === 'closed'}
                  >
                    {reference.status}
                  </span>
                  <button
                    class="secondary small"
                    onclick={() => onSelectPage(reference.targetId)}
                  >
                    Open target
                  </button>
                </div>
              </div>
              {#if reference.error}
                <p class="error">{reference.error}</p>
              {:else if reference.sections.length > 1}
                <pre class="reference-value">{displayValue(reference.values ?? {})}</pre>
              {:else if reference.sections.length === 1}
                {#if reference.present === false}
                  <p class="removed">
                    removed{#if reference.eventId} (event #{reference.eventId}){/if}
                  </p>
                {:else if reference.present}
                  <pre class="reference-value">{displayValue(reference.value)}</pre>
                  {#if reference.eventId}
                    <p class="muted small">event #{reference.eventId}</p>
                  {/if}
                {:else}
                  <p class="muted">Waiting for the target section…</p>
                {/if}
              {:else if reference.value}
                <pre class="reference-value">{displayValue(reference.value)}</pre>
              {:else}
                <p class="muted">Loading the target document’s latest state…</p>
              {/if}
            </div>
          {/each}
        {/if}
        <p class="muted small">
          References are resolved through a second WebSocket. Section references
          subscribe to the target section, so edits in another tab appear live.
        </p>
      </section>

      <section class="card history">
        <div class="card-head">
          <h2>Event history</h2>
          <button
            class="secondary"
            onclick={() => onLoadHistory(null, false)}
            disabled={historyLoading || !selectedId}
          >
            First page
          </button>
        </div>
        {#if historyError}
          <p class="error">{historyError}</p>
        {/if}
        {#if historyLoading && history.length === 0}
          <p class="muted">Loading events…</p>
        {:else if history.length === 0}
          <p class="muted">No events yet.</p>
        {:else}
          <table>
            <thead>
              <tr><th>Event ID</th><th>Created</th><th>Actor</th><th>Update</th></tr>
            </thead>
            <tbody>
              {#each history as event (event.id)}
                <tr>
                  <td>#{event.id}</td>
                  <td>{formatTime(event.created_at)}</td>
                  <td><code>{event.actor_id}</code></td>
                  <td>{updateBytes(event.update_base64).toLocaleString()} B</td>
                </tr>
              {/each}
            </tbody>
          </table>
          <button
            class="secondary"
            onclick={() => onLoadHistory(historyCursor, true)}
            disabled={historyLoading || !historyCursor}
          >
            {historyLoading ? 'Loading…' : 'Older events'}
          </button>
        {/if}
      </section>

      <section class="card stress">
        <h2>Stress checks</h2>
        <label>
          String section
          <select bind:value={stressSection} disabled={stringSections.length === 0}>
            {#each stringSections as section (section)}
              <option value={section}>{section}</option>
            {/each}
          </select>
        </label>
        {#if stringSections.length === 0}
          <p class="muted small">Add a string section to run the stress checks.</p>
        {/if}
        <div class="row wrap">
          <label>
            Updates
            <input type="number" min="1" max="200" bind:value={stressCount} />
          </label>
          <button onclick={() => onRunManyUpdates()} disabled={stressRunning || largeRunning}>
            {stressRunning ? 'Running…' : 'Many updates + reconnect'}
          </button>
          <button
            class="secondary"
            onclick={() => onRunLargeUpdate()}
            disabled={stressRunning || largeRunning}
          >
            {largeRunning ? 'Running…' : 'Large update (>256 KiB)'}
          </button>
        </div>
        {#if stressStatus}
          <p class={stressStatus.startsWith('FAIL') ? 'error' : 'notice'}>{stressStatus}</p>
        {/if}
        {#if largeStatus}
          <p class={largeStatus.startsWith('FAIL') ? 'error' : 'notice'}>{largeStatus}</p>
        {/if}
        <p class="muted small">
          Timing is informational. Reconnecting proves the latest state was
          restored; it does not prove O(1) lookup. The backend’s full-state
          decode still costs proportional to document size.
        </p>
      </section>

      <section class="card protocol-log">
        <div class="card-head">
          <h2>Protocol log</h2>
          <button class="secondary" onclick={onClearLog}>Clear</button>
        </div>
        {#if logEntries.length === 0}
          <p class="muted">No protocol traffic yet.</p>
        {:else}
          <ol class="log-list">
            {#each logEntries as entry, index (index)}
              <li class={logTone(entry.direction)}>
                <span class="log-time">{new Date(entry.at).toLocaleTimeString()}</span>
                <span class="log-direction">{entry.direction}</span>
                <span class="log-text">{entry.text}</span>
              </li>
            {/each}
          </ol>
        {/if}
      </section>
    </div>
  </aside>
