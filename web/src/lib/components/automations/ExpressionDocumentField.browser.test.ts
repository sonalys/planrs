import type { Editor } from '@tiptap/core'
import { cleanup, render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { userEvent } from 'vitest/browser'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import { userId } from '@/lib/models/ids'
import vectorsText from '../../../../../crates/planrs-automation/tests/document-vectors.json?raw'
import ExpressionDocumentField from './ExpressionDocumentField.svelte'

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
