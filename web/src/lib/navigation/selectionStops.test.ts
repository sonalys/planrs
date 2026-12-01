import { describe, expect, it } from 'vitest'
import {
  resolveSelectionPoint,
  selectionStops,
  stepSelectionPoint,
  type SelectionPoint,
} from './selectionStops'

/*
 * Requirements: Shift+Arrow grows a selection out of a checklist entry. The
 * selection's focus moves over the page's text blocks and checklist labels in
 * page order, one character at a time, and skips tables and editor chrome.
 */

function page(): HTMLElement {
  const root = document.createElement('div')
  root.dataset.flowEditor = ''
  root.innerHTML = `
    <section class="flow-section"><div><h2>Title</h2><p>One <strong>two</strong></p></div></section>
    <div data-section-widget-frame="c">
      <ul>
        <li class="check-row"><input type="checkbox"><div class="rich-text-toolbar">B</div><div class="rich-text-content"><p>First</p></div><button>Edit</button></li>
        <li class="check-row"><div class="rich-text-content"><p>A👩‍👩‍👧b</p></div></li>
      </ul>
    </div>
    <div data-section-widget-frame="t"><table><tbody><tr><td><p>Cell</p></td></tr></tbody></table></div>
    <section class="flow-section"><div><p></p><p>Tail</p></div></section>`
  document.body.replaceChildren(root)
  return root
}

function textOf(stop: HTMLElement): string {
  return stop.textContent ?? ''
}

/** Describe a point as `<stop text>|<characters before it>`. */
function describePoint(
  stops: HTMLElement[],
  point: SelectionPoint | null,
): string | null {
  if (!point) return null
  const stop = stops.find((entry) => entry.contains(point.node))
  if (!stop) return 'outside'
  const range = document.createRange()
  range.setStart(stop, 0)
  range.setEnd(point.node, point.offset)
  return `${textOf(stop)}|${range.toString().length}`
}

function walk(
  stops: HTMLElement[],
  start: SelectionPoint,
  direction: 'backward' | 'forward',
  steps: number,
): Array<string | null> {
  const seen: Array<string | null> = []
  let point: SelectionPoint | null = start
  for (let step = 0; step < steps && point; step += 1) {
    point = stepSelectionPoint(stops, point, direction)
    seen.push(describePoint(stops, point))
  }
  return seen
}

describe('selectionStops', () => {
  // FR-CHECK-051
  it('lists text blocks and checklist labels in page order, not table cells', () => {
    const stops = selectionStops(page())
    expect(stops.map(textOf)).toEqual([
      'Title',
      'One two',
      'First',
      'A👩‍👩‍👧b',
      '',
      'Tail',
    ])
  })
})

