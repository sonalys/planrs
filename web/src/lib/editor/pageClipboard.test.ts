import { describe, expect, it } from 'vitest'
import {
  canvasObjectId,
  documentId,
  newCanvasObjectId,
  newColumnId,
  newRowId,
  newSectionId,
  tryColumnId,
  type ColumnId,
  type SectionId,
} from '@/lib/models/ids'
import { tableFromBlocks } from '@/lib/models/page/tableView'
import type { CoreBlock, TableSectionConfig } from '@/lib/models/types'
import {
  type CanvasClipboardConfig,
  pageClipboardHasStructure,
  pageClipboardText,
  pageSectionsFromClipboard,
  parsePageClipboard,
  serializePageClipboard,
  type PageClipboardBlock,
} from './pageClipboard'

/*
 * Requirements: a selection that spans page blocks is copied with its block
 * boundaries, and a paste turns those blocks back into page blocks in the
 * same order. Clipboard content is untrusted and is validated as a whole.
 */

const SOURCE = documentId('0190a000-0000-7000-8000-000000000a01')
const SOURCE_BLOCK = newSectionId()
const ROW = newRowId()
const COLUMN = tryColumnId('0190a000-0000-7000-8000-000000000a03') as ColumnId

const table: TableSectionConfig = {
  columns: [{ id: COLUMN, name: 'Title', type: 'string' }],
  rows: [{ id: ROW, cells: { [COLUMN]: { type: 'string', value: 'Row one' } } }],
}

const blocks: PageClipboardBlock[] = [
  { type: 'text', html: '<h2>Heading</h2>' },
  { type: 'text', html: '<p>One</p><p>Two</p>' },
  {
    type: 'checklist',
    entries: [
      {
        html: 'First',
        text: 'First',
        indent: 0,
        done: true,
      },
      { html: 'Sec', text: 'Sec', indent: 1, done: false },
    ],
  },
  { type: 'table', table },
  { type: 'view', view: { $ref: SOURCE, block: SOURCE_BLOCK } },
]

describe('page clipboard format', () => {
  // FR-SECTION-057
  it('round-trips every kind of block in order', () => {
    expect(parsePageClipboard(serializePageClipboard(blocks))).toEqual(blocks)
  })

  // FR-TABLE-109: typed reference cells round-trip through the clipboard.
  it('round-trips typed reference and url cells in a plain table', () => {
    const refCol = newColumnId()
    const typed: PageClipboardBlock = {
      type: 'table',
      table: {
        columns: [
          { id: COLUMN, name: 'Title', type: 'string' },
          { id: refCol, name: 'Page', type: 'reference' },
        ],
        rows: [
          {
            id: ROW,
            cells: {
              [COLUMN]: { type: 'string', value: 'Alpha' },
              [refCol]: { type: 'reference', value: { $ref: SOURCE } },
            },
          },
        ],
      },
    }
    expect(parsePageClipboard(serializePageClipboard([typed]))).toEqual([typed])
  })

  // FR-SECTION-057
  it('rejects a payload with a block it does not understand', () => {
    const payload = (extra: unknown) =>
      JSON.stringify({ version: 1, blocks: [...blocks, extra] })
    expect(parsePageClipboard(payload({ type: 'script', html: 'x' }))).toBeNull()
    expect(
      parsePageClipboard(
        payload({ type: 'view', view: { $ref: 'not-an-id', block: SOURCE_BLOCK } }),
      ),
    ).toBeNull()
    expect(
      parsePageClipboard(
        payload({ type: 'view', view: { $ref: SOURCE, block: 'not-a-block' } }),
      ),
    ).toBeNull()
    expect(
      parsePageClipboard(
        payload({
          type: 'table',
          table: { columns: [{ id: 'x', name: 'A', type: 'string' }], rows: [] },
        }),
      ),
    ).toBeNull()
    expect(parsePageClipboard(payload({ type: 'text', html: 7 }))).toBeNull()
  })

  // FR-SECTION-063, FR-TABLE-109
  it('rejects a table with non-UUID row ids or invalid cell column keys', () => {
    const payload = (rows: string) =>
      `{"version":1,"blocks":[{"type":"table","table":{"columns":[{"id":"${COLUMN}","name":"Title","type":"string"}],"rows":${rows}}}]}`
    expect(
      parsePageClipboard(payload(`[{"id":"not-a-uuid","cells":{}}]`)),
    ).toBeNull()
    expect(
      parsePageClipboard(
        payload(`[{"id":"${ROW}","cells":{"__proto__":{"type":"string","value":"x"}}}]`),
      ),
    ).toBeNull()
    expect(
      parsePageClipboard(
        payload(`[{"id":"${ROW}","cells":{"not-a-col":{"type":"string","value":"x"}}}]`),
      ),
    ).toBeNull()
    const parsed = parsePageClipboard(
      payload(`[{"id":"${ROW}","cells":{"${COLUMN}":{"type":"string","value":"ok"}}}]`),
    )
    expect(parsed?.[0]).toEqual({
      type: 'table',
      table: {
        columns: [{ id: COLUMN, name: 'Title', type: 'string' }],
        rows: [{ id: ROW, cells: { [COLUMN]: { type: 'string', value: 'ok' } } }],
      },
    })
  })

  it('rejects other versions, empty payloads, and broken JSON', () => {
    expect(parsePageClipboard('')).toBeNull()
    expect(parsePageClipboard('{')).toBeNull()
    expect(parsePageClipboard(JSON.stringify({ version: 2, blocks }))).toBeNull()
    expect(
      parsePageClipboard(JSON.stringify({ version: 1, blocks: [] })),
    ).toBeNull()
    expect(parsePageClipboard(JSON.stringify([blocks]))).toBeNull()
  })

  it('needs the page flavour only for more than one run of text', () => {
    expect(pageClipboardHasStructure([{ type: 'text', html: '<p>a</p>' }])).toBe(
      false,
    )
    expect(
      pageClipboardHasStructure([
        { type: 'text', html: '<p>a</p>' },
        { type: 'text', html: '<p>b</p>' },
      ]),
    ).toBe(true)
    expect(
      pageClipboardHasStructure([
        { type: 'view', view: { $ref: SOURCE, block: SOURCE_BLOCK } },
      ]),
    ).toBe(true)
  })

  it('gives plain text one block per paragraph group', () => {
    expect(
      pageClipboardText(blocks, (index) => (index === 3 ? ' Title\tRow ' : '')),
    ).toBe('Heading\n\nOne\nTwo\n\nFirst\nSec\n\nTitle\tRow')
  })
})

