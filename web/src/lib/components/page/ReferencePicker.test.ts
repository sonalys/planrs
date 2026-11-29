import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import ReferencePicker from './ReferencePicker.svelte'

/*
 * Requirements: while the picker resolves a reference target's sections and
 * properties, it shows stable skeleton rows instead of an empty results area.
 * The rows disappear when the details arrive and the real rows render.
 */

const anchor = { left: 20, right: 120, top: 20, bottom: 40 }

function setup(loading: boolean) {
  render(ReferencePicker, {
    props: {
      stage: 'section',
      target: { id: 'doc-1', title: 'Target page' },
      documents: [],
      rows: [
        {
          type: 'property',
          name: 'Title',
          value: 'First property',
          depth: 0,
          missing: false,
          section: null,
          property: 'title',
        },
      ],
      loading,
      anchor,
      onchooseDocument: vi.fn(),
      onback: vi.fn(),
      onselectRow: vi.fn(),
    },
  })
}

describe('ReferencePicker', () => {
  // FR-LOADING-002
  it('shows skeleton rows while target details are loading', async () => {
    setup(true)

    const status = await screen.findByRole('status', {
      name: 'Loading sections and properties',
    })
    expect(status).toBeInTheDocument()
    expect(status.querySelectorAll('.skeleton')).toHaveLength(9)
    expect(screen.queryByText('First property')).not.toBeInTheDocument()
  })

  it('replaces the skeletons with rows when the details arrive', () => {
    setup(false)

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(document.querySelector('.skeleton')).not.toBeInTheDocument()
    expect(screen.getByText('First property')).toBeInTheDocument()
  })
})
