import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { WasmCrdtDocument } from '@/lib/api/wasm'
import { Awareness } from '@/lib/collab/collabAwareness'
import { disposeCrdtChannel } from '@/lib/collab/crdtBus'
import type { PmEditor as Editor } from '@/lib/editor/pmEditor'
import { sectionIdAt } from '@/lib/editor/virtualSections'
import { SECTION_COMMANDS } from '@/lib/models/page/sectionCommands'
import RichTextEditor from './RichTextEditor.svelte'

const referenceId = '0190a000-0000-7000-8000-000000000099'

function renderFlow(
  readOnly = false,
  onEnterAtEnd?: (sectionId?: string) => void,
  onNavigateSection?: (
    direction: 'previous' | 'next',
    sectionId?: string,
  ) => void,
  onBackspaceEmptySection?: (sectionId: string) => boolean,
  sections?: Array<{
    id: string
    type: 'text' | 'heading'
    value: string
    level?: number
  }>,
  onDiscardEmptySection?: (sectionId: string) => void,
) {
  const onFlowSectionsChange = vi.fn()
  const onFlowBlur = vi.fn()
  const onreferenceschange = vi.fn()
  const result = render(RichTextEditor, {
    value: '',
    readOnly,
    flowSections: sections ?? [
      {
        id: '0190a000-0000-7000-8000-000000000101',
        type: 'text',
        value: `<p>Before <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Reference Label</span> after</p>`,
      },
      {
        id: '0190a000-0000-7000-8000-000000000102',
        type: 'heading',
        value: 'Neighbor heading text',
        level: 2,
      },
      {
        id: '0190a000-0000-7000-8000-000000000103',
        type: 'text',
        value: '<p>Last section</p>',
      },
    ],
    referenceOptions: [{ id: referenceId, title: 'Reference Label' }],
    onFlowSectionsChange,
    onFlowBlur,
    onreferenceschange,
    onEnterAtEnd,
    onNavigateSection,
    onBackspaceEmptySection,
    onDiscardEmptySection,
    onOpenReference: () => {},
    onchange: () => {},
  })
  const editor = result.container.querySelector<HTMLElement>(
    '[role="textbox"][aria-label="Rich text"]',
  )
  if (!editor) throw new Error('editor missing')
  return { ...result, editor, onFlowSectionsChange, onreferenceschange }
}

