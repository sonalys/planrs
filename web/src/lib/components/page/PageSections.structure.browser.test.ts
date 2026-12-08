import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'
import {
  browserPastes,
  copiedContent,
  useTestClipboard,
} from '@/test/clipboard'
import {
  PAGE_CLIPBOARD_MIME,
  type PageClipboardBlock,
  parsePageClipboard,
  serializePageClipboard,
} from '@/lib/editor/pageClipboard'
import { ClipboardContent } from '@/lib/editor/clipboardCommands'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  documentId,
  newRowId,
  tryColumnId,
  trySectionId,
  type ColumnId,
} from '@/lib/models/ids'
import type {
  PageSectionEntry,
  TableSectionConfig,
} from '@/lib/models/types'

/*
 * Requirements: a selection of the whole page keeps the page's block
 * structure. Cutting it and pasting it back, or deleting it and undoing,
 * gives the same sequence of text, checklist view, table view, table,
 * checklist, and image blocks with the same content.
 *
 * The page is the seeded "All features" gallery: headings and paragraphs
 * around a checklist view, a table view, a table the page owns, a checklist
 * the page owns, and an image.
 */

const SOURCE = documentId('0190a000-0000-7000-8000-000000000c01')
// DR-0037: the list of the source page's checklist block.
const SOURCE_LIST = documentId('0190a000-0000-7000-8000-000000000c02')
// The blob the page's image block shows (FR-IMAGE-021).
const IMAGE_BLOB = documentId('0190a000-0000-7000-8000-000000000c03')
const IMAGE = { blob: IMAGE_BLOB, width: 480, height: 270, alt: 'Sunset gradient' }

function sectionId(suffix: string): PageSectionEntry['id'] {
  return trySectionId(
    `0190a000-0000-7000-8000-000000000d${suffix}`,
  ) as PageSectionEntry['id']
}

function column(suffix: string, name: string) {
  return {
    id: tryColumnId(`0190a000-0000-7000-8000-000000000e${suffix}`) as ColumnId,
    name,
    type: 'string' as const,
  }
}

function tableConfig(rows: number): TableSectionConfig {
  return {
    columns: [
      column('01', 'Title'),
      column('02', 'Status'),
      column('03', 'Due'),
      column('04', 'Tags'),
    ],
    rows: Array.from({ length: rows }, () => ({ id: newRowId(), cells: {} })),
  }
}

const checklistView = sectionId('05')
const tableView = sectionId('08')
const localTable = sectionId('11')
const localChecklist = sectionId('14')
const image = sectionId('16')
// The blocks of the source page the two views show.
const sourceChecklist = sectionId('a1')
const sourceTable = sectionId('a2')

function allFeatures(): PageSectionEntry[] {
  const text = (suffix: string, value: string): PageSectionEntry => ({
    id: sectionId(suffix),
    type: 'text',
    value,
  })
  return [
    text('01', '<h2>Views, tags, tables, and checklists</h2>'),
    text(
      '02',
      '<p>One page for every page feature. The checklist and table below are <strong>views</strong>.</p><p>Open this page through its public link as a guest.</p>',
    ),
    text('03', '<h2>Checklist view</h2>'),
    text('04', '<p>This block is a view of the read-only checklist page.</p>'),
    {
      id: checklistView,
      type: 'view',
      view: { $ref: SOURCE, block: sourceChecklist },
    },
    text('06', '<h2>Table view</h2>'),
    text('07', "<p>This block is a view of the source page's table.</p>"),
    { id: tableView, type: 'view', view: { $ref: SOURCE, block: sourceTable } },
    text('09', '<h2>Local table</h2>'),
    text('10', "<p>The local table links each cell to the row page's property.</p>"),
    { id: localTable, type: 'table' },
    text('12', '<h2>Local checklist</h2>'),
    text('13', '<p>This checklist belongs to the gallery itself.</p>'),
    { id: localChecklist, type: 'checklist' },
    text('15', '<h2>Image</h2>'),
    { id: image, type: 'image', image: { ...IMAGE } },
  ]
}

