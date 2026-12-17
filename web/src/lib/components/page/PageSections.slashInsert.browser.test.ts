import { cleanup, render, waitFor } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { applyTextSectionCommand } from '@/lib/app/page/sectionCommands.svelte'
import { newSectionId } from '@/lib/models/ids'
import {
  filterSectionCommands,
  SECTION_COMMANDS,
  type SectionCommandId,
} from '@/lib/models/page/sectionCommands'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'

function text(value: string): PageSectionEntry {
  return { id: newSectionId(), type: 'text', value }
}

function pollFocus(selector: string): void {
  let remaining = 60
  const step = () => {
    const el = document.querySelector<HTMLElement>(selector)
    if (el) {
      el.focus({ preventScroll: true })
      return
    }
    remaining -= 1
    if (remaining > 0) requestAnimationFrame(step)
  }
  void tick().then(() => requestAnimationFrame(step))
}

afterEach(() => {
  cleanup()
})

describe('PageSections slash-menu insert for /embed and /comments', () => {
  it('inserts /embed via real Y.Doc flow editor slash menu + Enter with zero premature validation error', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [text('<p>Before</p>'), text('<p></p>'), text('<p>After</p>')],
      lists: {},
      pageCanWrite: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
    })

    const emptyParagraph = await waitFor(() => {
      const paragraphs = container.querySelectorAll<HTMLElement>(
        '[data-flow-editor] p',
      )
      if (paragraphs.length < 2) throw new Error('paragraphs missing')
      return paragraphs[1]
    })

    await userEvent.click(emptyParagraph)
    await userEvent.keyboard('/embed')

    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )

    await userEvent.keyboard('{Enter}')

    const embedSection = await waitFor(() => {
      const found = blocks.find((b) => b.type === 'embed')
      if (!found) throw new Error('embed block not inserted')
      return found
    })

    const urlInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        `[data-page-section="${embedSection.id}"] input[name="embedUrl"]`,
      )
      if (!el) throw new Error('embed input missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(urlInput))

    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(urlInput.getAttribute('aria-invalid')).toBe('false')
    const errorEl = container.querySelector<HTMLElement>(
      `[data-page-section="${embedSection.id}"] .embed-field-error`,
    )
    expect(errorEl?.textContent?.trim() ?? '').toBe('')
  })
  it('inserts /comments via real Y.Doc flow editor slash menu + Enter with zero premature validation error', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [text('<p>Before</p>'), text('<p></p>'), text('<p>After</p>')],
      lists: {},
      pageCanWrite: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
    })

    const emptyParagraph = await waitFor(() => {
      const paragraphs = container.querySelectorAll<HTMLElement>(
        '[data-flow-editor] p',
      )
      if (paragraphs.length < 2) throw new Error('paragraphs missing')
      return paragraphs[1]
    })

    await userEvent.click(emptyParagraph)
    await userEvent.keyboard('/comments')

    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )

    await userEvent.keyboard('{Enter}')

    const commentsSection = await waitFor(() => {
      const found = blocks.find((b) => b.type === 'comments')
      if (!found) throw new Error('comments block not inserted')
      return found
    })

    const composer = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${commentsSection.id}"] .comments-composer :is(.rich-text-content, textarea)`,
      )
      if (!el) throw new Error('comments composer missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(composer))

    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(container.textContent).not.toContain(
      'Enter a comment before posting.',
    )
    const errorEl = container.querySelector<HTMLElement>(
      `[data-page-section="${commentsSection.id}"] .comments-field-error`,
    )
    expect(errorEl).toBeNull()
  })
  it('handles rapid /embed{Enter} and /comments{Enter} without waiting for picker settle', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [text('<p>Header</p>'), text('<p></p>')],
      lists: {},
      pageCanWrite: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
    })

    const emptyParagraph = await waitFor(() => {
      const paragraphs = container.querySelectorAll<HTMLElement>(
        '[data-flow-editor] [data-section-id] p',
      )
      if (paragraphs.length < 2)
        throw new Error('flow editor paragraphs missing')
      return paragraphs[1]
    })
    await userEvent.click(emptyParagraph)
    await userEvent.keyboard('/embed{Enter}')

    const embedSection = await waitFor(() => {
      const found = blocks.find((b) => b.type === 'embed')
      if (!found) throw new Error('embed block not inserted')
      return found
    })

    const urlInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        `[data-page-section="${embedSection.id}"] input[name="embedUrl"]`,
      )
      if (!el) throw new Error('embed input missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(urlInput))
    const embedForm = container.querySelector<HTMLFormElement>(
      `[data-page-section="${embedSection.id}"] form.embed-form`,
    )
    const submitBtn = container.querySelector<HTMLButtonElement>(
      `[data-page-section="${embedSection.id}"] button[type="submit"]`,
    )
    if (!embedForm || !submitBtn) throw new Error('Embed form/button missing')

    await userEvent.keyboard('{Enter}')
    embedForm.dispatchEvent(
      new SubmitEvent('submit', {
        bubbles: true,
        cancelable: true,
        submitter: submitBtn,
      }),
    )
    expect(urlInput.getAttribute('aria-invalid')).toBe('false')
    expect(
      container
        .querySelector<HTMLElement>(
          `[data-page-section="${embedSection.id}"] .embed-field-error`,
        )
        ?.textContent?.trim() ?? '',
    ).toBe('')

    await userEvent.click(submitBtn)
    await waitFor(() =>
      expect(urlInput.getAttribute('aria-invalid')).toBe('true'),
    )
  })
  it('inserts /embed and /comments via new-section draft input + Enter with zero premature validation errors', async () => {
    const anchorId = newSectionId()
    const embedId = newSectionId()
    const commentsId = newSectionId()
    const onAddComment = vi.fn()
    let sections: PageSectionEntry[] = [
      { id: anchorId, type: 'text', value: '<p>Anchor</p>' },
    ]
    let draftAfter: string | null = anchorId
    let draftText = '/'

    const commandsFor = (query: string) =>
      filterSectionCommands(
        SECTION_COMMANDS.filter((c) => c.type !== 'format'),
        query.replace(/^\//, '').trim(),
      )

    const { container, rerender } = render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: draftAfter,
      commands: commandsFor('/'),
      pageCanWrite: true,
      networkOnline: false,
      commentsFor: () => [],
      onAddComment,
      onNewSectionKeydown: (event: KeyboardEvent) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        event.stopPropagation()
        const match = commandsFor(draftText)[0]
        if (!match) return
        if (match.command === 'embed') {
          sections = [...sections, { id: embedId, type: 'embed' }]
          draftAfter = null
          void rerender({
            sections,
            newSectionAfterKey: draftAfter,
            commands: [],
            pageCanWrite: true,
            networkOnline: false,
            commentsFor: () => [],
            onAddComment,
          })
          pollFocus(
            `[data-page-section="${CSS.escape(embedId)}"] input[name="embedUrl"]`,
          )
        } else if (match.command === 'comments') {
          sections = [
            ...sections,
            { id: commentsId, type: 'comments', comments: {} },
          ]
          draftAfter = null
          void rerender({
            sections,
            newSectionAfterKey: draftAfter,
            commands: [],
            pageCanWrite: true,
            networkOnline: false,
            commentsFor: () => [],
            onAddComment,
          })
          pollFocus(
            `[data-page-section="${CSS.escape(commentsId)}"] .comments-composer :is(.rich-text-content, textarea)`,
          )
        }
      },
    })

    const draftInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>('.new-block-input')
      if (!el) throw new Error('new-block-input missing')
      return el
    })
    draftText = '/embed'
    await userEvent.fill(draftInput, '/embed')
    await userEvent.keyboard('{Enter}')

    const urlInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        `[data-page-section="${embedId}"] input[name="embedUrl"]`,
      )
      if (!el) throw new Error('embed input missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(urlInput))
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(urlInput.getAttribute('aria-invalid')).toBe('false')
    expect(
      container
        .querySelector<HTMLElement>(
          `[data-page-section="${embedId}"] .embed-field-error`,
        )
        ?.textContent?.trim() ?? '',
    ).toBe('')
    draftAfter = embedId
    draftText = '/comments'
    await rerender({
      sections,
      newSectionAfterKey: draftAfter,
      commands: commandsFor('/comments'),
      pageCanWrite: true,
      networkOnline: false,
      commentsFor: () => [],
      onAddComment,
      onNewSectionKeydown: (event: KeyboardEvent) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        event.stopPropagation()
        const match = commandsFor(draftText)[0]
        if (match?.command !== 'comments') return
        sections = [
          ...sections,
          { id: commentsId, type: 'comments', comments: {} },
        ]
        draftAfter = null
        void rerender({
          sections,
          newSectionAfterKey: draftAfter,
          commands: [],
          pageCanWrite: true,
          networkOnline: false,
          commentsFor: () => [],
          onAddComment,
        })
        pollFocus(
          `[data-page-section="${CSS.escape(commentsId)}"] .comments-composer :is(.rich-text-content, textarea)`,
        )
      },
    })

    const draftInput2 = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>('.new-block-input')
      if (!el) throw new Error('second new-block-input missing')
      return el
    })
    await userEvent.fill(draftInput2, '/comments')
    await userEvent.keyboard('{Enter}')

    const composer = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${commentsId}"] .comments-composer :is(.rich-text-content, textarea)`,
      )
      if (!el) throw new Error('comments composer missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(composer))
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(onAddComment).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain(
      'Enter a comment before posting.',
    )
  })
  it('suppresses a trailing Enter on a newly inserted untouched /comments composer while keeping explicit Post click validation', async () => {
    const onAddComment = vi.fn()
    const textId = newSectionId()
    const commentsId = newSectionId()
    const { container, rerender } = render(PageSectionsHarness, {
      sections: [{ id: textId, type: 'text', value: '' }],
      newSectionAfterKey: null,
      pageCanWrite: true,
      networkOnline: false,
      editorCommands: SECTION_COMMANDS,
      commentsFor: () => [],
      onAddComment,
      onTextSectionCommand: (
        _sectionId: string,
        commandId: SectionCommandId,
      ) => {
        if (commandId !== 'comments') return undefined
        void rerender({
          sections: [{ id: commentsId, type: 'comments', comments: {} }],
          newSectionAfterKey: null,
          pageCanWrite: true,
          networkOnline: false,
          editorCommands: SECTION_COMMANDS,
          commentsFor: () => [],
          onAddComment,
        })
        pollFocus(
          `[data-page-section="${CSS.escape(commentsId)}"] .comments-composer :is(.rich-text-content, textarea)`,
        )
        return undefined
      },
    })

    const editor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-flow-editor]')
      if (!el) throw new Error('flow editor missing')
      return el
    })
    await userEvent.click(editor)
    await userEvent.keyboard('/comments')
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')

    const composer = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${commentsId}"] .comments-composer :is(.rich-text-content, textarea)`,
      )
      if (!el) throw new Error('comments composer missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(composer))
    await userEvent.keyboard('{Enter}')
    expect(onAddComment).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain(
      'Enter a comment before posting.',
    )
    const postBtn = container.querySelector<HTMLButtonElement>(
      `[data-page-section="${commentsId}"] .comments-composer button[type="submit"]`,
    )
    if (!postBtn) throw new Error('Post button missing')
    await userEvent.click(postBtn)
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Enter a comment before posting.',
      ),
    )
  })
  it('inserts /recurring via real Y.Doc flow editor slash menu + Enter into edit mode with zero premature error and no extra empty line', async () => {
    let blocks: PageSectionEntry[] = []
    const onAddRecurringTask = vi.fn()
    const { container } = render(PageStructureHarness, {
      sections: [text('<p>Before</p>'), text('<p></p>')],
      lists: {},
      pageCanWrite: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
      recurringTasksFor: () => [],
      onAddRecurringTask,
    })

    const emptyParagraph = await waitFor(() => {
      const paragraphs = container.querySelectorAll<HTMLElement>(
        '[data-flow-editor] p',
      )
      if (paragraphs.length < 2) throw new Error('paragraphs missing')
      return paragraphs[1]
    })

    await userEvent.click(emptyParagraph)
    await userEvent.keyboard('/recurring')

    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )

    await userEvent.keyboard('{Enter}')

    const recurringSection = await waitFor(() => {
      const found = blocks.find((b) => b.type === 'recurring')
      if (!found) throw new Error('recurring block not inserted')
      return found
    })

    const titleInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        `[data-page-section="${recurringSection.id}"] .recurring-form input[name="taskTitle"]`,
      )
      if (!el) throw new Error('recurring taskTitle input missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(titleInput))

    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(blocks.map((b) => b.type)).toEqual(['text', 'recurring'])
    expect(titleInput.getAttribute('aria-invalid')).toBe('false')
    expect(
      container.querySelector<HTMLElement>(
        `[data-page-section="${recurringSection.id}"] .recurring-form-error`,
      ),
    ).toBeNull()

    const recurringForm = container.querySelector<HTMLFormElement>(
      `[data-page-section="${recurringSection.id}"] form.recurring-form`,
    )
    const submitBtn = container.querySelector<HTMLButtonElement>(
      `[data-page-section="${recurringSection.id}"] form.recurring-form button[type="submit"]`,
    )
    if (!recurringForm || !submitBtn) {
      throw new Error('Recurring form or submit button missing')
    }

    await userEvent.keyboard('{Enter}')
    recurringForm.dispatchEvent(
      new SubmitEvent('submit', {
        bubbles: true,
        cancelable: true,
        submitter: submitBtn,
      }),
    )
    expect(titleInput.getAttribute('aria-invalid')).toBe('false')
    expect(
      container.querySelector<HTMLElement>(
        `[data-page-section="${recurringSection.id}"] .recurring-form-error`,
      ),
    ).toBeNull()

    await userEvent.click(submitBtn)
    await waitFor(() =>
      expect(titleInput.getAttribute('aria-invalid')).toBe('true'),
    )
    expect(
      container
        .querySelector<HTMLElement>(
          `[data-page-section="${recurringSection.id}"] .recurring-form-error`,
        )
        ?.textContent?.trim(),
    ).toBe('Enter a task name.')
    expect(onAddRecurringTask).not.toHaveBeenCalled()
  })
  it('removes empty slash paragraph when inserting /recurring inside a multi-paragraph text block without leaving extra empty lines', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [text('<p>Before</p><p></p><p>After</p>')],
      lists: {},
      pageCanWrite: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
      recurringTasksFor: () => [],
      onAddRecurringTask: vi.fn(),
    })

    const middleParagraph = await waitFor(() => {
      const paragraphs = container.querySelectorAll<HTMLElement>(
        '[data-flow-editor] p',
      )
      if (paragraphs.length < 3) throw new Error('paragraphs missing')
      return paragraphs[1]
    })

    await userEvent.click(middleParagraph)
    await userEvent.keyboard('/recurring')
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')

    await waitFor(() =>
      expect(blocks.map((b) => b.type)).toEqual([
        'text',
        'recurring',
        'text',
      ]),
    )

    const textSections = container.querySelectorAll<HTMLElement>(
      '[data-flow-editor] [data-section-kind="text"]',
    )
    expect(textSections).toHaveLength(2)
    expect(
      [...textSections[0]!.querySelectorAll('p')].map((p) => p.textContent),
    ).toEqual(['Before'])
    expect(
      [...textSections[1]!.querySelectorAll('p')].map((p) => p.textContent),
    ).toEqual(['After'])
  })
  it('removes leading empty slash paragraph when inserting /recurring before text in the same block', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [text('<p></p><p>After</p>')],
      lists: {},
      pageCanWrite: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
      recurringTasksFor: () => [],
      onAddRecurringTask: vi.fn(),
    })

    const firstParagraph = await waitFor(() => {
      const paragraphs = container.querySelectorAll<HTMLElement>(
        '[data-flow-editor] p',
      )
      if (paragraphs.length < 2) throw new Error('paragraphs missing')
      return paragraphs[0]
    })

    await userEvent.click(firstParagraph)
    await userEvent.keyboard('/recurring')
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')

    await waitFor(() =>
      expect(blocks.map((b) => b.type)).toEqual(['recurring', 'text']),
    )

    const textSection = container.querySelector<HTMLElement>(
      '[data-flow-editor] [data-section-kind="text"]',
    )
    expect(textSection).not.toBeNull()
    expect(
      [...textSection!.querySelectorAll('p')].map((p) => p.textContent),
    ).toEqual(['After'])
  })
  it('inserts /canvas via slash menu + Enter after a widget block without selecting page text', async () => {
    let blocks: PageSectionEntry[] = []
    const commentsId = newSectionId()
    const { container } = render(PageStructureHarness, {
      sections: [
        { id: commentsId, type: 'comments', comments: {} },
        text('<p></p>'),
      ],
      lists: {},
      pageCanWrite: true,
      realCanvas: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
    })

    await waitFor(() =>
      expect(
        container.querySelector(`[data-page-section="${commentsId}"] .comments-composer`),
      ).not.toBeNull(),
    )
    const emptyParagraph = await waitFor(() => {
      const paragraph = container.querySelector<HTMLElement>(
        '[data-flow-editor] [data-section-kind="text"] p',
      )
      if (!paragraph) throw new Error('empty paragraph missing')
      return paragraph
    })

    await userEvent.click(emptyParagraph)
    await waitFor(() => {
      const sel = window.getSelection()
      expect(sel?.rangeCount).toBeGreaterThan(0)
      expect(emptyParagraph.contains(sel?.anchorNode ?? null)).toBe(true)
    })
    await userEvent.keyboard('/canvas')
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')

    const canvasSection = await waitFor(() => {
      const found = blocks.find((b) => b.type === 'canvas')
      if (!found) throw new Error('canvas block not inserted')
      return found
    })

    const surface = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${canvasSection.id}"] .canvas-surface`,
      )
      if (!el) throw new Error('canvas surface missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(surface))
    await new Promise((resolve) => setTimeout(resolve, 100))

    const selection = window.getSelection()
    expect(
      selection === null || selection.rangeCount === 0 || selection.isCollapsed,
    ).toBe(true)
    expect(selection?.toString() ?? '').toBe('')
  })
  it('inserts /canvas via slash menu + Enter on a blank page without selecting the canvas', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [text('<p></p>')],
      lists: {},
      pageCanWrite: true,
      realCanvas: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
    })

    const emptyParagraph = await waitFor(() => {
      const paragraph = container.querySelector<HTMLElement>(
        '[data-flow-editor] [data-section-kind="text"] p',
      )
      if (!paragraph) throw new Error('empty paragraph missing')
      return paragraph
    })

    await userEvent.click(emptyParagraph)
    await waitFor(() => {
      const sel = window.getSelection()
      expect(sel?.rangeCount).toBeGreaterThan(0)
      expect(emptyParagraph.contains(sel?.anchorNode ?? null)).toBe(true)
    })
    await userEvent.keyboard('/canvas')
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')

    const canvasSection = await waitFor(() => {
      const found = blocks.find((b) => b.type === 'canvas')
      if (!found) throw new Error('canvas block not inserted')
      return found
    })

    const surface = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${canvasSection.id}"] .canvas-surface`,
      )
      if (!el) throw new Error('canvas surface missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(surface))
    await new Promise((resolve) => setTimeout(resolve, 100))

    const selection = window.getSelection()
    expect(
      selection === null || selection.rangeCount === 0 || selection.isCollapsed,
    ).toBe(true)
  })
  it('inserts /map via slash menu + Enter after a widget block without selecting page text', async () => {
    let blocks: PageSectionEntry[] = []
    const commentsId = newSectionId()
    const { container } = render(PageStructureHarness, {
      sections: [
        { id: commentsId, type: 'comments', comments: {} },
        text('<p></p>'),
      ],
      lists: {},
      pageCanWrite: true,
      onBlocks: (next) => {
        blocks = next
      },
      editorCommands: SECTION_COMMANDS,
      onTextSectionCommand: applyTextSectionCommand,
    })

    await waitFor(() =>
      expect(
        container.querySelector(
          `[data-page-section="${commentsId}"] .comments-composer`,
        ),
      ).not.toBeNull(),
    )
    const emptyParagraph = await waitFor(() => {
      const paragraph = container.querySelector<HTMLElement>(
        '[data-flow-editor] [data-section-kind="text"] p',
      )
      if (!paragraph) throw new Error('empty paragraph missing')
      return paragraph
    })

    await userEvent.click(emptyParagraph)
    await waitFor(() => {
      const sel = window.getSelection()
      expect(sel?.rangeCount).toBeGreaterThan(0)
      expect(emptyParagraph.contains(sel?.anchorNode ?? null)).toBe(true)
    })
    await userEvent.keyboard('/map')
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')

    const mapSection = await waitFor(() => {
      const found = blocks.find((b) => b.type === 'map')
      if (!found) throw new Error('map block not inserted')
      return found
    })

    const surface = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${mapSection.id}"] .map-surface`,
      )
      if (!el) throw new Error('map surface missing')
      return el
    })
    await waitFor(() => expect(document.activeElement).toBe(surface))
    await new Promise((resolve) => setTimeout(resolve, 100))

    const selection = window.getSelection()
    expect(
      selection === null || selection.rangeCount === 0 || selection.isCollapsed,
    ).toBe(true)
  })
})
