import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ViewSourceEditorPanel from './ViewSourceEditorPanel.svelte'
import type { DocumentId, SectionId } from '@/lib/models/ids'
import type {
  PageSectionEntry,
  ViewSourceEditorState,
  ViewSourceState,
} from '@/lib/models/types'

vi.mock('@/lib/app/page/viewSources.svelte', () => ({
  viewSourceSectionContent: () => null,
  viewSourceBlocksInside: () => [],
}))

vi.mock('@/lib/app/page/viewPreviews', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/viewPreviews')>()),
  loadTablePreview: vi.fn(() => new Promise(() => {})),
  loadCanvasPreview: vi.fn(() => new Promise(() => {})),
}))
vi.mock('@/lib/utils/actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/actions')>()),
  floatAnchoredPanel: () => ({ destroy() {} }),
}))

const PAGE = '00000000-0000-4000-8000-000000000001' as DocumentId
const LIST = '00000000-0000-4000-8000-000000000002' as DocumentId

const blocks: PageSectionEntry[] = [
  { id: 'intro' as SectionId, type: 'text', value: '<p>Welcome aboard</p>' },
  { id: 'title' as SectionId, type: 'heading', level: 2, value: 'Tasks' },
  { id: 'todo' as SectionId, type: 'checklist', checklist: { $ref: LIST } },
]

let anchor: HTMLButtonElement

beforeEach(() => {
  anchor = document.createElement('button')
  anchor.dataset.viewAnchor = ''
  document.body.append(anchor)
})

afterEach(() => {
  anchor.remove()
})

function setup(
  editorPatch: Partial<ViewSourceEditorState> = {},
  props: Record<string, unknown> = {},
) {
  const editor: ViewSourceEditorState = {
    anchor: '[data-view-anchor]',
    sectionId: 'view-1',
    docId: PAGE,
    block: null,
    loading: false,
    error: '',
    ...editorPatch,
  }
  const source: ViewSourceState = {
    status: 'ready',
    error: '',
    blocks,
    revision: 1,
  }
  const handlers = {
    onclose: vi.fn(),
    onChoosePage: vi.fn(),
    onChooseBlock: vi.fn((id: string) => {
      editor.block = id
    }),
    onClear: vi.fn(),
    onSave: vi.fn(),
  }
  const user = userEvent.setup()
  render(ViewSourceEditorPanel, {
    props: {
      editor,
      pageOptions: [{ id: PAGE, title: 'Plans' }],
      source,
      candidates: blocks,
      showUnlink: false,
      unpublished: false,
      ...handlers,
      ...props,
    },
  })
  return { editor, user, ...handlers }
}

const link = () => screen.getByRole('button', { name: 'Link' })

