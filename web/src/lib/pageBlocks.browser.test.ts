import { page } from 'vitest/browser'
import { describe, expect, it } from 'vitest'

function rect(element: Element): DOMRect {
  return element.getBoundingClientRect()
}

describe('Page block rails', () => {
  it('keeps mobile section grips hidden until reorder mode', async () => {
    await page.viewport(414, 896)
    const pageElement = document.createElement('div')
    pageElement.className = 'page'
    const block = document.createElement('div')
    block.className = 'page-block'
    const rail = document.createElement('div')
    rail.className = 'page-block-rail'
    const grip = document.createElement('button')
    grip.className = 'page-block-drag'
    rail.append(grip)
    block.append(rail)
    pageElement.append(block)
    document.body.append(pageElement)

    expect(getComputedStyle(grip).opacity).toBe('0')
    expect(rect(rail).left).toBeGreaterThanOrEqual(rect(pageElement).left)

    pageElement.classList.add('reordering')

    expect(getComputedStyle(grip).opacity).toBe('1')
    expect(rect(grip).width).toBeGreaterThanOrEqual(44)
    expect(rect(rail).left).toBeGreaterThanOrEqual(rect(pageElement).left)

    pageElement.remove()
  })

  it('extends arrange dropzones and delete actions to the page edges', async () => {
    await page.viewport(1024, 768)
    const pageElement = document.createElement('div')
    pageElement.className = 'page reordering'
    pageElement.style.width = '640px'
    const block = document.createElement('div')
    block.className = 'page-block'
    const content = document.createElement('div')
    content.className = 'page-block-content'
    content.style.height = '40px'
    const frame = document.createElement('div')
    frame.className = 'page-block-arrange-frame'
    const rail = document.createElement('div')
    rail.className = 'page-block-rail-right'
    const remove = document.createElement('button')
    remove.className = 'page-block-arrange-delete'
    rail.append(remove)
    block.append(content, frame, rail)
    const dropzone = document.createElement('div')
    dropzone.className = 'page-section-dropzone available'
    pageElement.append(block, dropzone)
    document.body.append(pageElement)

    expect(rect(dropzone).left).toBeLessThanOrEqual(rect(pageElement).left + 1)
    expect(rect(dropzone).right).toBeGreaterThanOrEqual(
      rect(pageElement).right - 1,
    )
    expect(getComputedStyle(dropzone).height).toBe('16px')
    expect(rect(frame).left).toBeLessThanOrEqual(rect(pageElement).left + 1)
    expect(rect(frame).right).toBeGreaterThanOrEqual(rect(pageElement).right - 1)
    expect(rect(remove).left).toBeGreaterThanOrEqual(rect(block).right)
    expect(rect(frame).top).toBeLessThanOrEqual(rect(remove).top)
    expect(rect(frame).bottom).toBeGreaterThanOrEqual(rect(remove).bottom)
    expect(rect(remove).top - rect(frame).top).toBeLessThan(
      rect(frame).bottom - rect(remove).bottom,
    )

    pageElement.remove()
  })

  it('renders active drop slots as a full empty row', async () => {
    const pageElement = document.createElement('div')
    pageElement.className = 'page reordering'
    const idleZone = document.createElement('div')
    idleZone.className = 'page-section-dropzone available'
    const activeZone = document.createElement('div')
    activeZone.className = 'page-section-dropzone available active'
    pageElement.append(idleZone, activeZone)
    const idleSlot = document.createElement('div')
    idleSlot.className = 'check-slot available'
    const activeSlot = document.createElement('div')
    activeSlot.className = 'check-slot available active'
    pageElement.append(idleSlot, activeSlot)
    const probe = document.createElement('div')
    probe.style.background = 'var(--sidebar)'
    document.body.append(pageElement, probe)

    const sidebar = getComputedStyle(probe).backgroundColor
    expect(getComputedStyle(activeZone).backgroundColor).toBe(sidebar)
    expect(getComputedStyle(activeSlot).backgroundColor).toBe(sidebar)
    expect(getComputedStyle(activeZone).height).toBe(
      getComputedStyle(activeZone).lineHeight,
    )
    expect(getComputedStyle(activeSlot).height).toBe(
      getComputedStyle(activeSlot).lineHeight,
    )
    expect(getComputedStyle(activeZone).height).not.toBe(
      getComputedStyle(idleZone).height,
    )

    pageElement.remove()
    probe.remove()
  })

  it('centers the arrange control and keeps bar actions compact', async () => {
    await page.viewport(1024, 768)
    const row = document.createElement('div')
    row.className = 'page-arrange-row'
    const toggle = document.createElement('button')
    toggle.className = 'page-reorder-toggle'
    toggle.textContent = 'Arrange sections'
    row.append(toggle)
    document.body.append(row)

    expect(getComputedStyle(row).justifyContent).toBe('center')
    expect(rect(toggle).height).toBeGreaterThanOrEqual(30)
    row.remove()

    const action = document.createElement('button')
    action.className = 'page-reorder-action'
    document.body.append(action)
    expect(rect(action).width).toBeGreaterThanOrEqual(32)
    expect(rect(action).height).toBeGreaterThanOrEqual(32)
    action.remove()
  })

  it('keeps the checklist grip in the right gutter and visible on touch', async () => {
    await page.viewport(414, 896)
    const host = document.createElement('div')
    host.style.width = '300px'
    const checklist = document.createElement('div')
    checklist.className = 'checklist'
    const row = document.createElement('div')
    row.className = 'check-row'
    const label = document.createElement('div')
    label.className = 'check-label-editor'
    const handle = document.createElement('button')
    handle.className = 'check-drag'
    row.append(label, handle)
    checklist.append(row)
    host.append(checklist)
    document.body.append(host)

    expect(rect(handle).left).toBeGreaterThanOrEqual(rect(row).right)
    expect(getComputedStyle(handle).opacity).toBe('1')

    host.remove()
  })

  it('keeps the table column grip gutter', async () => {
    await page.viewport(414, 896)
    const head = document.createElement('div')
    head.className = 'table-column-head'
    const handle = document.createElement('button')
    handle.className = 'table-column-drag'
    const button = document.createElement('button')
    button.className = 'table-column-button'
    head.append(handle, button)
    document.body.append(head)

    expect(getComputedStyle(handle).opacity).toBe('1')
    expect(getComputedStyle(button).paddingLeft).toBe('22px')

    head.remove()
  })

  it('keeps the table row grip in the right gutter and visible on touch', async () => {
    await page.viewport(414, 896)
    const host = document.createElement('div')
    host.style.width = '300px'
    const wrap = document.createElement('div')
    wrap.className = 'data-table-wrap'
    const table = document.createElement('table')
    table.className = 'data-table'
    const tbody = document.createElement('tbody')
    const row = document.createElement('tr')
    const cell = document.createElement('td')
    cell.className = 'table-tools-cell'
    const handle = document.createElement('button')
    handle.className = 'table-row-drag table-row-drag-outside'
    cell.append(handle)
    row.append(cell)
    tbody.append(row)
    table.append(tbody)
    wrap.append(table)
    host.append(wrap)
    document.body.append(host)

    expect(rect(handle).left).toBeGreaterThanOrEqual(rect(row).right)
    expect(getComputedStyle(handle).opacity).toBe('1')

    host.remove()
  })
})
