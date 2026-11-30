import { describe, expect, it } from 'vitest'
import { reconcileChildren } from './reconcileChildren'

function item(name: string): HTMLLIElement {
  const li = document.createElement('li')
  li.textContent = name
  return li
}

function setup(...names: string[]) {
  const list = document.createElement('ul')
  const items = names.map(item)
  list.append(...items)
  document.body.append(list)
  return { list, items }
}

const names = (list: Element) =>
  [...list.children].map((child) => child.textContent)

describe('reconcileChildren', () => {
  // FR-CHECK-016
  it('inserts new nodes without detaching the ones that stay', () => {
    const a = item('a')
    const draft = item('draft')
    const list = document.createElement('ul')
    list.append(a, draft)
    document.body.append(list)
    draft.tabIndex = 0
    draft.focus()
    const detached: Node[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) detached.push(...record.removedNodes)
    })
    observer.observe(list, { childList: true })

    reconcileChildren(list, [a, item('b'), draft])
    detached.push(...observer.takeRecords().flatMap((r) => [...r.removedNodes]))
    observer.disconnect()

    expect(names(list)).toEqual(['a', 'b', 'draft'])
    expect(detached).toEqual([])
    expect(draft).toHaveFocus()
    list.remove()
  })

  it('removes nodes that are no longer wanted', () => {
    const { list, items } = setup('a', 'b', 'c')
    reconcileChildren(
      list,
      items.filter((child) => child.textContent !== 'b'),
    )
    expect(names(list)).toEqual(['a', 'c'])
    list.remove()
  })

  it('reorders existing nodes', () => {
    const { list, items } = setup('a', 'b', 'c')
    reconcileChildren(list, [...items.slice(2), ...items.slice(0, 2)])
    expect(names(list)).toEqual(['c', 'a', 'b'])
    list.remove()
  })

  it('fills an empty parent', () => {
    const { list } = setup()
    reconcileChildren(list, [item('a'), item('b')])
    expect(names(list)).toEqual(['a', 'b'])
    list.remove()
  })
})
