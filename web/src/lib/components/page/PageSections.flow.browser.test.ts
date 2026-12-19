import { render, waitFor } from '@testing-library/svelte'
import type { PmEditor as Editor } from '@/lib/editor/pmEditor'
import { describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import { sectionIdAt } from '@/lib/editor/virtualSections'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import NewPageFlowHarness from '@/test/NewPageFlowHarness.svelte'
import { WasmCrdtDocument } from '@/lib/api/wasm'
import { Awareness } from '@/lib/collab/collabAwareness'
import { disposeCrdtChannel } from '@/lib/collab/crdtBus'
import { useTestClipboard } from '@/test/clipboard'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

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
  it('mirrors a heading change into the section save while collaborating', async () => {
    const onScheduleSectionSave = vi.fn()
    render(PageSectionsHarness, {
      sections: [textA],
      newSectionAfterKey: null,
      collabDoc: {} as never,
      onScheduleSectionSave,
    })

    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    const paragraph = editor.querySelector<HTMLElement>('p')
    if (!paragraph) throw new Error('paragraph missing')
    await waitFor(() => expect(paragraph.textContent).toContain('Before'))

    editor.focus()
    const text = paragraph.firstChild
    if (!text) throw new Error('text missing')
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 6)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))

    const heading = await waitFor(() => {
      const button = document.body.querySelector<HTMLElement>(
        ':scope > .rich-text-toolbar [aria-label="Heading 1"]',
      )
      if (!button) throw new Error('heading button missing')
      return button
    })
    await userEvent.click(heading)
    await waitFor(() =>
      expect(editor.querySelector('h1')?.textContent).toContain('Before'),
    )
    await waitFor(() => expect(onScheduleSectionSave).toHaveBeenCalled())
    const latest = onScheduleSectionSave.mock.calls.at(-1)
    expect(latest?.[0]).toBe(textA.id)
    expect(latest?.[1]).toContain('<h1>Before')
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
    const trigger = headingElement.querySelector<HTMLButtonElement>(
      '.heading-level-trigger',
    )
    const h3 = headingElement.querySelector<HTMLButtonElement>(
      '.heading-level-options button[data-level="3"]',
    )
    if (!trigger || !h3) throw new Error('level menu missing')
    await userEvent.click(headingElement)
    await userEvent.click(trigger)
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
    window.getSelection()?.removeAllRanges()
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
    const testClipboard = useTestClipboard()
    let copied = ''
    try {
      await userEvent.copy()
      await waitFor(() => expect(testClipboard.written()).not.toBeNull())
      copied = testClipboard.written()?.getData('text/plain') ?? ''
    } finally {
      testClipboard.restore()
    }
    expect(copied).toContain('Reference Label')
    expect(copied).toContain('Neighbor heading text')
  })
  it('falls back to per-section editors while rearranging', async () => {
    const props = {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    }
    const { rerender } = render(PageSectionsHarness, props)
    await waitFor(() =>
      expect(document.querySelector('[data-flow-editor]')).not.toBeNull(),
    )
    await rerender({ ...props, pageReorderMode: true })

    await waitFor(() =>
      expect(
        document.querySelector<HTMLInputElement>('.heading-input'),
      ).not.toBeNull(),
    )
    expect(document.querySelector('[data-flow-editor]')).toBeNull()
  })
  it('renders a reactive checklist without putting its content in the page document', async () => {
    const checklist: PageSectionEntry = {
      id: trySectionId(
        '0190a000-0000-7000-8000-000000000204',
      ) as PageSectionEntry['id'],
      type: 'checklist',
    }
    const item: ChecklistItemState = {
      key: 'checklist:0',
      index: 0,
      indent: 0,
      targetId: documentId(referenceId),
      mapping: { label: 'title', done: 'done' },
      values: {},
      labelIsProperty: false,
      label: '<p>Original checklist label</p>',
      done: false,
      loaded: true,
      status: 'live',
    }
    const props = {
      sections: [textA, checklist, heading, textB],
      newSectionAfterKey: null,
      checklistSupported: true,
      checklistItems: [item],
    }
    const { container, rerender } = render(PageSectionsHarness, props)

    await waitFor(() =>
      expect(document.querySelectorAll('[data-flow-editor]')).toHaveLength(1),
    )
    const root = container.querySelector<HTMLElement & { editor: Editor }>(
      '[data-flow-editor]',
    )
    if (!root) throw new Error('Page editor missing')
    const widget = root.querySelector(`[data-page-section="${checklist.id}"]`)
    expect(widget?.closest('[data-section-widget-frame]')).toHaveAttribute(
      'contenteditable',
      'false',
    )
    expect(
      [...root.querySelectorAll('[data-page-section]')].map((section) =>
        section.getAttribute('data-page-section'),
      ),
    ).toEqual(props.sections.map((section) => section.id))
    await waitFor(() =>
      expect(widget?.querySelector('.rich-text-content')).toHaveTextContent(
        'Original checklist label',
      ),
    )
    const before = root.editor.state.doc
    expect(before.child(1).toJSON()).toEqual({
      type: 'widget',
      attrs: { id: checklist.id, kind: 'checklist' },
    })
    const next = `${item.targetId.slice(0, -4)}9999` as typeof item.targetId
    await rerender({
      ...props,
      checklistItems: [
        {
          ...item,
          key: `checklist:${next}`,
          targetId: next,
          label: '<p>Updated checklist label</p>',
        },
      ],
    })
    await waitFor(() =>
      expect(widget?.querySelector('.rich-text-content')).toHaveTextContent(
        'Updated checklist label',
      ),
    )
    expect(root.editor.state.doc).toBe(before)

    root.editor.view.focus()
    await rerender({
      ...props,
      sections: [
        textA,
        checklist,
        emptyText,
        heading,
        { ...textB, value: '<p>Updated tail</p>' },
      ],
    })
    await waitFor(() =>
      expect(
        root.querySelector(`[data-page-section="${emptyText.id}"]`),
      ).not.toBeNull(),
    )
    expect(root.querySelector(`[data-page-section="${checklist.id}"]`)).toBe(
      widget,
    )
    expect(
      root.querySelector(`[data-page-section="${textB.id}"]`),
    ).toHaveTextContent('Updated tail')
  })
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
  it('waits for the page collaboration before mounting the body', () => {
    render(PageSectionsHarness, {
      sections: [textA],
      newSectionAfterKey: null,
      awaitCollaboration: true,
      collabDoc: null as never,
    })
    expect(document.querySelector('[data-flow-editor]')).toBeNull()
    expect(document.querySelector('.rich-text-loading')).not.toBeNull()
  })
  it('avoids per-section chrome mounts and defers below-the-fold flow sections', async () => {
    const sections: PageSectionEntry[] = Array.from({ length: 20 }, (_, i) => {
      const hex = (0x900 + i).toString(16).padStart(12, '0')
      const id = trySectionId(
        `0190a000-0000-7000-8000-${hex}`,
      ) as PageSectionEntry['id']
      if (i % 5 === 0) {
        return { id, type: 'heading', level: 2, value: `Heading ${i}` }
      }
      return { id, type: 'text', value: `<p>Section ${i}</p>` }
    })
    const { unmount } = render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      pageCanWrite: true,
    })
    await waitFor(() => {
      expect(document.querySelectorAll('.flow-section')).toHaveLength(20)
    })
    expect(document.querySelectorAll('[data-section-host]')).toHaveLength(0)
    const flowSections = document.querySelectorAll<HTMLElement>('.flow-section')
    expect(getComputedStyle(flowSections[0] as HTMLElement).contentVisibility).toBe(
      'visible',
    )
    expect(getComputedStyle(flowSections[16] as HTMLElement).contentVisibility).toBe(
      'auto',
    )

    unmount()
    render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      pageCanWrite: false,
    })
    await waitFor(() => {
      expect(document.querySelectorAll('.flow-section')).toHaveLength(20)
    })
    expect(document.querySelectorAll('.heading-level-menu')).toHaveLength(0)
  })
  it('places the caret at the end of a heading when clicking the right side of a flow heading on first focus', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [heading, textB],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('flow editor missing')
      return element
    })
    const headingSection = editor.querySelector<HTMLElement>(
      `[data-section-id="${heading.id}"]`,
    )
    const headingText = headingSection?.querySelector('h2')?.firstChild
    const levelMenu = headingSection?.querySelector<HTMLElement>(
      '.heading-level-menu',
    )
    if (!headingSection || !(headingText instanceof Text) || !levelMenu) {
      throw new Error('heading elements missing')
    }
    expect(document.activeElement).not.toBe(editor)

    const menuRect = levelMenu.getBoundingClientRect()
    const clickX = menuRect.left + menuRect.width / 2
    const clickY = menuRect.top + 4
    levelMenu.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
        clientX: clickX,
        clientY: clickY,
      }),
    )
    levelMenu.dispatchEvent(
      new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: clickX,
        clientY: clickY,
      }),
    )
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
        clientX: clickX,
        clientY: clickY,
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 60))

    const expectedEnd = editor.editor.view.posAtDOM(
      headingText,
      headingText.data.length,
    )
    expect(editor.editor.state.selection.from).toBe(expectedEnd)
    expect(editor.editor.state.selection.to).toBe(expectedEnd)
  })
  it('places the caret in the nearest block at the clicked column across the gap between heading and paragraph', async () => {
    const introId = trySectionId(
      '0190a000-0000-7000-8000-000000000281',
    ) as PageSectionEntry['id']
    const sharingId = trySectionId(
      '0190a000-0000-7000-8000-000000000282',
    ) as PageSectionEntry['id']
    const resourcesId = trySectionId(
      '0190a000-0000-7000-8000-000000000283',
    ) as PageSectionEntry['id']
    const { container } = render(PageSectionsHarness, {
      sections: [
        {
          id: introId,
          type: 'heading',
          level: 2,
          value: 'Welcome to the planrs demo',
        },
        {
          id: sharingId,
          type: 'heading',
          level: 2,
          value: 'Sharing model',
        },
        {
          id: resourcesId,
          type: 'text',
          value:
            '<p>The <strong>Resources</strong> folder is shared with anyone who has the link. Everything else is workspace-only.</p>',
        },
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('flow editor missing')
      return element
    })
    const headingEl = editor.querySelector<HTMLElement>(
      `[data-section-id="${sharingId}"] h2`,
    )
    const paragraphEl = editor.querySelector<HTMLElement>(
      `[data-section-id="${resourcesId}"] p`,
    )
    const bridge = container.querySelector<HTMLElement>(
      '.page-selection-bridge',
    )
    if (!headingEl || !paragraphEl || !bridge) {
      throw new Error('sections missing')
    }
    const h2Rect = headingEl.getBoundingClientRect()
    const pRect = paragraphEl.getBoundingClientRect()
    const view = editor.editor.view
    const viewInput = (
      view as unknown as { input: { lastClick: { time: number } } }
    ).input
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))

    for (const column of [
      { name: 'mid', x: Math.round(pRect.left + 60) },
      { name: 'past', x: Math.round(pRect.left + 200) },
    ]) {
      for (
        let y = Math.floor(h2Rect.bottom);
        y <= Math.ceil(pRect.top) + 3;
        y += 1
      ) {
        editor.blur()
        window.getSelection()?.removeAllRanges()
        viewInput.lastClick.time = 0
        await frame()
        await userEvent.pointer([
          {
            target: document.documentElement,
            coords: { x: column.x, y },
            keys: '[MouseLeft>]',
          },
          {
            target: document.documentElement,
            coords: { x: column.x, y },
            keys: '[/MouseLeft]',
          },
        ])
        await frame()
        await frame()
        await new Promise((resolve) => setTimeout(resolve, 10))
        const selection = view.state.selection
        const sectionId = sectionIdAt(view.state.doc, selection.from)
        expect([sharingId, resourcesId]).toContain(sectionId)
        expect(selection.$from.parentOffset).toBeGreaterThan(0)
        if (column.name === 'mid' && sectionId === sharingId) {
          expect(selection.$from.parentOffset).toBeLessThan(
            'Sharing model'.length,
          )
        }
        expect(bridge.hasAttribute('data-selection-bridge')).toBe(false)
      }
    }

    const warnSpy = vi.spyOn(console, 'warn')
    try {
      const x = Math.round(pRect.left + 180)
      for (
        let y = Math.floor(h2Rect.bottom);
        y <= Math.ceil(pRect.top) + 2;
        y += 1
      ) {
        editor.blur()
        window.getSelection()?.removeAllRanges()
        viewInput.lastClick.time = 0
        await frame()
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
        await frame()
        await frame()
        const selection = view.state.selection
        expect(selection.$from.depth).toBeGreaterThan(0)
        expect([sharingId, resourcesId]).toContain(
          sectionIdAt(view.state.doc, selection.from),
        )
      }
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }

    const frameBox = window.frameElement?.getBoundingClientRect()
    const scale =
      frameBox && window.innerWidth > 0 ? frameBox.width / window.innerWidth : 1
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const touchX = Math.round(pRect.left + 180)
    const gapY = Math.round((h2Rect.bottom + pRect.top) / 2)
    for (const y of [gapY, Math.floor(pRect.top)]) {
      editor.blur()
      window.getSelection()?.removeAllRanges()
      await frame()
      const px = (frameBox?.left ?? 0) + touchX * scale
      const py = (frameBox?.top ?? 0) + y * scale
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: px, y: py, id: 1 }],
      })
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await frame()
      await frame()
      await new Promise((resolve) => setTimeout(resolve, 40))
      const selection = view.state.selection
      expect([sharingId, resourcesId]).toContain(
        sectionIdAt(view.state.doc, selection.from),
      )
      expect(selection.$from.parentOffset).toBeGreaterThan(0)
      expect(bridge.hasAttribute('data-selection-bridge')).toBe(false)
      expect(bridge.getAttribute('contenteditable')).toBeNull()
    }
  })

  it('keeps an empty trailing block when moving focus away or blurring the document', async () => {
    const firstId = trySectionId(
      '0190a000-0000-7000-8000-000000000841',
    ) as PageSectionEntry['id']
    const emptyId = trySectionId(
      '0190a000-0000-7000-8000-000000000842',
    ) as PageSectionEntry['id']
    const { container } = render(PageSectionsHarness, {
      sections: [
        { id: firstId, type: 'text', value: '<p>Keep me</p>' },
        { id: emptyId, type: 'text', value: '' },
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })
    const editor = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor: Editor }>(
        '[data-flow-editor]',
      )
      if (!element?.editor) throw new Error('flow editor missing')
      return element
    })
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2),
    )

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: emptyId, atEnd: true },
      }),
    )
    await waitFor(() =>
      expect(
        sectionIdAt(editor.editor.state.doc, editor.editor.state.selection.from),
      ).toBe(emptyId),
    )

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: firstId, atEnd: true },
      }),
    )
    await waitFor(() =>
      expect(
        sectionIdAt(editor.editor.state.doc, editor.editor.state.selection.from),
      ).toBe(firstId),
    )

    editor.blur()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
    expect(editor.querySelector(`[data-section-id="${emptyId}"]`)).not.toBeNull()
  })

  it('reproduces new-page title Enter -> heading -> body -> bullet list without ghost paragraphs (R2-2 & R2-3)', async () => {
    const firstId = trySectionId(
      '0190a000-0000-7000-8000-000000000891',
    ) as PageSectionEntry['id']
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const initialSections: PageSectionEntry[] = [
      { id: firstId, type: 'text', value: '' },
    ]
    doc.setPageBlocks(JSON.stringify(initialSections))

    const rendered = render(NewPageFlowHarness, {
      doc,
      awareness,
      initialSections,
    })
    try {
      const editor = await waitFor(() => {
        const element = rendered.container.querySelector<
          HTMLElement & { editor: Editor }
        >('[data-flow-editor]')
        if (!element?.editor) throw new Error('flow editor missing')
        return element
      })
      const titleInput = rendered.container.querySelector<HTMLInputElement>(
        '.page-title-input',
      )
      if (!titleInput) throw new Error('title missing')

      titleInput.focus()
      titleInput.setSelectionRange(3, titleInput.value.length)
      await new Promise((resolve) => setTimeout(resolve, 450))
      const session = cdp() as unknown as {
        send: (method: string, params: Record<string, unknown>) => Promise<void>
      }
      const pressCdpEnter = async () => {
        await session.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        })
        await session.send('Input.dispatchKeyEvent', {
          type: 'char',
          text: '\r',
          unmodifiedText: '\r',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
        })
        await session.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
        })
      }
      await userEvent.keyboard('R3 Editor')
      await pressCdpEnter()
      await new Promise((resolve) => setTimeout(resolve, 80))
      await userEvent.keyboard('### Heading Three')
      await pressCdpEnter()
      await new Promise((resolve) => setTimeout(resolve, 80))
      await userEvent.keyboard('Body paragraph')
      await pressCdpEnter()
      await new Promise((resolve) => setTimeout(resolve, 80))
      await userEvent.keyboard('- Item 1')
      await pressCdpEnter()
      await userEvent.keyboard('Item 2')
      await pressCdpEnter()
      await new Promise((resolve) => setTimeout(resolve, 120))

      const sectionHtml = [
        ...editor.querySelectorAll<HTMLElement>('[data-section-id]'),
      ].map((el) => ({
        id: el.dataset.sectionId,
        html: el.querySelector('.rich-text-section, .heading-input')?.innerHTML,
      }))
      expect(sectionHtml).toHaveLength(3)
      expect(sectionHtml[0]?.html).toBe('<h3>Heading Three</h3>')
      expect(sectionHtml[1]?.html).toBe('<p>Body paragraph</p>')
      expect(sectionHtml[2]?.html).not.toMatch(/^<p><br[^>]*><\/p>/)
      expect(sectionHtml[2]?.html).toContain('<li><p>Item 1</p></li>')
      expect(sectionHtml[2]?.html).toContain('<li><p>Item 2</p></li>')
    } finally {
      rendered.unmount()
      awareness.destroy()
      disposeCrdtChannel(doc)
      doc.free()
    }
  })
})
