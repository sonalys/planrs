import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import PageSectionsHarness from '../../../test/PageSectionsHarness.svelte'
import { trySectionId } from '../../models/ids'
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
})