function items(
  list: string,
  entries: Array<[label: string, done: boolean]>,
): ChecklistItemState[] {
  return entries.map(([label, done], index) => ({
    key: `block:${list}:${index}`,
    index,
    indent: 0,
    targetId: documentId(
      `0190a000-0000-7000-8000-00000000${list === SOURCE ? 'f0' : 'f1'}0${index}`,
    ),
    mapping: { label: 'title', done: 'done' },
    values: {},
    labelIsProperty: false,
    label: `<p>${label}</p>`,
    done,
    loaded: true,
    status: 'live',
  }))
}

function setup(): HTMLElement {
  const { container } = render(PageStructureHarness, {
    sections: allFeatures(),
    lists: {
      [SOURCE_LIST]: items(SOURCE, [
        ['Open this page through the public link', true],
        ['Try to toggle this item as a guest', false],
        ['Confirm the checkbox stays read-only', false],
      ]),
      [localChecklist]: items(localChecklist, [
        ['Open the public link as a guest', false],
        ['Confirm the checklist is read-only', true],
        ['Check the redacted private reference', false],
      ]),
    },
    tableConfigs: { [localTable]: tableConfig(3) },
    viewTables: { [tableView]: tableConfig(3), [sourceTable]: tableConfig(3) },
    viewSources: {
      [SOURCE]: [
        {
          id: sourceChecklist,
          type: 'checklist',
          checklist: { $ref: SOURCE_LIST },
        },
        { id: sourceTable, type: 'table' },
      ],
    },
  })
  return container
}

function flowEditor(container: HTMLElement): HTMLElement {
  const flow = container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!flow) throw new Error('page editor missing')
  return flow
}

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** The page's blocks as rendered: kind, order, and content. */
function structure(container: HTMLElement): string[] {
  return [...flowEditor(container).children].map((node) => {
    if (!node.matches('[data-section-widget-frame]')) {
      const content = node.querySelector('.rich-text-section') ?? node
      return `text: ${[...content.children]
        .map(
          (child) =>
            `${child.tagName.toLowerCase()}(${clean(child.textContent ?? '')})`,
        )
        .join(' ')}`
    }
    const block = node.querySelector('.page-block')
    if (!block) return 'widget: not rendered'
    if (block.classList.contains('image-section')) {
      // The blob and text alternative, whether or not the image loaded.
      const figure = block.querySelector<HTMLElement>('.image-block')
      return `image: ${figure?.dataset.blob ?? 'none'} "${figure?.dataset.alt ?? ''}"`
    }
    const view = block.classList.contains('view-block')
    if (block.classList.contains('checklist-block')) {
      const rows = [...block.querySelectorAll('.check-row')].map(
        (row) =>
          `${row.querySelector<HTMLInputElement>('input')?.checked ? '[x]' : '[ ]'} ${clean(
            row.querySelector('.rich-text-content')?.textContent ?? '',
          )}`,
      )
      return `${view ? 'checklist view' : 'checklist'}: ${rows.join(' | ')}`
    }
    const table = block.querySelector('table')
    return `${view ? 'table view' : 'table'}: ${
      table?.querySelectorAll('thead th[data-column-id], thead th').length ?? 0
    } headers, ${table?.querySelectorAll('tbody tr').length ?? 0} rows`
  })
}

/** Wait until every block is rendered, then read the structure. */
async function settled(container: HTMLElement): Promise<string[]> {
  return waitFor(
    () => {
      const blocks = structure(container)
      expect(blocks).toHaveLength(16)
      expect(blocks.join('\n')).not.toContain('not rendered')
      expect(blocks[4]).toContain('Confirm the checkbox stays read-only')
      expect(blocks[13]).toContain('Check the redacted private reference')
      expect(blocks[7]).toContain('3 rows')
      expect(blocks[10]).toContain('3 rows')
      expect(blocks[15]).toBe(`image: ${IMAGE_BLOB} "Sunset gradient"`)
      return blocks
    },
    { timeout: 5000 },
  )
}

async function selectAll(container: HTMLElement): Promise<void> {
  const heading = flowEditor(container).querySelector('h2')
  if (!heading) throw new Error('heading missing')
  await userEvent.click(heading)
  await userEvent.keyboard('{Control>}a{/Control}')
}

