import { describe, expect, it } from 'vitest'
import {
  canvasObjectId,
  documentId,
  mapObjectId,
  newCanvasObjectId,
  newColumnId,
  newRowId,
  newSectionId,
  tryColumnId,
  userId,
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

const SOURCE = documentId('0190a000-0000-7000-8000-000000000a01')
const SOURCE_BLOCK = newSectionId()
const ROW = newRowId()
const COLUMN = tryColumnId('0190a000-0000-7000-8000-000000000a03') as ColumnId

const table: TableSectionConfig = {
  columns: [{ id: COLUMN, name: 'Title', type: 'string' }],
  rows: [
    { id: ROW, cells: { [COLUMN]: { type: 'string', value: 'Row one' } } },
  ],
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
  it('round-trips every kind of block in order', () => {
    expect(parsePageClipboard(serializePageClipboard(blocks))).toEqual(blocks)
  })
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
  it('rejects a payload with a block it does not understand', () => {
    const payload = (extra: unknown) =>
      JSON.stringify({ version: 1, blocks: [...blocks, extra] })
    expect(
      parsePageClipboard(payload({ type: 'script', html: 'x' })),
    ).toBeNull()
    expect(
      parsePageClipboard(
        payload({
          type: 'view',
          view: { $ref: 'not-an-id', block: SOURCE_BLOCK },
        }),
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
          table: {
            columns: [{ id: 'x', name: 'A', type: 'string' }],
            rows: [],
          },
        }),
      ),
    ).toBeNull()
    expect(parsePageClipboard(payload({ type: 'text', html: 7 }))).toBeNull()
  })
  it('rejects a table with non-UUID row ids or invalid cell column keys', () => {
    const payload = (rows: string) =>
      `{"version":1,"blocks":[{"type":"table","table":{"columns":[{"id":"${COLUMN}","name":"Title","type":"string"}],"rows":${rows}}}]}`
    expect(
      parsePageClipboard(payload(`[{"id":"not-a-uuid","cells":{}}]`)),
    ).toBeNull()
    expect(
      parsePageClipboard(
        payload(
          `[{"id":"${ROW}","cells":{"__proto__":{"type":"string","value":"x"}}}]`,
        ),
      ),
    ).toBeNull()
    expect(
      parsePageClipboard(
        payload(
          `[{"id":"${ROW}","cells":{"not-a-col":{"type":"string","value":"x"}}}]`,
        ),
      ),
    ).toBeNull()
    const parsed = parsePageClipboard(
      payload(
        `[{"id":"${ROW}","cells":{"${COLUMN}":{"type":"string","value":"ok"}}}]`,
      ),
    )
    expect(parsed?.[0]).toEqual({
      type: 'table',
      table: {
        columns: [{ id: COLUMN, name: 'Title', type: 'string' }],
        rows: [
          { id: ROW, cells: { [COLUMN]: { type: 'string', value: 'ok' } } },
        ],
      },
    })
  })

  it('rejects other versions, empty payloads, and broken JSON', () => {
    expect(parsePageClipboard('')).toBeNull()
    expect(parsePageClipboard('{')).toBeNull()
    expect(
      parsePageClipboard(JSON.stringify({ version: 2, blocks })),
    ).toBeNull()
    expect(
      parsePageClipboard(JSON.stringify({ version: 1, blocks: [] })),
    ).toBeNull()
    expect(parsePageClipboard(JSON.stringify([blocks]))).toBeNull()
  })

  it('needs the page flavour only for more than one run of text', () => {
    expect(
      pageClipboardHasStructure([{ type: 'text', html: '<p>a</p>' }]),
    ).toBe(false)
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
    expect(
      parsePageClipboard(
        JSON.stringify({
          version: 1,
          blocks: [{ type: 'canvas', canvas: { objects: [{ $ref: SOURCE }] } }],
        }),
      ),
    ).toBeNull()
  })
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
    expect(copiedArrow?.start).toBe(copiedA?.id)
    expect(copiedArrow?.end).toBe(copiedB?.id)
    const groupA = (copiedA?.group as { value?: string } | undefined)?.value
    const groupB = (copiedB?.group as { value?: string } | undefined)?.value
    expect(groupA).toBeTruthy()
    expect(groupA).toBe(groupB)
    expect(groupA).not.toBe('group-1')
    const pastedEntries = inside.filter(
      (entry) => entry.parent === copiedChecklist?.id,
    )
    expect(pastedEntries).toHaveLength(1)
    expect(pastedEntries[0]?.block).toMatchObject({
      type: 'entry',
      label: 'Ship it',
      checked: true,
    })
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
    expect(sections).toEqual([
      { id: ids[0], type: 'text', value: '<h2>Heading</h2>' },
      { id: ids[1], type: 'text', value: '<p>One</p><p>Two</p>' },
      { id: ids[2], type: 'checklist' },
      { id: ids[5], type: 'table' },
      { id: ids[6], type: 'view', view: { $ref: SOURCE, block: SOURCE_BLOCK } },
    ])
    expect(new Set(ids).size).toBe(7)
    const checklistInside = inside.filter((entry) => entry.parent === ids[2])
    expect(checklistInside).toEqual([
      {
        block: { id: ids[3], type: 'entry', checked: true, label: 'First' },
        parent: ids[2],
      },
      {
        block: {
          id: ids[4],
          type: 'entry',
          checked: false,
          label: 'Sec',
          indent: 1,
        },
        parent: ids[2],
      },
    ])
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
  it('makes new entries for each paste of a whole checklist block, one copied pointing at a page as a plain entry', async () => {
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
    const firstIds = first.inside.map(
      ({ block }) => (block as { id: string }).id,
    )
    const secondIds = second.inside.map(
      ({ block }) => (block as { id: string }).id,
    )
    expect(firstIds.some((id) => secondIds.includes(id))).toBe(false)
    expect(first.inside.map(({ block }) => block)).toEqual([
      { id: firstIds[0], type: 'entry', checked: true, label: 'Pack' },
      {
        id: firstIds[1],
        type: 'entry',
        checked: false,
        label: 'Plan',
        indent: 1,
      },
    ])
  })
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
    expect(
      inside.every(({ block }) => (block as { type: string }).type !== 'entry'),
    ).toBe(true)
    const empty = await pageSectionsFromClipboard(
      [{ type: 'checklist', entries: [{ html: '', text: ' ' }] }],
      { newSectionId, checklists: true },
    )
    expect(empty).toEqual({ sections: [], inside: [] })
  })
})