describe('ViewSourceEditorPanel', () => {
  it('reports a chosen page without changing the picker state itself', async () => {
    const { editor, user, onChoosePage } = setup({ docId: null })

    await user.click(await screen.findByRole('option', { name: /Plans/ }))

    expect(onChoosePage).toHaveBeenCalledWith(PAGE)
    expect(editor.docId).toBeNull()
  })
  it('lists one option per block of the page with its kind and preview', () => {
    setup()

    const listbox = screen.getByRole('listbox', { name: 'Blocks of Plans' })
    const options = screen.getAllByRole('option')
    expect(listbox).toContainElement(options[0])
    expect(options).toHaveLength(3)
    expect(options[0]).toHaveAccessibleName(/^Text\s+Welcome aboard$/)
    expect(options[1]).toHaveAccessibleName(/^H?\s*Heading\s+Level 2\s+Tasks$/)
    expect(options[2]).toHaveTextContent('Checklist')
    expect(options[0]).toHaveTextContent('Welcome aboard')
  })
  it('marks the block the view shows as chosen', () => {
    setup({ block: 'title' })

    const options = screen.getAllByRole('option')
    expect(
      options.map((option) => option.getAttribute('aria-selected')),
    ).toEqual(['false', 'true', 'false'])
    expect(options[1]).toHaveAttribute('tabindex', '0')
    expect(options[0]).toHaveAttribute('tabindex', '-1')
    expect(link()).toBeEnabled()
  })
  it('moves with the arrow keys and chooses with Enter', async () => {
    const { user, onChooseBlock, onSave } = setup()
    const options = screen.getAllByRole('option')

    options[0].focus()
    await user.keyboard('{ArrowDown}')
    expect(options[1]).toHaveFocus()
    await user.keyboard('{End}')
    expect(options[2]).toHaveFocus()
    await user.keyboard('{Home}{ArrowDown}{Enter}')
    expect(onChooseBlock).toHaveBeenCalledWith('title')
    expect(onSave).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    expect(onSave).toHaveBeenCalledTimes(1)
  })
  it('chooses by pointer and links on double-click', async () => {
    const { user, onChooseBlock, onSave } = setup()

    await user.click(screen.getAllByRole('option')[2])
    expect(onChooseBlock).toHaveBeenCalledWith('todo')

    await user.dblClick(screen.getAllByRole('option')[0])
    expect(onChooseBlock).toHaveBeenLastCalledWith('intro')
    expect(onSave).toHaveBeenCalledTimes(1)
  })
  it('keeps Link disabled until a block is chosen', () => {
    setup()

    expect(link()).toBeDisabled()
  })
  it('says so when the page has no blocks, failed, or is loading', () => {
    const { unmount } = render(ViewSourceEditorPanel, {
      props: {
        editor: {
          anchor: '[data-view-anchor]',
          sectionId: 'view-1',
          docId: PAGE,
          block: null,
          loading: false,
          error: '',
        },
        pageOptions: [{ id: PAGE, title: 'Plans' }],
        source: {
          status: 'error',
          error: 'No access.',
          blocks: [],
          revision: 1,
        },
        candidates: [],
        showUnlink: false,
        unpublished: false,
        onclose: vi.fn(),
        onChoosePage: vi.fn(),
        onChooseBlock: vi.fn(),
        onClear: vi.fn(),
        onSave: vi.fn(),
      },
    })
    expect(screen.getByText('No access.')).toBeInTheDocument()
    unmount()

    setup({}, { candidates: [] })
    expect(
      screen.getByText('That page has no blocks to view.'),
    ).toBeInTheDocument()
  })
  it('offers an Open source page link and explains what Unlink does', () => {
    const targetBlock = '0190a000-0000-7000-8000-000000000101' as SectionId
    setup(
      { block: targetBlock },
      {
        showUnlink: true,
        candidates: [
          { id: targetBlock, type: 'text', value: '<p>Welcome aboard</p>' },
        ],
      },
    )

    const openLink = screen.getByRole('link', { name: /Open source page/i })
    expect(openLink.getAttribute('href')).toBe(`#/p/${PAGE}/b/${targetBlock}`)

    const unlink = screen.getByRole('button', { name: 'Unlink' })
    const describedBy = unlink.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    const hint = describedBy ? document.getElementById(describedBy) : null
    expect(hint?.textContent).toContain('copies the viewed items')
    expect(hint?.textContent).toContain('edit them independently')
  })
  it('claims focus on existing views so Escape dismisses immediately', async () => {
    const { user, onclose } = setup({ docId: PAGE, block: 'title' })
    const panel = screen.getByRole('group', { name: 'Link view source' })

    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(panel).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(onclose).toHaveBeenCalledTimes(1)
  })
  it('closes on outside click even while the page search picker is open', async () => {
    const outside = document.createElement('p')
    outside.textContent = 'Outside paragraph'
    document.body.append(outside)
    try {
      const { user, onclose } = setup({ docId: PAGE, block: 'title' })
      await Promise.resolve()

      await user.click(
        screen.getByRole('button', { name: 'Search view source pages' }),
      )
      expect(
        screen.getByRole('combobox', { name: 'Search view source pages' }),
      ).toHaveFocus()

      await user.click(outside)
      expect(onclose).toHaveBeenCalledOnce()
    } finally {
      outside.remove()
    }
  })
})
