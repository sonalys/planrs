import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import PageSectionsHarness from '../../../test/PageSectionsHarness.svelte'
import { documentId, trySectionId } from '../../models/ids'
import { SECTION_COMMANDS } from '../../models/sectionCommands'
import type { PageSectionEntry } from '../../models/types'

/*
 * Requirements: the slash-command menu highlight lives in App state because the
 * keyboard handler that picks the command also lives there. The page sections
 * component must therefore write its hover/typing updates back through the
 * two-way binding, otherwise Enter can submit a different command than the one
 * shown as active.
 */

const heading: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000501',
  ) as PageSectionEntry['id'],
  type: 'heading',
  level: 2,
  value: 'Hello',
}

const commands = SECTION_COMMANDS.slice(0, 3)

function renderHarness(
  initialIndex: number,
  overrides: Record<string, unknown> = {},
) {
  render(PageSectionsHarness, {
    sections: [heading],
    newSectionAfterKey: heading.id,
    commands,
    initialIndex,
    ...overrides,
  })
}

function menuButtons(): HTMLElement[] {
  const menu = document.querySelector('.new-block-menu')
  if (!menu) throw new Error('Missing command menu')
  return within(menu as HTMLElement).getAllByRole('button')
}

describe('PageSections command menu binding', () => {
  it('writes the highlight back to the parent index', async () => {
    renderHarness(2)
    expect(screen.getByTestId('index')).toHaveTextContent('2')

    const input = screen.getByLabelText('New section')
    await fireEvent.input(input, { target: { value: '/' } })
    expect(screen.getByTestId('index')).toHaveTextContent('0')

    await fireEvent.mouseEnter(menuButtons()[1])
    expect(screen.getByTestId('index')).toHaveTextContent('1')
    expect(menuButtons()[1]).toHaveClass('active')
  })

  it('offers the arrange entry point for writable pages', async () => {
    const onToggleArrange = vi.fn()
    renderHarness(0, { onToggleArrange })

    await fireEvent.click(
      screen.getByRole('button', { name: /Rearrange sections/ }),
    )
    expect(onToggleArrange).toHaveBeenCalledOnce()
  })

  it('renders an empty draft for a view without a source', () => {
    renderHarness(0, {
      sections: [
        {
          id: trySectionId(
            '0190a000-0000-7000-8000-000000000601',
          ) as PageSectionEntry['id'],
          type: 'view',
          draft: true,
        },
      ],
      newSectionAfterKey: null,
    })

    expect(
      screen.getByRole('button', { name: 'Link a view source' }),
    ).toBeInTheDocument()
    expect(document.querySelector('.checklist')).toBeNull()
  })

  it('renders a linked view without a kind as a checklist view', () => {
    renderHarness(0, {
      sections: [
        {
          id: trySectionId(
            '0190a000-0000-7000-8000-000000000605',
          ) as PageSectionEntry['id'],
          type: 'view',
          view: { $ref: documentId('0190a000-0000-7000-8000-000000000606') },
        },
      ],
      newSectionAfterKey: null,
    })

    expect(
      screen.queryByRole('button', { name: 'Link a view source' }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(/uses an older checklist format/),
    ).toBeInTheDocument()
  })

  it('discards an unlinked view draft on backspace', async () => {
    const onDiscardViewDraft = vi.fn()
    renderHarness(0, {
      sections: [
        {
          id: trySectionId(
            '0190a000-0000-7000-8000-000000000604',
          ) as PageSectionEntry['id'],
          type: 'view',
          draft: true,
        },
      ],
      newSectionAfterKey: null,
      onDiscardViewDraft,
    })

    await fireEvent.keyDown(
      screen.getByRole('button', { name: 'Link a view source' }),
      { key: 'Backspace' },
    )

    expect(onDiscardViewDraft).toHaveBeenCalledWith(
      '0190a000-0000-7000-8000-000000000604',
    )
  })

  it('activates the table a pointer goes down in', async () => {
    const onActivateTable = vi.fn()
    const first = trySectionId(
      '0190a000-0000-7000-8000-000000000611',
    ) as PageSectionEntry['id']
    const second = trySectionId(
      '0190a000-0000-7000-8000-000000000612',
    ) as PageSectionEntry['id']
    renderHarness(0, {
      sections: [
        {
          id: first,
          type: 'table',
          table: { columns: [], rows: [], cells: {} },
        },
        {
          id: second,
          type: 'table',
          table: { columns: [], rows: [], cells: {} },
        },
      ],
      newSectionAfterKey: null,
      onActivateTable,
    })

    const content = document.querySelector<HTMLElement>(
      `[data-page-section="${second}"] .page-block-content`,
    )
    if (!content) throw new Error('table content missing')
    await fireEvent.pointerDown(content)

    expect(onActivateTable).toHaveBeenCalledWith(second)
  })

  it('renders a linked table view from its own source', () => {
    renderHarness(0, {
      sections: [
        {
          id: trySectionId(
            '0190a000-0000-7000-8000-000000000602',
          ) as PageSectionEntry['id'],
          type: 'view',
          view: {
            $ref: documentId('0190a000-0000-7000-8000-000000000603'),
            section: 'table',
          },
        },
      ],
      newSectionAfterKey: null,
    })

    expect(screen.getByText('Loading linked table…')).toBeInTheDocument()
  })
})