describe('copied image blocks', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000b1')
  it('keeps an image block that names its blob, with a sane size and text', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          { type: 'text', html: '<p>Before</p>' },
          {
            type: 'image',
            image: {
              blob,
              width: 640.4,
              height: 480,
              alt: `Plan\u0007 ${'x'.repeat(600)}`,
            },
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
    expect(pasted?.[2]).toEqual({ type: 'image', image: { blob } })
  })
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
  it('keeps the display width and alignment of a copied image', async () => {
    const blocks = parsePageClipboard(
      serializePageClipboard([
        {
          type: 'image',
          image: {
            blob,
            width: 800,
            height: 400,
            alt: 'Plan',
            displayWidth: 320,
            align: 'center',
          },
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
      {
        blob,
        width: 800,
        height: 400,
        alt: 'Plan',
        displayWidth: 320,
        align: 'center',
      },
      { blob },
    ])
  })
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
  it('keeps a link block with its preview and never its display', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'link',
            link: {
              href: 'https://example.com/a',
              display: 'preview',
              preview,
            },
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
          {
            type: 'link',
            link: { href: 'https://example.com/b', align: 'right' },
          },
          {
            type: 'link',
            link: { href: 'https://example.com/c', align: 'left' },
          },
          {
            type: 'link',
            link: { href: 'https://example.com/d', align: 'justify' },
          },
          {
            type: 'link',
            link: { href: 'https://example.com/e', align: { x: 1 } },
          },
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
          {
            type: 'link',
            link: { href: 'https://example.com/a', align: 'right' },
          },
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

describe('DR-0099 rich opaque blocks in page clipboard', () => {
  const fileBlob = documentId('0190a000-0000-7000-8000-00000000ab01')
  const authorId = userId('0190a000-0000-7000-8000-00000000ab02')

  const richBlocks: PageClipboardBlock[] = [
    {
      type: 'poll',
      poll: {
        poll: { question: 'Lunch spot?', multiple: true },
        options: [{ label: 'Ramen' }, { label: 'Tacos' }],
      },
    },
    {
      type: 'map',
      map: {
        height: 440,
        basemap: 'satellite',
        projection: 'globe',
        terrain: true,
        scale: 'metric',
        objects: [
          {
            id: mapObjectId('0190a000-0000-7000-8000-00000000a101'),
            fields: {
              kind: 'pin',
              coordinates: { lat: 52.3702, lng: 4.8952 },
              name: 'Amsterdam',
              icon: 'star',
              color: 'red',
            },
          },
          {
            id: mapObjectId('0190a000-0000-7000-8000-00000000a102'),
            fields: {
              kind: 'pin',
              coordinates: { lat: 51.9244, lng: 4.4777 },
              name: 'Rotterdam',
              icon: 'pin',
              color: 'blue',
            },
          },
          {
            id: mapObjectId('0190a000-0000-7000-8000-00000000a103'),
            fields: {
              kind: 'link',
              start: '0190a000-0000-7000-8000-00000000a101',
              end: '0190a000-0000-7000-8000-00000000a102',
              name: 'Intercity',
              color: 'blue',
              stroke_style: 'solid',
              arrow: 'end',
            },
          },
        ],
      },
    },
    {
      type: 'file',
      file: {
        blob: fileBlob,
        name: 'architecture.pdf',
        mediaType: 'application/pdf',
        size: 12000,
      },
    },
    {
      type: 'math',
      math: { latex: 'E = mc^2' },
    },
    {
      type: 'embed',
      embed: {
        url: 'https://youtu.be/dQw4w9WgXcQ',
        embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
        provider: 'youtube',
        title: 'Demo',
        aspectRatio: '16:9',
      },
    },
    {
      type: 'comments',
      comments: {
        config: { title: 'Review' },
        entries: [
          {
            author: authorId,
            body: 'Looks good!',
            createdAt: '2026-12-11T10:00:00.000Z',
            resolved: true,
          },
        ],
      },
    },
  ]
  it('round-trips all six rich opaque blocks, formats plain text, and creates fresh child blocks on paste', async () => {
    const parsed = parsePageClipboard(serializePageClipboard(richBlocks))
    expect(parsed).toEqual(richBlocks)

    const plain = pageClipboardText(richBlocks)
    expect(plain).toContain('Lunch spot?\nRamen\nTacos')
    expect(plain).toContain('Amsterdam (52.3702, 4.8952)')
    expect(plain).toContain('Rotterdam (51.9244, 4.4777)')
    expect(plain).toContain('architecture.pdf')
    expect(plain).toContain('E = mc^2')
    expect(plain).toContain('https://youtu.be/dQw4w9WgXcQ')
    expect(plain).toContain('Review\nLooks good!')

    const { sections, inside } = await pageSectionsFromClipboard(richBlocks, {
      newSectionId,
      checklists: true,
    })
    expect(sections.map((section) => section.type)).toEqual([
      'poll',
      'map',
      'file',
      'math',
      'embed',
      'comments',
    ])
    const pollId = sections[0]?.id as string
    const pollInside = inside.filter((entry) => entry.parent === pollId)
    expect(pollInside).toHaveLength(2)
    expect(pollInside.map((entry) => entry.block)).toEqual([
      { id: expect.any(String), type: 'poll_option', label: 'Ramen' },
      { id: expect.any(String), type: 'poll_option', label: 'Tacos' },
    ])
    const mapId = sections[1]?.id as string
    expect(sections[1]).toEqual({
      id: mapId,
      type: 'map',
      height: 440,
      basemap: 'satellite',
      projection: 'globe',
      terrain: true,
      scale: 'metric',
    })
    const mapInside = inside.filter((entry) => entry.parent === mapId)
    expect(mapInside).toHaveLength(3)
    const pastedPins = mapInside
      .map((entry) => entry.block as CoreBlock)
      .filter((block) => block.kind === 'pin')
    const pastedLink = mapInside
      .map((entry) => entry.block as CoreBlock)
      .find((block) => block.kind === 'link')
    expect(pastedPins).toHaveLength(2)
    expect(pastedLink?.type).toBe('map_object')
    expect(pastedLink?.start).toBe(pastedPins[0]?.id)
    expect(pastedLink?.end).toBe(pastedPins[1]?.id)
    expect(pastedPins[0]?.id).not.toBe('0190a000-0000-7000-8000-00000000a101')
    const commentsId = sections[5]?.id as string
    const commentsInside = inside.filter((entry) => entry.parent === commentsId)
    expect(commentsInside).toHaveLength(1)
    expect(commentsInside[0]?.block).toEqual({
      id: expect.any(String),
      type: 'comment',
      author: authorId,
      body: 'Looks good!',
      createdAt: '2026-12-11T10:00:00.000Z',
      resolved: true,
    })
  })
  it('preserves map pin property links and remaps threaded comment replies, likes, reactions, and mentions on paste', async () => {
    const linkedDoc = documentId('0190a000-0000-7000-8000-00000000ab09')
    const bobId = userId('0190a000-0000-7000-8000-00000000ab03')
    const parentCommentId = newSectionId()
    const replyCommentId = newSectionId()

    const payload: PageClipboardBlock[] = [
      {
        type: 'map',
        map: {
          objects: [
            {
              id: mapObjectId('0190a000-0000-7000-8000-00000000a201'),
              fields: {
                kind: 'pin',
                coordinates: {
                  type: 'reference',
                  value: { $ref: linkedDoc, property: 'location' },
                },
                name: {
                  type: 'reference',
                  value: { $ref: linkedDoc, property: 'title' },
                },
                icon: 'pin',
                color: 'blue',
              },
            },
          ],
        },
      },
      {
        type: 'comments',
        comments: {
          config: { title: 'Threads' },
          entries: [
            {
              id: parentCommentId,
              author: authorId,
              body: `<p>Check with <span data-user-id="${bobId}">@bob</span></p>`,
              createdAt: '2026-12-11T10:00:00.000Z',
              likes: [authorId],
              dislikes: [bobId],
              reactions: [{ emoji: '🚀', users: [bobId] }],
            },
            {
              id: replyCommentId,
              author: bobId,
              body: '<p>Looks great!</p>',
              createdAt: '2026-12-11T10:05:00.000Z',
              replyTo: parentCommentId,
              likes: [authorId],
              reactions: [{ emoji: '👍', users: [authorId, bobId] }],
            },
          ],
        },
      },
    ]

    const parsed = parsePageClipboard(serializePageClipboard(payload))
    expect(parsed).toEqual(payload)
    expect(pageClipboardText(payload)).toContain('Check with @bob')

    const { sections, inside } = await pageSectionsFromClipboard(payload, {
      newSectionId,
      checklists: true,
    })

    expect(sections[0]).toMatchObject({ type: 'map' })
    const mapBlocks = inside
      .filter((entry) => entry.parent === sections[0]?.id)
      .map((entry) => entry.block as CoreBlock)
    expect(mapBlocks).toHaveLength(1)
    expect(mapBlocks[0]).toMatchObject({
      type: 'map_object',
      kind: 'pin',
      coordinates: {
        type: 'reference',
        value: { $ref: linkedDoc, property: 'location' },
      },
      name: {
        type: 'reference',
        value: { $ref: linkedDoc, property: 'title' },
      },
    })

    const commentsId = sections[1]?.id as string
    const commentBlocks = inside
      .filter((entry) => entry.parent === commentsId)
      .map((entry) => entry.block as CoreBlock)
    expect(commentBlocks).toHaveLength(2)

    const [pastedParent, pastedReply] = commentBlocks
    expect(pastedParent?.id).not.toBe(parentCommentId)
    expect(pastedReply?.id).not.toBe(replyCommentId)
    expect(pastedReply?.replyTo).toBe(pastedParent?.id)
    expect(pastedParent?.mentions).toEqual([{ $user: bobId }])
    expect(pastedParent?.[`like:${authorId}`]).toBe(true)
    expect(pastedParent?.[`dislike:${bobId}`]).toBe(true)
    expect(pastedParent?.[`react:🚀:${bobId}`]).toBe(true)
    expect(pastedReply?.[`like:${authorId}`]).toBe(true)
    expect(pastedReply?.[`react:👍:${authorId}`]).toBe(true)
    expect(pastedReply?.[`react:👍:${bobId}`]).toBe(true)
  })
  it('preserves poll deadlineRef on copy/paste and deep-clones the reference', async () => {
    const linkedDoc = documentId('0190a000-0000-7000-8000-00000000ab10')
    const payload: PageClipboardBlock[] = [
      {
        type: 'poll',
        poll: {
          poll: {
            question: 'Release freeze?',
            deadlineRef: { $ref: linkedDoc, property: 'due' },
          },
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      },
    ]

    const parsed = parsePageClipboard(serializePageClipboard(payload))
    expect(parsed).toEqual(payload)

    const { sections, inside } = await pageSectionsFromClipboard(payload, {
      newSectionId,
      checklists: true,
    })
    expect(sections).toHaveLength(1)
    expect(sections[0]?.poll).toEqual({
      question: 'Release freeze?',
      deadlineRef: { $ref: linkedDoc, property: 'due' },
    })
    const pastedRef = sections[0]?.poll?.deadlineRef
    const sourceBlock = payload[0]
    if (sourceBlock?.type === 'poll') {
      expect(pastedRef).not.toBe(sourceBlock.poll.poll.deadlineRef)
    }
    expect(inside).toHaveLength(2)
    const sanitized = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'poll',
            poll: {
              poll: {
                question: 'Sanitized',
                deadlineRef: { $ref: 'not-a-uuid', property: 'due' },
              },
              options: [{ label: 'A' }, { label: 'B' }],
            },
          },
        ],
      }),
    )
    expect(sanitized).toEqual([
      {
        type: 'poll',
        poll: {
          poll: { question: 'Sanitized' },
          options: [{ label: 'A' }, { label: 'B' }],
        },
      },
    ])
  })
  it('caps pasted distinct comment reaction emojis at 20 and total vote/reaction fields safely below MAX_BLOCK_FIELDS', () => {
    const emojis = [
      '😀',
      '😃',
      '😄',
      '😁',
      '😆',
      '😅',
      '🤣',
      '😂',
      '🙂',
      '🙃',
      '😉',
      '😊',
      '😇',
      '🥰',
      '😍',
      '🤩',
      '😘',
      '😗',
      '😚',
      '😙',
      '🔥',
      '🚀',
      '🎉',
    ]
    const manyUsers = Array.from({ length: 1200 }, (_, index) =>
      userId(`0190a000-0000-7000-8000-${String(index + 1).padStart(12, '0')}`),
    )

    const parsed = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'comments',
            comments: {
              config: {},
              entries: [
                {
                  author: authorId,
                  body: 'Popular comment',
                  createdAt: '2026-12-11T10:00:00.000Z',
                  reactions: emojis.map((emoji) => ({
                    emoji,
                    users: [authorId],
                  })),
                },
                {
                  author: authorId,
                  body: 'Huge vote list',
                  createdAt: '2026-12-11T10:01:00.000Z',
                  likes: manyUsers,
                  dislikes: manyUsers,
                },
              ],
            },
          },
        ],
      }),
    )

    expect(parsed).toHaveLength(1)
    const commentsBlock = parsed?.[0]
    expect(commentsBlock?.type).toBe('comments')
    if (commentsBlock?.type !== 'comments') return
    expect(commentsBlock.comments.entries[0]?.reactions).toHaveLength(20)
    const hugeEntry = commentsBlock.comments.entries[1]
    const totalVoteFields =
      (hugeEntry?.likes?.length ?? 0) + (hugeEntry?.dislikes?.length ?? 0)
    expect(totalVoteFields).toBeLessThanOrEqual(900)
  })
  it('drops untrusted invalid rich blocks while keeping valid siblings', () => {
    const pasted = parsePageClipboard(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            type: 'file',
            file: {
              blob: '../../etc/passwd',
              name: 'bad.txt',
              mediaType: 'text/plain',
              size: 1,
            },
          },
          {
            type: 'embed',
            embed: {
              url: 'javascript:alert(1)',
              embedUrl: 'javascript:alert(1)',
            },
          },
          { type: 'map', map: { objects: 'not-an-array' } },
          { type: 'math', math: { latex: 42 } },
          { type: 'poll', poll: { poll: null, options: 'bad' } },
          {
            type: 'comments',
            comments: {
              config: {},
              entries: [{ author: 'not-a-uuid', body: 'hi', createdAt: 'bad' }],
            },
          },
          { type: 'math', math: { latex: 'a^2 + b^2 = c^2' } },
        ],
      }),
    )
    expect(pasted).toEqual([
      { type: 'math', math: { latex: 'a^2 + b^2 = c^2' } },
    ])
  })

  it('round-trips recurring task blocks with schedule, rotation, and completions', async () => {
    const alice = userId('0190a000-0000-7000-8000-00000000a001')
    const bob = userId('0190a000-0000-7000-8000-00000000a002')
    const recurringBlock: PageClipboardBlock = {
      type: 'recurring',
      recurring: {
        config: { title: 'Cat care' },
        tasks: [
          {
            title: 'Clean cat bowl',
            schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            assignees: [alice, bob],
            rotateAfter: 1,
            rotationSeed: 42,
            createdAt: '2026-12-01T08:00:00.000Z',
            nextAssignee: bob,
            nextAssigneeCount: 2,
            completions: [
              {
                count: 1,
                completedBy: alice,
                completedAt: '2026-12-03T09:10:00.000Z',
                scheduledFor: '2026-12-03T09:00:00.000Z',
              },
            ],
          },
          {
            title: 'Clean litterbox',
            schedule: { cron: '0 9 1 * *', time_zone: 'UTC' },
            scheduleMode: 'after_completion',
            rotationMode: 'unassigned',
            assignees: [],
            assigneeGroups: ['admin'],
            rotateAfter: 1,
            rotationSeed: 7,
            createdAt: '2026-12-01T08:00:00.000Z',
            nextDueAt: '2026-12-20T09:00:00.000Z',
            nextDueCount: 1,
            completions: [],
          },
        ],
      },
    }
    const parsed = parsePageClipboard(serializePageClipboard([recurringBlock]))
    expect(parsed).toEqual([recurringBlock])
    expect(pageClipboardHasStructure([recurringBlock])).toBe(true)
    expect(pageClipboardText([recurringBlock])).toContain('Cat care')
    expect(pageClipboardText([recurringBlock])).toContain('Clean cat bowl')
    expect(pageClipboardText([recurringBlock])).toContain('Clean litterbox')

    const { sections, inside } = await pageSectionsFromClipboard(
      [recurringBlock],
      {
        newSectionId,
        checklists: true,
      },
    )
    expect(sections).toHaveLength(1)
    expect(sections[0]?.type).toBe('recurring')
    expect(sections[0]?.recurring).toEqual({ title: 'Cat care' })
    const sectionId = sections[0]?.id as SectionId
    const taskBlocks = inside.filter(
      (item) =>
        item.parent === sectionId &&
        (item.block as CoreBlock).type === 'recurring_task',
    )
    expect(taskBlocks).toHaveLength(2)
    expect(taskBlocks[0]?.block).toMatchObject({
      nextAssignee: bob,
      nextAssigneeCount: 2,
    })
    expect(taskBlocks[1]?.block).toMatchObject({
      assigneeGroups: ['admin'],
      nextDueAt: '2026-12-20T09:00:00.000Z',
      nextDueCount: 1,
    })
    const firstTaskId =
      (taskBlocks[0]?.block as CoreBlock | undefined)?.id ?? ''
    const completionBlocks = inside.filter(
      (item) =>
        item.parent === firstTaskId &&
        (item.block as CoreBlock).type === 'recurring_completion',
    )
    expect(completionBlocks).toHaveLength(1)
    const firstCompletion = completionBlocks[0]?.block as CoreBlock
    expect(firstCompletion.count).toBe(1)
    expect(firstCompletion.completedBy).toBe(alice)
  })
})
