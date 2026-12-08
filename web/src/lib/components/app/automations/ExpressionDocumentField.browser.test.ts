import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { cleanup, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { userEvent } from 'vitest/browser'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ExpressionPmNode, expressionXmlFromPm, initWasm } from '@/lib/api/wasm'
import type { PageVariable } from '@/lib/models/automations/automations'
import { userId } from '@/lib/models/ids'
import vectorsText from '../../../../../../crates/planrs-automation/tests/document-vectors.json?raw'
import ExpressionDocumentField from './ExpressionDocumentField.svelte'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'

/*
 * DR-0074 decisions 3 and 7 (package E3) in Chromium: what jsdom cannot
 * do. Every document of the shared vectors (`crates/planrs-automation/
 * tests/document-vectors.json`) is drawn with each node at the position the
 * core's span map gives it, by its current name and never its ids; text
 * typed that spells a user is lifted at its `)` and undone in one step with
 * it (FR-AUTO-214); real paste events import Rhai (FR-AUTO-209), keep a
 * copied fragment's nodes and their page (FR-AUTO-219), and refuse a
 * character XML forbids (FR-AUTO-220); a problem's mark is a line, never
 * colour alone, on text, on a node, and at the end (FR-AUTO-210).
 */

interface GenerationVector {
  name: string
  item: string | null
  xml: string
  nodes: { kind: string; position: number }[]
  problems: { kind: string; from: number; to: number }[]
}

const vectors = JSON.parse(vectorsText) as { generation: GenerationVector[] }

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const OTHER = '0190a000-0000-7000-8000-00000000d0c2'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const ANA = userId('0190a000-0000-7000-8000-0000000000a1')
const name = (doc: string): string =>
  `v_${doc.replaceAll('-', '_')}_prop_${STATUS.replaceAll('-', '_')}`
const VALUE = (doc: string): string => `<value doc="${doc}" property="${STATUS}"/>`
const xml = (inner: string): string => `<expression v="1">${inner}</expression>`

type Loaded = HTMLElement & { editor: Editor }

function mount(value: string, props: Record<string, unknown> = {}) {
  const onchange = vi.fn()
  const view = render(ExpressionDocumentField, {
    value,
    env: { [name(DOC)]: { type: 'string' }, [name(OTHER)]: { type: 'string' } },
    expected: null,
    names: { value: (attrs: Record<string, unknown>) => (attrs.property === STATUS ? 'Status' : null) },
    users: [{ id: ANA, username: 'ana' }],
    ariaLabel: 'If 1',
    onchange,
    ...props,
  })
  return { onchange, ...view }
}

async function loaded(name = 'If 1'): Promise<Loaded> {
  await vi.waitFor(() => {
    const field = screen.getByRole('textbox', { name }) as HTMLElement & { editor?: Editor }
    if (!field.editor) throw new Error('not loaded')
  })
  return screen.getByRole('textbox', { name }) as Loaded
}

function paste(field: HTMLElement, data: Record<string, string>): void {
  const transfer = new DataTransfer()
  for (const [type, text] of Object.entries(data)) transfer.setData(type, text)
  field.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
  )
}

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  cleanup()
})

