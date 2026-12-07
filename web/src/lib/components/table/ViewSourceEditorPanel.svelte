<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import type { ViewSourceState } from '@/lib/app/viewSources.svelte'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
  import ViewBlockPreview from '@/lib/components/view/ViewBlockPreview.svelte'
  import PopupForm from '@/lib/forms/PopupForm.svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import type { PageSectionEntry } from '@/lib/models/types'
  import { routeHash } from '@/lib/navigation/router'
  import type { ViewSourceEditorState } from '@/lib/table/tableEditors'
  import { floatAnchoredPanel } from '@/lib/utils/actions'

  /**
   * FR-SECTION-078: a view's source picker. A page is chosen first; its
   * blocks are then listed in page order, each drawn small, and one is
   * chosen by pointer or keyboard.
   */
  interface Props {
    editor: ViewSourceEditorState
    pageOptions: ComponentProps<typeof SearchPicker>['options']
    /** The chosen page's live copy, or null before it is held. */
    source: ViewSourceState | null
    /** The blocks of the chosen page a view can show, in page order. */
    candidates: PageSectionEntry[]
    showUnlink: boolean
    /** What Unlink does to this view, shown as the button's tooltip. */
    unlinkTitle?: string
    unpublished: boolean
    onclose: () => void
    /** Choose the source page; null clears it. */
    onChoosePage: (id: DocumentId | null) => void
    onChooseBlock: (blockId: string) => void
    onClear: () => void
    onSave: () => void
  }

  let {
    editor,
    pageOptions,
    source,
    candidates,
    showUnlink,
    unlinkTitle = '',
    unpublished,
    onclose,
    onChoosePage,
    onChooseBlock,
    onClear,
    onSave,
  }: Props = $props()

  const uid = $props.id()
  const unlinkHintId = `${uid}-unlink-hint`

  // FR-SECTION-131: keep the floating view source picker clamped below the
  // sticky topbar so its top header and upward search dropdown never clip.
  const position = (node: HTMLElement) => {
    const inner = floatAnchoredPanel(node, editor.anchor)
    let clamping = false
    const clampBelowTopbar = () => {
      if (clamping) return
      const currentTop = Number.parseFloat(node.style.top)
      if (!Number.isFinite(currentTop)) return
      const topbar = document.querySelector<HTMLElement>('.topbar')
      const topbarBottom = Math.ceil(topbar?.getBoundingClientRect().bottom ?? 0)
      const minTop = Math.max(10, topbarBottom + 8)
      if (currentTop < minTop) {
        clamping = true
        node.style.top = `${minTop}px`
        clamping = false
      }
    }
    const observer =
      typeof MutationObserver === 'function'
        ? new MutationObserver(clampBelowTopbar)
        : null
    observer?.observe(node, { attributes: true, attributeFilter: ['style'] })
    clampBelowTopbar()
    return {
      update(next?: string) {
        if (typeof next === 'string') inner.update?.(next)
        clampBelowTopbar()
      },
      destroy() {
        observer?.disconnect()
        inner.destroy?.()
      },
    }
  }

  let listbox = $state<HTMLElement | null>(null)
  /** The option that takes Tab focus, moved by the arrow keys. */
  let active = $state<{ page: DocumentId | null; id: string } | null>(null)

  const pageTitle = $derived(
    pageOptions.find((option) => option.id === editor.docId)?.title ||
      'the page',
  )
  const sourceHref = $derived(
    editor.docId ? routeHash(null, editor.docId, editor.block ?? null) : null,
  )
  const canSave = $derived(!editor.loading && !!editor.docId && !!editor.block)
  const focusId = $derived.by(() => {
    if (
      active &&
      active.page === editor.docId &&
      candidates.some((candidate) => candidate.id === active?.id)
    ) {
      return active.id
    }
    return (
      candidates.find((candidate) => candidate.id === editor.block)?.id ??
      candidates[0]?.id ??
      null
    )
  })

  function optionAt(index: number): HTMLElement | null {
    const options = listbox?.querySelectorAll<HTMLElement>('[role="option"]')
    return options?.[index] ?? null
  }

  function moveTo(index: number): void {
    const candidate = candidates[index]
    if (!candidate) return
    active = { page: editor.docId, id: candidate.id }
    optionAt(index)?.focus()
  }

  function choose(candidate: PageSectionEntry): void {
    active = { page: editor.docId, id: candidate.id }
    if (candidate.id !== editor.block) onChooseBlock(candidate.id)
  }

  /** Link, read at the moment of the key or click that asks for it. */
  function save(): void {
    if (!editor.loading && editor.docId && editor.block) onSave()
  }

  function handleKeydown(event: KeyboardEvent, index: number): void {
    const last = candidates.length - 1
    switch (event.key) {
      case 'ArrowDown':
        moveTo(Math.min(index + 1, last))
        break
      case 'ArrowUp':
        moveTo(Math.max(index - 1, 0))
        break
      case 'Home':
        moveTo(0)
        break
      case 'End':
        moveTo(last)
        break
      case 'Enter': {
        const candidate = candidates[index]
        if (!candidate) return
        // Enter on the chosen block links it; on another, chooses it.
        if (candidate.id === editor.block) save()
        else choose(candidate)
        break
      }
      case ' ': {
        const candidate = candidates[index]
        if (candidate) choose(candidate)
        break
      }
      default:
        return
    }
    event.preventDefault()
  }

  // Bring the chosen block into sight once the list first shows it.
  let revealed = ''
  $effect(() => {
    const list = listbox
    const chosen = editor.block
    const page = editor.docId
    if (!list || !chosen || candidates.length === 0) return
    const key = `${page}|${chosen}`
    if (revealed === key) return
    revealed = key
    list
      .querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest' })
  })
