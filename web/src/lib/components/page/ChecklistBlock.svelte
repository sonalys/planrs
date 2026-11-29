<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte'
  import type { AwarenessSelection } from '@/lib/collab/awareness'
  import { remoteSelectionRects } from '@/lib/collab/textSelection'
  import { isRichTextEmpty, richTextToPlainText } from '@/lib/editor/richText'
  import type {
    ChecklistDraft,
    ChecklistEntryEditor,
    ChecklistItemState,
  } from '@/lib/models/checklist'
  import { REDACTED_REASON, REDACTED_REFERENCE } from '@/lib/models/references'
  import {
    CHECKLIST_CLIPBOARD_MIME,
    type ChecklistClipboardEntry,
    serializeChecklistClipboard,
  } from '@/lib/editor/checklistClipboard'
  import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
  import { PLANRS_CLIPBOARD_MIME } from '@/lib/editor/richTextClipboard'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

  interface Props {
    items: ChecklistItemState[]
    draft: ChecklistDraft | null
    supported: boolean
    labelName: string
    editor: ChecklistEntryEditor | null
    dragKey: string | null
    drop: { index: number } | null
    dropActive: boolean
    canWriteSource: () => boolean
    itemCanWrite: (item: ChecklistItemState) => boolean
    collaborationFor: (key: string) => RichTextEditorProps['collaboration']
    remoteSelections: Record<string, AwarenessSelection[]>
    linkOptions: RichTextEditorProps['referenceOptions']
    currentUser: RichTextEditorProps['currentUser']
    users: RichTextEditorProps['users']
    referenceValues: RichTextEditorProps['referenceValues']
    resolveReferenceValue: NonNullable<
      RichTextEditorProps['referenceValueResolver']
    >
    resolveReferencePropertyValue: NonNullable<
      RichTextEditorProps['referencePropertyValueResolver']
    >
    openDocumentReference: NonNullable<RichTextEditorProps['onOpenReference']>
    openUser: NonNullable<RichTextEditorProps['onOpenUser']>
    loadReferenceTarget: NonNullable<
      RichTextEditorProps['loadReferenceTarget']
    >
    onToggle: (item: ChecklistItemState) => void
    onSaveLabel: (item: ChecklistItemState, html: string) => void
    onEdit: (item: ChecklistItemState) => void
    onRemove: (item: ChecklistItemState) => void
    onEnterItem: (item: ChecklistItemState) => void
    onDraftEnter: (html: string) => void
    onDraftLabel: (html: string) => void
    onDraftBlur: (html: string) => void
    onDraftNavigate: (direction: -1 | 1) => void
    onReferencesChange: (
      item: ChecklistItemState,
      references: Parameters<
        NonNullable<RichTextEditorProps['onreferenceschange']>
      >[0],
    ) => void
    onPasteEntries: (
      item: ChecklistItemState,
      entries: ChecklistClipboardEntry[],
    ) => void
    onFocusAdjacent: (item: ChecklistItemState, direction: -1 | 1) => void
    onDragStart: (event: DragEvent, key: string) => void
    onDragEnd: () => void
    onSlotDragOver: (event: DragEvent, index: number) => void
    onSlotDrop: (event: DragEvent, index: number) => void
    onReorderKeydown: (event: KeyboardEvent, key: string) => void
    editorPanel: Snippet
  }

  let {
    items,
    draft,
    supported,
    labelName,
    editor,
    dragKey,
    drop,
    dropActive,
    canWriteSource,
    itemCanWrite,
    collaborationFor,
    remoteSelections,
    linkOptions,
    currentUser,
    users,
    referenceValues,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    openUser,
    loadReferenceTarget,
    onToggle,
    onSaveLabel,
    onEdit,
    onRemove,
    onEnterItem,
    onDraftEnter,
    onDraftLabel,
    onDraftBlur,
    onDraftNavigate,
    onReferencesChange,
    onPasteEntries,
    onFocusAdjacent,
    onDragStart,
    onDragEnd,
    onSlotDragOver,
    onSlotDrop,
    onReorderKeydown,
    editorPanel,
  }: Props = $props()

  let draftAnchored = $derived(
    draft?.afterTargetId
      ? items.some((entry) => entry.targetId === draft?.afterTargetId)
      : false,
  )

  let checklistElement = $state<HTMLDivElement | null>(null)
  let selectionBridgeActive = $state(false)
  let selectionBridgeAvailable = $derived(
    canWriteSource() && items.some((item) => itemCanWrite(item)),
  )
  let selectionBridge = $derived(
    selectionBridgeActive && selectionBridgeAvailable,
  )
  const selectionHandles = new Map<string, RichTextSelectionHandle>()

  interface SelectedLabelPart {
    key: string
    item: ChecklistItemState | null
    handle: RichTextSelectionHandle
    range: Range
    full: boolean
    writable: boolean
  }

  function registerSelectionHandle(
    key: string,
    handle: RichTextSelectionHandle | null,
  ): void {
    if (handle) selectionHandles.set(key, handle)
    else selectionHandles.delete(key)
  }

  // Desktop row actions ignore the pointer so a press in their area starts a
  // text selection like the rest of the row. Clicks are routed to the action
  // whose bounds contain the release point, and a drag never triggers one.
  const rowPresses = new WeakMap<HTMLElement, { x: number; y: number }>()

  function handleRowPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return
    const row = event.currentTarget
    if (!(row instanceof HTMLElement)) return
    rowPresses.set(row, { x: event.clientX, y: event.clientY })
  }

  function handleRowClick(
    event: MouseEvent,
    item: ChecklistItemState,
  ): void {
    const row = event.currentTarget
    if (!(row instanceof HTMLElement)) return
    const press = rowPresses.get(row)
    rowPresses.delete(row)
    const target = event.target
    if (
      target instanceof Element &&
      target.closest('button, a, input, [data-checklist-handle]')
    ) {
      return
    }
    if (event.detail === 0 || !itemCanWrite(item) || !canWriteSource()) {
      return
    }
    if (
      press &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4
    ) {
      return
    }
    for (const action of row.querySelectorAll<HTMLElement>(
      '[data-row-action]',
    )) {
      const rect = action.getBoundingClientRect()
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        continue
      }
      event.preventDefault()
      event.stopPropagation()
      if (action.dataset.rowAction === 'edit') onEdit(item)
      else if (action.dataset.rowAction === 'remove') onRemove(item)
      return
    }
  }

  function normalizedLabelText(value: string): string {
    return value.replace(/\s+/g, ' ').trim()
  }

  function intersectRange(range: Range, node: HTMLElement): Range | null {
    if (!range.intersectsNode(node)) return null
    const bounds = document.createRange()
    bounds.selectNodeContents(node)
    const intersection = range.cloneRange()
    if (bounds.comparePoint(range.startContainer, range.startOffset) < 0) {
      intersection.setStart(bounds.startContainer, bounds.startOffset)
    }
    if (bounds.comparePoint(range.endContainer, range.endOffset) > 0) {
      intersection.setEnd(bounds.endContainer, bounds.endOffset)
    }
    return intersection.collapsed ? null : intersection
  }

  function selectedLabelParts(range: Range): SelectedLabelPart[] {
    const parts: SelectedLabelPart[] = []
    for (const [key, handle] of selectionHandles) {
      const intersection = intersectRange(range, handle.dom)
      if (!intersection) continue
      const item = items.find((entry) => entry.key === key) ?? null
      const selected = normalizedLabelText(intersection.toString())
      const whole = normalizedLabelText(handle.dom.textContent ?? '')
      parts.push({
        key,
        item,
        handle,
        range: intersection,
        full: selected !== '' && selected === whole,
        writable: item
          ? itemCanWrite(item) && canWriteSource()
          : canWriteSource(),
      })
    }
    return parts.sort((left, right) =>
      left.handle.dom.compareDocumentPosition(right.handle.dom) &
      Node.DOCUMENT_POSITION_FOLLOWING
        ? -1
        : 1,
    )
  }

  function checklistClipboardParts(): SelectedLabelPart[] | null {
    if (!checklistElement) return null
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null
    }
    const range = selection.getRangeAt(0)
    if (
      !checklistElement.contains(range.startContainer) ||
      !checklistElement.contains(range.endContainer)
    ) {
      return null
    }
    const parts = selectedLabelParts(range)
    return parts.length > 0 ? parts : null
  }

  function writeChecklistClipboard(
    event: ClipboardEvent,
    parts: SelectedLabelPart[],
  ): boolean {
    const data = event.clipboardData
    if (!data) return false
    const values = parts.flatMap((part) => {
      const value = part.handle.copyRange(part.range)
      return value ? [{ part, value }] : []
    })
    if (values.length === 0) return false
    data.clearData()
    data.setData(
      'text/html',
      values.map(({ value }) => value.html).join(''),
    )
    data.setData(
      'text/plain',
      values.map(({ value }) => value.text).join('\n'),
    )
    data.setData(
      CHECKLIST_CLIPBOARD_MIME,
      serializeChecklistClipboard(
        values.map(({ part, value }) => ({
          html: value.html,
          text: value.text,
          ...(part.item
            ? {
                reference: {
                  $ref: part.item.targetId,
                  label: part.item.mapping.label,
                  done: part.item.mapping.done,
                },
              }
            : {}),
        })),
      ),
    )
    // One label keeps the lossless rich-text flavour. A multi-entry copy uses
    // the HTML value so each entry stays a separate labelled value.
    if (values.length === 1) {
      const value = values[0]?.value
      if (value) data.setData(PLANRS_CLIPBOARD_MIME, value.planrs)
    }
    return true
  }

  function handleChecklistCopy(event: ClipboardEvent): void {
    const parts = checklistClipboardParts()
    if (!parts || !writeChecklistClipboard(event, parts)) return
    event.preventDefault()
    event.stopPropagation()
    deactivateSelectionBridge(true)
  }

  function handleChecklistCut(event: ClipboardEvent): void {
    const parts = checklistClipboardParts()
    if (!parts) return
    const writable = parts.filter((part) =>
      part.writable && (part.full || !part.item?.labelIsReference),
    )
    if (writable.length === 0) return
    if (!writeChecklistClipboard(event, parts)) return
    event.preventDefault()
    event.stopPropagation()
    for (const part of writable) {
      if (part.item && part.full) onRemove(part.item)
      else part.handle.deleteRange(part.range)
    }
    deactivateSelectionBridge(true)
  }

  function eventElement(event: Event): Element | null {
    const target = event.target
    if (target instanceof Element) return target
    return target instanceof Node ? target.parentElement : null
  }

  function caretInsideLabel(): boolean {
    const selection = window.getSelection()
    const anchor =
      selection?.anchorNode instanceof Element
        ? selection.anchorNode
        : selection?.anchorNode?.parentElement
    return Boolean(anchor?.closest('.rich-text-editor'))
  }

  function preventUnlabelledInput(event: InputEvent): void {
    // The editable ancestor exists only to bridge one selection across the
    // label editors. Its own gaps are not editable content.
    if (caretInsideLabel()) return
    event.preventDefault()
  }

  function preventUnlabelledPaste(event: ClipboardEvent): void {
    if (eventElement(event)?.closest('.rich-text-editor')) return
    event.preventDefault()
  }

  function activateSelectionBridge(event: PointerEvent | MouseEvent): void {
    if (event.button > 0 || !selectionBridgeAvailable) return
    if (!eventElement(event)?.closest('.rich-text-editor')) return
    // The editable ancestor is only needed for the gesture that selects across
    // labels. Keeping it off otherwise preserves ProseMirror keyboard focus.
    checklistElement?.setAttribute('contenteditable', 'true')
    selectionBridgeActive = true
  }

  function deactivateSelectionBridge(force: boolean | Event = false): void {
    if (!selectionBridgeActive) return
    const forced = force === true
    const selection = window.getSelection()
    // Keep the bridge while a cross-label selection exists; removing the
    // editable ancestor would clamp it back into one label before copy/cut.
    if (!forced && selection && !selection.isCollapsed) {
      if (document.activeElement === checklistElement) {
        checklistElement?.blur()
      }
      return
    }
    selectionBridgeActive = false
    checklistElement?.removeAttribute('contenteditable')
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
      return
    }
    const anchor =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement
    const editor = anchor?.closest<HTMLElement>('.rich-text-content')
    if (!editor) return
    const handle = [...selectionHandles.values()].find(
      (entry) => entry.dom === editor,
    )
    if (handle?.focusRange(selection.getRangeAt(0).cloneRange())) return
    if (document.activeElement !== editor) editor.focus({ preventScroll: true })
  }
