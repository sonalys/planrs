import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  type DocumentId,
  newCanvasObjectId,
  newDocumentId,
} from '@/lib/models/ids'
import CanvasValueEmbed from './CanvasValueEmbed.svelte'

/*
 * Requirements: a list or dictionary object shows its value as a list or
 * dictionary property is shown, and a writer edits it in place, each change
 * stored once (FR-CANVAS-184); a linked value is shown and edited the same
 * way, read only without write access to its page (FR-CANVAS-185); a reader
 * changes nothing (FR-CANVAS-188).
 */

const fake = vi.hoisted(() => ({
  stored: [] as Array<{ objectId: string; value: unknown }>,
  blocks: {} as Record<string, Record<string, unknown>>,
  writable: new Set<string>(),
}))

vi.mock('@/lib/app/canvas/canvas.svelte', () => ({
  findOpenCanvasObject: (objectId: string) =>
    fake.blocks[objectId]
      ? { sectionId: 'canvas', block: { id: objectId, ...fake.blocks[objectId] } }
      : null,
  setCanvasTextValue: async (objectId: string, value: unknown) => {
    fake.stored.push({ objectId, value })
  },
}))
vi.mock('@/lib/app/core/access.svelte', () => ({
  canWriteReference: (id: string) => fake.writable.has(id),
  referenceDisplayAccess: () => 'readable',
}))

const OBJECT = newCanvasObjectId()

function list(value: unknown[]) {
  return { type: 'list', item_type: 'string', value }
}

function context(
  overrides: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block: { type: 'list' },
    text: '',
    textValue: list(['alpha']),
    canWrite: true,
    inView: false,
    width: 260,
    height: 92,
    zoom: 1,
    selected: false,
    ...overrides,
  }
}

function setup(ctx: CanvasEmbedContext) {
  const user = userEvent.setup()
  const view = render(CanvasValueEmbed, { props: { ctx } })
  return { user, ...view }
}

beforeEach(() => {
  fake.stored = []
  fake.blocks = {}
  fake.writable = new Set()
})

describe('list object', () => {
  // FR-CANVAS-184
  it('lets a writer add an item, stored once', async () => {
    const { user } = setup(context())

    expect(screen.getByRole('textbox', { name: 'List item 1' })).toHaveValue(
      'alpha',
    )
    await user.click(screen.getByRole('textbox', { name: 'New list item' }))
    await user.keyboard('beta{Enter}')

    expect(fake.stored).toEqual([
      { objectId: OBJECT, value: list(['alpha', 'beta']) },
    ])
  })

  // FR-CANVAS-184, FR-CANVAS-188
  it('shows a reader the items as chips, with nothing to change', () => {
    const { container } = setup(
      context({ canWrite: false, textValue: list(['alpha', 'beta']) }),
    )

    expect(
      Array.from(container.querySelectorAll('.property-display-chip'), (chip) =>
        chip.textContent?.trim(),
      ),
    ).toEqual(['alpha', 'beta'])
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  // FR-CANVAS-184
  it('says an empty list is empty to a reader, and offers a writer the add control', () => {
    const reader = setup(context({ canWrite: false, textValue: list([]) }))
    expect(screen.getByText('No items')).toBeInTheDocument()
    reader.unmount()

    setup(context({ textValue: undefined }))
    expect(screen.getByRole('button', { name: 'Add item' })).toBeInTheDocument()
  })

  // FR-CANVAS-188
  it('changes nothing in a view of the canvas on another page', () => {
    setup(context({ inView: true }))
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})

describe('dictionary object', () => {
  // FR-CANVAS-184
  it('lets a writer add a key, stored once', async () => {
    const { user } = setup(
      context({ block: { type: 'dict' }, textValue: { type: 'dict', value: {} } }),
    )

    await user.click(
      screen.getByRole('textbox', { name: 'New dictionary key' }),
    )
    await user.keyboard('owner{Enter}')

    expect(fake.stored).toEqual([
      {
        objectId: OBJECT,
        value: { type: 'dict', value: { owner: { type: 'string', value: '' } } },
      },
    ])
  })

  // FR-CANVAS-184
  it('shows a reader keys and values', () => {
    const { container } = setup(
      context({
        block: { type: 'dict' },
        canWrite: false,
        textValue: {
          type: 'dict',
          value: { owner: { type: 'string', value: 'Ada' } },
        },
      }),
    )
    expect(container.querySelector('.property-display-key')).toHaveTextContent(
      'owner',
    )
    expect(container.querySelector('.property-display-dict')).toHaveTextContent(
      'Ada',
    )
  })
})

describe('linked value', () => {
  const PAGE = newDocumentId()

  function linked(): CanvasEmbedContext {
    fake.blocks = {
      [OBJECT]: {
        text: { type: 'reference', value: { $ref: PAGE, property: 'tags' } },
      },
    }
    return context({ linkedProperty: 'tags', textValue: list(['red']) })
  }

  // FR-CANVAS-185
  it('is edited through the link when its page can be written', async () => {
    fake.writable.add(PAGE as DocumentId)
    const { user } = setup(linked())

    await user.click(screen.getByRole('textbox', { name: 'New list item' }))
    await user.keyboard('blue{Enter}')

    expect(fake.stored).toEqual([
      { objectId: OBJECT, value: list(['red', 'blue']) },
    ])
  })

  // FR-CANVAS-185, FR-CANVAS-242
  it('is read only without write access to its page and keeps its container focusable', () => {
    const { container } = setup(linked())

    expect(screen.queryByRole('textbox')).toBeNull()
    expect(container.querySelector('.property-display-chip')).toHaveTextContent(
      'red',
    )
    expect(
      container
        .querySelector('[data-canvas-embed="list"]')
        ?.getAttribute('tabindex'),
    ).toBe('-1')
  })
})
