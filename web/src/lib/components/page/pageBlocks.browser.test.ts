import { page } from 'vitest/browser'
import { describe, expect, it } from 'vitest'

function rect(element: Element): DOMRect {
  return element.getBoundingClientRect()
}

describe('Page block rails', () => {
  it('hides the ProseMirror drop cursor during an internal reorder drag', async () => {
    await page.viewport(1024, 768)
    const cursor = document.createElement('div')
    cursor.className = 'prosemirror-dropcursor-block'
    document.body.append(cursor)

    expect(getComputedStyle(cursor).display).not.toBe('none')

    document.body.classList.add('internal-drag')
    expect(getComputedStyle(cursor).display).toBe('none')

    document.body.classList.remove('internal-drag')
    expect(getComputedStyle(cursor).display).not.toBe('none')

    cursor.remove()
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
    expect(rect(frame).right).toBeGreaterThanOrEqual(
      rect(pageElement).right - 1,
    )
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
    toggle.textContent = 'Rearrange sections'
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

  it('collapses the checklist gutter and hides its grip on touch', async () => {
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
    expect(getComputedStyle(handle).display).toBe('none')
    expect(getComputedStyle(checklist).paddingRight).toBe('0px')
    expect(rect(checklist).width).toBeGreaterThanOrEqual(299)

    host.remove()
  })
  it('keeps the column header name and type inside a header at its narrowest without an ellipsis indicator', async () => {
    await page.viewport(414, 896)
    const table = document.createElement('table')
    table.className = 'data-table fixed-columns'
    const thead = document.createElement('thead')
    const tr = document.createElement('tr')
    const th = document.createElement('th')
    th.style.width = '80px'
    const button = document.createElement('button')
    button.className = 'table-column-button'
    const name = document.createElement('span')
    name.className = 'table-column-name'
    name.textContent = 'Coordinates'
    const meta = document.createElement('span')
    meta.className = 'table-column-meta'
    meta.textContent = 'coordinates'
    button.append(name, meta)
    th.append(button)
    tr.append(th)
    thead.append(tr)
    table.append(thead)
    document.body.append(table)

    const bounds = rect(th)
    expect(button.querySelector('.table-column-more')).toBeNull()
    expect(rect(name).right).toBeLessThanOrEqual(bounds.right)
    expect(rect(meta).right).toBeLessThanOrEqual(bounds.right)
    expect(getComputedStyle(button).paddingLeft).toBe('8px')
    expect(getComputedStyle(button).paddingTop).toBe('3px')
    expect(parseFloat(getComputedStyle(meta).fontSize)).toBeLessThan(
      parseFloat(getComputedStyle(name).fontSize),
    )
    expect(getComputedStyle(name).color).not.toBe(getComputedStyle(meta).color)

    const cell = document.createElement('div')
    cell.className = 'table-column-cell'
    const sortBtn = document.createElement('button')
    sortBtn.className = 'table-column-sort'
    cell.append(sortBtn)
    th.append(cell)
    expect(getComputedStyle(cell).gap).toBe('0px')
    expect(getComputedStyle(cell).paddingInlineEnd).toBe('2px')
    expect(getComputedStyle(sortBtn).width).toBe('22px')
    expect(getComputedStyle(sortBtn).height).toBe('22px')
    expect(getComputedStyle(sortBtn).margin).toBe('0px')

    table.remove()
  })

  it('collapses the table gutter and hides the row grip on touch', async () => {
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
    const handle = document.createElement('button')
    handle.className = 'table-row-drag'
    cell.append(handle)
    row.append(cell)
    tbody.append(row)
    table.append(tbody)
    wrap.append(table)
    host.append(wrap)
    document.body.append(host)

    expect(getComputedStyle(handle).display).toBe('none')
    expect(getComputedStyle(wrap).paddingLeft).toBe('0px')
    expect(rect(row).right).toBeGreaterThanOrEqual(rect(wrap).right - 1)

    host.remove()
  })
})
