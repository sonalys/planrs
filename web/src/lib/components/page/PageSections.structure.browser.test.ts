import { render, waitFor } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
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
import type { PageSectionEntry, TableSectionConfig } from '@/lib/models/types'

const SOURCE = documentId('0190a000-0000-7000-8000-000000000c01')
const SOURCE_LIST = documentId('0190a000-0000-7000-8000-000000000c02')
const IMAGE_BLOB = documentId('0190a000-0000-7000-8000-000000000c03')
const IMAGE = {
  blob: IMAGE_BLOB,
  width: 480,
  height: 270,
  alt: 'Sunset gradient',
}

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
const sourceChecklist = sectionId('a1')
const sourceTable = sectionId('a2')
const sourceText = sectionId('a3')
const textView = sectionId('25')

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
    text(
      '10',
      "<p>The local table links each cell to the row page's property.</p>",
    ),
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

function setup(
  extra: Partial<Parameters<typeof render<typeof PageStructureHarness>>[1]> = {},
): HTMLElement {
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
    ...extra,
  })
  return container
}

function flowEditor(container: HTMLElement): HTMLElement {
  const flow = container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!flow) throw new Error('page editor missing')
  return flow
}

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim()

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
  Object.defineProperty(event, 'clipboardData', { value: data })
  return event
}