describe('a copied canvas', () => {
  const objectA = canvasObjectId('0190a000-0000-7000-8000-000000000a02')
  const objectB = canvasObjectId('0190a000-0000-7000-8000-000000000a04')
  const arrowId = canvasObjectId('0190a000-0000-7000-8000-000000000a05')
  const checklistObjId = canvasObjectId('0190a000-0000-7000-8000-000000000a06')
  const tableObjId = canvasObjectId('0190a000-0000-7000-8000-000000000a07')
  const canvas: CanvasClipboardConfig = {
    height: 300,
    objects: [
      {
        id: objectA,
        type: 'canvas_object',
        fields: {
          shape: { type: 'string', value: 'rectangle' },
          x: { type: 'float', value: 10 },
          y: { type: 'float', value: 20 },
          group: { type: 'string', value: 'group-1' },
        },
      },
      {
        id: objectB,
        type: 'canvas_object',
        fields: {
          shape: { type: 'string', value: 'ellipse' },
          group: { type: 'string', value: 'group-1' },
        },
      },
      {
        id: arrowId,
        type: 'canvas_object',
        fields: {
          shape: { type: 'string', value: 'arrow' },
          start: objectA,
          end: objectB,
        },
      },
      {
        id: checklistObjId,
        type: 'checklist',
        fields: {
          shape: { type: 'string', value: 'block' },
          block: { type: 'checklist' },
        },
        entries: [{ html: 'Ship it', text: 'Ship it', done: true }],
      },
      {
        id: tableObjId,
        type: 'table',
        fields: {
          shape: { type: 'string', value: 'block' },
          block: { type: 'table' },
        },
        table,
      },
    ],
  }

  // FR-CANVAS-041, FR-CANVAS-239
  it('survives the clipboard and rejects invalid object ids, types, or legacy refs', () => {
    expect(
      parsePageClipboard(serializePageClipboard([{ type: 'canvas', canvas }])),
    ).toEqual([{ type: 'canvas', canvas }])
    const broken = JSON.parse(
      serializePageClipboard([{ type: 'canvas', canvas }]),
    )
    broken.blocks[0].canvas.objects[0].id = 'not-a-uuid'
    expect(parsePageClipboard(JSON.stringify(broken))).toBeNull()
    const badType = JSON.parse(
      serializePageClipboard([{ type: 'canvas', canvas }]),
    )
    badType.blocks[0].canvas.objects[0].type = 'script'
    expect(parsePageClipboard(JSON.stringify(badType))).toBeNull()
    // Legacy Stage-3 `{ objects: [{ $ref }] }` payload is rejected.
    expect(
      parsePageClipboard(
        JSON.stringify({
          version: 1,
          blocks: [{ type: 'canvas', canvas: { objects: [{ $ref: SOURCE }] } }],
        }),
      ),
    ).toBeNull()
  })

  // FR-CANVAS-041, FR-CANVAS-095, FR-CANVAS-236, FR-CANVAS-239
  it('pastes as a canvas with fresh object blocks, remapped arrow ends and groups, and nested children', async () => {
    const { sections, inside } = await pageSectionsFromClipboard(
      [{ type: 'canvas', canvas }],
      {
        newSectionId,
        newCanvasObjectId,
        checklists: true,
      },
    )
    expect(sections).toHaveLength(1)
    const canvasSection = sections[0]
    expect(canvasSection).toMatchObject({ type: 'canvas', height: 300 })
    const canvasId = canvasSection?.id as string
    const canvasChildren = inside.filter((entry) => entry.parent === canvasId)
    expect(canvasChildren).toHaveLength(5)
    const [copiedA, copiedB, copiedArrow, copiedChecklist, copiedTable] =
      canvasChildren.map((entry) => entry.block as CoreBlock)
    expect(copiedA?.id).not.toBe(objectA)
    expect(copiedB?.id).not.toBe(objectB)
    expect(copiedArrow?.id).not.toBe(arrowId)
    // FR-CANVAS-095, FR-CANVAS-236: arrow ends remapped as plain block id strings.
    expect(copiedArrow?.start).toBe(copiedA?.id)
    expect(copiedArrow?.end).toBe(copiedB?.id)
    // Group remapped to a fresh group id shared by copiedA and copiedB.
    const groupA = (copiedA?.group as { value?: string } | undefined)?.value
    const groupB = (copiedB?.group as { value?: string } | undefined)?.value
    expect(groupA).toBeTruthy()
    expect(groupA).toBe(groupB)
    expect(groupA).not.toBe('group-1')
    // Checklist object gets fresh entry children inside its block.
    const pastedEntries = inside.filter(
      (entry) => entry.parent === copiedChecklist?.id,
    )
    expect(pastedEntries).toHaveLength(1)
    expect(pastedEntries[0]?.block).toMatchObject({
      type: 'entry',
      label: 'Ship it',
      checked: true,
    })
    // Table object gets fresh remapped column and row children inside its block.
    const pastedTableChildren = inside.filter(
      (entry) => entry.parent === copiedTable?.id,
    )
    const rebuilt = tableFromBlocks(
      pastedTableChildren.map((entry) => entry.block as CoreBlock),
    )
    expect(rebuilt.columns).toHaveLength(1)
    expect(rebuilt.columns[0]?.id).not.toBe(COLUMN)
    expect(rebuilt.rows).toHaveLength(1)
    expect(rebuilt.rows[0]?.id).not.toBe(ROW)
  })
})

