<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import type { AwarenessBlockSelection } from '@/lib/collab/awareness'
  import type {
    ChecklistDraft,
    ChecklistItemState,
  } from '@/lib/models/page/checklist'
  import {
    type ChecklistClipboardEntry,
    PAGE_COVERS_EVENT,
    PAGE_CUT_EVENT,
  } from '@/lib/editor/checklistClipboard'
  import { registerClipboardOwner } from '@/lib/editor/clipboardCommands'
  import { PAGE_COPY_EVENT } from '@/lib/editor/pageClipboard'
  import { PLACE_CARET_EVENT } from '@/lib/editor/richTextSelection'
  import type { ArrowAxis } from '@/lib/navigation/pageSectionFocus'
  import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
  import type { ChecklistRowConfig } from './checklistRowState.svelte'
  import { createChecklistDomPool } from './checklistDomPool'
  import { createChecklistSelectionClipboard } from './checklistSelectionClipboard'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

  interface Props {
    items: ChecklistItemState[]
    draft: ChecklistDraft | null
    supported: boolean
    labelName: string
    dragKey: string | null
    drop: { index: number } | null
    dropActive: boolean
    /** A view mirrors its source; it owns no reorder slots or grips. */
    reorderable?: boolean
    canWriteSource: () => boolean
    itemCanWrite: (item: ChecklistItemState) => boolean
    collaborationFor: (key: string) => RichTextEditorProps['collaboration']
    remoteSelections: Record<string, AwarenessBlockSelection[]>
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
    onError?: RichTextEditorProps['onError']
    onToggle: (item: ChecklistItemState) => void
    onIndent: (item: ChecklistItemState, direction: -1 | 1) => void
    onRemove: (item: ChecklistItemState) => void
    /**
     * A cut removed whole entries and trimmed other labels. The page applies
     * both as one step so one undo restores the cut.
     */
    onCutSelection?: (
      removed: ChecklistItemState[],
      trimmed: Array<{ item: ChecklistItemState; html: string }>,
    ) => void
    onEnterItem: (item: ChecklistItemState) => 'keep' | undefined
    onDraftEnter: (html: string) => 'clear' | undefined
    onDraftLabel: (html: string, key: string) => void
    onDraftBlur: (html: string, key: string) => void
    onDraftNavigate: (direction: -1 | 1) => void
    /** Backspace in an entry that holds no text. */
    onBackspaceEmptyItem?: (item: ChecklistItemState) => void
    /** Backspace in the new-entry row while it holds no text. */
    onDraftBackspace?: () => void
    onDraftIndent: (direction: -1 | 1) => void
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
    onFocusAdjacent: (
      item: ChecklistItemState,
      direction: -1 | 1,
      axis?: ArrowAxis,
    ) => void
    onDragStart: (event: DragEvent, key: string) => void
    onDragEnd: () => void
    onSlotDragOver: (event: DragEvent, index: number) => void
    onSlotDrop: (event: DragEvent, index: number) => void
    onReorderKeydown: (event: KeyboardEvent, key: string) => void
  }

  let props: Props = $props()

  const reorderable = $derived(props.reorderable ?? true)

  let checklistElement = $state<HTMLDivElement | null>(null)
  let listRoot = $state<HTMLDivElement | null>(null)
  let selectionBridgeActive = $state(false)
  let selectionBridgeAvailable = $derived(
    props.canWriteSource() && props.items.some((item) => props.itemCanWrite(item)),
  )
  let selectionBridge = $derived(
    selectionBridgeActive && selectionBridgeAvailable,
  )

  // Rows are mounted by hand, so pass one reactive config object instead of
  // frozen props; a later user directory or collaboration factory then reaches
  // every editor without remounting it.
  const rowConfig = $state<ChecklistRowConfig>({
    labelName: '',
    collaborationFor: () => null,
    linkOptions: [],
    currentUser: null,
    users: [],
    resolveReferenceValue: async () => '',
    resolveReferencePropertyValue: async () => '',
    openDocumentReference: async () => {},
    openUser: () => {},
    loadReferenceTarget: async () => ({ properties: [], sections: [] }),
    onError: undefined,
  })

  const selectionClipboard = createChecklistSelectionClipboard({
    getChecklistElement: () => checklistElement,
    getDraftElement: () => domPool.getDraftElement(),
    getItems: () => props.items,
    canWriteSource: () => props.canWriteSource(),
    itemCanWrite: (item) => props.itemCanWrite(item),
    isBridgeActive: () => selectionBridgeActive,
    setBridgeActive: (active) => {
      selectionBridgeActive = active
    },
    isBridgeAvailable: () => selectionBridgeAvailable,
    onRemove: (item) => props.onRemove(item),
    get onCutSelection() {
      return props.onCutSelection
    },
  })

  const domPool = createChecklistDomPool({
    rowConfig,
    canWriteSource: () => props.canWriteSource(),
    onToggle: (item) => props.onToggle(item),
    onIndent: (item, direction) => props.onIndent(item, direction),
    onRemove: (item) => props.onRemove(item),
    onEnterItem: (item) => props.onEnterItem(item),
    onDraftEnter: (html) => props.onDraftEnter(html),
    onDraftLabel: (html, key) => props.onDraftLabel(html, key),
    onDraftBlur: (html, key) => props.onDraftBlur(html, key),
    onDraftNavigate: (direction) => props.onDraftNavigate(direction),
    onDraftIndent: (direction) => props.onDraftIndent(direction),
    get onBackspaceEmptyItem() {
      return props.onBackspaceEmptyItem
    },
    get onDraftBackspace() {
      return props.onDraftBackspace
    },
    onReferencesChange: (item, references) =>
      props.onReferencesChange(item, references),
    onPasteEntries: (item, entries) => props.onPasteEntries(item, entries),
    onFocusAdjacent: (item, direction, axis) =>
      axis
        ? props.onFocusAdjacent(item, direction, axis)
        : props.onFocusAdjacent(item, direction),
    onDragStart: (event, key) => props.onDragStart(event, key),
    onDragEnd: () => props.onDragEnd(),
    onSlotDragOver: (event, index) => props.onSlotDragOver(event, index),
    onSlotDrop: (event, index) => props.onSlotDrop(event, index),
    onReorderKeydown: (event, key) => props.onReorderKeydown(event, key),
    onRegisterSelectionHandle: (key, handle) =>
      selectionClipboard.registerSelectionHandle(key, handle),
  })

  $effect.pre(() => {
    // Fill the shared editor config before rows mount and update it in place
    // so mounted rows see later user-directory, reference, or collaboration
    // changes.
    rowConfig.labelName = props.labelName
    rowConfig.collaborationFor = props.collaborationFor
    rowConfig.linkOptions = props.linkOptions
    rowConfig.currentUser = props.currentUser
    rowConfig.users = props.users
    rowConfig.resolveReferenceValue = props.resolveReferenceValue
    rowConfig.resolveReferencePropertyValue = props.resolveReferencePropertyValue
    rowConfig.openDocumentReference = props.openDocumentReference
    rowConfig.openUser = props.openUser
    rowConfig.loadReferenceTarget = props.loadReferenceTarget
    rowConfig.onError = props.onError
  })

  $effect(() => {
    domPool.reconcile(listRoot, {
      items: props.items,
      draft: props.draft,
      labelName: props.labelName,
      canWriteSource: props.canWriteSource(),
      itemCanWrite: props.itemCanWrite,
      remoteSelections: props.remoteSelections,
      referenceValues: props.referenceValues ?? {},
      dragKey: props.dragKey,
      drop: props.drop,
      dropActive: props.dropActive,
      reorderable,
    })
  })

  // Clipboard commands for selections inside this checklist reach it before
  // the label editors do.
  $effect(() => {
    if (!checklistElement) return
    return registerClipboardOwner(checklistElement, {
      order: 'outer',
      copy: ({ cut, data }) =>
        cut
          ? selectionClipboard.cutChecklistSelection(data)
          : selectionClipboard.copyChecklistSelection(data),
      paste: ({ target }) => selectionClipboard.shouldDropPaste(target),
    })
  })

  $effect(() => {
    if (!selectionBridgeActive) return
    document.addEventListener(
      'selectionchange',
      selectionClipboard.handleDocumentSelectionChange,
    )
    return () =>
      document.removeEventListener(
        'selectionchange',
        selectionClipboard.handleDocumentSelectionChange,
      )
  })

  /**
   * FR-CHECK-060: the page puts a caret in one of the labels
   * (`PLACE_CARET_EVENT`), as for a press beside the content
   * (FR-SECTION-070), while a selection across entries still holds the
   * bridge open. The open bridge makes the whole checklist one editing host,
   * so the label could not take focus or the caret and the old selection
   * stayed. Close the bridge first; the label then takes the caret itself.
   */
  $effect(() => {
    const element = checklistElement
    if (!element) return
    const handler = (): void =>
      selectionClipboard.deactivateSelectionBridge(true)
    element.addEventListener(PLACE_CARET_EVENT, handler, true)
    return () => element.removeEventListener(PLACE_CARET_EVENT, handler, true)
  })

  $effect(() => {
    const element = checklistElement
    if (!element) return
    const handler = (event: KeyboardEvent) =>
      domPool.handleChecklistKeydown(event)
    element.addEventListener('keydown', handler, true)
    return () => element.removeEventListener('keydown', handler, true)
  })

  /**
   * FR-CHECK-053: a press on a checkbox, or on the label around it that is
   * as tall as the row, ticks it and does nothing to the selection. Left to
   * the browser, a press that moves a little before it lifts is no click and
   * leaves the selection in that label, in front of the checkbox, where no
   * editor holds it.
   */
  $effect(() => {
    const element = checklistElement
    if (!element) return
    const handler = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Element && target.closest('.check-row > label')) {
        event.preventDefault()
      }
    }
    element.addEventListener('mousedown', handler)
    return () => element.removeEventListener('mousedown', handler)
  })

  $effect(() => {
    const element = checklistElement
    if (!element) return
    element.addEventListener(PAGE_CUT_EVENT, selectionClipboard.handlePageCut)
    element.addEventListener(
      PAGE_COVERS_EVENT,
      selectionClipboard.handlePageCovers,
    )
    element.addEventListener(PAGE_COPY_EVENT, selectionClipboard.handlePageCopy)
    return () => {
      element.removeEventListener(
        PAGE_CUT_EVENT,
        selectionClipboard.handlePageCut,
      )
      element.removeEventListener(
        PAGE_COVERS_EVENT,
        selectionClipboard.handlePageCovers,
      )
      element.removeEventListener(
        PAGE_COPY_EVENT,
        selectionClipboard.handlePageCopy,
      )
    }
  })

  $effect(() => {
    if (props.draft) {
      domPool.syncDraftIndent(props.draft.indent)
    }
  })

  $effect(() => {
    // Keep the list alive across route changes and drop mounted editors.
    return () => domPool.destroyRows()
  })

  function handleAddItem(): void {
    const last = props.items.findLast((entry) => !entry.foreign)
    if (!last) return
    props.onEnterItem({ ...last, indent: 0 })
  }
</script>

<svelte:window
  onpointerup={selectionClipboard.deactivateSelectionBridge}
  onpointercancel={selectionClipboard.deactivateSelectionBridge}
/>

{#if props.supported}
  <div
    class="checklist"
    class:is-dragging={props.dropActive || props.dragKey !== null}
    bind:this={checklistElement}
    contenteditable={selectionBridge ? 'true' : undefined}
    onpointerdowncapture={selectionClipboard.activateSelectionBridge}
    onpointermovecapture={selectionClipboard.extendChecklistSelection}
    onmousedowncapture={selectionClipboard.activateSelectionBridge}
    onbeforeinput={selectionClipboard.preventUnlabelledInput}
  >
    <div class="checklist-editor" bind:this={listRoot}></div>
    {#if props.canWriteSource() && reorderable && !props.draft && props.items.length > 0}
      <button
        type="button"
        class="checklist-add-item"
        contenteditable="false"
        data-touch-drag-ignore
        onclick={handleAddItem}
      >
        <span aria-hidden="true">+</span>
        <span>Add item</span>
      </button>
    {/if}
  </div>
{:else}
  <p class="muted small">
    This page uses an older checklist format. Create a new page to use
    document-backed checklist items.
  </p>
{/if}