describe('PageSections whole-page structure', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  it('copies the whole page with its block boundaries', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    const data = new DataTransfer()
    flowEditor(container).dispatchEvent(clipboardEvent('copy', data))

    const blocks = parsePageClipboard(
      copiedContent(data).getData(PAGE_CLIPBOARD_MIME),
    )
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
    expect(structure(container)).toEqual(before)
  })
  it('gives the same structure after select all, cut, and paste', async () => {
    const requests: string[] = []
    const fromNetwork = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs'))
          return fromNetwork(input, init)
        requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return Promise.resolve(new Response(null, { status: 204 }))
      }),
    )
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    const data = new DataTransfer()
    flowEditor(container).dispatchEvent(clipboardEvent('cut', data))
    await waitFor(() => expect(structure(container)).toEqual(['text: p()']))
    expect(
      parsePageClipboard(copiedContent(data).getData(PAGE_CLIPBOARD_MIME)),
    ).toHaveLength(16)

    flowEditor(container).dispatchEvent(clipboardEvent('paste', data))

    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
    const flow = flowEditor(container)
    expect(flow.querySelector('blockquote')).toBeNull()
    expect(flow.querySelector('ul:not(.checklist-list), ol')).toBeNull()
    const checklists = [...container.querySelectorAll('.checklist-block')]
    expect(
      checklists.map((block) => block.classList.contains('view-block')),
    ).toEqual([true, false])
    expect(container.querySelectorAll('.table-block.view-block')).toHaveLength(
      1,
    )
    expect(requests.filter((request) => request.startsWith('POST'))).toEqual([])
  })
  it('gives the same structure after select all, cut, and undo', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    flowEditor(container).dispatchEvent(
      clipboardEvent('cut', new DataTransfer()),
    )
    await waitFor(() => expect(structure(container)).toEqual(['text: p()']))
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })
  it('gives the same structure after select all, Backspace, and undo', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    await userEvent.keyboard('{Backspace}')
    await waitFor(() => expect(structure(container)).toEqual(['text: p()']))

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })
})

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
  const pasted = /^checklist( view)?: \[ \][^|]*\| \[x\][^|]*$/
  it('puts a pasted checklist between the two parts of the text', async () => {
    const container = setup()
    const before = await settled(container)
    await pasteAt(container, 'This checklist belongs')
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
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })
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
  it('undoes and redoes when the browser itself asks to', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)
    await userEvent.keyboard('{Backspace}')
    await becomes(container, emptyPage)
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
  it('walks a cut and a paste back and forward, one step each', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)
    const data = new DataTransfer()

    flowEditor(container).dispatchEvent(clipboardEvent('cut', data))
    await becomes(container, emptyPage)
    flowEditor(container).dispatchEvent(clipboardEvent('paste', data))
    await becomes(container, before)
    await userEvent.click(flowEditor(container).querySelector('h2') as Element)
    await undo()
    await becomes(container, emptyPage)
    await undo()
    await becomes(container, before)
    await redo()
    await becomes(container, emptyPage)
    await redo()
    await becomes(container, before)
  })
})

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
  it('cuts the whole page with the shortcut and pastes it back', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)

    await userEvent.keyboard('{Control>}x{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(['text: p()']))
    expect(
      parsePageClipboard(
        clipboard.written()?.getData(PAGE_CLIPBOARD_MIME) ?? '',
      ),
    ).toHaveLength(16)
    expect(clipboard.writtenImage()).toBeNull()
    const written = clipboard.written()
    if (!written) throw new Error('nothing was written')
    const paragraph = caretParagraph(container)
    await userEvent.click(paragraph)
    const { announced, caught } = browserPastes(paragraph, written)
    expect(caught).toBe(true)
    expect(announced.defaultPrevented).toBe(false)

    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
    expect(flowEditor(container).querySelector('blockquote')).toBeNull()
    expect(document.querySelector('[data-planrs-paste-catcher]')).toBeNull()
    expect(document.activeElement).toBe(flowEditor(container))
  })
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
    await waitFor(() => expect(structure(container)).toHaveLength(15))
    const after = structure(container)
    expect(after.slice(0, 12)).toEqual(before.slice(0, 12))
    expect(after[12]).toMatch(/^text: p\(This/)
    expect(after[12]).not.toBe(before[12])
    const cut = parsePageClipboard(
      clipboard.written()?.getData(PAGE_CLIPBOARD_MIME) ?? '',
    )?.at(-1)
    expect(cut?.type === 'checklist' ? cut.entries : null).toHaveLength(3)
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(structure(container)).toEqual(before), {
      timeout: 5000,
    })
  })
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
    await waitFor(() =>
      expect(structure(container)[13]).toBe(
        'checklist: [ ] Check the redacted private reference',
      ),
    )
    const after = structure(container)
    expect(after).toHaveLength(16)
    expect(after.slice(0, 12)).toEqual(before.slice(0, 12))
  })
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
  it('takes over a cut the browser announces without a cut event', async () => {
    const container = setup()
    await settled(container)
    await selectAll(container)

    const announced = announce(flowEditor(container), 'deleteByCut')
    expect(announced.defaultPrevented).toBe(true)
    await waitFor(() => expect(structure(container)).toEqual(['text: p()']))
    expect(clipboard.written()?.getData('text/plain')).toContain(
      'Local checklist',
    )
  })
  it('leaves the announced paste alone once a paste event was delivered', async () => {
    const container = setup()
    const before = await settled(container)
    await selectAll(container)
    const data = new DataTransfer()
    flowEditor(container).dispatchEvent(clipboardEvent('copy', data))

    const paragraph = caretParagraph(container)
    await userEvent.click(paragraph)
    paragraph.dispatchEvent(clipboardEvent('paste', new DataTransfer()))
    announce(paragraph, 'insertFromPaste')
    expect(document.querySelector('[data-planrs-paste-catcher]')).toBeNull()
    expect(structure(container)).toEqual(before)
  })
  it('does not remove the table block when pressing Ctrl+X inside a table cell editor', async () => {
    const container = setup({
      tableCellSnippet: createRawSnippet(() => ({
        render: () =>
          '<div class="table-cell"><div class="table-cell-editor"><textarea>Hello cell</textarea><button type="button">Chip</button></div></div>',
      })) as never,
    })
    const before = await settled(container)
    await selectAll(container)

    const textarea = container.querySelector<HTMLTextAreaElement>(
      `[data-page-section="${localTable}"] .table-cell-editor textarea`,
    )
    const button = container.querySelector<HTMLButtonElement>(
      `[data-page-section="${localTable}"] .table-cell-editor button`,
    )
    if (!textarea || !button) throw new Error('table cell editor missing')

    textarea.focus()
    textarea.select()
    await userEvent.keyboard('{Control>}x{/Control}')
    expect(textarea.value).toBe('')
    expect(structure(container)).toEqual(before)

    await selectAll(container)
    textarea.value = 'Still here'
    textarea.focus()
    textarea.setSelectionRange(5, 5)
    await userEvent.keyboard('{Control>}x{/Control}')
    expect(textarea.value).toBe('Still here')
    expect(structure(container)).toEqual(before)

    await selectAll(container)
    button.focus()
    await userEvent.keyboard('{Control>}x{/Control}')
    expect(structure(container)).toEqual(before)
  })
})