describe('RichTextEditor flow mode', () => {
  it('renders one contenteditable with virtual section nodes', async () => {
    const { editor } = renderFlow()
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(3),
    )
    expect(editor).toHaveAttribute('data-flow-editor')
    expect(editor.classList.contains('ProseMirror')).toBe(true)
    expect(document.querySelectorAll('.rich-text-content')).toHaveLength(1)
    expect(editor.querySelector('h2')).toHaveTextContent(
      'Neighbor heading text',
    )
    expect(
      editor.querySelector<HTMLElement>('.heading-input')?.dataset.headingLevel,
    ).toBe('2')
  })

  it('selects across text, reference, heading, and the next text section', async () => {
    const { editor } = renderFlow()
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
    )
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!first || !heading) throw new Error('sections missing')
    await waitFor(() => expect(first.textContent).toContain('Reference Label'))

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = heading.getBoundingClientRect()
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

  it('reports each section value separately after editing', async () => {
    const { editor, onFlowSectionsChange } = renderFlow()
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!heading) throw new Error('heading missing')
    await waitFor(() => expect(heading.textContent).toContain('Neighbor'))

    await userEvent.click(heading)
    await userEvent.keyboard('!')

    await waitFor(() => {
      const latest = onFlowSectionsChange.mock.calls.at(-1)?.[0] as Array<{
        id: string
        type: string
        value: string
      }>
      expect(latest).toHaveLength(3)
      const updated = latest.find(
        (section) => section.id === '0190a000-0000-7000-8000-000000000102',
      )
      expect(updated).toMatchObject({ type: 'heading' })
      expect(updated?.value).toContain('!')
      expect(updated?.value).toContain('Neighbor heading t')
      expect(latest[0]?.value).toContain('Reference Label')
      expect(latest[2]?.value).toContain('Last section')
    })
  })

  it('focuses a virtual section from a page focus event', async () => {
    const { editor } = renderFlow()
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!heading) throw new Error('heading missing')
    await waitFor(() => expect(heading.textContent).toContain('Neighbor'))

    await userEvent.click(editor)
    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: {
          id: '0190a000-0000-7000-8000-000000000102',
          atEnd: true,
        },
      }),
    )

    await waitFor(() => {
      const selection = window.getSelection()
      expect(selection?.isCollapsed).toBe(true)
      expect(selection?.anchorNode?.textContent).toContain(
        'Neighbor heading text',
      )
    })
  })

  it('navigates out of the flow at the first and last line without a gap cursor', async () => {
    const onNavigateSection = vi.fn()
    const { editor } = renderFlow(false, undefined, onNavigateSection)
    await waitFor(() => expect(editor.textContent).toContain('Last section'))
    await userEvent.click(editor)

    const focusSection = (id: string, atEnd: boolean) => {
      editor.dispatchEvent(
        new CustomEvent('planrs-focus-section', {
          bubbles: true,
          detail: { id, atEnd },
        }),
      )
    }

    focusSection('0190a000-0000-7000-8000-000000000103', true)
    await waitFor(() => {
      expect(window.getSelection()?.isCollapsed).toBe(true)
      expect(window.getSelection()?.anchorNode?.textContent).toContain(
        'Last section',
      )
    })

    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() =>
      expect(onNavigateSection).toHaveBeenCalledWith(
        'next',
        '0190a000-0000-7000-8000-000000000103',
      ),
    )
    expect(editor.querySelector('.ProseMirror-gapcursor')).toBeNull()

    focusSection('0190a000-0000-7000-8000-000000000101', false)
    await waitFor(() => {
      expect(window.getSelection()?.isCollapsed).toBe(true)
      expect(window.getSelection()?.anchorNode?.textContent).toContain('Before')
    })

    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() =>
      expect(onNavigateSection).toHaveBeenCalledWith(
        'previous',
        '0190a000-0000-7000-8000-000000000101',
      ),
    )
    expect(editor.querySelector('.ProseMirror-gapcursor')).toBeNull()
  })

  it('reports an empty trailing section when the caret leaves it', async () => {
    const onDiscardEmptySection = vi.fn()
    const result = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000111',
          type: 'text',
          value: '<p>Keep me</p>',
        },
        {
          id: '0190a000-0000-7000-8000-000000000112',
          type: 'text',
          value: '',
        },
      ],
      onDiscardEmptySection,
      onFlowSectionsChange: vi.fn(),
      onchange: () => {},
      onOpenReference: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor missing')
    await waitFor(() => expect(editor.textContent).toContain('Keep me'))
    await userEvent.click(editor)

    const focusSection = (id: string, atEnd: boolean) => {
      editor.dispatchEvent(
        new CustomEvent('planrs-focus-section', {
          bubbles: true,
          detail: { id, atEnd },
        }),
      )
    }

    focusSection('0190a000-0000-7000-8000-000000000112', true)
    await waitFor(() => expect(window.getSelection()?.isCollapsed).toBe(true))
    focusSection('0190a000-0000-7000-8000-000000000111', false)

    await waitFor(() =>
      expect(onDiscardEmptySection).toHaveBeenCalledWith(
        '0190a000-0000-7000-8000-000000000112',
      ),
    )
  })

  it('reports an empty middle section when the caret leaves it or the editor blurs', async () => {
    const onDiscardEmptySection = vi.fn()
    const outsideButton = document.createElement('button')
    outsideButton.type = 'button'
    outsideButton.textContent = 'Outside'
    document.body.append(outsideButton)
    try {
      const result = render(RichTextEditor, {
        value: '',
        flowSections: [
          {
            id: '0190a000-0000-7000-8000-000000000121',
            type: 'text',
            value: '<p>Top</p>',
          },
          {
            id: '0190a000-0000-7000-8000-000000000122',
            type: 'text',
            value: '',
          },
          {
            id: '0190a000-0000-7000-8000-000000000123',
            type: 'text',
            value: '<p>Bottom</p>',
          },
        ],
        onDiscardEmptySection,
        onFlowSectionsChange: vi.fn(),
        onchange: () => {},
        onOpenReference: () => {},
      })
      const editor = result.container.querySelector<HTMLElement>(
        '[role="textbox"][aria-label="Rich text"]',
      )
      if (!editor) throw new Error('editor missing')
      await waitFor(() => expect(editor.textContent).toContain('Bottom'))
      await userEvent.click(editor)

      const focusSection = (id: string) => {
        editor.dispatchEvent(
          new CustomEvent('planrs-focus-section', {
            bubbles: true,
            detail: { id, atEnd: true },
          }),
        )
      }

      focusSection('0190a000-0000-7000-8000-000000000122')
      await waitFor(() => expect(window.getSelection()?.isCollapsed).toBe(true))
      focusSection('0190a000-0000-7000-8000-000000000121')

      await waitFor(() =>
        expect(onDiscardEmptySection).toHaveBeenCalledWith(
          '0190a000-0000-7000-8000-000000000122',
        ),
      )

      onDiscardEmptySection.mockClear()
      focusSection('0190a000-0000-7000-8000-000000000122')
      await waitFor(() => expect(window.getSelection()?.isCollapsed).toBe(true))
      outsideButton.focus()

      await waitFor(() =>
        expect(onDiscardEmptySection).toHaveBeenCalledWith(
          '0190a000-0000-7000-8000-000000000122',
        ),
      )
    } finally {
      outsideButton.remove()
    }
  })

  it('changes a virtual heading level through its menu', async () => {
    const { editor, onFlowSectionsChange } = renderFlow()
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!heading) throw new Error('heading missing')
    await waitFor(() => expect(heading.textContent).toContain('Neighbor'))
    const h3 = heading.querySelector<HTMLButtonElement>(
      '.heading-level-options button[data-level="3"]',
    )
    if (!h3) throw new Error('level menu missing')

    const trigger = heading.querySelector<HTMLButtonElement>(
      '.heading-level-trigger',
    )
    if (!trigger) throw new Error('level menu trigger missing')
    await userEvent.click(heading)
    await userEvent.click(trigger)
    await userEvent.click(h3)

    await waitFor(() => {
      expect(editor.querySelector('h3')).toHaveTextContent(
        'Neighbor heading text',
      )
      const latest = onFlowSectionsChange.mock.calls.at(-1)?.[0] as Array<{
        id: string
        level?: number
      }>
      expect(
        latest.find(
          (section) => section.id === '0190a000-0000-7000-8000-000000000102',
        )?.level,
      ).toBe(3)
    })
  })

  it('does not delete virtual section nodes from a cross-section selection', async () => {
    const { editor } = renderFlow()
    await waitFor(() =>
      expect(
        editor.querySelector(
          '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
        )?.textContent,
      ).toContain('Reference Label'),
    )
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
    )
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!first || !heading) throw new Error('sections missing')

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = heading.getBoundingClientRect()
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
    await userEvent.keyboard('{Backspace}')

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(3)
    expect(first.textContent).toContain('Reference Label')
    expect(heading.textContent).toContain('Neighbor heading text')
  })

  it('keeps the caret column moving between neighboring flow sections', async () => {
    const result = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000611',
          type: 'text',
          value: '<p>alpha beta gamma delta</p>',
        },
        {
          id: '0190a000-0000-7000-8000-000000000612',
          type: 'heading',
          level: 2,
          value: 'Neighbor heading text',
        },
        {
          id: '0190a000-0000-7000-8000-000000000613',
          type: 'text',
          value: '<p>Last section text</p>',
        },
      ],
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor =
      result.container.querySelector<HTMLElement>('[data-flow-editor]')
    if (!editor) throw new Error('editor missing')
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000611"]',
    )
    const paragraph = first?.querySelector('p')
    if (!paragraph) throw new Error('paragraph missing')
    await waitFor(() => expect(editor.textContent).toContain('Last section'))

    const editorRect = editor.getBoundingClientRect()
    const paragraphRect = paragraph.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: paragraphRect.left - editorRect.left + 80,
          y: paragraphRect.top - editorRect.top + 8,
        },
        keys: '[MouseLeft]',
      },
    ])
    const before =
      window.getSelection()?.getRangeAt(0).getBoundingClientRect().left ?? 0
    expect(window.getSelection()?.anchorOffset).toBeGreaterThan(0)
    expect(before).toBeGreaterThan(paragraphRect.left + 40)

    const where = () => {
      const selection = window.getSelection()
      const node = selection?.anchorNode
      const element =
        node instanceof Element ? node : (node?.parentElement ?? null)
      return {
        sectionId:
          element?.closest<HTMLElement>('[data-page-section]')?.dataset
            .pageSection ?? null,
        x: selection?.getRangeAt(0).getBoundingClientRect().left ?? 0,
      }
    }

    for (const [press, sectionId] of [
      ['{ArrowDown}', '0190a000-0000-7000-8000-000000000612'],
      ['{ArrowDown}', '0190a000-0000-7000-8000-000000000613'],
      ['{ArrowUp}', '0190a000-0000-7000-8000-000000000612'],
      ['{ArrowUp}', '0190a000-0000-7000-8000-000000000611'],
    ] as const) {
      await userEvent.keyboard(press)
      await waitFor(() => expect(where().sectionId).toBe(sectionId))
      expect(
        Math.abs(where().x - before),
        `${sectionId}: column ${before} -> ${where().x}`,
      ).toBeLessThan(12)
      expect(editor.querySelector('.ProseMirror-gapcursor')).toBeNull()
      expect(editor.querySelector('.ProseMirror-selectednode')).toBeNull()
    }
  })

  it('places the caret instead of a gap cursor when clicking between sections', async () => {
    const { editor } = renderFlow()
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
    )
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!first || !heading) throw new Error('sections missing')
    await waitFor(() => expect(heading.textContent).toContain('Neighbor'))

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = heading.getBoundingClientRect()
    const gap = headingRect.top - firstRect.bottom
    expect(gap).toBeGreaterThan(4)

    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: firstRect.left - editorRect.left + 40,
          y: (firstRect.bottom + headingRect.top) / 2 - editorRect.top,
        },
        keys: '[MouseLeft]',
      },
    ])

    await waitFor(() =>
      expect(editor.querySelector('.ProseMirror-gapcursor')).toBeNull(),
    )
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    const node = selection?.anchorNode
    const element =
      node instanceof Element ? node : (node?.parentElement ?? null)
    expect(element?.closest('[data-section-id]')).not.toBeNull()
  })

  it('uses the nearest section when the browser caret falls back to the editor root', async () => {
    const { editor } = renderFlow()
    await waitFor(() =>
      expect(
        editor.querySelector(
          '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
        )?.textContent,
      ).toContain('Neighbor'),
    )
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
    )
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!first || !heading) throw new Error('sections missing')

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = heading.getBoundingClientRect()
    const rootRange = document.createRange()
    rootRange.setStart(editor, 0)
    rootRange.collapse(true)
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null
    }
    const original = doc.caretRangeFromPoint
    const caretStub = vi.fn(() => rootRange)
    doc.caretRangeFromPoint = caretStub
    try {
      await userEvent.pointer([
        {
          target: editor,
          coords: {
            x: firstRect.left - editorRect.left + 40,
            y: (firstRect.bottom + headingRect.top) / 2 - editorRect.top,
          },
          keys: '[MouseLeft>]',
        },
      ])
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    } finally {
      if (original) doc.caretRangeFromPoint = original
      else
        Reflect.deleteProperty(
          doc as unknown as Record<string, unknown>,
          'caretRangeFromPoint',
        )
    }

    expect(caretStub).toHaveBeenCalled()
    const selection = window.getSelection()
    const node = selection?.anchorNode
    const element =
      node instanceof Element ? node : (node?.parentElement ?? null)
    const sectionId =
      element?.closest<HTMLElement>('[data-section-id]')?.dataset.sectionId
    const offset = selection?.anchorOffset ?? -1
    if (sectionId === '0190a000-0000-7000-8000-000000000101') {
      expect(offset).toBeGreaterThan(0)
    } else {
      expect(sectionId).toBe('0190a000-0000-7000-8000-000000000102')
      expect(offset).toBe(0)
    }
    expect(editor.querySelector('.ProseMirror-gapcursor')).toBeNull()
  })
  it('deletes an empty text section on Backspace when the app accepts it', async () => {
    const emptyId = '0190a000-0000-7000-8000-000000000612'
    const aboveId = '0190a000-0000-7000-8000-000000000611'
    const onBackspaceEmptySection = vi.fn(() => true)
    const { editor } = renderFlow(
      false,
      undefined,
      undefined,
      onBackspaceEmptySection,
      [
        { id: aboveId, type: 'text', value: '<p>Above text</p>' },
        { id: emptyId, type: 'text', value: '' },
      ],
    )
    await waitFor(() => expect(editor.textContent).toContain('Above text'))

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: emptyId },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')

    await waitFor(() =>
      expect(onBackspaceEmptySection).toHaveBeenCalledWith(emptyId),
    )
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(1),
    )
    expect(editor).toHaveTextContent('Above text')
  })
  it('does not also run the empty-last-section discard during Backspace deletion', async () => {
    const aboveId = '0190a000-0000-7000-8000-000000000631'
    const emptyId = '0190a000-0000-7000-8000-000000000632'
    const onDiscardEmptySection = vi.fn()
    let editorElement: HTMLElement | null = null
    const onBackspaceEmptySection = vi.fn(() => {
      editorElement?.dispatchEvent(
        new CustomEvent('planrs-focus-section', {
          bubbles: true,
          detail: { id: aboveId, atEnd: true },
        }),
      )
      return true
    })
    const { editor } = renderFlow(
      false,
      undefined,
      undefined,
      onBackspaceEmptySection,
      [
        { id: aboveId, type: 'text', value: '<p>Above text</p>' },
        { id: emptyId, type: 'text', value: '' },
      ],
      onDiscardEmptySection,
    )
    editorElement = editor
    await waitFor(() => expect(editor.textContent).toContain('Above text'))

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: emptyId },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')

    await waitFor(() =>
      expect(onBackspaceEmptySection).toHaveBeenCalledWith(emptyId),
    )
    expect(onDiscardEmptySection).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(1),
    )
  })
  it('keeps a non-empty section when Backspace is pressed at its start', async () => {
    const onBackspaceEmptySection = vi.fn(() => true)
    const { editor } = renderFlow(
      false,
      undefined,
      undefined,
      onBackspaceEmptySection,
      [
        {
          id: '0190a000-0000-7000-8000-000000000621',
          type: 'text',
          value: '<p>Above</p>',
        },
        {
          id: '0190a000-0000-7000-8000-000000000622',
          type: 'text',
          value: '<p>Keep me</p>',
        },
      ],
    )
    await waitFor(() => expect(editor.textContent).toContain('Keep me'))

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: '0190a000-0000-7000-8000-000000000622' },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(onBackspaceEmptySection).not.toHaveBeenCalled()
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
    expect(editor).toHaveTextContent('Keep me')
  })

  it('keeps section boundaries when deleting at a section edge', async () => {
    const { editor } = renderFlow()
    await waitFor(() => expect(editor.textContent).toContain('Last section'))

    const focusSection = (id: string, atEnd = false) => {
      editor.dispatchEvent(
        new CustomEvent('planrs-focus-section', {
          bubbles: true,
          detail: { id, atEnd },
        }),
      )
    }

    focusSection('0190a000-0000-7000-8000-000000000103')
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(3)

    focusSection('0190a000-0000-7000-8000-000000000101', true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Delete}')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(3)
    expect(editor.querySelector('.ProseMirror-gapcursor')).toBeNull()
  })

  it('keeps the caret column when focus moves into a heading section', async () => {
    const { editor } = renderFlow()
    await waitFor(() =>
      expect(
        editor.querySelector(
          '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
        )?.textContent,
      ).toContain('Reference Label'),
    )
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
    )
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!first || !heading) throw new Error('sections missing')

    const paragraph = first.querySelector('p')
    const text = paragraph?.firstChild
    if (!text) throw new Error('text node missing')
    const range = document.createRange()
    range.setStart(text, 4)
    range.collapse(true)
    const selection = window.getSelection()
    if (!selection) throw new Error('selection missing')
    selection.removeAllRanges()
    selection.addRange(range)
    const before = range.getBoundingClientRect().left

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: {
          id: '0190a000-0000-7000-8000-000000000102',
          columnX: before,
        },
      }),
    )

    await waitFor(() =>
      expect(
        window.getSelection()?.anchorNode &&
          heading.contains(window.getSelection()?.anchorNode ?? null),
      ).toBe(true),
    )
    const after =
      window.getSelection()?.getRangeAt(0).getBoundingClientRect().left ?? 0
    expect(Math.abs(after - before)).toBeLessThan(8)
  })

  it('creates a new section when Enter is pressed at the end of a text section', async () => {
    const onEnterAtEnd = vi.fn()
    const { editor } = renderFlow(false, onEnterAtEnd)
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000101"]',
    )
    if (!first) throw new Error('text section missing')
    await waitFor(() => expect(first.textContent).toContain('after'))

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: firstRect.left - editorRect.left + 300,
          y: firstRect.top - editorRect.top + 16,
        },
        keys: '[MouseLeft]',
      },
    ])
    await userEvent.keyboard('{Enter}')

    await waitFor(() =>
      expect(onEnterAtEnd).toHaveBeenCalledWith(
        '0190a000-0000-7000-8000-000000000101',
      ),
    )
  })

  it('creates a new section for Enter anywhere inside a heading', async () => {
    const onEnterAtEnd = vi.fn()
    const { editor } = renderFlow(false, onEnterAtEnd)
    const heading = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000102"]',
    )
    if (!heading) throw new Error('heading missing')
    await waitFor(() => expect(heading.textContent).toContain('Neighbor'))

    const editorRect = editor.getBoundingClientRect()
    const headingRect = heading.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: headingRect.left - editorRect.left + 40,
          y: headingRect.top - editorRect.top + 16,
        },
        keys: '[MouseLeft]',
      },
    ])
    await userEvent.keyboard('{Enter}')

    await waitFor(() =>
      expect(onEnterAtEnd).toHaveBeenCalledWith(
        '0190a000-0000-7000-8000-000000000102',
      ),
    )
  })
})

