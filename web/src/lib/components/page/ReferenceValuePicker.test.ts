import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ReferenceValuePicker from './ReferenceValuePicker.svelte'

function makeDocs(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `doc-${index + 1}`,
    title: `Doc ${index + 1}`,
  }))
}

describe('ReferenceValuePicker', () => {
  // FR-PROP-110
  it('lists all matching documents without truncating at 8 items', async () => {
    const user = userEvent.setup()
    render(ReferenceValuePicker, {
      value: null,
      documents: makeDocs(12),
      onchange: vi.fn(),
    })

    await user.click(screen.getByRole('button', { name: 'Reference' }))

    for (let index = 1; index <= 12; index += 1) {
      expect(
        await screen.findByRole('button', { name: `Doc ${index}` }),
      ).toBeInTheDocument()
    }
  })

  // FR-PROP-110
  it('preserves the Stage 1 search query when returning from Stage 2 via Back or Escape', async () => {
    const user = userEvent.setup()
    render(ReferenceValuePicker, {
      value: null,
      documents: [
        { id: 'doc-1', title: 'Roadmap Q1' },
        { id: 'doc-2', title: 'Roadmap Q2' },
        { id: 'doc-3', title: 'Design notes' },
      ],
      loadReferenceTarget: vi.fn().mockResolvedValue({
        properties: [],
        sections: [],
      }),
      onchange: vi.fn(),
    })

    await user.click(screen.getByRole('button', { name: 'Reference' }))
    const search = await screen.findByLabelText('Search documents')
    await user.type(search, 'Roadmap')

    expect(screen.getByRole('button', { name: 'Roadmap Q1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Roadmap Q2' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Design notes' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Roadmap Q2' }))
    const back = await screen.findByRole('button', { name: 'Back' })
    await user.click(back)

    const returnedSearch = await screen.findByLabelText('Search documents')
    expect(returnedSearch).toHaveValue('Roadmap')
    expect(screen.queryByRole('button', { name: 'Design notes' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Roadmap Q2' })).toHaveClass(
      'active',
    )

    // Re-enter Stage 2 and press Escape: the same query stays intact.
    await user.click(screen.getByRole('button', { name: 'Roadmap Q1' }))
    await screen.findByRole('button', { name: 'Back' })
    await user.keyboard('{Escape}')

    await waitFor(() =>
      expect(screen.getByLabelText('Search documents')).toHaveValue('Roadmap'),
    )
    expect(screen.getByRole('button', { name: 'Roadmap Q1' })).toHaveClass(
      'active',
    )
  })

  // FR-PROP-108
  it('omits the clear button when clearable is false', () => {
    const { unmount } = render(ReferenceValuePicker, {
      value: { $ref: 'doc-1' },
      documents: [{ id: 'doc-1', title: 'Roadmap' }],
      onchange: vi.fn(),
    })
    expect(
      screen.getByRole('button', { name: 'Clear reference' }),
    ).toBeInTheDocument()
    unmount()

    render(ReferenceValuePicker, {
      value: { $ref: 'doc-1' },
      documents: [{ id: 'doc-1', title: 'Roadmap' }],
      clearable: false,
      onchange: vi.fn(),
    })
    expect(
      screen.queryByRole('button', { name: 'Clear reference' }),
    ).toBeNull()
  })
})