describe('PageSections Alt+ArrowUp/Down block movement', () => {
  const undo = () => userEvent.keyboard('{Control>}z{/Control}')
  const redo = () => userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')

  function blockIds(container: HTMLElement): string[] {
    return [...flowEditor(container).children].map((node) => {
      if (node instanceof HTMLElement && node.dataset.sectionWidgetFrame) {
        return node.dataset.sectionWidgetFrame
      }
      return (
        node.querySelector<HTMLElement>('[data-page-section]')?.dataset
          .pageSection ??
        (node instanceof HTMLElement ? node.dataset.pageSection : undefined) ??
        ''
      )
    })
  }

  function compactPage(): PageSectionEntry[] {
    return [
      {
        id: sectionId('21'),
        type: 'heading',
        level: 2,
        value: 'Alpha heading',
      },
      {
        id: sectionId('22'),
        type: 'text',
        value: '<p>Beta paragraph text</p>',
      },
      { id: localChecklist, type: 'checklist' },
      { id: localTable, type: 'table' },
      {
        id: checklistView,
        type: 'view',
        view: { $ref: SOURCE, block: sourceChecklist },
      },
      {
        id: textView,
        type: 'view',
        view: { $ref: SOURCE, block: sourceText },
      },
      { id: sectionId('26'), type: 'canvas' },
      {
        id: sectionId('27'),
        type: 'link',
        link: {
          href: 'https://example.com/guide',
          preview: { title: 'Guide' },
        },
      },
      { id: image, type: 'image', image: { ...IMAGE } },
    ]
  }

  function mountCompact(options?: {
    pageCanWrite?: boolean
    onBlocks?: (sections: PageSectionEntry[]) => void
  }): HTMLElement {
    const { container } = render(PageStructureHarness, {
      sections: compactPage(),
      lists: {
        [SOURCE_LIST]: items(SOURCE, [
          ['View checklist entry one', false],
          ['View checklist entry two', true],
        ]),
        [localChecklist]: items(localChecklist, [
          ['Local checklist entry one', false],
          ['Local checklist entry two', true],
        ]),
      },
      tableConfigs: { [localTable]: tableConfig(2) },
      viewSources: {
        [SOURCE]: [
          {
            id: sourceChecklist,
            type: 'checklist',
            checklist: { $ref: SOURCE_LIST },
          },
          {
            id: sourceText,
            type: 'text',
            value: '<p>Viewed paragraph text</p>',
          },
        ],
      },
      realCanvas: true,
      tableCellSnippet: createRawSnippet(() => ({
        render: () =>
          '<button type="button" data-table-cell="row:col">Cell</button>',
      })) as never,
      pageCanWrite: options?.pageCanWrite ?? true,
      onBlocks: options?.onBlocks,
    })
    return container
  }

  async function waitCompact(container: HTMLElement): Promise<string[]> {
    return waitFor(
      () => {
        const ids = blockIds(container)
        expect(ids).toEqual([
          sectionId('21'),
          sectionId('22'),
          localChecklist,
          localTable,
          checklistView,
          textView,
          sectionId('26'),
          sectionId('27'),
          image,
        ])
        expect(
          container.querySelectorAll('.checklist-block .check-row').length,
        ).toBe(4)
        expect(
          container.querySelector(
            `[data-page-section="${textView}"] .view-text-content .rich-text-content`,
          ),
        ).not.toBeNull()
        expect(
          container.querySelector('.canvas-block .canvas-surface'),
        ).not.toBeNull()
        expect(container.querySelector('.image-block-focus')).not.toBeNull()
        return ids
      },
      { timeout: 5000 },
    )
  }
  it('moves text and heading blocks across adjacent and opaque blocks, keeps caret offset, clamps at edges, and undoes/redoes in one step', async () => {
    const noticeStack = document.createElement('section')
    noticeStack.className = 'notice-stack'
    noticeStack.setAttribute('popover', 'manual')
    document.body.append(noticeStack)
    noticeStack.showPopover?.()
    try {
      let latestOrder: string[] = []
      const container = mountCompact({
        onBlocks: (sections) => {
          latestOrder = sections.map((entry) => entry.id)
        },
      })
      const initial = await waitCompact(container)
      const paragraph = flowEditor(container).querySelector<HTMLElement>(
        `[data-page-section="${sectionId('22')}"] p`,
      )
      const textNode = paragraph?.firstChild
      if (!paragraph || !textNode) throw new Error('paragraph missing')
      await userEvent.click(paragraph)
      window.getSelection()?.collapse(textNode, 4)
      document.dispatchEvent(new Event('selectionchange'))
      await new Promise((resolve) => requestAnimationFrame(resolve))
      await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
      const betaFirst = [sectionId('22'), sectionId('21'), ...initial.slice(2)]
      await waitFor(() => {
        expect(blockIds(container)).toEqual(betaFirst)
        expect(latestOrder).toEqual(betaFirst)
      })
      expect(document.activeElement).toBe(flowEditor(container))
      expect(window.getSelection()?.anchorOffset).toBe(4)
      const topEvent = new KeyboardEvent('keydown', {
        key: 'ArrowUp',
        altKey: true,
        bubbles: true,
        cancelable: true,
      })
      flowEditor(container).dispatchEvent(topEvent)
      expect(topEvent.defaultPrevented).toBe(true)
      expect(blockIds(container)).toEqual(betaFirst)
      await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
      await waitFor(() => expect(blockIds(container)).toEqual(initial))
      await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
      const betaPastChecklist = [
        sectionId('21'),
        localChecklist,
        sectionId('22'),
        ...initial.slice(3),
      ]
      await waitFor(() => {
        expect(blockIds(container)).toEqual(betaPastChecklist)
        expect(latestOrder).toEqual(betaPastChecklist)
      })
      expect(document.activeElement).toBe(flowEditor(container))
      expect(window.getSelection()?.anchorOffset).toBe(4)
      await undo()
      await waitFor(() => expect(blockIds(container)).toEqual(initial))
      await undo()
      await waitFor(() => expect(blockIds(container)).toEqual(betaFirst))
      await undo()
      await waitFor(() => expect(blockIds(container)).toEqual(initial))
      await redo()
      await waitFor(() => {
        expect(blockIds(container)).toEqual(betaFirst)
        expect(latestOrder).toEqual(betaFirst)
      })
    } finally {
      noticeStack.remove()
    }
  })
  it('moves a contiguous multi-block selection as one unit and undoes it in one step', async () => {
    let latestOrder: string[] = []
    const container = mountCompact({
      onBlocks: (sections) => {
        latestOrder = sections.map((entry) => entry.id)
      },
    })
    const initial = await waitCompact(container)

    const heading = flowEditor(container).querySelector<HTMLElement>(
      `[data-page-section="${sectionId('21')}"] h2`,
    )
    const paragraph = flowEditor(container).querySelector<HTMLElement>(
      `[data-page-section="${sectionId('22')}"] p`,
    )
    if (!heading?.firstChild || !paragraph?.firstChild) {
      throw new Error('text nodes missing')
    }
    await userEvent.click(heading)
    const range = document.createRange()
    range.setStart(heading.firstChild, 1)
    range.setEnd(paragraph.firstChild, 4)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await new Promise((resolve) => requestAnimationFrame(resolve))

    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    const movedGroup = [
      localChecklist,
      sectionId('21'),
      sectionId('22'),
      ...initial.slice(3),
    ]
    await waitFor(() => {
      expect(blockIds(container)).toEqual(movedGroup)
      expect(latestOrder).toEqual(movedGroup)
    })
    expect(window.getSelection()?.toString()).toContain('lpha heading')
    expect(window.getSelection()?.toString()).toContain('Beta')

    await undo()
    await waitFor(() => {
      expect(blockIds(container)).toEqual(initial)
      expect(latestOrder).toEqual(initial)
    })
  })
  it('moves opaque blocks (image, block caret, checklist chrome, view, outer canvas, link) and keeps focus while excluding entered canvas', async () => {
    let latestOrder: string[] = []
    const container = mountCompact({
      onBlocks: (sections) => {
        latestOrder = sections.map((entry) => entry.id)
      },
    })
    const initial = await waitCompact(container)
    const canvasId = sectionId('26')
    const linkId = sectionId('27')
    const imageFocus =
      container.querySelector<HTMLElement>('.image-block-focus')
    if (!imageFocus) throw new Error('image focus target missing')
    imageFocus.focus()
    expect(document.activeElement).toBe(imageFocus)

    const bottomEvent = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    imageFocus.dispatchEvent(bottomEvent)
    expect(bottomEvent.defaultPrevented).toBe(true)
    expect(blockIds(container)).toEqual(initial)

    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    const imageUp = [...initial.slice(0, 7), image, linkId]
    await waitFor(() => {
      expect(blockIds(container)).toEqual(imageUp)
      expect(latestOrder).toEqual(imageUp)
      const upImageFocus = container.querySelector<HTMLElement>(
        `[data-page-section="${image}"] .image-block-focus`,
      )
      expect(upImageFocus).not.toBeNull()
      expect(document.activeElement).toBe(upImageFocus)
      const upFigure = upImageFocus?.closest<HTMLElement>('figure.image-block')
      expect(upFigure?.hasAttribute('data-selected')).toBe(true)
      expect(upFigure?.hasAttribute('data-in-selection')).toBe(false)
    })
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await waitFor(() => {
      expect(blockIds(container)).toEqual(initial)
      const nextImageFocus = container.querySelector<HTMLElement>(
        `[data-page-section="${image}"] .image-block-focus`,
      )
      expect(document.activeElement).toBe(nextImageFocus)
      const downFigure =
        nextImageFocus?.closest<HTMLElement>('figure.image-block')
      expect(downFigure?.hasAttribute('data-selected')).toBe(true)
      expect(downFigure?.hasAttribute('data-in-selection')).toBe(false)
    })
    const linkFocus = container.querySelector<HTMLElement>(
      `[data-page-section="${linkId}"] a, [data-page-section="${linkId}"] button`,
    )
    if (!linkFocus) throw new Error('link control missing')
    linkFocus.focus()
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    const linkUp = [...initial.slice(0, 6), linkId, canvasId, image]
    await waitFor(() => expect(blockIds(container)).toEqual(linkUp))
    expect(document.activeElement).toBe(linkFocus)
    const firstParagraph = flowEditor(container).querySelector<HTMLElement>(
      `[data-page-section="${sectionId('22')}"] p`,
    )
    if (!firstParagraph) throw new Error('first paragraph missing')
    await userEvent.click(firstParagraph)
    await undo()
    await waitFor(() => expect(blockIds(container)).toEqual(initial))
    await redo()
    await waitFor(() => expect(blockIds(container)).toEqual(linkUp))
    await undo()
    await waitFor(() => expect(blockIds(container)).toEqual(initial))
    const checklistStart = container.querySelector<HTMLElement>(
      `[data-section-widget-frame="${localChecklist}"] [data-block-start]`,
    )
    if (!checklistStart) throw new Error('checklist start caret missing')
    checklistStart.focus()
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    const checklistDown = [
      sectionId('21'),
      sectionId('22'),
      localTable,
      localChecklist,
      checklistView,
      textView,
      canvasId,
      linkId,
      image,
    ]
    await waitFor(() => {
      expect(blockIds(container)).toEqual(checklistDown)
      expect(document.activeElement).toBe(
        container.querySelector<HTMLElement>(
          `[data-section-widget-frame="${localChecklist}"] [data-block-start]`,
        ),
      )
    })
    const localStartCaret = container.querySelector<HTMLElement>(
      `[data-section-widget-frame="${localChecklist}"] [data-block-start]`,
    )
    if (!localStartCaret) throw new Error('local checklist start caret missing')
    expect(document.activeElement).toBe(localStartCaret)
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await waitFor(() => expect(blockIds(container)).toEqual(initial))
    expect(document.activeElement).toBe(localStartCaret)
    const viewEntryEditor = container.querySelector<HTMLElement>(
      `[data-page-section="${checklistView}"] .check-row .rich-text-content`,
    )
    const viewEntryText = viewEntryEditor?.querySelector('p')?.firstChild
    if (!viewEntryEditor || !viewEntryText) {
      throw new Error('view checklist editor missing')
    }
    viewEntryEditor.focus()
    window.getSelection()?.collapse(viewEntryText, 4)
    document.dispatchEvent(new Event('selectionchange'))
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    const viewUp = [
      sectionId('21'),
      sectionId('22'),
      localChecklist,
      checklistView,
      localTable,
      textView,
      canvasId,
      linkId,
      image,
    ]
    await waitFor(() => expect(blockIds(container)).toEqual(viewUp))
    expect(document.activeElement).toBe(viewEntryEditor)

    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await waitFor(() => {
      expect(blockIds(container)).toEqual(initial)
      const nextViewEntry = container.querySelector<HTMLElement>(
        `[data-page-section="${checklistView}"] .check-row .rich-text-content`,
      )
      expect(document.activeElement).toBe(nextViewEntry)
      expect(nextViewEntry?.hasAttribute('data-read-only-caret')).toBe(true)
    })
    const viewTextEditor = container.querySelector<HTMLElement>(
      `[data-page-section="${textView}"] .view-text-content .rich-text-content`,
    )
    const viewTextParagraph = viewTextEditor?.querySelector('p')
    if (!viewTextEditor || !viewTextParagraph?.firstChild) {
      throw new Error('viewed text editor missing')
    }
    viewTextEditor.focus()
    window.getSelection()?.collapse(viewTextParagraph.firstChild, 6)
    document.dispatchEvent(new Event('selectionchange'))
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    const textViewUp = [
      sectionId('21'),
      sectionId('22'),
      localChecklist,
      localTable,
      textView,
      checklistView,
      canvasId,
      linkId,
      image,
    ]
    await waitFor(() => expect(blockIds(container)).toEqual(textViewUp))
    expect(document.activeElement).toBe(viewTextEditor)

    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await waitFor(() => {
      expect(blockIds(container)).toEqual(initial)
      const nextViewText = container.querySelector<HTMLElement>(
        `[data-page-section="${textView}"] .view-text-content .rich-text-content`,
      )
      expect(document.activeElement).toBe(nextViewText)
      expect(window.getSelection()?.focusOffset).toBe(6)
      expect(nextViewText?.hasAttribute('data-read-only-caret')).toBe(true)
    })
    const canvasRoot = container.querySelector<HTMLElement>(
      `[data-page-section="${canvasId}"] .canvas-root`,
    )
    const canvasSurface =
      canvasRoot?.querySelector<HTMLElement>('.canvas-surface')
    if (!canvasRoot || !canvasSurface) throw new Error('canvas missing')
    canvasSurface.focus()
    expect(canvasRoot.hasAttribute('data-canvas-entered')).toBe(false)

    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    const canvasUp = [
      sectionId('21'),
      sectionId('22'),
      localChecklist,
      localTable,
      checklistView,
      canvasId,
      textView,
      linkId,
      image,
    ]
    await waitFor(() => expect(blockIds(container)).toEqual(canvasUp))
    expect(document.activeElement).toBe(canvasSurface)
    expect(canvasRoot.hasAttribute('data-canvas-entered')).toBe(false)
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await waitFor(() => {
      expect(blockIds(container)).toEqual(initial)
      expect(document.activeElement).toBe(
        container.querySelector<HTMLElement>(
          `[data-page-section="${canvasId}"] .canvas-surface`,
        ),
      )
    })
    const remountedCanvasRoot = container.querySelector<HTMLElement>(
      `[data-page-section="${canvasId}"] .canvas-root`,
    )
    const remountedCanvasSurface =
      remountedCanvasRoot?.querySelector<HTMLElement>('.canvas-surface')
    if (!remountedCanvasRoot || !remountedCanvasSurface) {
      throw new Error('remounted canvas missing')
    }
    expect(remountedCanvasRoot.hasAttribute('data-canvas-entered')).toBe(false)
    await userEvent.keyboard('{Enter}')
    await waitFor(() =>
      expect(remountedCanvasRoot.hasAttribute('data-canvas-entered')).toBe(
        true,
      ),
    )
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(blockIds(container)).toEqual(initial)
    expect(remountedCanvasRoot.hasAttribute('data-canvas-entered')).toBe(true)
    expect(document.activeElement).toBe(remountedCanvasSurface)
  })
  it('does not move the enclosing page block from excluded inner controls, open panels, or a read-only page', async () => {
    const container = mountCompact()
    const initial = await waitCompact(container)
    const localRowEditor = container.querySelector<HTMLElement>(
      `[data-page-section="${localChecklist}"] .check-row .rich-text-content`,
    )
    if (!localRowEditor) throw new Error('local checklist row editor missing')
    await userEvent.click(localRowEditor)
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(blockIds(container)).toEqual(initial)
    const tableCell = container.querySelector<HTMLElement>(
      `[data-page-section="${localTable}"] [data-table-cell]`,
    )
    if (!tableCell) throw new Error('local table cell missing')
    tableCell.focus()
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(blockIds(container)).toEqual(initial)
    const checklistBlock = container.querySelector<HTMLElement>(
      `[data-page-section="${localChecklist}"]`,
    )
    const tableBlock = container.querySelector<HTMLElement>(
      `[data-page-section="${localTable}"]`,
    )
    const canvasBlock = container.querySelector<HTMLElement>(
      `[data-page-section="${sectionId('26')}"] .canvas-root`,
    )
    if (!checklistBlock || !tableBlock || !canvasBlock) {
      throw new Error('blocks missing for exclusion checks')
    }

    const draftRow = document.createElement('div')
    draftRow.className = 'check-row checklist-draft'
    const draftInput = document.createElement('button')
    draftInput.type = 'button'
    draftRow.append(draftInput)
    checklistBlock.append(draftRow)

    const rowGrip = document.createElement('button')
    rowGrip.type = 'button'
    rowGrip.setAttribute('data-table-row-drag', 'row-1')
    tableBlock.append(rowGrip)

    const cellEditor = document.createElement('div')
    cellEditor.className = 'table-cell-editor'
    const cellInput = document.createElement('input')
    cellEditor.append(cellInput)
    tableBlock.append(cellEditor)

    const canvasEmbed = document.createElement('div')
    canvasEmbed.setAttribute('data-canvas-embed', 'true')
    const embedBtn = document.createElement('button')
    embedBtn.type = 'button'
    canvasEmbed.append(embedBtn)
    canvasBlock.append(canvasEmbed)

    try {
      for (const el of [draftInput, rowGrip, cellInput, embedBtn]) {
        el.focus()
        await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
        await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
        expect(blockIds(container)).toEqual(initial)
      }
    } finally {
      draftRow.remove()
      rowGrip.remove()
      cellEditor.remove()
      canvasEmbed.remove()
    }
    const layoutToggle = container.querySelector<HTMLElement>(
      `[data-page-section="${image}"] .image-block-layout-toggle`,
    )
    expect(layoutToggle).not.toBeNull()
    expect(
      container.querySelector(
        `[data-page-section="${image}"] .image-block-layout`,
      ),
    ).toBeNull()
    if (layoutToggle) {
      layoutToggle.click()
      const layoutPanel = await waitFor(() => {
        const found = container.querySelector<HTMLElement>(
          `[data-page-section="${image}"] .image-block-layout`,
        )
        expect(found).not.toBeNull()
        return found as HTMLElement
      })
      const layoutButton = layoutPanel.querySelector<HTMLElement>('button')
      ;(layoutButton ?? layoutToggle).focus()
      await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
      expect(blockIds(container)).toEqual(initial)
      layoutToggle.focus()
      await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
      expect(blockIds(container)).toEqual(initial)
      layoutToggle.click()
      await waitFor(() =>
        expect(
          container.querySelector(
            `[data-page-section="${image}"] .image-block-layout`,
          ),
        ).toBeNull(),
      )
    }
    const readOnlyContainer = mountCompact({ pageCanWrite: false })
    await waitCompact(readOnlyContainer)
    const roParagraph = flowEditor(
      readOnlyContainer,
    ).querySelector<HTMLElement>(`[data-page-section="${sectionId('22')}"] p`)
    if (!roParagraph) throw new Error('read-only paragraph missing')
    await userEvent.click(roParagraph)
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    expect(blockIds(readOnlyContainer)).toEqual(initial)
  })
})