describe('stepSelectionPoint', () => {
  // FR-CHECK-051
  it('walks back out of a label into the entry and the text before it', () => {
    const stops = selectionStops(page())
    const label = stops[3]?.querySelector('p')?.firstChild
    if (!label) throw new Error('label text missing')

    // From after "A": the start of the label, then the end of the entry
    // above, its last character, and so on into the paragraph.
    expect(
      walk(stops, { node: label, offset: 1 }, 'backward', 8),
    ).toEqual([
      'A👩‍👩‍👧b|0',
      'First|5',
      'First|4',
      'First|3',
      'First|2',
      'First|1',
      'First|0',
      'One two|7',
    ])
  })

  // FR-CHECK-051
  it('crosses inline formatting inside a text block', () => {
    const stops = selectionStops(page())
    const bold = stops[1]?.querySelector('strong')?.firstChild
    if (!bold) throw new Error('bold text missing')
    expect(walk(stops, { node: bold, offset: 1 }, 'backward', 3)).toEqual([
      'One two|4',
      'One two|3',
      'One two|2',
    ])
  })

  // FR-CHECK-051
  it('takes an emoji made of several code points as one character', () => {
    const stops = selectionStops(page())
    const label = stops[3]?.querySelector('p')?.firstChild as Text
    const family = '👩‍👩‍👧'.length
    expect(walk(stops, { node: label, offset: 1 }, 'forward', 2)).toEqual([
      `A👩‍👩‍👧b|${1 + family}`,
      `A👩‍👩‍👧b|${2 + family}`,
    ])
    expect(
      walk(stops, { node: label, offset: 1 + family }, 'backward', 1),
    ).toEqual(['A👩‍👩‍👧b|1'])
  })

  // FR-CHECK-051
  it('walks forward out of the last label, past the table, into the text', () => {
    const stops = selectionStops(page())
    const label = stops[3]?.querySelector('p')?.firstChild as Text
    expect(
      walk(stops, { node: label, offset: label.length }, 'forward', 3),
    ).toEqual([
      // The empty paragraph is a line of its own.
      '|0',
      'Tail|0',
      'Tail|1',
    ])
  })

  // FR-CHECK-051
  it('takes a reference as one character in both directions', () => {
    const root = page()
    const paragraph = root.querySelector('section p')
    if (!paragraph) throw new Error('paragraph missing')
    paragraph.innerHTML =
      'ab<span data-doc-ref="x"><span>Linked page</span></span>cd'
    const stops = selectionStops(root)
    const before = paragraph.firstChild as Text
    const after = paragraph.lastChild as Text
    const total = 'abLinked pagecd'.length

    expect(walk(stops, { node: after, offset: 1 }, 'backward', 3)).toEqual([
      `abLinked pagecd|${total - 2}`,
      'abLinked pagecd|2',
      'abLinked pagecd|1',
    ])
    // A step that ends beside the reference does not end inside it.
    const reference = paragraph.querySelector('[data-doc-ref]')
    const beside = stepSelectionPoint(
      stops,
      { node: after, offset: 1 },
      'backward',
    )
    expect(reference?.contains(beside?.node ?? null)).toBe(false)
    const over = beside
      ? stepSelectionPoint(stops, beside, 'backward')
      : null
    expect(reference?.contains(over?.node ?? null)).toBe(false)
    expect(walk(stops, { node: before, offset: 1 }, 'forward', 3)).toEqual([
      'abLinked pagecd|2',
      `abLinked pagecd|${total - 2}`,
      `abLinked pagecd|${total - 1}`,
    ])
  })

  // FR-CHECK-051
  it('stops at either end of the page', () => {
    const stops = selectionStops(page())
    const title = stops[0]?.firstChild as Text
    const tail = stops.at(-1)?.firstChild as Text
    expect(stepSelectionPoint(stops, { node: title, offset: 0 }, 'backward'))
      .toBeNull()
    expect(
      stepSelectionPoint(stops, { node: tail, offset: tail.length }, 'forward'),
    ).toBeNull()
  })
})

describe('resolveSelectionPoint', () => {
  // FR-CHECK-051
  it('brings a point on a checklist row into that row label', () => {
    const root = page()
    const stops = selectionStops(root)
    const row = root.querySelector('.check-row')
    if (!row) throw new Error('row missing')

    // Before the label (on the checkbox side) and after it (on the button).
    expect(
      describePoint(stops, resolveSelectionPoint(stops, { node: row, offset: 0 })),
    ).toBe('First|0')
    expect(
      describePoint(
        stops,
        resolveSelectionPoint(stops, {
          node: row,
          offset: row.childNodes.length,
        }),
      ),
    ).toBe('First|5')
  })

  // FR-CHECK-051
  it('brings a point in a table to the text before it', () => {
    const root = page()
    const stops = selectionStops(root)
    const cell = root.querySelector('td p')?.firstChild
    if (!cell) throw new Error('cell missing')
    expect(
      describePoint(stops, resolveSelectionPoint(stops, { node: cell, offset: 2 })),
    ).toBe(`A👩‍👩‍👧b|${'A👩‍👩‍👧b'.length}`)
  })

  it('keeps a point that is already in a stop', () => {
    const stops = selectionStops(page())
    const title = stops[0]?.firstChild as Text
    const point = { node: title, offset: 2 }
    expect(resolveSelectionPoint(stops, point)).toBe(point)
  })
})