function clipboardEvent(
  type: 'copy' | 'cut' | 'paste',
  data: DataTransfer,
): ClipboardEvent {
  const event = new ClipboardEvent(type, { bubbles: true, cancelable: true })
  // A synthetic clipboard event has no OS clipboard; the handlers only read
  // and write the event's own data.
  Object.defineProperty(event, 'clipboardData', { value: data })
  return event
}

describe('PageSections whole-page structure', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // FR-SECTION-057
  it('copies the whole page with its block boundaries', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    const data = new DataTransfer()
    flowEditor(container).dispatchEvent(clipboardEvent('copy', data))

    const blocks = parsePageClipboard(copiedContent(data).getData(PAGE_CLIPBOARD_MIME))
    expect(blocks?.map((block) => block.type)).toEqual([
      'text',
      'text',
      'text',
      'text',
      'view',
      'text',
      'text',
      'view',
      'text',
      'text',
      'table',
      'text',
      'text',
      'checklist',
      'text',
      'image',
    ])
    // FR-IMAGE-021: the image goes as its block, naming the same blob.
    expect(blocks?.[15]).toEqual({ type: 'image', image: IMAGE })
    const checklist = blocks?.[13]
    expect(
      checklist?.type === 'checklist'
        ? checklist.entries.map((entry) => [entry.text, entry.done])
        : null,
    ).toEqual([
      ['Open the public link as a guest', false],
      ['Confirm the checklist is read-only', true],
      ['Check the redacted private reference', false],
    ])
    expect(data.getData('text/plain')).toContain('Local checklist')
    expect(data.getData('text/plain')).toContain(
      'Confirm the checklist is read-only',
    )
    // A copy changes nothing on the page.
    expect(structure(container)).toEqual(before)
  })

  // FR-SECTION-057, FR-SECTION-058, FR-SECTION-059, FR-IMAGE-020, FR-IMAGE-021, FR-IMAGE-022
  it('gives the same structure after select all, cut, and paste', async () => {
    // Every request to the blob API, to see that nothing is uploaded again.
    const requests: string[] = []
    const fromNetwork = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) return fromNetwork(input, init)
        requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return Promise.resolve(new Response(null, { status: 204 }))
      }),
    )
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    const data = new DataTransfer()
    flowEditor(container).dispatchEvent(clipboardEvent('cut', data))

    // Everything is gone: one empty paragraph is left to type into.
    await waitFor(() =>
      expect(structure(container)).toEqual(['text: p()']),
    )
    expect(parsePageClipboard(copiedContent(data).getData(PAGE_CLIPBOARD_MIME))).toHaveLength(
      16,
    )

    flowEditor(container).dispatchEvent(clipboardEvent('paste', data))

    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
    // No checklist turned into a quotation or a plain list.
    const flow = flowEditor(container)
    expect(flow.querySelector('blockquote')).toBeNull()
    expect(flow.querySelector('ul:not(.checklist-list), ol')).toBeNull()
    // The pasted checklist belongs to the page; the views are still views.
    const checklists = [...container.querySelectorAll('.checklist-block')]
    expect(
      checklists.map((block) => block.classList.contains('view-block')),
    ).toEqual([true, false])
    expect(container.querySelectorAll('.table-block.view-block')).toHaveLength(1)
    // FR-IMAGE-021: the pasted image shows the same blob, not an upload. The
    // harness has no current page and its paste adds no blob references;
    // those of the app's paste (FR-IMAGE-022) are covered by
    // `imageReferences.test.ts`.
    expect(requests.filter((request) => request.startsWith('POST'))).toEqual([])
  })

  // FR-SECTION-058, FR-IMAGE-020
  it('gives the same structure after select all, cut, and undo', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    flowEditor(container).dispatchEvent(
      clipboardEvent('cut', new DataTransfer()),
    )
    await waitFor(() =>
      expect(structure(container)).toEqual(['text: p()']),
    )

    // A checklist the cut wholly covered went as one block, entries included:
    // the one undo brings it back with every entry it had.
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })

  // FR-SECTION-058, FR-IMAGE-020
  it('gives the same structure after select all, Backspace, and undo', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    await userEvent.keyboard('{Backspace}')
    await waitFor(() =>
      expect(structure(container)).toEqual(['text: p()']),
    )

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })
})

