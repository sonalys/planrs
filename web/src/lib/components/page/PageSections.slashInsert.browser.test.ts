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

/*
 * Requirements: FR-EMBED-005, FR-COMMENT-008. Inserting an `embed` or
 * `comments` block via the slash menu (`/` + Enter) in the collaborative page
 * flow editor or via the `+` new-section draft input must focus its input
 * cleanly without triggering a premature red validation error.
 */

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
  // FR-EMBED-005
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

  // FR-COMMENT-008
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

    expect(container.textContent).not.toContain('Enter a comment before posting.')
    const errorEl = container.querySelector<HTMLElement>(
      `[data-page-section="${commentsSection.id}"] .comments-field-error`,
    )
    expect(errorEl).toBeNull()
  })

  // FR-EMBED-005, FR-COMMENT-008: rapid key typing `/embed{Enter}` and `/comments{Enter}`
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
      if (paragraphs.length < 2) throw new Error('flow editor paragraphs missing')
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

    // Even a trailing Enter or Chromium implicit SubmitEvent (which sets
    // `submitter` to the default submit button) on the untouched empty embed
    // input stays quiet, while explicitly clicking Embed validates cleanly.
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
    await waitFor(() => expect(urlInput.getAttribute('aria-invalid')).toBe('true'))
  })

  // FR-EMBED-005, FR-COMMENT-008: test `+` new-section draft input path too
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

    // Re-open `+` draft input and insert /comments.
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
    expect(container.textContent).not.toContain('Enter a comment before posting.')
  })

  // Guard against synthetic trailing Enter on an untouched newly mounted block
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

    // Even if a trailing/repeated Enter lands immediately on the empty untouched
    // composer, it must not flash a red validation error.
    await userEvent.keyboard('{Enter}')
    expect(onAddComment).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('Enter a comment before posting.')

    // Explicit click on Post still validates an empty composer.
    const postBtn = container.querySelector<HTMLButtonElement>(
      `[data-page-section="${commentsId}"] .comments-composer button[type="submit"]`,
    )
    if (!postBtn) throw new Error('Post button missing')
    await userEvent.click(postBtn)
    await waitFor(() =>
      expect(container.textContent).toContain('Enter a comment before posting.'),
    )
  })
})
