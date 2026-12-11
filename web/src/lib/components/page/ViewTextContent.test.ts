import { render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import type { SectionContent } from '@/lib/editor/sectionContent'
import ViewTextContent from './ViewTextContent.svelte'

/*
 * A view of another page's text block or heading shows that block's current
 * content read-only (FR-SECTION-077, FR-SECTION-079, FR-SECTION-080).
 */

function text(...paragraphs: string[]): SectionContent {
  return {
    kind: 'text',
    doc: {
      type: 'doc',
      content: paragraphs.map((value) => ({
        type: 'p',
        content: [{ type: 'text', text: value, marks: [{ type: 'b' }] }],
      })),
    },
  }
}

/*
 * The view loads its editor lazily behind a skeleton. The first test pays the
 * cold import, which under the full suite's load can take longer than
 * Testing Library's default one second, so the lookups wait longer, and the
 * tests outlast Vitest's default five seconds.
 */
const EDITOR_LOAD = { timeout: 10_000 }

describe('ViewTextContent', { timeout: 15_000 }, () => {
  // FR-SECTION-079, FR-SECTION-080
  it('shows a text block read-only and follows its changes', async () => {
    const view = render(ViewTextContent, { content: text('First words') })

    const editor = await screen.findByRole(
      'textbox',
      { name: 'Viewed text' },
      EDITOR_LOAD,
    )
    await waitFor(() => expect(editor.textContent).toBe('First words'))
    expect(editor.getAttribute('contenteditable')).toBe('false')
    expect(editor.querySelector('strong')?.textContent).toBe('First words')

    await view.rerender({ content: text('Changed', 'Added') })

    await waitFor(() => expect(editor.textContent).toBe('ChangedAdded'))
    expect(editor.querySelectorAll('p')).toHaveLength(2)
  })

  // FR-SECTION-077
  it('shows a stored text block that was never opened in an editor', async () => {
    render(ViewTextContent, {
      content: { kind: 'text', doc: '<p>Stored <em>text</em></p>' },
    })

    const editor = await screen.findByRole(
      'textbox',
      { name: 'Viewed text' },
      EDITOR_LOAD,
    )
    await waitFor(() => expect(editor.textContent).toBe('Stored text'))
  })

  // FR-SECTION-077
  it('shows a heading at its level without textbox semantics when onNavigate is omitted', () => {
    const { container } = render(ViewTextContent, {
      content: { kind: 'heading', level: 3, text: 'Release plan' },
    })

    expect(container.querySelector('h3')?.textContent).toBe('Release plan')
    expect(container.querySelector('[contenteditable="true"]')).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Viewed heading' })).toBeNull()
    expect(screen.getByRole('heading', { level: 3, name: 'Release plan' })).toBeTruthy()
  })
})