describe('pasting page blocks', () => {
  // FR-SECTION-059, FR-CHECK-047, FR-TABLE-109
  it('rebuilds the blocks in order with ids of their own and fresh table column/row blocks', async () => {
    const ids: SectionId[] = []
    const { sections, inside } = await pageSectionsFromClipboard(blocks, {
      newSectionId: () => {
        const id = newSectionId()
        ids.push(id)
        return id
      },
      checklists: true,
    })

    // The checklist block's id, then its two entries' ids, then the table and view ids.
    expect(sections).toEqual([
      { id: ids[0], type: 'text', value: '<h2>Heading</h2>' },
      { id: ids[1], type: 'text', value: '<p>One</p><p>Two</p>' },
      // FR-CHECK-041, FR-CHECK-054, DR-0060: a pasted checklist is a
      // checklist block holding entries of its own, and names no list.
      { id: ids[2], type: 'checklist' },
      // FR-TABLE-109: a pasted table is a plain table block whose columns and
      // rows arrive in `inside` with fresh ids and zero row documents.
      { id: ids[5], type: 'table' },
      { id: ids[6], type: 'view', view: { $ref: SOURCE, block: SOURCE_BLOCK } },
    ])
    expect(new Set(ids).size).toBe(7)
    // Checklist entries inside ids[2].
    const checklistInside = inside.filter((entry) => entry.parent === ids[2])
    expect(checklistInside).toEqual([
      {
        block: { id: ids[3], type: 'entry', checked: true, label: 'First' },
        parent: ids[2],
      },
      {
        block: { id: ids[4], type: 'entry', checked: false, label: 'Sec', indent: 1 },
        parent: ids[2],
      },
    ])
    // Table column and row blocks inside ids[5] with fresh remapped ids.
    const tableInside = inside.filter((entry) => entry.parent === ids[5])
    const rebuilt = tableFromBlocks(
      tableInside.map(({ block }) => block as CoreBlock),
    )
    expect(rebuilt.columns).toHaveLength(1)
    expect(rebuilt.columns[0]?.id).not.toBe(COLUMN)
    expect(rebuilt.columns[0]?.name).toBe('Title')
    expect(rebuilt.columns[0]?.type).toBe('string')
    expect(rebuilt.rows).toHaveLength(1)
    expect(rebuilt.rows[0]?.id).not.toBe(ROW)
    const freshCol = rebuilt.columns[0]?.id as string
    expect(rebuilt.rows[0]?.cells).toEqual({
      [freshCol]: { type: 'string', value: 'Row one' },
    })
  })

  // FR-CHECK-054, FR-CHECK-092
  it('makes new entries for each paste of a whole checklist block, one copied pointing at a page as a plain entry', async () => {
    // Only the copied entries are on the clipboard, never the block.
    const entries = [
      { html: 'Pack', text: 'Pack', indent: 2, done: true },
      {
        html: 'Plan',
        text: 'Plan',
        indent: 2,
        page: { $ref: SOURCE, label: 'title', done: 'done' },
      },
    ]
    const paste = () =>
      pageSectionsFromClipboard([{ type: 'checklist', entries }], {
        newSectionId,
        checklists: true,
      })
    const first = await paste()
    const second = await paste()
    expect(first.sections[0]?.id).not.toBe(second.sections[0]?.id)
    expect(first.sections[0]?.view).toBeUndefined()
    const firstIds = first.inside.map(({ block }) => (block as { id: string }).id)
    const secondIds = second.inside.map(({ block }) => (block as { id: string }).id)
    expect(firstIds.some((id) => secondIds.includes(id))).toBe(false)
    // A checklist of its own: the first entry at the top, the next at most
    // one deeper; the one copied pointing at a page is a plain entry.
    expect(first.inside.map(({ block }) => block)).toEqual([
      { id: firstIds[0], type: 'entry', checked: true, label: 'Pack' },
      { id: firstIds[1], type: 'entry', checked: false, label: 'Plan', indent: 1 },
    ])
  })

  // FR-SECTION-059
  it('leaves out a checklist the page cannot hold, or one with no text', async () => {
    const { sections, inside } = await pageSectionsFromClipboard(blocks, {
      newSectionId,
      checklists: false,
    })
    expect(sections.map((section) => section.type)).toEqual([
      'text',
      'text',
      'table',
      'view',
    ])
    // Only the table's column and row blocks are inside; no checklist entries.
    expect(inside.every(({ block }) => (block as { type: string }).type !== 'entry')).toBe(
      true,
    )
    const empty = await pageSectionsFromClipboard(
      [{ type: 'checklist', entries: [{ html: '', text: ' ' }] }],
      { newSectionId, checklists: true },
    )
    expect(empty).toEqual({ sections: [], inside: [] })
  })
})