/*
 * DR-0026: an action that changes text and blocks is one step of the page
 * editor's history. Undo and redo walk those steps; nothing else is involved.
 */
/*
 * FR-SECTION-075: pasted blocks go where the caret is. Inside the text of a
 * block they stand between its two parts; at its start they go before it,
 * and at its end after it.
 */
describe('PageSections paste at the caret', () => {
  const TEXT = 'This checklist belongs to the gallery itself.'

  function copiedChecklist(): DataTransfer {
    const data = new DataTransfer()
    data.setData(
      PAGE_CLIPBOARD_MIME,
      serializePageClipboard([
        {
          type: 'checklist',
          entries: [
            { html: 'Pasted one', text: 'Pasted one', done: false },
            { html: 'Pasted two', text: 'Pasted two', done: true },
          ],
        },
      ]),
    )
    data.setData('text/plain', 'Pasted one\nPasted two')
    return data
  }

  function copied(block: PageClipboardBlock): DataTransfer {
    const data = new DataTransfer()
    data.setData(PAGE_CLIPBOARD_MIME, serializePageClipboard([block]))
    data.setData('text/plain', 'pasted')
    return data
  }

  /** Put the caret after `before` in the paragraph and paste. */
  async function pasteAt(
    container: HTMLElement,
    before: string,
    data: DataTransfer = copiedChecklist(),
  ) {
    const paragraph = [...flowEditor(container).querySelectorAll('p')].find(
      (entry) => entry.textContent === TEXT,
    )
    const text = paragraph?.firstChild
    if (!paragraph || !text) throw new Error('paragraph missing')
    paragraph.scrollIntoView({ block: 'center' })
    await userEvent.click(paragraph)
    window.getSelection()?.collapse(text, before.length)
    document.dispatchEvent(new Event('selectionchange'))
    await new Promise((resolve) => requestAnimationFrame(resolve))
    flowEditor(container).dispatchEvent(clipboardEvent('paste', data))
  }

  // Two entries, the second ticked: the pasted checklist, whatever the
  // harness shows for its labels.
  const pasted = /^checklist( view)?: \[ \][^|]*\| \[x\][^|]*$/

  // FR-SECTION-075
  it('puts a pasted checklist between the two parts of the text', async () => {
    const container = setup()
    const before = await settled(container)
    await pasteAt(container, 'This checklist belongs')

    // The pasted checklist's rows are drawn once its entries are shown.
    await waitFor(
      () => {
        expect(structure(container)).toHaveLength(18)
        expect(structure(container)[13]).toMatch(pasted)
      },
      { timeout: 5000 },
    )
    const after = structure(container)
    expect(after.slice(0, 12)).toEqual(before.slice(0, 12))
    expect(after[12]).toBe('text: p(This checklist belongs)')
    expect(after[13]).toMatch(pasted)
    expect(after[14]).toBe('text: p(to the gallery itself.)')
    expect(after[15]).toBe(before[13])

    // One undo takes the checklist away and joins the text again.
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })

  // FR-SECTION-075
  it('puts a pasted checklist before the text for a caret at its start', async () => {
    const container = setup()
    const before = await settled(container)
    await pasteAt(container, '')

    await waitFor(
      () => {
        expect(structure(container)).toHaveLength(17)
        expect(structure(container)[12]).toMatch(pasted)
      },
      { timeout: 5000 },
    )
    const after = structure(container)
    expect(after[12]).toMatch(pasted)
    expect(after[13]).toBe(before[12])
    expect(after[14]).toBe(before[13])
  })

  // FR-SECTION-075
  it('puts a pasted table between the two parts of the text', async () => {
    const container = setup()
    const before = await settled(container)
    await pasteAt(
      container,
      'This checklist belongs',
      copied({ type: 'table', table: tableConfig(2) }),
    )

    await waitFor(() => expect(structure(container)).toHaveLength(18), {
      timeout: 5000,
    })
    const after = structure(container)
    expect(after[12]).toBe('text: p(This checklist belongs)')
    expect(after[13]).toMatch(/^table: \d+ headers, 2 rows$/)
    expect(after[14]).toBe('text: p(to the gallery itself.)')
    expect(after[15]).toBe(before[13])

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })

  // FR-SECTION-075
  it('puts a pasted view between the two parts of the text', async () => {
    const container = setup()
    const before = await settled(container)
    await pasteAt(
      container,
      'This checklist belongs',
      copied({ type: 'view', view: { $ref: SOURCE, block: sourceTable } }),
    )

    await waitFor(() => expect(structure(container)).toHaveLength(18), {
      timeout: 5000,
    })
    const after = structure(container)
    expect(after[12]).toBe('text: p(This checklist belongs)')
    expect(after[13]).toBe(before[7])
    expect(after[14]).toBe('text: p(to the gallery itself.)')

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })

  // FR-SECTION-059
  it('puts a pasted checklist after the text for a caret at its end', async () => {
    const container = setup()
    const before = await settled(container)
    await pasteAt(container, TEXT)

    await waitFor(
      () => {
        expect(structure(container)).toHaveLength(17)
        expect(structure(container)[13]).toMatch(pasted)
      },
      { timeout: 5000 },
    )
    const after = structure(container)
    expect(after[12]).toBe(before[12])
    expect(after[13]).toMatch(pasted)
    expect(after[14]).toBe(before[13])
  })
})

