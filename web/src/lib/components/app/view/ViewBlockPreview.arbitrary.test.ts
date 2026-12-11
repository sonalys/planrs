import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { normalizePageBlock } from '@/lib/models/page/blockFields'
import {
  type DocumentId,
  newCanvasObjectId,
  newDocumentId,
} from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import type { PreviewLimits, PreviewMark } from '@/lib/app/page/viewPreviews'
import { arbitraryJson, seededRandom } from '@/test/arbitraryJson'

/*
 * DR-0067, FR-SECTION-078, FR-SECTION-117, FR-SECTION-120: a view's preview
 * of a block draws whatever the block, its entries, and the documents they
 * name hold. Each block of every type is filled with arbitrary values and
 * drawn through the real loaders; none throws while drawing. FR-AUTO-098:
 * nor does the value picker's drawing, with arbitrary entries given, limits,
 * a mark, and the values of the rows it holds.
 */

const source = vi.hoisted(() => ({
  /** The blocks inside each checklist of the source page. */
  inside: new Map<string, readonly CoreBlock[]>(),
  /** Each document a preview reads, as stored. */
  states: new Map<string, Uint8Array>(),
}))

vi.mock('@/lib/app/page/viewSources.svelte', () => ({
  viewSourceSectionContent: () => null,
  viewSourceBlocksInside: (_page: string, block: string) =>
    source.inside.get(block) ?? [],
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: { hydratedDocuments: {} },
  canReadReference: () => true,
  ensureReferenceMetadata: () => {},
  referenceAccess: () => 'readable',
  referenceVisible: () => ({ visible: true, request: false, offline: false }),
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: { networkOnline: true },
}))

vi.mock('@/lib/api/documentSockets', () => ({
  readPageState: async (id: string) => {
    const state = source.states.get(id)
    if (!state) throw new Error('This page is not cached for offline use')
    return state
  },
}))

const { default: ViewBlockPreview } = await import('./ViewBlockPreview.svelte')

const PAGE = newDocumentId()

/** A document whose properties hold arbitrary values. */
function storeArbitrary(id: DocumentId, next: () => unknown): void {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify({ checklist: 'array' }))
  for (const name of [
    'title',
    'done',
    'x',
    'y',
    'width',
    'height',
    'shape',
    'text',
    'block',
    'start',
    'end',
  ]) {
    try {
      document.setProperty(name, JSON.stringify(next()))
    } catch {
      // The core may refuse a value as a property; this test is of reads.
    }
  }
  source.states.set(id, document.encodeState())
  document.free()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

afterEach(() => {
  cleanup()
  source.inside.clear()
  source.states.clear()
})

describe('ViewBlockPreview with arbitrary values', () => {
  beforeAll(() => initWasm())

  // FR-SECTION-078, FR-SECTION-117, FR-SECTION-120 (DR-0067)
  it('draws a block of every type holding anything, and its entries', async () => {
    const random = seededRandom(0x5eed0078)
    const [entry, object, other] = [
      newDocumentId(),
      newDocumentId(),
      newDocumentId(),
    ]
    const next = () => arbitraryJson(random, { texts: [entry, object, other] })
    const types = [
      'text',
      'heading',
      'checklist',
      'table',
      'canvas',
      'view',
      'image',
      'link',
      'poll',
    ]
    for (let round = 0; round < 12; round += 1) {
      for (const id of [entry, object, other]) storeArbitrary(id, next)
      for (const type of types) {
        const block = normalizePageBlock({
          id: `b${round}`,
          type,
          value: next(),
          level: next(),
          table:
            random() < 0.5
              ? next()
              : {
                  columns: [{ id: 'c1', name: next() }, next()],
                  rows: [{ $ref: entry }, { $ref: entry }, next()],
                  cells: {
                    [`${entry}|c1`]: { $ref: entry, path: next() },
                    x: next(),
                  },
                },
          canvas:
            random() < 0.5
              ? next()
              : {
                  objects: [{ $ref: object }, { $ref: other }, next()],
                  height: next(),
                },
          checklist: random() < 0.8 ? undefined : next(),
          view: next(),
          image: next(),
          link: next(),
        })
        if (!block) throw new Error('a block with an id is a block')
        source.inside.set(
          block.id,
          type === 'table'
            ? [
                {
                  id: 'c1',
                  type: 'column',
                  parent: block.id,
                  name: next(),
                  columnType: next(),
                } as CoreBlock,
                ...Array.from({ length: 4 }, (_, index) => {
                  const fields = next()
                  return {
                    ...(isRecord(fields) ? fields : {}),
                    c1: next(),
                    id: `r${index}`,
                    type: index === 3 ? next() : 'row',
                    parent: block.id,
                  } as CoreBlock
                }),
              ]
            : Array.from({ length: 6 }, (_, index) => {
                const fields = next()
                return {
                  ...(isRecord(fields) ? fields : {}),
                  checked: next(),
                  label: next(),
                  page: index % 2 ? { $ref: entry, label: next() } : next(),
                  id: `e${index}`,
                  type: index === 4 ? next() : 'entry',
                  parent: block.id,
                } as CoreBlock
              }),
        )

        // FR-AUTO-098: as the value picker draws it, half the time.
        const picker =
          random() < 0.5
            ? {
                inside: Array.from({ length: 3 }, (_, index) => {
                  const fields = next()
                  return {
                    ...(isRecord(fields) ? fields : {}),
                    id: `p${index}`,
                    type:
                      type === 'table'
                        ? index === 0
                          ? 'column'
                          : index === 1
                            ? 'row'
                            : next()
                        : random() < 0.7
                          ? 'entry'
                          : next(),
                    parent: block.id,
                  } as CoreBlock
                }),
                limits: (random() < 0.5
                  ? { entries: 2, rows: 1, columns: 1 }
                  : next()) as PreviewLimits,
                // A part drawn, or anything.
                mark: (random() < 0.5
                  ? { entry: 'p0', field: next(), row: 'p1', column: 'p0' }
                  : next()) as PreviewMark,
              }
            : {}
        const { container, unmount } = render(ViewBlockPreview, {
          props: { pageId: PAGE, block, ...picker },
        })

        await waitFor(() =>
          expect(container.querySelector('.view-block-loading')).toBeNull(),
        )
        expect(container.querySelector('.view-block-kind')).not.toBeNull()
        unmount()
      }
    }
  })

  // FR-SECTION-078, FR-SECTION-120 (DR-0067): a canvas whose child list
  // names one object id twice draws it once.
  it('draws a canvas that lists an object twice', async () => {
    const object = newCanvasObjectId()
    const duplicate: CoreBlock = {
      id: object,
      type: 'canvas_object',
      parent: 'c1',
      x: { type: 'float', value: 0 },
      y: { type: 'float', value: 0 },
      width: { type: 'float', value: 40 },
    }
    source.inside.set('c1', [duplicate, duplicate])
    const block = normalizePageBlock({
      id: 'c1',
      type: 'canvas',
    })
    if (!block) throw new Error('a block with an id is a block')

    const { container } = render(ViewBlockPreview, {
      props: { pageId: PAGE, block },
    })

    await waitFor(() =>
      expect(container.querySelectorAll('[data-shape]')).toHaveLength(1),
    )
  })
})