</script>

<svelte:window
  onpointerup={deactivateSelectionBridge}
  onpointercancel={deactivateSelectionBridge}
/>

{#if supported}
  <div
    class="checklist"
    role="list"
    bind:this={checklistElement}
    contenteditable={selectionBridge ? 'true' : undefined}
    onpointerdowncapture={activateSelectionBridge}
    onmousedowncapture={activateSelectionBridge}
    oncopycapture={handleChecklistCopy}
    oncutcapture={handleChecklistCut}
    onpastecapture={preventUnlabelledPaste}
    onbeforeinput={preventUnlabelledInput}
  >
    {#snippet draftRow()}
      {#if draft && canWriteSource()}
        <div
          class="check-row checklist-draft"
          role="listitem"
          data-checklist-key={draft.key}
          data-focus-key="checklist:draft"
        >
          <input type="checkbox" disabled aria-label={labelName} />
          <div class="check-label-editor">
            {#await import('@/lib/components/editor/RichTextEditor.svelte')}
              <div class="rich-text-loading skeleton" aria-hidden="true"></div>
            {:then { default: RichTextEditor }}
              <RichTextEditor
                value={draft.label}
                collaboration={null}
                compact
                inlineOnly
                singleLine
                placeholder={labelName}
                ariaLabel={labelName}
                referenceOptions={linkOptions}
                users={users}
                currentUser={currentUser}
                referenceValueResolver={resolveReferenceValue}
                referencePropertyValueResolver={resolveReferencePropertyValue}
                onOpenReference={openDocumentReference}
                onOpenUser={openUser}
                loadReferenceTarget={loadReferenceTarget}
                referenceValues={referenceValues}
                onchange={onDraftLabel}
                onEnter={onDraftEnter}
                onblur={onDraftBlur}
                onNavigateSection={(direction) =>
                  onDraftNavigate(direction === 'previous' ? -1 : 1)}
              />
            {/await}
          </div>
        </div>
      {/if}
    {/snippet}
    {#snippet dropSlot(index: number)}
      <div
        class="check-slot"
        class:available={dropActive}
        class:active={drop?.index === index}
        data-drop-proxy
        aria-hidden="true"
        ondragover={(event) => onSlotDragOver(event, index)}
        ondrop={(event) => onSlotDrop(event, index)}
      ></div>
    {/snippet}
    {#each items as item, index (item.key)}
      {@render dropSlot(index)}
      {@const itemLabel = richTextToPlainText(item.label)}
      {@const selectionKey = item.labelIsProperty
        ? `checklist:${item.targetId}`
        : null}
      {@const rowSelections =
        selectionKey && item.label !== REDACTED_REFERENCE
          ? (remoteSelections[selectionKey] ?? [])
          : []}
      <!-- The row is a touch-only drag source so desktop text selection stays
           native; desktop reorders with Alt+↑/↓. It is also a focus fallback
           after a keyboard reorder; the editor inside stays the primary focus
           target. -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="check-row"
        role="listitem"
        data-checklist-key={item.key}
        data-checklist-target={item.targetId}
        data-touch-drag={itemCanWrite(item) && canWriteSource()
          ? 'hold'
          : undefined}
        tabindex="-1"
        class:done={item.done}
        class:redacted={item.label === REDACTED_REFERENCE}
        class:dragging={dragKey === item.key}
        title={item.label === REDACTED_REFERENCE ? REDACTED_REASON : item.error}
        ondragstart={(event) => {
          // A text selection drag starts inside the label editor. Only the
          // touch row (target is the row) and the gutter grip (target is the
          // handle) may start a checklist reorder.
          const target = event.target
          if (
            target instanceof Element &&
            target !== event.currentTarget &&
            !target.closest('[data-checklist-handle]')
          ) {
            event.preventDefault()
            return
          }
          onDragStart(event, item.key)
        }}
        ondragend={onDragEnd}
        onpointerdown={handleRowPointerDown}
        onclick={(event) => handleRowClick(event, item)}
        onkeydown={(event) => {
          if (
            !event.altKey ||
            (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
          ) {
            return
          }
          event.preventDefault()
          event.stopPropagation()
          onReorderKeydown(event, item.key)
        }}
      >
        <input
          type="checkbox"
          checked={item.done}
          disabled={!itemCanWrite(item) || !canWriteSource()}
          aria-label={`Mark ${itemLabel || labelName} complete`}
          onchange={() => onToggle(item)}
        />
        <div
          class="check-label-editor"
          data-focus-key={`checklist:${item.targetId}`}
          data-selection-key={selectionKey ?? undefined}
          data-selection-private={selectionKey ? 'true' : undefined}
          use:remoteSelectionRects={rowSelections}
          ondragstartcapture={(event) => {
            // Firefox starts an HTML5 text drag when the pointer moves on
            // selected label text, which moves the text and can reach the row
            // reorder handler. Selection already marks the drag start, so
            // cancel the drag here and leave reordering to the grip and the
            // touch row.
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          {#if item.label === REDACTED_REFERENCE}
            <div class="redacted-checklist-label" title={REDACTED_REASON}>
              {REDACTED_REFERENCE}
            </div>
          {:else if item.loaded}
            {#await import('@/lib/components/editor/RichTextEditor.svelte')}
              <div class="rich-text-loading skeleton" aria-hidden="true"></div>
            {:then { default: RichTextEditor }}
              <RichTextEditor
                value={item.label}
                collaboration={item.labelIsProperty
                  ? null
                  : collaborationFor(`checklist:${item.targetId}`)}
                readOnly={item.labelIsReference || !itemCanWrite(item) || !canWriteSource()}
                nativeSelection
                compact
                inlineOnly
                singleLine
                placeholder={labelName}
                ariaLabel={labelName}
                referenceOptions={linkOptions}
                users={users}
                currentUser={currentUser}
                referenceValueResolver={resolveReferenceValue}
                referencePropertyValueResolver={resolveReferencePropertyValue}
                onOpenReference={openDocumentReference}
                onOpenUser={openUser}
                loadReferenceTarget={loadReferenceTarget}
                referenceValues={referenceValues}
                onreferenceschange={(ids) =>
                  onReferencesChange(item, ids)}
                onpastechecklist={(entries) => onPasteEntries(item, entries)}
                onselectionhandle={(handle) =>
                  registerSelectionHandle(item.key, handle)}
                onNavigateSection={(direction) =>
                  onFocusAdjacent(
                    item,
                    direction === 'previous' ? -1 : 1,
                  )}
                onchange={() => {}}
                onEnter={() => onEnterItem(item)}
                onblur={(html) => {
                  if (!item.labelIsReference) {
                    onSaveLabel(item, isRichTextEmpty(html) ? '' : html)
                  }
                }}
              />
            {/await}
          {:else}
            <div class="rich-text-loading skeleton" aria-hidden="true"></div>
          {/if}
        </div>
        {#if itemCanWrite(item) && canWriteSource()}
          <button
            type="button"
            class="row-action check-entry-props"
            class:active={editor?.mode === 'edit' && editor.key === item.key}
            data-touch-drag-ignore
            data-row-action="edit"
            title="Edit entry"
            aria-label="Edit entry"
            onclick={() => onEdit(item)}
          >
            <Icon name="pencil" />
          </button>
          <button
            class="row-action"
            data-touch-drag-ignore
            data-row-action="remove"
            title="Remove item"
            aria-label="Remove checklist item"
            onclick={() => onRemove(item)}
          >
            <Icon name="trash" />
          </button>
        {/if}
        {#if itemCanWrite(item) && canWriteSource()}
          <button
            type="button"
            class="check-drag"
            draggable="true"
            data-touch-drag="immediate"
            data-checklist-handle={item.targetId}
            title="Drag to reorder (Alt+↑/↓)"
            aria-label="Reorder checklist item"
          >
            <Icon name="grip" />
          </button>
        {/if}
      </div>
      {#if editor?.mode === 'edit' && editor.key === item.key}
        {@render editorPanel()}
      {/if}
      {#if draft && draft.afterTargetId === item.targetId}
        {@render draftRow()}
      {/if}
    {/each}
    {@render dropSlot(items.length)}
    {#if draft && !draftAnchored}
      {@render draftRow()}
    {/if}
  </div>
{:else}
  <p class="muted small">
    This page uses an older checklist format. Create a new page to use
    document-backed checklist items.
  </p>
{/if}
