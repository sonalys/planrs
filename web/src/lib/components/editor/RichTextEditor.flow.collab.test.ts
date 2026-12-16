import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { Snippet } from 'svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from '@/lib/collab/collabAwareness'
import type { PmEditor as Editor } from '@/lib/editor/pmEditor'
import {
  applyRemoteCrdtUpdate,
  onCrdtLocalUpdate,
} from '@/lib/collab/crdtBus'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import type { FlowSectionInput } from '@/lib/editor/virtualSections'
import RichTextEditor from './RichTextEditor.svelte'

async function renderSeeded(
  props: Parameters<typeof render<typeof RichTextEditor>>[1],
): Promise<ReturnType<typeof render<typeof RichTextEditor>>> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const rendered = render(RichTextEditor, props)
    await vi.advanceTimersByTimeAsync(400)
    return rendered
  } finally {
    vi.useRealTimers()
  }
}

describe('RichTextEditor flow collaboration', () => {
  beforeAll(() => initWasm())

  it('seeds one run fragment from the per-section values', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    await renderSeeded({
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000101',
          type: 'text',
          value: '<p>Seeded text</p>',
        },
        {
          id: '0190a000-0000-7000-8000-000000000102',
          type: 'heading',
          value: 'Seeded heading',
          level: 2,
        },
      ],
      collaboration: {
        doc,
        section: 'flow:0190a000-0000-7000-8000-000000000101',
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(
      () => {
        expect(editor).toHaveTextContent('Seeded text')
        expect(editor).toHaveTextContent('Seeded heading')
      },
      { timeout: 2000 },
    )
    expect(
      doc.rootHasContent(
        richTextRoot('flow:0190a000-0000-7000-8000-000000000101'),
      ),
    ).toBe(true)
    expect(
      doc.rootHasContent(richTextRoot('0190a000-0000-7000-8000-000000000101')),
    ).toBe(false)
    doc.free()
  })
  it('keeps the seeded content when undo is pressed on a page just opened', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000111'
    await renderSeeded({
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000111',
          type: 'text',
          value: '<p>Seeded text</p>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Seeded text'), {
      timeout: 2000,
    })

    editor.focus()
    await userEvent.keyboard('{Control>}z{/Control}')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(editor).toHaveTextContent('Seeded text')
    expect(doc.rootHasContent(richTextRoot(section))).toBe(true)
    doc.free()
  })
  it('seeds a page containing an opaque widget section', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = PAGE_BODY_ROOT
    await renderSeeded({
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000111',
          type: 'text',
          value: '<p>Before the widget</p>',
        },
        {
          id: '0190a000-0000-7000-8000-000000000112',
          type: 'widget',
          widget: 'checklist',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      sectionContext: {
        widget: (() => {}) as unknown as Snippet<[string]>,
        draft: (() => {}) as unknown as Snippet<[string]>,
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Before the widget'), {
      timeout: 2000,
    })
    await waitFor(() => {
      expect(doc.rootPmDocJson(richTextRoot(section))).toContain('"type":"widget"')
    })
    doc.free()
  })
  it('opens a page whose sections are stored, starting with a widget, without a selection warning', async () => {
    const doc = new WasmCrdtDocument()
    const section = PAGE_BODY_ROOT
    const props = () => ({
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000121',
          type: 'widget' as const,
          widget: 'checklist',
        },
        {
          id: '0190a000-0000-7000-8000-000000000122',
          type: 'text' as const,
          value: '<p>After the widget</p>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness: new Awareness(doc),
        user: { name: 'Alice', color: '#ff0000' },
      },
      sectionContext: {
        widget: (() => {}) as unknown as Snippet<[string]>,
        draft: (() => {}) as unknown as Snippet<[string]>,
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const seeded = await renderSeeded(props())
    await waitFor(
      () => expect(doc.rootHasContent(richTextRoot(section))).toBe(true),
      { timeout: 2000 },
    )
    seeded.unmount()

    const warn = vi.spyOn(console, 'warn')
    try {
      render(RichTextEditor, props())
      const editor = await screen.findByRole('textbox', { name: 'Rich text' })
      await waitFor(
        () => expect(editor).toHaveTextContent('After the widget'),
        {
          timeout: 2000,
        },
      )
      const warned = warn.mock.calls.filter((call) =>
        String(call[0]).includes('TextSelection endpoint'),
      )
      expect(warned).toEqual([])
    } finally {
      warn.mockRestore()
    }
    doc.free()
  })
  it('keeps a native heading stored in a text section', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000103'
    await renderSeeded({
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000103',
          type: 'text',
          value: '<h1>Stored heading</h1>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(
      () =>
        expect(editor.querySelector('h1')?.textContent).toBe('Stored heading'),
      { timeout: 2000 },
    )
    const pm = JSON.parse(doc.rootPmDocJson(richTextRoot(section))) as {
      content?: Array<{
        content?: Array<{
          type?: string
          attrs?: { level?: number }
          content?: Array<{ text?: string }>
        }>
      }>
    }
    expect(pm.content?.[0]?.content?.[0]).toMatchObject({
      type: 'h',
      attrs: { level: 1 },
      content: [{ text: 'Stored heading' }],
    })
    doc.free()
  })
  it('writes an App-driven section insertion back into the run fragment', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000301'
    const base = [
      {
        id: '0190a000-0000-7000-8000-000000000301',
        type: 'text' as const,
        value: '<p>First section</p>',
      },
    ]
    const rendered = await renderSeeded({
      value: '',
      flowSections: base,
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('First section'), {
      timeout: 2000,
    })

    await rendered.rerender({
      value: '',
      flowSections: [
        ...base,
        {
          id: '0190a000-0000-7000-8000-000000000302',
          type: 'text' as const,
          value: '<p>Added section</p>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await waitFor(() => {
      expect(editor).toHaveTextContent('Added section')
      expect(doc.rootPmDocJson(richTextRoot(section))).toContain(
        'Added section',
      )
    })
    doc.free()
  })

  it('prunes a section the app removed without losing the caret', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000401'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000401',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const drop = {
      id: '0190a000-0000-7000-8000-000000000402',
      type: 'text' as const,
      value: '<p>Drop me</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = await renderSeeded({
      value: '',
      flowSections: [keep, drop],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Drop me'), {
      timeout: 2000,
    })

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: keep.id, atEnd: true },
      }),
    )
    await waitFor(() =>
      expect(window.getSelection()?.anchorNode?.textContent).toContain(
        'Keep me',
      ),
    )

    await rendered.rerender({
      value: '',
      flowSections: [keep],
      flowRevision: 1,
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await waitFor(() => {
      expect(editor).not.toHaveTextContent('Drop me')
      expect(doc.rootPmDocJson(richTextRoot(section))).not.toContain('Drop me')
      expect(window.getSelection()?.anchorNode?.textContent).toContain(
        'Keep me',
      )
    })
    doc.free()
  })

  it('drops an empty virtual section without waiting for a revision', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000501'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000501',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const empty = {
      id: '0190a000-0000-7000-8000-000000000502',
      type: 'text' as const,
      value: '',
    }
    const tail = {
      id: '0190a000-0000-7000-8000-000000000503',
      type: 'text' as const,
      value: '<p>Tail section</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = await renderSeeded({
      value: '',
      flowSections: [keep, empty, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Tail section'), {
      timeout: 2000,
    })
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(3)

    await rendered.rerender({
      value: '',
      flowSections: [keep, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await waitFor(() => {
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
      expect(doc.rootPmDocJson(richTextRoot(section))).not.toContain(empty.id)
      expect(doc.rootPmDocJson(richTextRoot(section))).toContain(tail.id)
    })
    doc.free()
  })

  it('keeps an unknown non-empty section until the app is authoritative', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000601'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000601',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const remote = {
      id: '0190a000-0000-7000-8000-000000000602',
      type: 'text' as const,
      value: '<p>Remote insertion</p>',
    }
    const tail = {
      id: '0190a000-0000-7000-8000-000000000603',
      type: 'text' as const,
      value: '<p>Tail section</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = await renderSeeded({
      value: '',
      flowSections: [keep, remote, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Remote insertion'), {
      timeout: 2000,
    })

    await rendered.rerender({
      value: '',
      flowSections: [keep, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(editor).toHaveTextContent('Remote insertion')
    expect(doc.rootPmDocJson(richTextRoot(section))).toContain(remote.id)
    doc.free()
  })

  it('does not resurrect a pruned empty section on undo', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000611'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000611',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const empty = {
      id: '0190a000-0000-7000-8000-000000000612',
      type: 'text' as const,
      value: '',
    }
    const tail = {
      id: '0190a000-0000-7000-8000-000000000613',
      type: 'text' as const,
      value: '<p>Tail section</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = await renderSeeded({
      value: '',
      flowSections: [keep, empty, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Tail section'), {
      timeout: 2000,
    })
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000)
    try {
      await userEvent.click(editor)
      await userEvent.keyboard('x')
      await waitFor(() => expect(editor.textContent).toContain('x'))
    } finally {
      nowSpy.mockRestore()
    }

    await rendered.rerender({
      value: '',
      flowSections: [keep, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2),
    )

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(editor.textContent).not.toContain('x'))
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
    expect(editor).toHaveTextContent('Keep me')
    expect(doc.rootPmDocJson(richTextRoot(section))).not.toContain(empty.id)
    doc.free()
  })

  it('does not loop claimSeedToken when the server echoes updates during the seed window', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const section = PAGE_BODY_ROOT
    const first: FlowSectionInput = {
      id: 'sec-echo-1',
      type: 'text',
      value: '<p>Seeded after echo</p>',
    }
    const widget: FlowSectionInput = {
      id: 'sec-echo-widget',
      type: 'widget',
      widget: 'checklist',
    }
    const seedUpdates: Uint8Array[] = []
    const unsub = onCrdtLocalUpdate(doc, (update, meta) => {
      if (meta.origin === 'seed') {
        seedUpdates.push(update)
        queueMicrotask(() => {
          applyRemoteCrdtUpdate(doc, update)
        })
      }
    })
    try {
      await renderSeeded({
        value: '',
        flowSections: [first, widget],
        collaboration: {
          doc,
          section,
          awareness,
          user: { name: 'Alice', color: '#ff0000' },
        },
        sectionContext: {
          widget: (() => {}) as unknown as Snippet<[string]>,
          draft: (() => {}) as unknown as Snippet<[string]>,
        },
        onFlowSectionsChange: () => {},
        onchange: () => {},
      })
      const editor = await screen.findByRole('textbox', { name: 'Rich text' })
      await waitFor(() => expect(editor).toHaveTextContent('Seeded after echo'), {
        timeout: 2000,
      })
      expect(doc.isSectionSeeded(section)).toBe(true)
      expect(seedUpdates.length).toBeLessThanOrEqual(2)
      expect(
        editor.querySelectorAll('[data-section-id], [data-section-widget-frame]'),
      ).toHaveLength(2)
    } finally {
      unsub()
      doc.free()
    }
  })

  it('ignores local-only awareness updates in the collaboration cursor plugin while still handling remote updates', async () => {
    const doc = new WasmCrdtDocument()
    const remoteDoc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const remoteAwareness = new Awareness(remoteDoc)
    const section = 'flow:0190a000-0000-7000-8000-000000000771'
    try {
      await renderSeeded({
        value: '',
        flowSections: [
          {
            id: '0190a000-0000-7000-8000-000000000771',
            type: 'text',
            value: '<h2>Heading</h2><p>Body</p>',
          },
        ],
        collaboration: {
          doc,
          section,
          awareness,
          user: { name: 'Alice', color: '#ff0000' },
        },
        onFlowSectionsChange: () => {},
        onchange: () => {},
      })
      const editor = (await screen.findByRole('textbox', {
        name: 'Rich text',
      })) as HTMLElement & { editor?: Editor }
      await waitFor(() => expect(editor).toHaveTextContent('Heading'), {
        timeout: 2000,
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const view = editor.editor?.view
      if (!view) throw new Error('editor view missing')

      const dispatchSpy = vi.spyOn(view, 'dispatch')
      awareness.setLocalStateField('focus', { section })
      expect(dispatchSpy).not.toHaveBeenCalled()

      remoteAwareness.setLocalState({
        user: { name: 'Bob', color: '#00aa88' },
      })
      const update = encodeAwarenessUpdate(remoteAwareness, [
        remoteAwareness.clientID,
      ])
      applyAwarenessUpdate(awareness, update, 'remote')
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
      dispatchSpy.mockRestore()
    } finally {
      remoteAwareness.destroy()
      awareness.destroy()
      remoteDoc.free()
      doc.free()
    }
  })
})