describe('ExpressionDocumentField in Chromium (DR-0074 E3)', () => {
  it('draws each vector’s nodes at the core’s positions, by name, never by id', async () => {
    expect(vectors.generation.length).toBeGreaterThan(10)
    for (const vector of vectors.generation) {
      mount(vector.xml, { item: vector.item ?? '' })
      const { view } = (await loaded()).editor
      for (const node of vector.nodes) {
        const drawn = view.nodeDOM(node.position) as HTMLElement | null
        expect(drawn?.dataset.expression, `${vector.name}: ${node.kind} at ${node.position}`).toBe(
          node.kind,
        )
        expect(view.posAtDOM(drawn as HTMLElement, 0), vector.name).toBe(node.position)
        // Drawn by its name (or as missing), never by its ids.
        expect(drawn?.textContent ?? '', vector.name).not.toMatch(/v_0190|0190a000-/)
      }
      cleanup()
    }
  })

  it('lifts `user("<id>")` at its `)`, undone in one step with it (FR-AUTO-214)', async () => {
    const { onchange } = mount('')
    const field = await loaded()
    await userEvent.click(field)
    await userEvent.keyboard(`x == user("${ANA}"`)
    // The bracket typed on its own, after the history's grouping delay.
    await new Promise((resolve) => setTimeout(resolve, 600))
    await userEvent.keyboard(')')
    expect(field.querySelector('[data-expression="user"]')).toHaveTextContent('@ana')
    expect(onchange).toHaveBeenLastCalledWith(xml(`x == <user id="${ANA}"/>`))
    await userEvent.keyboard('{Control>}z{/Control}')
    expect(field.querySelector('[data-expression="user"]')).toBeNull()
    expect(field.textContent).toBe(`x == user("${ANA}"`)
  })

  it('imports pasted Rhai, and refuses a character XML forbids (FR-AUTO-209, FR-AUTO-220)', async () => {
    const { onchange, container } = mount('')
    const field = await loaded()
    await userEvent.click(field)
    paste(field, { 'text/plain': `${name(DOC)} == 1` })
    await tick()
    expect(onchange).toHaveBeenLastCalledWith(xml(`${VALUE(DOC)} == 1`))
    expect(field.textContent).toBe('#Status == 1')
    paste(field, { 'text/plain': ' && \u000b' })
    await tick()
    expect(field.textContent).toBe('#Status == 1')
    expect(container.querySelector('.expression-findings')).toHaveTextContent('U+000B')
  })

  it('copies a fragment that pastes as its nodes, a value still naming its page (FR-AUTO-219)', async () => {
    mount(xml(`${VALUE(OTHER)} == 1`), { ariaLabel: 'From' })
    const source = await loaded('From')
    await userEvent.click(source)
    source.editor.commands.selectAll()
    const transfer = new DataTransfer()
    source.dispatchEvent(
      new ClipboardEvent('copy', { clipboardData: transfer, bubbles: true, cancelable: true }),
    )
    expect(transfer.getData('text/plain')).toBe(`${name(OTHER)} == 1`)
    expect(transfer.getData('text/html')).toContain('data-expression="value"')
    const { onchange } = mount('', { ariaLabel: 'To' })
    const target = await loaded('To')
    await userEvent.click(target)
    paste(target, {
      'text/html': transfer.getData('text/html'),
      'text/plain': transfer.getData('text/plain'),
    })
    await tick()
    expect(onchange).toHaveBeenLastCalledWith(xml(`${VALUE(OTHER)} == 1`))
  })

  it('marks problems with a line, never colour alone (FR-AUTO-210)', async () => {
    mount(xml(`${VALUE(DOC)} * 2 - &quot;a&quot;`), { expected: { type: 'integer' } })
    const field = await loaded()
    const marks = [...field.querySelectorAll('.expression-mark-error')]
    expect(marks.length).toBeGreaterThan(0)
    for (const mark of marks) {
      expect(getComputedStyle(mark).textDecorationLine).toContain('underline')
      expect(getComputedStyle(mark).textDecorationStyle).toBe('wavy')
    }
    cleanup()
    mount(xml('1 +'))
    const open = await loaded()
    const end = open.querySelector('.expression-end-mark') as HTMLElement
    expect(getComputedStyle(end).borderBottomStyle).toBe('dotted')
    expect(end.getBoundingClientRect().width).toBeGreaterThan(0)
  })
})