describe('PageSections whole-page undo and redo', () => {
  const undo = () => userEvent.keyboard('{Control>}z{/Control}')
  const redo = () => userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
  const emptyPage = ['text: p()']

  async function becomes(
    container: HTMLElement,
    expected: string[],
  ): Promise<void> {
    await waitFor(() => expect(structure(container)).toEqual(expected), {
      timeout: 5000,
    })
  }

  // FR-SECTION-065
  it('redoes and undoes again a removal of the whole page', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    await userEvent.keyboard('{Backspace}')
    await becomes(container, emptyPage)
    await undo()
    await becomes(container, before)
    await redo()
    await becomes(container, emptyPage)
    await undo()
    await becomes(container, before)
  })

  // FR-SECTION-058
  it('restores the page after the writer typed into the emptied block', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    await userEvent.keyboard('{Backspace}')
    await becomes(container, emptyPage)
    await userEvent.keyboard('typed')
    await becomes(container, ['text: p(typed)'])

    await undo()
    await becomes(container, emptyPage)
    await undo()
    await becomes(container, before)
  })

  // FR-SECTION-066
  it('undoes and redoes when the browser itself asks to', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)
    await userEvent.keyboard('{Backspace}')
    await becomes(container, emptyPage)

    // What the browser's Edit menu sends: no key is pressed.
    const ask = (inputType: string): InputEvent => {
      const event = new InputEvent('beforeinput', {
        inputType,
        bubbles: true,
        cancelable: true,
      })
      flowEditor(container).querySelector('p')?.dispatchEvent(event)
      return event
    }
    expect(ask('historyUndo').defaultPrevented).toBe(true)
    await becomes(container, before)
    expect(ask('historyRedo').defaultPrevented).toBe(true)
    await becomes(container, emptyPage)
  })

  // FR-SECTION-058, FR-SECTION-060, FR-SECTION-065
  it('walks a cut and a paste back and forward, one step each', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)
    const data = new DataTransfer()

    flowEditor(container).dispatchEvent(clipboardEvent('cut', data))
    await becomes(container, emptyPage)
    flowEditor(container).dispatchEvent(clipboardEvent('paste', data))
    await becomes(container, before)

    // The paste, then the cut.
    await userEvent.click(flowEditor(container).querySelector('h2') as Element)
    await undo()
    await becomes(container, emptyPage)
    await undo()
    await becomes(container, before)
    // And forward again: the cut, then the paste.
    await redo()
    await becomes(container, emptyPage)
    await redo()
    await becomes(container, before)
  })
})

/*
 * FR-SECTION-064: copy, cut, and paste do not depend on the browser's
 * clipboard events. The shortcuts are answered directly, and a browser that
 * withholds the events (Firefox with `dom.event.clipboardevents.enabled` off)
 * still announces its own cut and paste of editable text with `beforeinput`.
 */
