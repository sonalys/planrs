import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
import type { AwarenessSelection } from '@/lib/collab/awareness'
import { userId } from '@/lib/models/ids'

function selection(
  overrides: Partial<AwarenessSelection> = {},
): AwarenessSelection {
  return {
    clientId: 1,
    id: userId('0190a000-0000-7000-8000-000000000501'),
    name: 'Alice',
    color: '#123456',
    anchor: 0,
    head: 0,
    text: '',
    prefix: '',
    suffix: '',
    ...overrides,
  }
}

describe('RemoteTextSelection', () => {
  it('highlights the selected range and labels it', () => {
    const { container } = render(RemoteTextSelection, {
      text: 'Hello world',
      selections: [
        selection({ anchor: 6, head: 11, text: 'world' }),
      ],
    })

    const highlight = container.querySelector('.remote-selection-highlight')
    expect(highlight).toHaveTextContent('world')
    expect(highlight?.querySelector('.remote-selection-label')).toHaveTextContent(
      'Alice',
    )
    expect(container.querySelector('.remote-selection-caret')).toBeNull()
  })

  it('does not add template whitespace around the mirrored text', () => {
    const { container } = render(RemoteTextSelection, {
      text: 'Tracked releases',
      selections: [
        selection({ anchor: 8, head: 16, text: 'releases' }),
      ],
    })

    const highlight = container.querySelector('.remote-selection-highlight')
    if (!(highlight instanceof HTMLElement)) {
      throw new Error('highlight missing')
    }
    let previous: Node | null = highlight.previousSibling
    while (previous && previous.nodeType !== Node.TEXT_NODE) {
      previous = previous.previousSibling
    }
    expect(previous?.textContent).toBe('Tracked ')
    expect(highlight.firstChild?.textContent).toBe('releases')
  })

  it('renders a caret for an empty selection', () => {
    const { container } = render(RemoteTextSelection, {
      text: 'Hello',
      selections: [selection({ anchor: 3, head: 3, text: '' })],
    })

    expect(container.querySelector('.remote-selection-highlight')).toBeNull()
    expect(container.querySelector('.remote-selection-caret')).toBeInTheDocument()
  })

  it('follows text that shifted and shows a chip when it cannot map', () => {
    const { container } = render(RemoteTextSelection, {
      text: 'say hello',
      fallback: 'chip',
      selections: [
        selection({ clientId: 1, anchor: 0, head: 5, text: 'hello' }),
        selection({
          clientId: 2,
          name: 'Bob',
          color: '#654321',
          anchor: 0,
          head: 5,
          text: 'gone',
        }),
      ],
    })

    const highlight = container.querySelector('.remote-selection-highlight')
    expect(highlight).toHaveTextContent('hello')
    const chip = container.querySelector('.remote-selection-chip')
    expect(chip).toHaveTextContent('Bob')
    expect(chip).toHaveTextContent('“gone”')
  })

  it('renders offset-only selections as inline chips in chip mode', () => {
    const { container } = render(RemoteTextSelection, {
      text: '',
      fallback: 'chip',
      mode: 'chip',
      chipLayout: 'inline',
      selections: [selection({ anchor: 0, head: 3, text: '' })],
    })

    expect(container.querySelector('.remote-text-selections')).toBeNull()
    const chips = container.querySelector('.remote-selection-chips')
    expect(chips).toHaveClass('inline')
    expect(chips).toHaveTextContent('selecting')
  })

  it('does not render a chip fallback by default', () => {
    const { container } = render(RemoteTextSelection, {
      text: 'Hello',
      selections: [selection({ anchor: 0, head: 5, text: 'gone' })],
    })

    expect(container.querySelector('.remote-selection-chip')).toBeNull()
    expect(screen.queryByText('Alice')).toBeNull()
  })
})
