import { render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { documentId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: a checklist view is a mirror. It does not expose the source
 * checklist's reorder slots or grips, and its unlink action sits in the page
 * gutter as a chain icon instead of covering the checklist content.
 */

const view: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000401',
  ) as PageSectionEntry['id'],
  type: 'view',
  view: {
    $ref: documentId('0190a000-0000-7000-8000-000000000402'),
    section: 'checklist',
  },
}

describe('PageSections checklist view', () => {
  // FR-CHECK-020
  it('renders no reorder slots or grips for the mirrored checklist', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [view],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })

    await waitFor(() => {
      expect(
        container.querySelector('[aria-label="Unlink this checklist"]'),
      ).toBeTruthy()
    })
    expect(container.querySelectorAll('.check-slot')).toHaveLength(0)
    expect(
      screen.queryByRole('button', { name: 'Reorder checklist item' }),
    ).toBeNull()
  })

  // FR-SECTION-020
  it('keeps the unlink control in the gutter as a chain icon', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [view],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })

    const button = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        '[aria-label="Unlink this checklist"]',
      )
      if (!element) throw new Error('unlink control missing')
      return element
    })
    const block = button.closest<HTMLElement>('.checklist-block')
    if (!block) throw new Error('checklist block missing')

    expect(button.querySelector('svg')).not.toBeNull()
    expect(button.textContent?.trim()).toBe('')
    expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
      block.getBoundingClientRect().left,
    )
  })
})