</script>

<PopupForm
  class="table-cell-setup view-source-picker"
  ariaLabel="Link view source"
  {position}
  keepFocus={[editor.anchor]}
  {unpublished}
  {onclose}
>
  <div class="checklist-page-field">
    <div class="view-source-field-header">
      <span>Source page</span>
      {#if sourceHref}
        <a
          class="view-source-open"
          href={sourceHref}
          onclick={(event) => {
            if (
              event.button === 0 &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey
            ) {
              onclose()
            }
          }}
        >
          Open source page ↗
        </a>
      {/if}
    </div>
    <SearchPicker
      value={editor.docId}
      options={pageOptions}
      placeholder="Search pages…"
      ariaLabel="Search view source pages"
      autoOpen={!editor.docId}
      onchange={(id) => onChoosePage(id === '' ? null : (id as DocumentId))}
    />
  </div>
  {#if editor.docId}
    <div class="checklist-page-field view-source-field">
      <span>Block</span>
      {#if source?.status === 'error'}
        <p class="error small">{source.error}</p>
      {:else if !source || source.status === 'loading'}
        <div class="view-source-blocks" aria-busy="true">
          <span class="view-block-summary" role="status">
            Reading the page's blocks…
          </span>
          {#each [0, 1, 2] as index (index)}
            <div class="view-source-option view-source-option-skeleton">
              <span class="skeleton"></span>
              <span class="skeleton"></span>
            </div>
          {/each}
        </div>
      {:else if candidates.length === 0}
        <p class="muted small">That page has no blocks to view.</p>
      {:else}
        <div
          bind:this={listbox}
          class="view-source-blocks"
          role="listbox"
          aria-label={`Blocks of ${pageTitle}`}
        >
          {#each candidates as candidate, index (candidate.id)}
            <div
              class="view-source-option"
              role="option"
              aria-selected={candidate.id === editor.block}
              tabindex={candidate.id === focusId ? 0 : -1}
              data-block-id={candidate.id}
              onclick={() => choose(candidate)}
              ondblclick={() => {
                choose(candidate)
                save()
              }}
              onkeydown={(event) => handleKeydown(event, index)}
            >
              <ViewBlockPreview pageId={editor.docId} block={candidate} />
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
  {#if editor.error}
    <p class="error small">{editor.error}</p>
  {/if}
  {#if showUnlink}
    <p class="view-source-unlink-hint" id={unlinkHintId}>
      {unlinkTitle ||
        'Unlinking copies the viewed items into this page so you can edit them independently.'}
    </p>
  {/if}
  <div class="checklist-page-actions">
    {#if showUnlink}
      <button
        type="button"
        class="secondary small"
        title={unlinkTitle || undefined}
        aria-describedby={unlinkHintId}
        onclick={onClear}
      >
        Unlink
      </button>
    {/if}
    <button type="button" class="secondary small" onclick={onclose}>
      Cancel
    </button>
    <button type="button" class="small" disabled={!canSave} onclick={onSave}>
      Link
    </button>
  </div>
</PopupForm>