describe('RichTextEditor flow mode: a copied heading', () => {
  const HEADING = '0190a000-0000-7000-8000-000000000201'
  const BODY = '0190a000-0000-7000-8000-000000000202'
  const EMPTY = '0190a000-0000-7000-8000-000000000203'

  function setup() {
    const { editor } = renderFlow(false, undefined, undefined, undefined, [
      { id: HEADING, type: 'text', value: '<h2>Copied heading here</h2>' },
      { id: BODY, type: 'text', value: '<p>Body text</p>' },
      { id: EMPTY, type: 'text', value: '<p></p>' },
    ])
    const section = (id: string): HTMLElement => {
      const found = editor.querySelector<HTMLElement>(
        `[data-section-id="${id}"]`,
      )
      if (!found) throw new Error('section missing')
      return found
    }
    return { editor, section }
  }

  function shape(section: HTMLElement): string[] {
    const content =
      section.querySelector('.rich-text-section, .heading-input') ?? section
    return [...content.children].map(
      (child) => `${child.tagName.toLowerCase()}:${child.textContent ?? ''}`,
    )
  }

  async function select(
    element: Element,
    start: number,
    end: number,
  ): Promise<void> {
    const text = element.firstChild
    if (!text) {
      window.getSelection()?.collapse(element, 0)
    } else {
      window.getSelection()?.setBaseAndExtent(text, start, text, end)
    }
    document.dispatchEvent(new Event('selectionchange'))
    await new Promise((resolve) => requestAnimationFrame(resolve))
  }

  function clipboardEvent(type: 'copy' | 'paste', data: DataTransfer) {
    const event = new ClipboardEvent(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    return event
  }

  async function copyFromHeading(
    editor: HTMLElement,
    heading: Element,
    word: string,
  ): Promise<DataTransfer> {
    const from = (heading.textContent ?? '').indexOf(word)
    await userEvent.click(heading)
    await select(heading, from, from + word.length)
    const data = new DataTransfer()
    editor.dispatchEvent(clipboardEvent('copy', data))
    expect(data.getData('text/plain')).toBe(word)
    return data
  }

  it('pastes the copied part as a heading onto an empty line', async () => {
    const { editor, section } = setup()
    const heading = section(HEADING).querySelector('h2')
    const line = section(EMPTY).querySelector('p')
    if (!heading || !line) throw new Error('blocks missing')
    await waitFor(() => expect(heading.textContent).toBe('Copied heading here'))

    const data = await copyFromHeading(editor, heading, 'heading')
    await select(line, 0, 0)
    editor.dispatchEvent(clipboardEvent('paste', data))
    await waitFor(() => expect(shape(section(EMPTY))).toEqual(['h2:heading']))
    expect(shape(section(HEADING))).toEqual(['h2:Copied heading here'])
    expect(shape(section(BODY))).toEqual(['p:Body text'])
  })

  it('pastes a whole heading as a heading inside a paragraph', async () => {
    const { editor, section } = setup()
    const heading = section(HEADING).querySelector('h2')
    const body = section(BODY).querySelector('p')
    if (!heading || !body) throw new Error('blocks missing')
    await waitFor(() => expect(body.textContent).toBe('Body text'))

    const data = await copyFromHeading(editor, heading, 'Copied heading here')
    await select(body, 'Body'.length, 'Body'.length)
    editor.dispatchEvent(clipboardEvent('paste', data))
    await waitFor(() =>
      expect(shape(section(BODY))).toEqual([
        'p:Body',
        'h2:Copied heading here',
        'p: text',
      ]),
    )
  })

  it('joins the text of a heading pasted into a heading', async () => {
    const { editor, section } = setup()
    const heading = section(HEADING).querySelector('h2')
    if (!heading) throw new Error('heading missing')
    await waitFor(() => expect(heading.textContent).toBe('Copied heading here'))

    const data = await copyFromHeading(editor, heading, 'heading')
    const end = 'Copied heading here'.length
    await select(heading, end, end)
    editor.dispatchEvent(clipboardEvent('paste', data))

    await waitFor(() =>
      expect(shape(section(HEADING))).toEqual([
        'h2:Copied heading hereheading',
      ]),
    )
  })
})

describe('first-focus heading caret placement', () => {
  it('keeps the caret at the last position of a heading on first focus instead of jumping to pos 0', async () => {
    const HEADING_TEXT = 'Welcome to the planrs demo heading'
    const { container } = renderFlow(false, undefined, undefined, undefined, [
      {
        id: '0190a000-0000-7000-8000-000000000701',
        type: 'text',
        value: `<h2>${HEADING_TEXT}</h2><p>Body paragraph below</p>`,
      },
    ])
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const heading = editor.querySelector('h2')
    const textNode = heading?.firstChild
    if (!heading || !(textNode instanceof Text)) {
      throw new Error('heading text missing')
    }
    expect(document.activeElement).not.toBe(editor)

    const domSelection = window.getSelection()
    domSelection?.collapse(textNode, textNode.data.length)
    editor.focus({ preventScroll: true })
    await new Promise((resolve) => setTimeout(resolve, 60))

    const expectedEnd = editor.editor.view.posAtDOM(
      textNode,
      textNode.data.length,
    )
    expect(editor.editor.state.selection.from).toBe(expectedEnd)
    expect(editor.editor.state.selection.to).toBe(expectedEnd)
    expect(window.getSelection()?.anchorNode).toBe(textNode)
    expect(window.getSelection()?.anchorOffset).toBe(textNode.data.length)
  })

  it('still restores a prior non-start selection when focus enters at pos 0 via keyboard', async () => {
    const HEADING_TEXT = 'First heading line'
    const { container } = renderFlow(false, undefined, undefined, undefined, [
      {
        id: '0190a000-0000-7000-8000-000000000702',
        type: 'text',
        value: `<h2>${HEADING_TEXT}</h2><p>Second paragraph</p>`,
      },
    ])
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const heading = editor.querySelector('h2')
    const headingText = heading?.firstChild
    const para = editor.querySelector('p')
    const paraText = para?.firstChild
    if (!(headingText instanceof Text) || !(paraText instanceof Text)) {
      throw new Error('text nodes missing')
    }

    const savedPos = editor.editor.view.posAtDOM(paraText, 6)
    editor.editor.commands.setTextSelection(savedPos)
    editor.blur()

    window.getSelection()?.collapse(headingText, 0)
    editor.focus({ preventScroll: true })
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(editor.editor.state.selection.from).toBe(savedPos)
    expect(editor.editor.state.selection.to).toBe(savedPos)
  })

  it('places the caret in the nearest block at the clicked column in a gap between flow sections', async () => {
    const introId = '0190a000-0000-7000-8000-000000000711'
    const headingId = '0190a000-0000-7000-8000-000000000712'
    const textId = '0190a000-0000-7000-8000-000000000713'
    const { container } = renderFlow(false, undefined, undefined, undefined, [
      { id: introId, type: 'heading', level: 2, value: 'Welcome intro' },
      { id: headingId, type: 'heading', level: 2, value: 'Sharing model' },
      {
        id: textId,
        type: 'text',
        value:
          '<p>The <strong>Resources</strong> folder is shared with anyone who has the link.</p>',
      },
    ])
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const heading = editor.querySelector<HTMLElement>(
      `[data-section-id="${headingId}"] h2`,
    )
    const para = editor.querySelector<HTMLElement>(
      `[data-section-id="${textId}"] p`,
    )
    if (!heading || !para) throw new Error('sections missing')
    const h2Rect = heading.getBoundingClientRect()
    const pRect = para.getBoundingClientRect()
    const view = editor.editor.view
    const viewInput = (
      view as unknown as { input: { lastClick: { time: number } } }
    ).input

    const x = Math.round(pRect.left + 180)
    for (
      let y = Math.floor(h2Rect.bottom);
      y <= Math.ceil(pRect.top) + 2;
      y += 1
    ) {
      editor.blur()
      window.getSelection()?.removeAllRanges()
      viewInput.lastClick.time = 0
      await userEvent.pointer([
        {
          target: document.documentElement,
          coords: { x, y },
          keys: '[MouseLeft>]',
        },
        {
          target: document.documentElement,
          coords: { x, y },
          keys: '[/MouseLeft]',
        },
      ])
      const selection = view.state.selection
      expect([headingId, textId]).toContain(
        sectionIdAt(view.state.doc, selection.from),
      )
      expect(selection.$from.parentOffset).toBeGreaterThan(0)
    }
  })

  it('moves the caret to the next line on Shift+Enter at the end of a text block and keeps typed text on that line', async () => {
    const textId = '0190a000-0000-7000-8000-000000000811'
    const { container } = renderFlow(false, undefined, undefined, undefined, [
      { id: textId, type: 'text', value: '<p></p>' },
    ])
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const para = editor.querySelector<HTMLElement>(
      `[data-section-id="${textId}"] p`,
    )
    if (!para) throw new Error('paragraph missing')
    await userEvent.click(para)
    await userEvent.keyboard('something')
    await waitFor(() => expect(para.textContent).toBe('something'))
    const view = editor.editor.view
    const singleLineHeight = para.getBoundingClientRect().height
    const beforeCoords = view.coordsAtPos(view.state.selection.head)

    await userEvent.keyboard('{Shift>}{Enter}{/Shift}')
    await waitFor(() => {
      expect(para.querySelectorAll('br').length).toBe(2)
      expect(para.querySelector('.hard-break-fill')).toBeNull()
    })
    const twoLineHeight = para.getBoundingClientRect().height
    expect(twoLineHeight).toBeGreaterThan(singleLineHeight + 10)
    const afterBreakCoords = view.coordsAtPos(view.state.selection.head)
    expect(afterBreakCoords.top).toBeGreaterThan(beforeCoords.top + 10)

    const selection = window.getSelection()
    if (!selection) throw new Error('selection missing')
    const anchorNode = selection.anchorNode
    const anchorOffset = selection.anchorOffset
    expect(anchorNode).toBe(para)
    expect(anchorOffset).toBe(2)

    selection.modify('extend', 'backward', 'lineboundary')
    expect(selection.toString()).toBe('')
    if (anchorNode) {
      const range = document.createRange()
      range.setStart(anchorNode, anchorOffset)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }

    await userEvent.keyboard('{Home}')
    expect(window.getSelection()?.anchorNode).toBe(para)
    expect(window.getSelection()?.anchorOffset).toBe(2)

    await userEvent.keyboard('a')
    await waitFor(() => {
      expect(para.innerHTML).toBe('something<br>a')
    })
    const afterTypeCoords = view.coordsAtPos(view.state.selection.head)
    expect(afterTypeCoords.top).toBeGreaterThan(beforeCoords.top + 10)
    expect(Math.abs(afterTypeCoords.top - afterBreakCoords.top)).toBeLessThan(4)

    await userEvent.keyboard('{Shift>}{Enter}{/Shift}{Shift>}{Enter}{/Shift}')
    await waitFor(() => {
      expect(para.querySelectorAll('br').length).toBe(4)
    })
    const fourLineCoords = view.coordsAtPos(view.state.selection.head)
    expect(fourLineCoords.top).toBeGreaterThan(afterTypeCoords.top + 20)
    await userEvent.keyboard('b')
    await waitFor(() => {
      expect(para.textContent).toBe('somethingab')
      expect(
        para.querySelectorAll('br:not(.ProseMirror-trailingBreak)').length,
      ).toBe(3)
    })
  })

  it('keeps inline code typed after Shift+Enter on the new line instead of pulling it back', async () => {
    const textId = '0190a000-0000-7000-8000-000000000812'
    const { container } = renderFlow(false, undefined, undefined, undefined, [
      { id: textId, type: 'text', value: '<p></p>' },
    ])
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const para = editor.querySelector<HTMLElement>(
      `[data-section-id="${textId}"] p`,
    )
    if (!para) throw new Error('paragraph missing')
    await userEvent.click(para)
    await userEvent.keyboard('aa')
    const lineOneTop = editor.editor.view.coordsAtPos(
      editor.editor.view.state.selection.head,
    ).top

    await userEvent.keyboard('{Shift>}{Enter}{/Shift}')
    await userEvent.keyboard('`b`')
    await waitFor(() => {
      expect(para.querySelector('br')).not.toBeNull()
      expect(para.querySelector('code')?.textContent).toBe('b')
      expect(para.textContent).toBe('aab')
    })
    const lineTwoTop = editor.editor.view.coordsAtPos(
      editor.editor.view.state.selection.head,
    ).top
    expect(lineTwoTop).toBeGreaterThan(lineOneTop + 10)
  })

  it('never pops slash, mention, or reference pickers inside a code block', async () => {
    const textId = '0190a000-0000-7000-8000-000000000813'
    const onSectionCommand = vi.fn()
    const { container } = render(RichTextEditor, {
      value: '',
      flowSections: [{ id: textId, type: 'text', value: '<p></p>' }],
      referenceOptions: [{ id: referenceId, title: 'Reference Label' }],
      users: [
        {
          id: '0190a000-0000-7000-8000-000000000075' as never,
          username: 'alice',
        },
      ],
      onSectionCommand,
      onchange: () => {},
    })
    const para = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-section-id="${textId}"] p`,
      )
      if (!element) throw new Error('paragraph missing')
      return element
    })
    await userEvent.click(para)
    await userEvent.keyboard('``` ')
    const code = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-section-id="${textId}"] pre code`,
      )
      if (!element) throw new Error('code block missing')
      return element
    })
    await userEvent.keyboard('/table @alice $Ref')
    await waitFor(() => {
      expect(code.textContent).toBe('/table @alice $Ref')
    })
    expect(document.body.querySelector('.slash-picker')).toBeNull()
    expect(document.body.querySelector('.mention-picker')).toBeNull()
    expect(document.body.querySelector('.reference-picker')).toBeNull()

    await userEvent.keyboard('{Enter}/next{Enter}@bob{Enter}$Doc')
    await waitFor(() => {
      expect(code.textContent).toContain('$Doc')
    })
    expect(document.body.querySelector('.slash-picker')).toBeNull()
    expect(document.body.querySelector('.mention-picker')).toBeNull()
    expect(document.body.querySelector('.reference-picker')).toBeNull()
  })

  it('clears ProseMirror-hideselection on blur and restores a visible caret when dismissing reference editing', async () => {
    const textId = '0190a000-0000-7000-8000-000000000814'
    const { container } = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: textId,
          type: 'text',
          value: `<p>Before <span data-doc-ref="${referenceId}" class="document-reference">Reference Label</span> after</p>`,
        },
      ],
      referenceOptions: [{ id: referenceId, title: 'Reference Label' }],
      loadReferenceTarget: async () => ({
        properties: [{ path: 'title', label: 'title', depth: 0, value: 'Reference Label', type: 'string' }],
        sections: [],
      }),
      onchange: () => {},
    })
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const refEl = await waitFor(() => {
      const element = editor.querySelector<HTMLElement>(
        `span[data-doc-ref="${referenceId}"]`,
      )
      if (!element) throw new Error('reference missing')
      return element
    })

    const refPos = editor.editor.view.posAtDOM(refEl, 0)
    const outside = document.createElement('button')
    outside.textContent = 'Outside'
    container.append(outside)

    refEl.dispatchEvent(
      new CustomEvent('planrs-edit-reference', {
        bubbles: true,
        detail: { position: refPos, clientX: 20, clientY: 20 },
      }),
    )
    await waitFor(() => {
      expect(editor.classList.contains('ProseMirror-hideselection')).toBe(true)
    })

    outside.focus()
    await waitFor(() => {
      expect(editor.classList.contains('ProseMirror-hideselection')).toBe(false)
    })
    expect(getComputedStyle(editor).caretColor).not.toBe('rgba(0, 0, 0, 0)')

    refEl.dispatchEvent(
      new CustomEvent('planrs-edit-reference', {
        bubbles: true,
        detail: { position: refPos, clientX: 20, clientY: 20 },
      }),
    )
    await waitFor(() => {
      expect(document.querySelector('.reference-picker')).not.toBeNull()
      expect(editor.classList.contains('ProseMirror-hideselection')).toBe(true)
    })

    await userEvent.keyboard('{Escape}')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(document.querySelector('.reference-picker')).toBeNull()
      expect(editor.classList.contains('ProseMirror-hideselection')).toBe(false)
    })
    expect(getComputedStyle(editor).caretColor).not.toBe('rgba(0, 0, 0, 0)')
    expect(editor.editor.state.selection.visible).toBe(true)

    await userEvent.keyboard('!')
    await waitFor(() => {
      expect(editor.textContent).toContain('Reference Label! after')
    })
  })

  it('inserts, filters, edits, undoes, and opens $ references to checklist entries and table cells', async () => {
    const introId = '0190a000-0000-7000-8000-000000000814'
    const textId = '0190a000-0000-7000-8000-000000000815'
    const textId2 = '0190a000-0000-7000-8000-000000000819'
    const entryId = '0190a000-0000-7000-8000-000000000816'
    const row1Id = '0190a000-0000-7000-8000-000000000817'
    const row2Id = '0190a000-0000-7000-8000-000000000820'
    const colTaskId = '0190a000-0000-7000-8000-000000000821'
    const colBudgetId = '0190a000-0000-7000-8000-000000000818'
    const cellSection = `${row2Id}:${colBudgetId}`
    const onOpenReference = vi.fn()
    const { container } = render(RichTextEditor, {
      value: '',
      flowSections: [
        { id: introId, type: 'text', value: '<p>Intro line</p>' },
        { id: textId, type: 'text', value: '<p></p>' },
        { id: textId2, type: 'text', value: '<p>Next line</p>' },
      ],
      referenceOptions: [{ id: referenceId, title: 'Tracker' }],
      loadReferenceTarget: async () => ({
        properties: [
          {
            path: 'title',
            label: 'title',
            depth: 0,
            value: 'Tracker',
            type: 'string',
          },
        ],
        sections: [{ key: entryId, label: 'Checklist', value: 'Buy milk' }],
        tables: [
          {
            id: 'tbl-expenses',
            name: 'Expenses',
            columns: [
              { id: colTaskId, name: 'Task' },
              { id: colBudgetId, name: 'Budget' },
            ],
            rows: [
              {
                id: row1Id,
                index: 1,
                cells: [
                  {
                    columnId: colTaskId,
                    key: `${row1Id}:${colTaskId}`,
                    value: 'Launch',
                  },
                  {
                    columnId: colBudgetId,
                    key: `${row1Id}:${colBudgetId}`,
                    value: '180',
                  },
                ],
              },
              {
                id: row2Id,
                index: 2,
                cells: [
                  {
                    columnId: colTaskId,
                    key: `${row2Id}:${colTaskId}`,
                    value: 'Venue',
                  },
                  {
                    columnId: colBudgetId,
                    key: cellSection,
                    value: '420',
                  },
                ],
              },
            ],
          },
        ],
      }),
      referenceValueResolver: async (_id, section) => {
        if (section === entryId) return 'Buy milk'
        if (section === cellSection) return '420'
        return ''
      },
      onOpenReference,
      onchange: () => {},
    })
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const introPara = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-section-id="${introId}"] p`,
      )
      if (!element) throw new Error('intro paragraph missing')
      return element
    })
    const para = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-section-id="${textId}"] p`,
      )
      if (!element) throw new Error('paragraph missing')
      return element
    })

    await userEvent.click(para)
    await userEvent.keyboard('$Tra')
    const docOption = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '.reference-picker-list button',
      )
      if (!button) throw new Error('document option missing')
      return button
    })
    await userEvent.click(docOption)

    const tableOption = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        'button.reference-picker-row.table-entry',
      )
      if (!button) throw new Error('table entry missing')
      return button
    })
    expect(tableOption.textContent).toContain('table')
    expect(tableOption.textContent).toContain('Expenses')
    expect(tableOption.textContent).toContain('2 rows')
    await userEvent.click(tableOption)

    const grid = await waitFor(() => {
      const el = document.querySelector<HTMLTableElement>(
        'table.reference-picker-grid[role="grid"]',
      )
      if (!el) throw new Error('table grid missing')
      return el
    })
    expect(grid.textContent).toContain('Task')
    expect(grid.textContent).toContain('Budget')
    await userEvent.keyboard('{ArrowRight}{ArrowDown}{Enter}')

    const cellRef = await waitFor(() => {
      const span = container.querySelector<HTMLElement>(
        `span[data-doc-ref="${referenceId}"][data-doc-section="${cellSection}"]`,
      )
      if (!span) throw new Error('table cell ref missing')
      return span
    })
    expect(cellRef.textContent).toBe('420')

    const refPos = editor.editor.view.posAtDOM(cellRef, 0)
    cellRef.dispatchEvent(
      new CustomEvent('planrs-edit-reference', {
        bubbles: true,
        detail: { position: refPos, clientX: 20, clientY: 20 },
      }),
    )
    const currentCellButton = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        `button.reference-picker-cell.current[data-cell-key="${cellSection}"]`,
      )
      if (!button) throw new Error('current cell missing')
      return button
    })
    expect(currentCellButton).toHaveClass('active')

    await userEvent.click(introPara)
    await waitFor(() => {
      expect(document.querySelector('.reference-picker')).toBeNull()
    })

    await userEvent.click(para)
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(
        container.querySelector(
          `span[data-doc-ref="${referenceId}"][data-doc-section="${cellSection}"]`,
        ),
      ).toBeNull()
      expect(para.textContent).toBe('$Tra')
    })
    expect(document.querySelector('.reference-picker')).toBeNull()
    const caretAfterUndo = editor.editor.state.doc.resolve(
      editor.editor.state.selection.from,
    )
    expect(caretAfterUndo.parent.textContent).toBe('$Tra')

    await userEvent.keyboard('{Control>}y{/Control}')
    const restoredRef = await waitFor(() => {
      const span = container.querySelector<HTMLElement>(
        `span[data-doc-ref="${referenceId}"][data-doc-section="${cellSection}"]`,
      )
      if (!span) throw new Error('restored table cell ref missing')
      return span
    })

    await userEvent.keyboard('$Tra')
    const docOption2 = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '.reference-picker-list button',
      )
      if (!button) throw new Error('second document option missing')
      return button
    })
    await userEvent.click(docOption2)

    const sectionSearch = await waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        'input[aria-label="Filter sections and properties"]',
      )
      if (!input) throw new Error('submenu search missing')
      return input
    })
    await userEvent.type(sectionSearch, 'checklist milk')
    const entryOption = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        `button.reference-picker-row[title="${entryId}"]`,
      )
      if (!button) throw new Error('checklist option missing')
      return button
    })
    expect(
      document.querySelector('button.reference-picker-row.table-entry'),
    ).toBeNull()
    await userEvent.click(entryOption)

    const entryRef = await waitFor(() => {
      const span = container.querySelector<HTMLElement>(
        `span[data-doc-ref="${referenceId}"][data-doc-section="${entryId}"]`,
      )
      if (!span) throw new Error('checklist ref missing')
      return span
    })
    expect(entryRef.textContent).toBe('Buy milk')

    await userEvent.click(restoredRef)
    expect(onOpenReference).toHaveBeenCalledWith(referenceId, cellSection, null)
    await userEvent.click(entryRef)
    expect(onOpenReference).toHaveBeenCalledWith(referenceId, entryId, null)
  })

  it('transforms markdown #, ##, ###, *, and ``` triggers at a new line without triggering references or premature Enter exit', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000831'
    const s2 = '0190a000-0000-7000-8000-000000000832'
    const s3 = '0190a000-0000-7000-8000-000000000833'
    const s4 = '0190a000-0000-7000-8000-000000000834'
    const s5 = '0190a000-0000-7000-8000-000000000835'
    const onEnterAtEnd = vi.fn()
    const { container } = render(RichTextEditor, {
      value: '',
      flowSections: [
        { id: s1, type: 'text', value: '<p></p>' },
        { id: s2, type: 'text', value: '<p></p>' },
        { id: s3, type: 'text', value: '<p></p>' },
        { id: s4, type: 'text', value: '<p></p>' },
        { id: s5, type: 'text', value: '<p></p>' },
      ],
      referenceOptions: [{ id: referenceId, title: 'Roadmap' }],
      onEnterAtEnd,
      onchange: () => {},
    })

    const paragraphOf = (id: string) =>
      waitFor(() => {
        const el = container.querySelector<HTMLElement>(
          `[data-section-id="${id}"] p`,
        )
        if (!el) throw new Error(`paragraph ${id} missing`)
        return el
      })

    await userEvent.click(await paragraphOf(s1))
    await userEvent.keyboard('# Heading one')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s1}"] h1`)?.textContent,
      ).toBe('Heading one')
    })
    expect(document.body.querySelector('.reference-picker')).toBeNull()

    await userEvent.click(await paragraphOf(s2))
    await userEvent.keyboard('## Heading two')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s2}"] h2`)?.textContent,
      ).toBe('Heading two')
    })

    await userEvent.click(await paragraphOf(s3))
    await userEvent.keyboard('### Heading three')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s3}"] h3`)?.textContent,
      ).toBe('Heading three')
    })

    await userEvent.click(await paragraphOf(s4))
    await userEvent.keyboard('* List item')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s4}"] ul li p`)
          ?.textContent,
      ).toBe('List item')
    })

    await userEvent.click(await paragraphOf(s5))
    await userEvent.keyboard('```ts{Enter}const a = 1{Enter}const b = 2')
    await waitFor(() => {
      const code = container.querySelector<HTMLElement>(
        `[data-section-id="${s5}"] pre code`,
      )
      expect(code?.className).toBe('language-ts')
      expect(code?.textContent).toBe('const a = 1\nconst b = 2')
    })
    expect(onEnterAtEnd).not.toHaveBeenCalled()

    await userEvent.keyboard('{Enter}{Enter}{Enter}after code')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s5}"] p`)?.textContent,
      ).toBe('after code')
    })
  })

  it('exits a code block via closing fence, focused Exit pill, and tapping below, and scopes Ctrl+A inside code first', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000841'
    const s2 = '0190a000-0000-7000-8000-000000000842'
    const onEnterAtEnd = vi.fn()
    const host = document.createElement('article')
    host.className = 'page'
    host.style.paddingBottom = '140px'
    document.body.append(host)
    try {
      const { container } = render(RichTextEditor, {
        target: host,
        props: {
          value: '',
          flowSections: [
            { id: s1, type: 'text', value: '<p>Intro line</p>' },
            { id: s2, type: 'text', value: '<p></p>' },
          ],
          onEnterAtEnd,
          onchange: () => {},
        },
      })
      const para = await waitFor(() => {
        const el = container.querySelector<HTMLElement>(
          `[data-section-id="${s2}"] p`,
        )
        if (!el) throw new Error('paragraph missing')
        return el
      })
      await userEvent.click(para)
      await userEvent.keyboard('```{Enter}alpha{Enter}beta')
      const code = await waitFor(() => {
        const el = container.querySelector<HTMLElement>(
          `[data-section-id="${s2}"] pre code`,
        )
        if (!el) throw new Error('code block missing')
        expect(el.textContent).toBe('alpha\nbeta')
        return el
      })

      await waitFor(() => {
        expect(
          document.body.querySelector<HTMLButtonElement>(
            '.code-block-exit-btn',
          ),
        ).not.toBeNull()
      })

      await userEvent.keyboard('{Control>}a{/Control}')
      await waitFor(() => {
        expect(window.getSelection()?.toString()).toBe('alpha\nbeta')
        expect(document.body.querySelector('.code-block-exit-btn')).toBeNull()
      })

      await userEvent.keyboard('{Control>}a{/Control}')
      await waitFor(() => {
        const selected = window.getSelection()?.toString() ?? ''
        expect(selected).toContain('Intro line')
        expect(selected).toContain('alpha')
      })

      await userEvent.click(code)
      const activeExit = await waitFor(() => {
        const btn = document.body.querySelector<HTMLButtonElement>(
          '.code-block-exit-btn',
        )
        if (!btn) throw new Error('exit pill missing after click')
        return btn
      })
      await userEvent.click(activeExit)
      await waitFor(() => {
        expect(document.body.querySelector('.code-block-exit-btn')).toBeNull()
      })
      await userEvent.keyboard('below pill')
      await waitFor(() => {
        expect(
          container.querySelector(`[data-section-id="${s2}"] p`)?.textContent,
        ).toBe('below pill')
      })

      const pAfter = container.querySelector<HTMLElement>(
        `[data-section-id="${s2}"] p`,
      )
      if (!pAfter) throw new Error('paragraph below missing')
      await userEvent.click(code)
      await userEvent.keyboard('{ArrowDown}{End}{Enter}```{Enter}after fence')
      await waitFor(() => {
        expect(code.textContent).toBe('alpha\nbeta')
        const paragraphs = [
          ...container.querySelectorAll(`[data-section-id="${s2}"] p`),
        ].map((el) => el.textContent)
        expect(paragraphs).toContain('after fence')
      })
    } finally {
      host.remove()
    }
  })

  it('creates a normal paragraph when clicking empty page space below a trailing code block', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000843'
    const host = document.createElement('article')
    host.className = 'page'
    host.style.paddingBottom = '160px'
    document.body.append(host)
    try {
      const { container } = render(RichTextEditor, {
        target: host,
        props: {
          value: '',
          flowSections: [
            { id: s1, type: 'text', value: '<pre><code>only code</code></pre>' },
          ],
          onchange: () => {},
        },
      })
      const pre = await waitFor(() => {
        const el = container.querySelector<HTMLElement>(
          `[data-section-id="${s1}"] pre`,
        )
        if (!el) throw new Error('pre missing')
        return el
      })
      const preRect = pre.getBoundingClientRect()
      const hostRect = host.getBoundingClientRect()
      await userEvent.pointer([
        {
          target: host,
          coords: {
            x: Math.round(preRect.left - hostRect.left + 20),
            y: Math.round(preRect.bottom - hostRect.top + 36),
          },
          keys: '[MouseLeft]',
        },
      ])
      await userEvent.keyboard('tapped below')
      await waitFor(() => {
        expect(
          container.querySelector(`[data-section-id="${s1}"] p`)?.textContent,
        ).toBe('tapped below')
      })
    } finally {
      host.remove()
    }
  })

  it('exits a list on empty Enter without extra entries, merges following text onto the last item on Backspace, and supports undo/redo', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000844'
    const s2 = '0190a000-0000-7000-8000-000000000845'
    const onEnterAtEnd = vi.fn()
    const { container } = render(RichTextEditor, {
      value: '',
      flowSections: [
        { id: s1, type: 'text', value: '<p></p>' },
        { id: s2, type: 'text', value: '<p>Below</p>' },
      ],
      onEnterAtEnd,
      onchange: () => {},
    })
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('editor missing')
      return element
    })
    const firstPara = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-section-id="${s1}"] p`,
      )
      if (!element) throw new Error('first paragraph missing')
      return element
    })

    await userEvent.click(firstPara)
    await userEvent.keyboard('* one{Enter}two{Enter}{Enter}')

    await waitFor(() => {
      const items = [
        ...container.querySelectorAll(`[data-section-id="${s1}"] li`),
      ].map((el) => el.textContent)
      expect(items).toEqual(['one', 'two'])
      const trailingP = container.querySelector(
        `[data-section-id="${s1}"] .rich-text-section > p`,
      )
      expect(trailingP).not.toBeNull()
    })
    expect(onEnterAtEnd).not.toHaveBeenCalled()

    await userEvent.keyboard('after')
    await waitFor(() => {
      expect(
        container.querySelector(
          `[data-section-id="${s1}"] .rich-text-section > p`,
        )?.textContent,
      ).toBe('after')
    })

    await userEvent.keyboard('{Home}{Backspace}')
    await waitFor(() => {
      const items = [
        ...container.querySelectorAll(`[data-section-id="${s1}"] li`),
      ].map((el) => el.textContent)
      expect(items).toEqual(['one', 'twoafter'])
      expect(
        container.querySelector(
          `[data-section-id="${s1}"] .rich-text-section > p`,
        ),
      ).toBeNull()
    })
    const mergedCaret = editor.editor.state.doc.resolve(
      editor.editor.state.selection.from,
    )
    expect(mergedCaret.parent.textContent).toBe('twoafter')
    expect(mergedCaret.parentOffset).toBe('two'.length)

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      const items = [
        ...container.querySelectorAll(`[data-section-id="${s1}"] li`),
      ].map((el) => el.textContent)
      expect(items).toEqual(['one', 'two'])
      expect(
        container.querySelector(
          `[data-section-id="${s1}"] .rich-text-section > p`,
        )?.textContent,
      ).toBe('after')
    })

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(
        container.querySelector(
          `[data-section-id="${s1}"] .rich-text-section > p`,
        )?.textContent,
      ).toBe('')
    })

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      const items = [
        ...container.querySelectorAll(`[data-section-id="${s1}"] li`),
      ].map((el) => el.textContent)
      expect(items).toEqual(['one', 'two', ''])
      expect(
        container.querySelector(
          `[data-section-id="${s1}"] .rich-text-section > p`,
        ),
      ).toBeNull()
    })

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      const items = [
        ...container.querySelectorAll(`[data-section-id="${s1}"] li`),
      ].map((el) => el.textContent)
      expect(items).toEqual(['one', 'two'])
    })

    await userEvent.keyboard('{Control>}y{/Control}')
    await userEvent.keyboard('{Control>}y{/Control}')
    await userEvent.keyboard('{Control>}y{/Control}')
    await userEvent.keyboard('{Control>}y{/Control}')
    await waitFor(() => {
      const items = [
        ...container.querySelectorAll(`[data-section-id="${s1}"] li`),
      ].map((el) => el.textContent)
      expect(items).toEqual(['one', 'twoafter'])
      expect(
        container.querySelector(
          `[data-section-id="${s1}"] .rich-text-section > p`,
        ),
      ).toBeNull()
    })
  })

  it('removes a single-letter reference permanently across collaborative CRDT reload via Backspace and Delete', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000841'
    const sectionKey = `flow:${s1}`
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: s1,
          type: 'text',
          value: `<p>a <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">e</span></p>`,
        },
      ],
      collaboration: {
        doc,
        section: sectionKey,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    try {
      const editorEl = await waitFor(() => {
        const el = rendered.container.querySelector<
          HTMLElement & { editor: Editor }
        >('[data-flow-editor]')
        if (!el?.editor) throw new Error('editor missing')
        return el
      })
      await waitFor(() => {
        expect(
          rendered.container.querySelector(`span[data-doc-ref="${referenceId}"]`),
        ).not.toBeNull()
      })

      editorEl.editor.commands.focus()
      editorEl.editor.commands.setTextSelection(4)
      await userEvent.keyboard('{Backspace}{Backspace}')
      await waitFor(() => {
        expect(
          rendered.container.querySelector(`[data-section-id="${s1}"] p`)
            ?.textContent,
        ).toBe('e')
      })

      await userEvent.keyboard('{Delete}')
      await waitFor(() => {
        expect(
          rendered.container.querySelector(`span[data-doc-ref="${referenceId}"]`),
        ).toBeNull()
      })

      const snapshot = doc.encodeState()
      rendered.unmount()

      const reloadedDoc = new WasmCrdtDocument()
      const reloadedAwareness = new Awareness(reloadedDoc)
      reloadedDoc.loadSnapshot(snapshot)
      const reloaded = render(RichTextEditor, {
        value: '',
        flowSections: [{ id: s1, type: 'text', value: '<p></p>' }],
        collaboration: {
          doc: reloadedDoc,
          section: sectionKey,
          awareness: reloadedAwareness,
          user: { name: 'Alice', color: '#ff0000' },
        },
        onFlowSectionsChange: () => {},
        onchange: () => {},
      })
      try {
        await waitFor(() => {
          expect(
            reloaded.container.querySelector(`[data-section-id="${s1}"] p`),
          ).not.toBeNull()
        })
        expect(
          reloaded.container.querySelector(`span[data-doc-ref="${referenceId}"]`),
        ).toBeNull()
        expect(
          reloaded.container.querySelector(`[data-section-id="${s1}"] p`)
            ?.textContent,
        ).toBe('')
      } finally {
        reloaded.unmount()
        reloadedAwareness.destroy()
        disposeCrdtChannel(reloadedDoc)
        reloadedDoc.free()
      }
    } finally {
      awareness.destroy()
      disposeCrdtChannel(doc)
      doc.free()
    }
  })

  it('keeps headings first-line only, creates non-heading text in the same block on Shift+Enter, and creates a new block below on Enter anywhere in a heading', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000845'
    const s2 = '0190a000-0000-7000-8000-000000000846'
    const onEnterAtEnd = vi.fn()
    const { container } = render(RichTextEditor, {
      value: '',
      flowSections: [
        { id: s1, type: 'text', value: '<p></p>' },
        { id: s2, type: 'text', value: '<p></p>' },
      ],
      sectionCommands: SECTION_COMMANDS,
      onSectionCommand: vi.fn(),
      onEnterAtEnd,
      onchange: () => {},
    })

    const editorEl = await waitFor(() => {
      const el = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!el?.editor) throw new Error('editor missing')
      return el
    })
    const p1 = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-section-id="${s1}"] p`,
      )
      if (!el) throw new Error('first paragraph missing')
      return el
    })

    await userEvent.click(p1)
    await userEvent.keyboard('# Heading one')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s1}"] h1`)?.textContent,
      ).toBe('Heading one')
    })

    editorEl.editor.commands.setTextSelection(5)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      expect(onEnterAtEnd).toHaveBeenCalledWith(s1)
    })
    expect(
      container.querySelector(`[data-section-id="${s1}"] .rich-text-section > p`),
    ).toBeNull()
    expect(
      container.querySelector(`[data-section-id="${s1}"] h1`)?.textContent,
    ).toBe('Heading one')

    onEnterAtEnd.mockClear()
    const headingEndPos = 2 + 'Heading one'.length
    editorEl.editor.commands.setTextSelection(headingEndPos)
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}')
    await waitFor(() => {
      const bodyPara = container.querySelector(
        `[data-section-id="${s1}"] .rich-text-section > p`,
      )
      expect(bodyPara).not.toBeNull()
    })
    expect(onEnterAtEnd).not.toHaveBeenCalled()
    expect(
      container.querySelectorAll(
        `[data-section-id="${s1}"] h1 br:not(.ProseMirror-trailingBreak)`,
      ),
    ).toHaveLength(0)

    await userEvent.keyboard('# Body text')
    await waitFor(() => {
      expect(
        container.querySelector(
          `[data-section-id="${s1}"] .rich-text-section > p`,
        )?.textContent,
      ).toBe('# Body text')
    })
    expect(container.querySelectorAll(`[data-section-id="${s1}"] h1`)).toHaveLength(
      1,
    )

    await userEvent.keyboard(' /h1')
    await waitFor(() => {
      expect(document.body.querySelector('.slash-picker')).not.toBeNull()
    })
    expect(
      [...document.body.querySelectorAll('.slash-picker button')].map((b) =>
        b.textContent?.trim(),
      ),
    ).not.toContain('H1Heading 1')
    await userEvent.keyboard('{Escape}')

    onEnterAtEnd.mockClear()
    editorEl.editor.commands.setTextSelection(headingEndPos)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      expect(onEnterAtEnd).toHaveBeenCalledWith(s1)
    })

    const p2 = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-section-id="${s2}"] p`,
      )
      if (!el) throw new Error('second paragraph missing')
      return el
    })
    await userEvent.click(p2)
    await userEvent.keyboard('First line{Shift>}{Enter}{/Shift}Second line')
    await waitFor(() => {
      expect(p2.innerHTML).toBe('First line<br>Second line')
    })
    const s2Start = editorEl.editor.state.doc.child(0).nodeSize + 2
    editorEl.editor.commands.setTextSelection(s2Start)
    await userEvent.keyboard('## ')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s2}"] h2`)?.textContent,
      ).toBe('First line')
      expect(
        container.querySelector(
          `[data-section-id="${s2}"] .rich-text-section > p`,
        )?.textContent,
      ).toBe('Second line')
    })
  })

  it('steps through all four inline code boundary positions with visibly distinct carets before and after the pill', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000971'
    const s2 = '0190a000-0000-7000-8000-000000000972'
    const s3 = '0190a000-0000-7000-8000-000000000973'
    const s4 = '0190a000-0000-7000-8000-000000000974'
    const { container } = renderFlow(false, undefined, undefined, undefined, [
      { id: s1, type: 'text', value: '<p><code>block</code><br>Next line</p>' },
      { id: s2, type: 'text', value: '<p><code>tail</code></p>' },
      { id: s3, type: 'text', value: '<p><code>head</code></p>' },
      { id: s4, type: 'text', value: '<p>hi <code>mid</code> bye</p>' },
    ])
    const editorEl = await waitFor(() => {
      const el = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!el?.editor) throw new Error('editor missing')
      return el
    })
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s1}"] code`),
      ).not.toBeNull()
    })

    const caretX = (): number => {
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0) throw new Error('selection missing')
      const range = sel.getRangeAt(0)
      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
      if (rect.height > 0 || rect.left > 0) return rect.left
      if (range.startContainer.nodeType === Node.ELEMENT_NODE) {
        const before = range.startContainer.childNodes[range.startOffset - 1]
        if (before instanceof Element) {
          return before.getBoundingClientRect().right
        }
        const after = range.startContainer.childNodes[range.startOffset]
        if (after instanceof Element) {
          return after.getBoundingClientRect().left
        }
      }
      return editorEl.editor.view.coordsAtPos(
        editorEl.editor.state.selection.from,
      ).left
    }

    const endOfBlock = 2 + 'block'.length
    editorEl.editor.commands.focus()
    editorEl.editor.commands.setTextSelection(endOfBlock)
    const insideRightX = caretX()
    expect(
      container.querySelector(`[data-section-id="${s1}"] code .code-mark-active`),
    ).not.toBeNull()
    await userEvent.keyboard('{ArrowRight}')
    expect(editorEl.editor.state.selection.from).toBe(endOfBlock)
    expect(editorEl.editor.isActive('code')).toBe(false)
    expect(
      container.querySelector(`[data-section-id="${s1}"] code .code-mark-active`),
    ).toBeNull()
    const outsideRightX = caretX()
    expect(outsideRightX).toBeGreaterThan(insideRightX + 2)

    await userEvent.keyboard('{ArrowLeft}')
    expect(editorEl.editor.state.selection.from).toBe(endOfBlock)
    expect(editorEl.editor.isActive('code')).toBe(true)
    expect(Math.abs(caretX() - insideRightX)).toBeLessThan(1.5)

    await userEvent.keyboard('{ArrowRight}')
    expect(editorEl.editor.isActive('code')).toBe(false)
    await userEvent.keyboard(' after')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s1}"] p`)?.innerHTML,
      ).toBe('<code>block</code> after<br>Next line')
    })

    const s2Start = editorEl.editor.state.doc.child(0).nodeSize + 2
    const s2End = s2Start + 'tail'.length
    editorEl.editor.commands.setTextSelection(s2End)
    const tailInsideX = caretX()
    await userEvent.keyboard('{ArrowRight}')
    expect(editorEl.editor.state.selection.from).toBe(s2End)
    expect(editorEl.editor.isActive('code')).toBe(false)
    expect(caretX()).toBeGreaterThan(tailInsideX + 2)
    await userEvent.keyboard('{Backspace}')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s2}"] code`)?.textContent,
      ).toBe('tai')
    })
    await userEvent.keyboard('l')
    await userEvent.keyboard('{ArrowRight}!')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s2}"] p`)?.innerHTML,
      ).toBe('<code>tail</code>!')
    })

    const s3Start =
      editorEl.editor.state.doc.child(0).nodeSize +
      editorEl.editor.state.doc.child(1).nodeSize +
      2
    editorEl.editor.commands.setTextSelection(s3Start)
    const headInsideX = caretX()
    await userEvent.keyboard('{ArrowLeft}')
    expect(editorEl.editor.state.selection.from).toBe(s3Start)
    expect(editorEl.editor.isActive('code')).toBe(false)
    expect(caretX()).toBeLessThan(headInsideX - 2)
    await userEvent.keyboard('{Delete}')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s3}"] code`)?.textContent,
      ).toBe('ead')
    })
    await userEvent.keyboard('h')
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}pre ')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s3}"] p`)?.textContent,
      ).toBe('pre head')
      expect(
        container.querySelector(`[data-section-id="${s3}"] code`)?.textContent,
      ).toBe('head')
    })

    const s4Start =
      editorEl.editor.state.doc.child(0).nodeSize +
      editorEl.editor.state.doc.child(1).nodeSize +
      editorEl.editor.state.doc.child(2).nodeSize +
      2
    const afterFirstCodeChar = s4Start + 'hi '.length + 1
    editorEl.editor.commands.setTextSelection(afterFirstCodeChar)
    expect(editorEl.editor.isActive('code')).toBe(true)
    await userEvent.keyboard('{ArrowLeft}')
    expect(editorEl.editor.state.selection.from).toBe(s4Start + 'hi '.length)
    expect(editorEl.editor.isActive('code')).toBe(true)
    const midInsideLeftX = caretX()
    await userEvent.keyboard('X')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s4}"] code`)?.textContent,
      ).toBe('Xmid')
    })
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(editorEl.editor.isActive('code')).toBe(false)
    const midOutsideLeftX = caretX()
    expect(midOutsideLeftX).toBeLessThan(midInsideLeftX - 2)
    await userEvent.keyboard('Y')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s4}"] p`)?.textContent,
      ).toBe('hi YXmid bye')
      expect(
        container.querySelector(`[data-section-id="${s4}"] code`)?.textContent,
      ).toBe('Xmid')
    })

    const beforeEnterInsideLeftX = caretX()
    await userEvent.keyboard('{ArrowRight}')
    expect(editorEl.editor.isActive('code')).toBe(true)
    expect(caretX()).toBeGreaterThan(beforeEnterInsideLeftX + 2)
    await userEvent.keyboard('Z')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s4}"] code`)?.textContent,
      ).toBe('ZXmid')
    })

    const afterCodeSpace = s4Start + 'hi YZXmid '.length
    editorEl.editor.commands.setTextSelection(afterCodeSpace)
    expect(editorEl.editor.isActive('code')).toBe(false)
    await userEvent.keyboard('{ArrowLeft}')
    expect(editorEl.editor.isActive('code')).toBe(false)
    const midOutsideRightX = caretX()
    await userEvent.keyboard('{ArrowLeft}')
    expect(editorEl.editor.isActive('code')).toBe(true)
    const midInsideRightX = caretX()
    expect(midOutsideRightX).toBeGreaterThan(midInsideRightX + 2)
    await userEvent.keyboard('!')
    await waitFor(() => {
      expect(
        container.querySelector(`[data-section-id="${s4}"] code`)?.textContent,
      ).toBe('ZXmid!')
    })
    await userEvent.keyboard('{ArrowRight}')
    expect(editorEl.editor.isActive('code')).toBe(false)
    expect(caretX()).toBeGreaterThan(midInsideRightX + 2)
  })

  it('handles Tab, Shift+Tab, / search focus, focus-out to links, and global fuzzy search in the reference picker', async () => {
    const textId = '0190a000-0000-7000-8000-000000000841'
    const headingSectionId = '0190a000-0000-7000-8000-000000000842'
    const targetDocId = '0190a000-0000-7000-8000-000000000843'
    const checklistId = '0190a000-0000-7000-8000-000000000844'

    const beforeBtn = document.createElement('button')
    beforeBtn.type = 'button'
    beforeBtn.textContent = 'Before editor'
    document.body.prepend(beforeBtn)

    try {
      const { container } = render(RichTextEditor, {
        value: '',
        compact: true,
        flowSections: [
          { id: textId, type: 'text', value: '<p></p>' },
          {
            id: headingSectionId,
            type: 'heading',
            level: 2,
            value: '<h2>Section heading</h2>',
          },
        ],
        referenceOptions: [{ id: targetDocId, title: 'Grocery Tracker' }],
        referenceSearchProvider: {
          isOnline: () => true,
          recentDocumentIds: () => [targetDocId],
          folderNameByDocId: () => new Map(),
          getCachedDetails: () =>
            new Map([
              [
                targetDocId,
                {
                  properties: [
                    {
                      path: 'Owner',
                      label: 'Owner',
                      depth: 0,
                      value: 'Ada',
                      type: 'string',
                    },
                  ],
                  sections: [
                    {
                      key: checklistId,
                      label: 'Checklist',
                      value: 'Buy oat milk',
                    },
                  ],
                  tables: [],
                },
              ],
            ]),
          searchGlobalReferences: async () => ({
            remoteHits: [],
            detailsByDocId: new Map(),
          }),
        },
        referenceValueResolver: async (_id, section) =>
          section === checklistId ? 'Buy oat milk' : '',
        onchange: () => {},
      })

      const para = await waitFor(() => {
        const element = container.querySelector<HTMLElement>(
          `[data-section-id="${textId}"] p`,
        )
        if (!element) throw new Error('paragraph missing')
        return element
      })
      const headingButton = await waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>(
          `[data-section-id="${headingSectionId}"] .heading-level-trigger`,
        )
        if (!button) throw new Error('heading trigger missing')
        return button
      })

      await userEvent.click(para)
      await userEvent.keyboard('$')
      await waitFor(() => {
        expect(document.querySelector('.reference-picker')).not.toBeNull()
      })

      await userEvent.keyboard('/')
      const search = document.querySelector<HTMLInputElement>(
        'input.reference-picker-search',
      )
      expect(search).not.toBeNull()
      expect(document.activeElement).toBe(search)
      expect(search?.value).toBe('')
      expect(para.textContent).toBe('$')
      expect(document.querySelector('.slash-picker')).toBeNull()

      await userEvent.keyboard('oat mlk')
      await waitFor(() => {
        expect(
          document.querySelector('.reference-picker-option.active')
            ?.textContent,
        ).toContain('Buy oat milk')
      })

      await userEvent.keyboard('{Tab}')
      await waitFor(() => {
        const chip = container.querySelector<HTMLElement>(
          `span[data-doc-ref="${targetDocId}"][data-doc-section="${checklistId}"]`,
        )
        expect(chip?.textContent).toBe('Buy oat milk')
        expect(document.querySelector('.reference-picker')).toBeNull()
      })

      await userEvent.keyboard('$100')
      await waitFor(() => {
        expect(document.querySelector('.reference-picker')).not.toBeNull()
      })
      await userEvent.keyboard('{Tab}')
      await waitFor(() => {
        expect(document.querySelector('.reference-picker')).toBeNull()
      })
      expect(document.activeElement).toBe(headingButton)

      await userEvent.click(para)
      await userEvent.keyboard('{End} $')
      await waitFor(() => {
        expect(document.querySelector('.reference-picker')).not.toBeNull()
      })
      headingButton.focus()
      await waitFor(() => {
        expect(document.querySelector('.reference-picker')).toBeNull()
      })
      expect(document.activeElement).toBe(headingButton)

      await userEvent.click(para)
      await userEvent.keyboard('{End} $')
      await waitFor(() => {
        expect(document.querySelector('.reference-picker')).not.toBeNull()
      })
      await userEvent.keyboard('{Shift>}{Tab}{/Shift}')
      await waitFor(() => {
        expect(document.querySelector('.reference-picker')).toBeNull()
      })
      expect(document.activeElement).toBe(beforeBtn)
    } finally {
      beforeBtn.remove()
    }
  })

  it('keeps Enter inside a bullet list item in collaborative flow mode (R2-3)', async () => {
    const pageId = '0190a000-0000-7000-8000-000000000880'
    const s1 = '0190a000-0000-7000-8000-000000000881'
    const s2 = '0190a000-0000-7000-8000-000000000884'
    const s3 = '0190a000-0000-7000-8000-000000000885'
    const doc = new WasmCrdtDocument()
    doc.declarePage(pageId)
    const awareness = new Awareness(doc)
    let sections: Array<{ id: string; type: 'text' | 'heading'; value: string }> =
      [{ id: s1, type: 'text', value: '<p></p>' }]
    let revision = 1
    const addedIds = [s2, s3]
    const onEnterAtEnd = vi.fn((afterId?: string) => {
      const nextId = addedIds.shift()
      if (!nextId) return
      const idx = sections.findIndex((entry) => entry.id === afterId)
      const insertAt = idx >= 0 ? idx + 1 : sections.length
      sections = [
        ...sections.slice(0, insertAt),
        { id: nextId, type: 'text', value: '' },
        ...sections.slice(insertAt),
      ]
      revision += 1
      void rendered.rerender({
        flowSections: sections,
        flowRevision: revision,
      })
      queueMicrotask(() => {
        const flow = rendered.container.querySelector<HTMLElement>(
          '[data-flow-editor]',
        )
        flow?.dispatchEvent(
          new CustomEvent('planrs-focus-section', {
            bubbles: true,
            detail: { id: nextId },
          }),
        )
      })
    })
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: sections,
      flowRevision: revision,
      collaboration: {
        doc,
        section: 'body',
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onEnterAtEnd,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    try {
      const editorEl = await waitFor(() => {
        const el = rendered.container.querySelector<
          HTMLElement & { editor: Editor }
        >('[data-flow-editor]')
        if (!el?.editor) throw new Error('editor missing')
        return el
      })
      const p1 = await waitFor(() => {
        const el = rendered.container.querySelector<HTMLElement>(
          `[data-section-id="${s1}"] p`,
        )
        if (!el) throw new Error('p1 missing')
        return el
      })
      await userEvent.click(p1)
      await userEvent.keyboard('### Heading Three{Enter}Body paragraph{Enter}')
      await waitFor(() => {
        expect(
          rendered.container.querySelector(`[data-section-id="${s3}"]`),
        ).not.toBeNull()
      })
      onEnterAtEnd.mockClear()
      await userEvent.keyboard('- Item 1{Enter}Item 2')
      await waitFor(() => {
        const section = rendered.container.querySelector(
          `[data-section-id="${s3}"]`,
        )
        expect(section?.textContent).toContain('Item 2')
      })
      const items = [
        ...rendered.container.querySelectorAll(
          `[data-section-id="${s3}"] ul > li > p`,
        ),
      ].map((el) => el.textContent)
      expect(onEnterAtEnd).not.toHaveBeenCalled()
      expect(items).toEqual(['Item 1', 'Item 2'])
      expect(editorEl.editor.getHTML()).toContain(
        '<ul><li><p>Item 1</p></li><li><p>Item 2</p></li></ul>',
      )
      const crdtJson = doc.rootPmDocJson('text:body')
      expect(crdtJson).toContain('"Item 1"')
      expect(crdtJson).toContain('"Item 2"')
      const parsed = JSON.parse(crdtJson) as { content?: Array<unknown> }
      const s3Json = JSON.stringify(parsed.content?.[2] ?? null)
      expect(s3Json).toContain('"type":"ul"')
      expect(s3Json.match(/"type":"li"/g)?.length).toBe(2)

      const snapshot = doc.encodeState()
      const reloadedDoc = new WasmCrdtDocument()
      const reloadedAwareness = new Awareness(reloadedDoc)
      reloadedDoc.loadSnapshot(snapshot)
      const reloaded = render(RichTextEditor, {
        value: '',
        flowSections: sections,
        collaboration: {
          doc: reloadedDoc,
          section: 'body',
          awareness: reloadedAwareness,
          user: { name: 'Alice', color: '#ff0000' },
        },
        onFlowSectionsChange: () => {},
        onchange: () => {},
      })
      try {
        await waitFor(() => {
          const persistedItems = [
            ...reloaded.container.querySelectorAll(
              `[data-section-id="${s3}"] ul > li > p`,
            ),
          ].map((el) => el.textContent)
          expect(persistedItems).toEqual(['Item 1', 'Item 2'])
        })
      } finally {
        reloaded.unmount()
        reloadedAwareness.destroy()
        disposeCrdtChannel(reloadedDoc)
        reloadedDoc.free()
      }
    } finally {
      rendered.unmount()
      awareness.destroy()
      disposeCrdtChannel(doc)
      doc.free()
    }
  })

  it('does not leave a leading ghost paragraph after heading Enter in collaborative flow mode (R2-2)', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000882'
    const s2 = '0190a000-0000-7000-8000-000000000883'
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    let sections: Array<{ id: string; type: 'text' | 'heading'; value: string }> =
      [{ id: s1, type: 'text', value: '<p></p>' }]
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: sections,
      flowRevision: 1,
      collaboration: {
        doc,
        section: 'body',
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onEnterAtEnd: (afterId?: string) => {
        if (afterId !== s1 || sections.some((entry) => entry.id === s2)) return
        sections = [...sections, { id: s2, type: 'text', value: '' }]
        void rendered.rerender({
          flowSections: sections,
          flowRevision: 2,
        })
        queueMicrotask(() => {
          const flow = rendered.container.querySelector<HTMLElement>(
            '[data-flow-editor]',
          )
          flow?.dispatchEvent(
            new CustomEvent('planrs-focus-section', {
              bubbles: true,
              detail: { id: s2 },
            }),
          )
        })
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    try {
      const p1 = await waitFor(() => {
        const el = rendered.container.querySelector<HTMLElement>(
          `[data-section-id="${s1}"] p`,
        )
        if (!el) throw new Error('p1 missing')
        return el
      })
      await userEvent.click(p1)
      await userEvent.keyboard('### Heading Three{Enter}Body paragraph')
      await waitFor(() => {
        expect(
          rendered.container.querySelector(`[data-section-id="${s2}"]`)
            ?.textContent,
        ).toContain('Body paragraph')
      })
      const h3 = rendered.container.querySelector(
        `[data-section-id="${s1}"] h3`,
      )
      expect(h3?.textContent).toBe('Heading Three')
      const s2Paragraphs = [
        ...rendered.container.querySelectorAll(`[data-section-id="${s2}"] p`),
      ].map((el) => el.textContent)
      expect(s2Paragraphs).toEqual(['Body paragraph'])
    } finally {
      rendered.unmount()
      awareness.destroy()
      disposeCrdtChannel(doc)
      doc.free()
    }
  })

  it('inserts hard-break lines within the same empty block when pressing Enter multiple times instead of creating extra empty blocks', async () => {
    const pageId = '0190a000-0000-7000-8000-000000000891'
    const s1 = '0190a000-0000-7000-8000-000000000892'
    const s2 = '0190a000-0000-7000-8000-000000000893'
    const s3 = '0190a000-0000-7000-8000-000000000894'
    const doc = new WasmCrdtDocument()
    doc.declarePage(pageId)
    const awareness = new Awareness(doc)
    let sections: Array<{ id: string; type: 'text' | 'heading'; value: string }> =
      [{ id: s1, type: 'text', value: '<p></p>' }]
    let revision = 1
    const addedIds = [s2, s3]
    const onEnterAtEnd = vi.fn((afterId?: string) => {
      const nextId = addedIds.shift()
      if (!nextId) return
      const idx = sections.findIndex((entry) => entry.id === afterId)
      const insertAt = idx >= 0 ? idx + 1 : sections.length
      sections = [
        ...sections.slice(0, insertAt),
        { id: nextId, type: 'text', value: '' },
        ...sections.slice(insertAt),
      ]
      revision += 1
      void rendered.rerender({
        flowSections: sections,
        flowRevision: revision,
      })
      queueMicrotask(() => {
        const flow = rendered.container.querySelector<HTMLElement>(
          '[data-flow-editor]',
        )
        flow?.dispatchEvent(
          new CustomEvent('planrs-focus-section', {
            bubbles: true,
            detail: { id: nextId },
          }),
        )
      })
    })
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: sections,
      flowRevision: revision,
      collaboration: {
        doc,
        section: 'body',
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onEnterAtEnd,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    try {
      const editorEl = await waitFor(() => {
        const el = rendered.container.querySelector<
          HTMLElement & { editor: Editor }
        >('[data-flow-editor]')
        if (!el?.editor) throw new Error('editor missing')
        return el
      })
      const p1 = await waitFor(() => {
        const el = rendered.container.querySelector<HTMLElement>(
          `[data-section-id="${s1}"] p`,
        )
        if (!el) throw new Error('p1 missing')
        return el
      })
      await userEvent.click(p1)
      await userEvent.keyboard('Hello{Enter}')
      const p2 = await waitFor(() => {
        const el = rendered.container.querySelector<HTMLElement>(
          `[data-section-id="${s2}"] p`,
        )
        if (!el) throw new Error('p2 missing')
        return el
      })
      expect(onEnterAtEnd).toHaveBeenCalledTimes(1)
      expect(onEnterAtEnd).toHaveBeenCalledWith(s1)
      const view = editorEl.editor.view
      const lineOneTop = view.coordsAtPos(view.state.selection.head).top

      await userEvent.keyboard('{Enter}{Enter}')
      await waitFor(() => {
        expect(
          p2.querySelectorAll('br:not(.ProseMirror-trailingBreak)'),
        ).toHaveLength(2)
      })
      expect(onEnterAtEnd).toHaveBeenCalledTimes(1)
      expect(
        rendered.container.querySelector(`[data-section-id="${s3}"]`),
      ).toBeNull()
      const lineThreeTop = view.coordsAtPos(view.state.selection.head).top
      expect(lineThreeTop).toBeGreaterThan(lineOneTop + 20)

      await userEvent.keyboard('World')
      await waitFor(() => {
        expect(p2.textContent).toBe('World')
        expect(
          p2.querySelectorAll('br:not(.ProseMirror-trailingBreak)'),
        ).toHaveLength(2)
      })
      expect(editorEl.editor.getHTML()).toContain('<p><br><br>World</p>')

      await userEvent.keyboard('{Enter}')
      await waitFor(() => {
        expect(
          rendered.container.querySelector(`[data-section-id="${s3}"]`),
        ).not.toBeNull()
      })
      expect(onEnterAtEnd).toHaveBeenCalledTimes(2)
      expect(onEnterAtEnd).toHaveBeenLastCalledWith(s2)

      await userEvent.keyboard('{Enter}{Enter}')
      const p3 = rendered.container.querySelector<HTMLElement>(
        `[data-section-id="${s3}"] p`,
      )
      await waitFor(() => {
        expect(
          p3?.querySelectorAll('br:not(.ProseMirror-trailingBreak)'),
        ).toHaveLength(2)
      })

      const snapshot = doc.encodeState()
      const reloadedDoc = new WasmCrdtDocument()
      const reloadedAwareness = new Awareness(reloadedDoc)
      reloadedDoc.loadSnapshot(snapshot)
      const reloaded = render(RichTextEditor, {
        value: '',
        flowSections: sections,
        collaboration: {
          doc: reloadedDoc,
          section: 'body',
          awareness: reloadedAwareness,
          user: { name: 'Alice', color: '#ff0000' },
        },
        onFlowSectionsChange: () => {},
        onchange: () => {},
      })
      try {
        await waitFor(() => {
          const reloadedP2 = reloaded.container.querySelector<HTMLElement>(
            `[data-section-id="${s2}"] p`,
          )
          const reloadedP3 = reloaded.container.querySelector<HTMLElement>(
            `[data-section-id="${s3}"] p`,
          )
          expect(reloadedP2?.textContent).toBe('World')
          expect(
            reloadedP2?.querySelectorAll('br:not(.ProseMirror-trailingBreak)'),
          ).toHaveLength(2)
          expect(
            reloadedP3?.querySelectorAll('br:not(.ProseMirror-trailingBreak)'),
          ).toHaveLength(2)
        })
      } finally {
        reloaded.unmount()
        reloadedAwareness.destroy()
        disposeCrdtChannel(reloadedDoc)
        reloadedDoc.free()
      }
    } finally {
      rendered.unmount()
      awareness.destroy()
      disposeCrdtChannel(doc)
      doc.free()
    }
  })

  it('splits an empty inline heading into a paragraph inside the same block on Enter instead of creating a duplicate empty block', async () => {
    const s1 = '0190a000-0000-7000-8000-000000000895'
    const onEnterAtEnd = vi.fn()
    const { container } = render(RichTextEditor, {
      value: '',
      flowSections: [{ id: s1, type: 'text', value: '<p></p>' }],
      onEnterAtEnd,
      onchange: () => {},
    })
    const p1 = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-section-id="${s1}"] p`,
      )
      if (!el) throw new Error('p1 missing')
      return el
    })
    await userEvent.click(p1)
    await userEvent.keyboard('## ')
    await waitFor(() => {
      expect(container.querySelector(`[data-section-id="${s1}"] h2`)).not.toBeNull()
    })
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      expect(container.querySelector(`[data-section-id="${s1}"] p`)).not.toBeNull()
    })
    expect(onEnterAtEnd).not.toHaveBeenCalled()
    await userEvent.keyboard('{Enter}After')
    await waitFor(() => {
      const para = container.querySelector(`[data-section-id="${s1}"] p`)
      expect(para?.textContent).toBe('After')
      expect(
        para?.querySelectorAll('br:not(.ProseMirror-trailingBreak)'),
      ).toHaveLength(1)
    })
    expect(onEnterAtEnd).not.toHaveBeenCalled()
  })
})