describe('PageSections clipboard commands', () => {
  let clipboard: ReturnType<typeof useTestClipboard>

  beforeEach(() => {
    clipboard = useTestClipboard()
  })

  afterEach(() => {
    clipboard.restore()
  })

  function announce(target: Element, inputType: string): InputEvent {
    const event = new InputEvent('beforeinput', {
      inputType,
      bubbles: true,
      cancelable: true,
    })
    target.dispatchEvent(event)
    return event
  }

  function caretParagraph(container: HTMLElement): Element {
    const paragraph = flowEditor(container).querySelector('p')
    if (!paragraph) throw new Error('paragraph missing')
    return paragraph
  }

  // FR-SECTION-064
  it('cuts the whole page with the shortcut and pastes it back', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    await userEvent.keyboard('{Control>}x{/Control}')
    await waitFor(() =>
      expect(structure(container)).toEqual(['text: p()']),
    )
    // The blocks are on the clipboard without any clipboard event.
    expect(
      parsePageClipboard(
        clipboard.written()?.getData(PAGE_CLIPBOARD_MIME) ?? '',
      ),
    ).toHaveLength(16)
    // FR-IMAGE-025: a copy of more than one block carries no image.
    expect(clipboard.writtenImage()).toBeNull()

    // The browser pastes on its own; no paste event comes before it. The
    // paste lands in the page's catcher, not in the text, and the page takes
    // the blocks from there.
    const written = clipboard.written()
    if (!written) throw new Error('nothing was written')
    const paragraph = caretParagraph(container)
    await userEvent.click(paragraph)
    const { announced, caught } = browserPastes(paragraph, written)
    expect(caught).toBe(true)
    // The browser's paste is not called off: it is what fills the catcher.
    expect(announced.defaultPrevented).toBe(false)

    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
    expect(flowEditor(container).querySelector('blockquote')).toBeNull()
    expect(document.querySelector('[data-planrs-paste-catcher]')).toBeNull()
    // The caret is back in the page text, ready for typing.
    expect(document.activeElement).toBe(flowEditor(container))
  })

  // FR-SECTION-067
  it('pastes text another program copied through the editor', async () => {
    const container = setup()
    await settled(container)
    const paragraph = caretParagraph(container)
    await userEvent.click(paragraph)
    await userEvent.keyboard('{End}')

    const foreign = new ClipboardContent()
    foreign.setData('text/plain', ' PASTED FROM ELSEWHERE')
    expect(browserPastes(paragraph, foreign).caught).toBe(true)

    await waitFor(() =>
      expect(paragraph.textContent).toContain('PASTED FROM ELSEWHERE'),
    )
    expect(document.querySelector('[data-planrs-paste-catcher]')).toBeNull()
  })

  // FR-SECTION-067
  it('gives the caret back when the browser pastes nothing', async () => {
    const container = setup()
    const before = await settled(container)
    const paragraph = caretParagraph(container)
    await userEvent.click(paragraph)

    paragraph.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertFromPaste',
        bubbles: true,
        cancelable: true,
      }),
    )
    await waitFor(() =>
      expect(document.querySelector('[data-planrs-paste-catcher]')).toBeNull(),
    )
    expect(document.activeElement).toBe(flowEditor(container))
    expect(structure(container)).toEqual(before)
  })

  // FR-SECTION-068
  it('removes a checklist a cut from the text above took every entry of', async () => {
    const container = setup()
    const before = await settled(container)
    const paragraph = [...flowEditor(container).querySelectorAll('p')].find(
      (entry) => entry.textContent?.includes('This checklist belongs'),
    )
    const labels = flowEditor(container).querySelectorAll<HTMLElement>(
      '.checklist-block:not(.view-block) .check-row .rich-text-content',
    )
    const last = labels[labels.length - 1]
    if (!paragraph || !last) throw new Error('blocks missing')
    last.scrollIntoView({ block: 'center' })

    // From inside the paragraph to the end of the last entry: the selection
    // ends inside the checklist, yet holds all of it.
    const end = { x: last.getBoundingClientRect().width - 4, y: 8 }
    await userEvent.pointer([
      { target: paragraph, coords: { x: 60, y: 8 }, keys: '[MouseLeft>]' },
      { target: last, coords: end },
      { target: last, coords: end, keys: '[/MouseLeft]' },
    ])
    await waitFor(() =>
      expect(window.getSelection()?.toString()).toContain(
        'Check the redacted private reference',
      ),
    )
    await userEvent.keyboard('{Control>}x{/Control}')

    // The checklist is gone with its entries, not left empty.
    await waitFor(() => expect(structure(container)).toHaveLength(15))
    const after = structure(container)
    expect(after.slice(0, 12)).toEqual(before.slice(0, 12))
    expect(after[12]).toMatch(/^text: p\(This/)
    expect(after[12]).not.toBe(before[12])
    // What was cut still has its three entries.
    const cut = parsePageClipboard(
      clipboard.written()?.getData(PAGE_CLIPBOARD_MIME) ?? '',
    )?.at(-1)
    expect(cut?.type === 'checklist' ? cut.entries : null).toHaveLength(3)

    // One undo brings the block and the text back.
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })

  // FR-SECTION-068
  it('keeps a checklist a cut from the text above left an entry of', async () => {
    const container = setup()
    const before = await settled(container)
    const paragraph = [...flowEditor(container).querySelectorAll('p')].find(
      (entry) => entry.textContent?.includes('This checklist belongs'),
    )
    const labels = flowEditor(container).querySelectorAll<HTMLElement>(
      '.checklist-block:not(.view-block) .check-row .rich-text-content',
    )
    const second = labels[1]
    if (!paragraph || !second) throw new Error('blocks missing')
    second.scrollIntoView({ block: 'center' })

    const end = { x: second.getBoundingClientRect().width - 4, y: 8 }
    await userEvent.pointer([
      { target: paragraph, coords: { x: 60, y: 8 }, keys: '[MouseLeft>]' },
      { target: second, coords: end },
      { target: second, coords: end, keys: '[/MouseLeft]' },
    ])
    await waitFor(() =>
      expect(window.getSelection()?.toString()).toContain(
        'Confirm the checklist is read-only',
      ),
    )
    await userEvent.keyboard('{Control>}x{/Control}')

    // Two entries went; the block stays with the third.
    await waitFor(() =>
      expect(structure(container)[13]).toBe(
        'checklist: [ ] Check the redacted private reference',
      ),
    )
    // The blocks above it are as they were, but for the cut paragraph.
    const after = structure(container)
    expect(after).toHaveLength(16)
    expect(after.slice(0, 12)).toEqual(before.slice(0, 12))
  })

  // FR-SECTION-064
  it('copies the whole page with the shortcut without changing it', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    await userEvent.keyboard('{Control>}c{/Control}')
    await waitFor(() => expect(clipboard.written()).not.toBeNull())
    expect(
      parsePageClipboard(
        clipboard.written()?.getData(PAGE_CLIPBOARD_MIME) ?? '',
      ),
    ).toHaveLength(16)
    expect(structure(container)).toEqual(before)
  })

  // FR-SECTION-064
  it('takes over a cut the browser announces without a cut event', async () => {
    const container = setup()
    await settled(container)
    await selectAll(container)

    const announced = announce(flowEditor(container), 'deleteByCut')
    // The page removes its blocks itself; the browser's deletion is called off.
    expect(announced.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(structure(container)).toEqual(['text: p()']),
    )
    expect(clipboard.written()?.getData('text/plain')).toContain(
      'Local checklist',
    )
  })

  // FR-SECTION-064
  it('leaves the announced paste alone once a paste event was delivered', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)
    const data = new DataTransfer()
    flowEditor(container).dispatchEvent(clipboardEvent('copy', data))

    const paragraph = caretParagraph(container)
    await userEvent.click(paragraph)
    // An empty paste event: nothing is inserted, but the browser delivers them.
    paragraph.dispatchEvent(clipboardEvent('paste', new DataTransfer()))
    announce(paragraph, 'insertFromPaste')

    // The page does not catch it: this browser delivers paste events.
    expect(document.querySelector('[data-planrs-paste-catcher]')).toBeNull()
    expect(structure(container)).toEqual(before)
  })
})
