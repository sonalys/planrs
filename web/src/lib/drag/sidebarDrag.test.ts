import { describe, expect, it } from 'vitest'
import { sidebarDragIds } from './sidebarDrag'

describe('sidebarDragIds', () => {
  it('drags the whole selection when the pressed entry is selected', () => {
    expect(sidebarDragIds(['first', 'second', 'third'], 'second')).toEqual([
      'first',
      'second',
      'third',
    ])
  })
  it('drags only the pressed entry when it is outside the selection', () => {
    expect(sidebarDragIds(['first', 'second'], 'third')).toEqual(['third'])
    expect(sidebarDragIds([], 'first')).toEqual(['first'])
  })
  it('leaves the selection untouched', () => {
    const selected = ['first', 'second']
    const ids = sidebarDragIds(selected, 'third')
    ids.push('fourth')

    expect(selected).toEqual(['first', 'second'])
  })
})