describe('copied image blocks', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000b1')

  // FR-IMAGE-021
  it('keeps an image block that names its blob, with a sane size and text', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          { type: 'text', html: '<p>Before</p>' },
          {
            type: 'image',
            image: { blob, width: 640.4, height: 480, alt: `Plan\u0007 ${'x'.repeat(600)}` },
          },
          { type: 'image', image: { blob, width: -3, height: 'tall' } },
        ],
      }),
    )
    expect(pasted?.[0]).toEqual({ type: 'text', html: '<p>Before</p>' })
    const image = pasted?.[1]
    expect(image?.type === 'image' && image.image.blob).toBe(blob)
    expect(image?.type === 'image' && image.image.width).toBe(640)
    expect(image?.type === 'image' && image.image.height).toBe(480)
    const alt = image?.type === 'image' ? (image.image.alt ?? '') : ''
    expect(alt.startsWith('Plan')).toBe(true)
    expect(alt).not.toContain('\u0007')
    expect(Array.from(alt).length).toBeLessThanOrEqual(500)
    // A size that is not a pair of pixel counts is left out.
    expect(pasted?.[2]).toEqual({ type: 'image', image: { blob } })
  })

  // FR-IMAGE-021, FR-SECTION-063
  it('drops an image block whose blob id is not a UUID, and only that block', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          { type: 'image', image: { blob: '../../etc/passwd' } },
          { type: 'image', image: { blob } },
          { type: 'image', image: null },
          { type: 'text', html: '<p>After</p>' },
        ],
      }),
    )
    expect(pasted).toEqual([
      { type: 'image', image: { blob } },
      { type: 'text', html: '<p>After</p>' },
    ])
    expect(
      parsePageClipboard(
        JSON.stringify({
          version: 1,
          blocks: [{ type: 'image', image: { blob: 'nope' } }],
        }),
      ),
    ).toBeNull()
  })

  // FR-IMAGE-048: a copied image keeps its width and alignment.
  it('keeps the display width and alignment of a copied image', async () => {
    const blocks = parsePageClipboard(
      serializePageClipboard([
        {
          type: 'image',
          image: { blob, width: 800, height: 400, alt: 'Plan', displayWidth: 320, align: 'center' },
        },
        {
          type: 'image',
          image: { blob, displayWidth: 3.5, align: 'justify' } as never,
        },
      ]),
    )
    const { sections } = await pageSectionsFromClipboard(blocks ?? [], {
      newSectionId,
      checklists: true,
    })
    expect(sections.map((section) => section.image)).toEqual([
      { blob, width: 800, height: 400, alt: 'Plan', displayWidth: 320, align: 'center' },
      { blob },
    ])
  })

  // FR-IMAGE-021: a pasted image shows the same blob, uploaded once.
  it('pastes an image as a new block naming the same blob', async () => {
    const blocks = parsePageClipboard(
      serializePageClipboard([
        { type: 'image', image: { blob, width: 10, height: 20, alt: 'Plan' } },
      ]),
    )
    const { sections } = await pageSectionsFromClipboard(blocks ?? [], {
      newSectionId,
      checklists: true,
    })
    expect(sections).toEqual([
      {
        id: expect.any(String),
        type: 'image',
        image: { blob, width: 10, height: 20, alt: 'Plan' },
      },
    ])
  })
})