describe('the field hardened before it is mounted (DR-0074 P3a)', () => {
  const TEMPLATE = (inner: ExpressionPmNode[]): string => {
    const converted = expressionXmlFromPm({ type: 'doc', content: [{ type: 'template', content: inner }] })
    if (!('xml' in converted)) throw new Error('no XML')
    return converted.xml
  }
  const VALUE_NODE: ExpressionPmNode = {
    type: 'value',
    attrs: { block: null, column: null, doc: DOC, field: null, of: null, property: STATUS, row: null },
  }
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('marks each vector’s problems where the core puts them, and places the caret after each node', async () => {
    for (const vector of vectors.generation) {
      mount(vector.xml, { item: vector.item ?? '' })
      const field = await loaded()
      const { view } = field.editor
      for (const problem of vector.problems) {
        const node = view.nodeDOM(problem.from)
        const drawn =
          node instanceof HTMLElement && node.dataset.expression
            ? node
            : view.domAtPos(problem.from + 1).node.parentElement
        const marked = problem.from === problem.to ? field.querySelector('.expression-end-mark') : drawn?.closest('.expression-mark')
        expect(marked, `${vector.name}: ${problem.kind} at ${problem.from}`).not.toBeNull()
      }
      // The caret right after each chip is drawn right after it.
      field.focus()
      for (const node of vector.nodes.filter((entry) => entry.kind !== 'code')) {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, node.position + 1)))
        const selection = document.getSelection()
        expect(selection?.anchorNode && view.posAtDOM(selection.anchorNode, selection.anchorOffset), vector.name).toBe(
          node.position + 1,
        )
      }
      cleanup()
    }
  })

  it('draws a composition once ProseMirror’s own compose end is past', async () => {
    mount(TEMPLATE([{ type: 'text', text: 'a' }]))
    const field = await loaded()
    const { view } = field.editor
    await userEvent.click(field)
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    const code = view.state.schema.nodes.code.create(null, view.state.schema.nodeFromJSON(VALUE_NODE))
    view.dispatch(view.state.tr.insert(2, code))
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
    await settle(20)
    expect(field.querySelector('[data-expression="code"]')).not.toBeNull()
    await settle(60)
    expect(field.querySelector('[data-expression="code"]')).toBeNull()
    expect(field.querySelector('[data-expression="value"]')).toHaveTextContent('#Status')
    expect(view.state.selection.head).toBe(3)
  })

  it('reads a drop as a paste: refused, or a text value’s fragment as code', async () => {
    const { onchange, container } = mount(xml('x == '))
    const field = await loaded()
    const { view } = field.editor
    const drop = (data: Record<string, string>) => {
      const transfer = new DataTransfer()
      for (const [type, text] of Object.entries(data)) transfer.setData(type, text)
      const at = view.coordsAtPos(view.state.doc.content.size - 1)
      field.dispatchEvent(
        new DragEvent('drop', { dataTransfer: transfer, clientX: at.left, clientY: (at.top + at.bottom) / 2, bubbles: true, cancelable: true }),
      )
    }
    drop({ 'text/plain': '1 \u0001' })
    await tick()
    expect(field.textContent).toBe('x == ')
    expect(container.querySelector('.expression-findings')).toHaveTextContent('U+0001')
    // Copied from a text value, dropped into code: a template string.
    mount(TEMPLATE([{ type: 'text', text: 'hi ' }, VALUE_NODE]), { ariaLabel: 'From' })
    const source = await loaded('From')
    source.editor.commands.selectAll()
    const { dom, text } = source.editor.view.serializeForClipboard(source.editor.state.selection.content())
    drop({ 'text/html': dom.innerHTML, 'text/plain': text })
    await tick()
    expect(field.textContent).toBe(`x == \`hi \${#Status}\``)
    expect(onchange).toHaveBeenLastCalledWith(expect.stringContaining(VALUE(DOC)))
  })

  it('pastes code into a text value as an interpolation, no node dropped', async () => {
    mount(xml(`${VALUE(DOC)} + 1`), { ariaLabel: 'From' })
    const source = await loaded('From')
    await userEvent.click(source)
    source.editor.commands.selectAll()
    const transfer = new DataTransfer()
    source.dispatchEvent(new ClipboardEvent('copy', { clipboardData: transfer, bubbles: true, cancelable: true }))
    mount(TEMPLATE([{ type: 'text', text: 'a ' }]), { ariaLabel: 'To' })
    const target = await loaded('To')
    await userEvent.click(target)
    target.editor.commands.focus('end')
    paste(target, { 'text/html': transfer.getData('text/html'), 'text/plain': transfer.getData('text/plain') })
    await tick()
    const code = target.querySelector('[data-expression="code"]')
    expect(code).not.toBeNull()
    expect(code?.querySelector('[data-expression="value"]')).toHaveTextContent('#Status')
    expect(code?.textContent).toBe('#Status + 1')
  })

  it('leaves Escape to the page while no list is open, and takes it to close one', async () => {
    mount(xml(`${VALUE(DOC)}.le`))
    const field = await loaded()
    const page: KeyboardEvent[] = []
    const listen = (event: KeyboardEvent) => page.push(event)
    document.addEventListener('keydown', listen)
    try {
      await userEvent.click(field)
      await userEvent.keyboard('{Escape}')
      expect(page).toHaveLength(1)
      expect(page[0]?.defaultPrevented).toBe(false)
      await userEvent.keyboard('{Control>} {/Control}')
      expect(screen.getByRole('listbox')).toBeInTheDocument()
      page.length = 0
      await userEvent.keyboard('{Escape}')
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(page.filter((event) => event.key === 'Escape')).toHaveLength(0)
    } finally {
      document.removeEventListener('keydown', listen)
    }
  })

  it('names the findings in aria-describedby only once the writer pauses', async () => {
    mount('')
    const field = await loaded()
    await userEvent.click(field)
    await userEvent.keyboard('1 +')
    const help = field.getAttribute('aria-describedby') ?? ''
    expect(help.split(' ')).toHaveLength(1)
    expect(field).toHaveAttribute('aria-invalid', 'false')
    await settle(600)
    expect((field.getAttribute('aria-describedby') ?? '').split(' ')).toHaveLength(2)
    expect(field).toHaveAttribute('aria-invalid', 'true')
  })

  // FR-AUTO-116 (DR-0070 package 3): typed `#`, a value picked from the
  // list as a node; "Browse all values…" picks from the value tree, and the
  // focus and caret come back to the field right after the node.
  it('`#` picks a value as a node, from the list or the whole tree (FR-AUTO-116)', async () => {
    const status: PageVariable = {
      key: 'status',
      label: 'Status',
      description: 'Page property',
      path: ['Properties'],
      name: 'Status',
      handle: { kind: 'property', name: 'Status', type: 'string', source: { kind: 'property', label: 'Status' } },
    }
    const values: ExpressionValues = {
      values: [
        { node: 'value', attrs: { doc: DOC, property: STATUS }, name: 'Status', path: ['Properties'], type: 'string', key: 'status' },
      ],
      columns: [],
      variables: [status],
    }
    const { onchange } = mount('', { values })
    const field = await loaded()
    await userEvent.click(field)
    await userEvent.keyboard('#St')
    const list = await screen.findByRole('listbox', { name: 'Values' })
    expect(within(list).getAllByRole('option').map((option) => option.textContent?.trim())).toEqual([
      expect.stringMatching(/^#Status/),
      'Browse all values…',
    ])
    await userEvent.keyboard('{Enter}')
    await vi.waitFor(() => expect(onchange).toHaveBeenLastCalledWith(xml(VALUE(DOC))))
    expect(field.querySelector('[data-expression="value"]')?.textContent).toBe('#Status')

    await userEvent.keyboard(' == #')
    await screen.findByRole('listbox', { name: 'Values' })
    // Up from the first option: the last, "Browse all values…".
    await userEvent.keyboard('{ArrowUp}{Enter}')
    const dialog = await screen.findByRole('dialog')
    await userEvent.fill(within(dialog).getByRole('searchbox'), 'Status')
    await userEvent.click(within(dialog).getByRole('treeitem', { name: /^Status/ }))
    await userEvent.click(within(dialog).getByRole('button', { name: /^Pick/ }))
    await vi.waitFor(() => expect(document.activeElement).toBe(field))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onchange).toHaveBeenLastCalledWith(xml(`${VALUE(DOC)} == ${VALUE(DOC)}`))
    // The caret right after the node picked: typing goes on there.
    await userEvent.keyboard(' ')
    await vi.waitFor(() => expect(onchange).toHaveBeenLastCalledWith(xml(`${VALUE(DOC)} == ${VALUE(DOC)} `)))
  })
})
