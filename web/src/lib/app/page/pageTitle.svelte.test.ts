import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { documentId } from '@/lib/models/ids'
import { accessState } from '@/lib/app/core/access.svelte'
import { emojiDrawer } from '@/lib/app/core/dialogs.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import {
  chooseEmoji,
  handleTitleValue,
  openPageIconPicker,
  pageTitleState,
  saveTitle,
} from './pageTitle.svelte'

/*
 * Requirements: FR-SECTION-155, FR-ASSISTIVE-021 — opening the emoji drawer via
 * `:` blurs the page title input into the picker's search field without
 * prematurely trimming trailing spaces or injecting `"Untitled"` into an empty
 * draft before the emoji is chosen or the drawer is dismissed.
 */

const PAGE_ID = documentId('0190a000-0000-7000-8000-000000000511')

function resetState(initialTitle: string): WasmCrdtDocument {
  const crdt = new WasmCrdtDocument()
  pageDocumentState.crdt = crdt
  pageDocumentState.initialLoaded = true
  routingState.selectedId = PAGE_ID
  accessState.pageCanWrite = true
  pagePropertiesState.pageProperties = { title: initialTitle }
  documentsState.pageTitles = { [PAGE_ID]: initialTitle || 'Untitled' }
  pageTitleState.titleDraft.reset(initialTitle)
  pageTitleState.titleEditing = true
  emojiDrawer.close()
  return crdt
}

describe('pageTitle emoji drawer blur handoff', () => {
  let crdt: WasmCrdtDocument | null = null

  beforeAll(async () => {
    await initWasm()
  })

  afterEach(() => {
    emojiDrawer.close()
    pageDocumentState.crdt = null
    pageDocumentState.initialLoaded = false
    routingState.selectedId = null
    crdt?.free()
    crdt = null
    vi.restoreAllMocks()
  })

  // FR-SECTION-155
  it('preserves trailing space across blur-to-picker when typing `:` at the end of a title', async () => {
    crdt = resetState('Hello ')
    const input = document.createElement('input')
    document.body.append(input)
    try {
      handleTitleValue('Hello ', 'shortcut')
      openPageIconPicker(input, {
        mode: 'insert',
        caret: 'Hello '.length,
        fallbackOpener: input,
      })

      // EmojiPicker focuses its search input, firing blur -> saveTitle().
      saveTitle()
      expect(pageTitleState.titleDraft.value).toBe('Hello ')

      await chooseEmoji('🔥')
      expect(pageTitleState.titleDraft.value).toBe('Hello 🔥')
    } finally {
      input.remove()
    }
  })

  // FR-SECTION-155, FR-ASSISTIVE-021
  it('keeps an empty title draft clean across blur-to-picker and inserts a trailing space at caret 0', async () => {
    crdt = resetState('')
    const input = document.createElement('input')
    document.body.append(input)
    try {
      handleTitleValue('', 'shortcut')
      openPageIconPicker(input, {
        mode: 'insert',
        caret: 0,
        fallbackOpener: input,
      })

      saveTitle()
      expect(pageTitleState.titleDraft.value).toBe('')

      await chooseEmoji('🚀')
      expect(pageTitleState.titleDraft.value).toBe('🚀 ')
    } finally {
      input.remove()
    }
  })
})