describe('copied link blocks', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000c1')
  const preview = {
    title: 'Example',
    description: 'A page',
    site: 'Example site',
    image: { blob },
  }

  // FR-LINK-031
  it('keeps a link block with its preview and never its display', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'link',
            link: { href: 'https://example.com/a', display: 'preview', preview },
          },
          { type: 'link', link: { href: ' https://example.com/b ' } },
        ],
      }),
    )
    expect(pasted).toEqual([
      { type: 'link', link: { href: 'https://example.com/a', preview } },
      { type: 'link', link: { href: 'https://example.com/b' } },
    ])
  })

  // FR-LINK-041, FR-LINK-045: the stacked layout comes along; any other
  // reads as side, which is stored by leaving the layout out (DR-0048).
  it('keeps a stacked layout and reads any other as side', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'link',
            link: { href: 'https://example.com/a', preview, layout: 'stacked' },
          },
          {
            type: 'link',
            link: { href: 'https://example.com/b', layout: 'side' },
          },
          {
            type: 'link',
            link: { href: 'https://example.com/c', layout: { evil: true } },
          },
        ],
      }),
    )
    expect(pasted).toEqual([
      {
        type: 'link',
        link: { href: 'https://example.com/a', preview, layout: 'stacked' },
      },
      { type: 'link', link: { href: 'https://example.com/b' } },
      { type: 'link', link: { href: 'https://example.com/c' } },
    ])
  })

  // FR-LINK-059, FR-SECTION-063: a centre or right alignment comes along,
  // through a copy and its paste; any other reads as left, which is stored
  // by leaving the alignment out (DR-0059).
  it('keeps a centre or right alignment and reads any other as left', async () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'link',
            link: {
              href: 'https://example.com/a',
              preview,
              layout: 'stacked',
              align: 'center',
            },
          },
          { type: 'link', link: { href: 'https://example.com/b', align: 'right' } },
          { type: 'link', link: { href: 'https://example.com/c', align: 'left' } },
          { type: 'link', link: { href: 'https://example.com/d', align: 'justify' } },
          { type: 'link', link: { href: 'https://example.com/e', align: { x: 1 } } },
        ],
      }),
    )
    expect(pasted).toEqual([
      {
        type: 'link',
        link: {
          href: 'https://example.com/a',
          preview,
          layout: 'stacked',
          align: 'center',
        },
      },
      { type: 'link', link: { href: 'https://example.com/b', align: 'right' } },
      { type: 'link', link: { href: 'https://example.com/c' } },
      { type: 'link', link: { href: 'https://example.com/d' } },
      { type: 'link', link: { href: 'https://example.com/e' } },
    ])
    const { sections } = await pageSectionsFromClipboard(
      parsePageClipboard(
        serializePageClipboard([
          { type: 'link', link: { href: 'https://example.com/a', align: 'right' } },
        ]),
      ) ?? [],
      {
        newSectionId,
        checklists: true,
      },
    )
    expect(sections).toEqual([
      {
        id: expect.any(String),
        type: 'link',
        link: { href: 'https://example.com/a', align: 'right' },
      },
    ])
  })

  // FR-LINK-031, FR-SECTION-063
  it('drops a link that is not http or https, and an invalid preview', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          { type: 'link', link: { href: 'javascript:alert(1)' } },
          { type: 'link', link: { href: 'data:text/html,hi', preview } },
          { type: 'link', link: null },
          {
            type: 'link',
            link: {
              href: 'https://example.com/c',
              preview: { ...preview, image: { blob: '../../etc/passwd' } },
            },
          },
          {
            type: 'link',
            link: {
              href: 'https://example.com/d',
              preview: { title: 'x'.repeat(301) },
            },
          },
          {
            type: 'link',
            link: { href: 'https://example.com/e', preview: { title: 42 } },
          },
          { type: 'text', html: '<p>After</p>' },
        ],
      }),
    )
    expect(pasted).toEqual([
      { type: 'link', link: { href: 'https://example.com/c' } },
      { type: 'link', link: { href: 'https://example.com/d' } },
      { type: 'link', link: { href: 'https://example.com/e' } },
      { type: 'text', html: '<p>After</p>' },
    ])
    expect(
      parsePageClipboard(
        JSON.stringify({
          version: 1,
          blocks: [{ type: 'link', link: { href: 'file:///etc/passwd' } }],
        }),
      ),
    ).toBeNull()
  })

  // FR-LINK-031: a pasted link block shows the same card; nothing is asked.
  it('pastes a link as a new block with the same link and preview', async () => {
    const blocks = parsePageClipboard(
      serializePageClipboard([
        { type: 'link', link: { href: 'https://example.com/a', preview } },
      ]),
    )
    const { sections } = await pageSectionsFromClipboard(blocks ?? [], {
      newSectionId,
      checklists: true,
    })
    expect(sections).toEqual([
      {
        id: expect.any(String),
        type: 'link',
        link: { href: 'https://example.com/a', preview },
      },
    ])
    expect(pageClipboardHasStructure(blocks ?? [])).toBe(true)
    expect(pageClipboardText(blocks ?? [])).toBe('https://example.com/a')
  })

  // FR-CANVAS-239: empty checklist entries do not poison canvas clipboard parsing,
  // and duplicate object IDs are rejected.
  it('normalizes empty canvas checklist entries and rejects duplicate canvas object ids', () => {
    const objA = '0190a000-0000-7000-8000-00000000aa01'
    const withEmptyEntry = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'canvas',
            canvas: {
              height: 420,
              objects: [
                {
                  id: objA,
                  type: 'checklist',
                  fields: { shape: { type: 'string', value: 'block' } },
                  entries: [{ html: '', text: '' }],
                },
              ],
            },
          },
        ],
      }),
    )
    expect(withEmptyEntry).toEqual([
      {
        type: 'canvas',
        canvas: {
          height: 420,
          objects: [
            {
              id: objA,
              type: 'checklist',
              fields: { shape: { type: 'string', value: 'block' } },
              entries: [],
            },
          ],
        },
      },
    ])

    const withDuplicateIds = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'canvas',
            canvas: {
              objects: [
                { id: objA, type: 'canvas_object', fields: {} },
                { id: objA, type: 'canvas_object', fields: {} },
              ],
            },
          },
        ],
      }),
    )
    expect(withDuplicateIds).toBeNull()
  })
})
