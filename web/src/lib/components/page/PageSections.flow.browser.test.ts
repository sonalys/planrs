import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: PageSections renders one flow editor for neighboring text and
 * heading sections, keeping the virtual section DOM identities that focus, TOC,
 * and persistence rely on.
 */

const referenceId = '0190a000-0000-7000-8000-000000000099'
const textA: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000201',
  ) as PageSectionEntry['id'],
  type: 'text',
  value: `<p>Before <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Reference Label</span> after</p>`,
}
const heading: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000202',
  ) as PageSectionEntry['id'],
  type: 'heading',
  level: 2,
  value: 'Neighbor heading text',
}
const textB: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000203',
  ) as PageSectionEntry['id'],
  type: 'text',
  value: '<p>Last section</p>',
}
const emptyText: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000205',
  ) as PageSectionEntry['id'],
  type: 'text',
  value: '',
}

describe('PageSections flow run', () => {
  it('renders one editor for neighboring text and heading sections', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    })

    await waitFor(() =>
      expect(document.querySelector('[data-flow-editor]')).not.toBeNull(),
    )
    expect(document.querySelectorAll('.rich-text-content')).toHaveLength(1)
    expect(document.querySelectorAll('[data-section-id]')).toHaveLength(3)
    expect(
      document.querySelector<HTMLElement>(
        '[data-page-section="0190a000-0000-7000-8000-000000000202"] .heading-input',
      )?.dataset.headingLevel,
    ).toBe('2')
  })

  it('selects across the virtual sections', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    })

    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000201"]',
    )
    const headingElement = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000202"]',
    )
    if (!first || !headingElement) throw new Error('sections missing')
    await waitFor(() => expect(first.textContent).toContain('Reference Label'))

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = headingElement.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: firstRect.left - editorRect.left + 8,
          y: firstRect.top - editorRect.top + 16,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: editor,
        coords: {
          x: headingRect.left - editorRect.left + 320,
          y: headingRect.top - editorRect.top + 16,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('Reference Label')
    expect(selected).toContain('Neighbor heading text')
  })

  it('keeps a changed heading level in the virtual section', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    })
    const headingElement = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(
        '[data-page-section="0190a000-0000-7000-8000-000000000202"]',
      )
      if (!element) throw new Error('heading missing')
      return element
    })
    const menu = headingElement.querySelector<HTMLElement>(
      '.heading-level-menu',
    )
    const h3 = headingElement.querySelector<HTMLButtonElement>(
      '.heading-level-options button[data-level="3"]',
    )
    if (!menu || !h3) throw new Error('level menu missing')
    await userEvent.hover(menu)
    await userEvent.click(h3)

    await waitFor(() => {
      expect(
        document.querySelector(
          '[data-page-section="0190a000-0000-7000-8000-000000000202"] h3',
        ),
      ).toHaveTextContent('Neighbor heading text')
    })
  })

  it('selects and copies across virtual sections in read-only pages', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
      pageCanWrite: false,
    })

    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    expect(editor).toHaveAttribute('contenteditable', 'false')
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000201"]',
    )
    const headingElement = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000202"]',
    )
    if (!first || !headingElement) throw new Error('sections missing')
    await waitFor(() => expect(first.textContent).toContain('Reference Label'))

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = headingElement.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: firstRect.left - editorRect.left + 8,
          y: firstRect.top - editorRect.top + 16,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: editor,
        coords: {
          x: headingRect.left - editorRect.left + 320,
          y: headingRect.top - editorRect.top + 16,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('Reference Label')
    expect(selected).toContain('Neighbor heading text')

    let copied = ''
    const onCopy = () => {
      copied = window.getSelection()?.toString() ?? ''
    }
    document.addEventListener('copy', onCopy, true)
    try {
      await userEvent.copy()
    } finally {
      document.removeEventListener('copy', onCopy, true)
    }
    expect(copied).toContain('Reference Label')
    expect(copied).toContain('Neighbor heading text')
  })

  it('falls back to per-section editors while rearranging', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
      pageReorderMode: true,
    })

    await waitFor(() =>
      expect(
        document.querySelector<HTMLInputElement>('.heading-input'),
      ).not.toBeNull(),
    )
    expect(document.querySelector('[data-flow-editor]')).toBeNull()
  })

  it('splits flow runs around a checklist section', async () => {
    const checklist: PageSectionEntry = {
      id: trySectionId(
        '0190a000-0000-7000-8000-000000000204',
      ) as PageSectionEntry['id'],
      type: 'checklist',
    }
    render(PageSectionsHarness, {
      sections: [textA, checklist, textB],
      newSectionAfterKey: null,
    })

    await waitFor(() =>
      expect(document.querySelectorAll('[data-flow-editor]')).toHaveLength(2),
    )
    expect(document.querySelectorAll('.rich-text-content')).toHaveLength(2)
    expect(
      document.querySelector(
        '[data-page-section="0190a000-0000-7000-8000-000000000204"]',
      ),
    ).not.toBeNull()
  })

  // FR-EDITOR-001
  it('removes an empty text section on Backspace and keeps the caret above', async () => {
    const removed: string[] = []
    render(PageSectionsHarness, {
      sections: [textA, emptyText, textB],
      newSectionAfterKey: null,
      onRemoveEmptyTextSection: (id) => removed.push(id),
    })
    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    await waitFor(() => expect(editor.textContent).toContain('Last section'))

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: emptyText.id },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')

    await waitFor(() => expect(removed).toEqual([emptyText.id]))
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2),
    )
    expect(
      editor.querySelector(`[data-section-id="${emptyText.id}"]`),
    ).toBeNull()
    const selection = window.getSelection()
    const node = selection?.anchorNode
    const element =
      node instanceof Element ? node : (node?.parentElement ?? null)
    expect(
      element?.closest<HTMLElement>('[data-section-id]')?.dataset.sectionId,
    ).toBe(textA.id)
  })

  // FR-EDITOR-003
  it('keeps an empty first text section when Backspace has no section above', async () => {
    const removed: string[] = []
    render(PageSectionsHarness, {
      sections: [emptyText, textB],
      newSectionAfterKey: null,
      onRemoveEmptyTextSection: (id) => removed.push(id),
    })
    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    await waitFor(() => expect(editor.textContent).toContain('Last section'))

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: emptyText.id },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(removed).toEqual([])
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
  })
})
