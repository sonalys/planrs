import { afterEach, describe, expect, it } from 'vitest'

/*
 * Requirements: clicking or dragging in the sidebar must not select page,
 * folder, or header text, while the search and rename controls stay selectable.
 * These assertions run against the real application stylesheet.
 */

function userSelect(element: Element | null): string {
  return element ? getComputedStyle(element).userSelect : ''
}

describe('Sidebar text selection', () => {
  afterEach(() => document.body.replaceChildren())

  it('keeps rows and headers out of pointer selection', () => {
    const sidebar = document.createElement('div')
    sidebar.className = 'sidebar'
    sidebar.innerHTML = `
      <div class="sidebar-search"><input aria-label="Search pages and folders" /></div>
      <div class="sidebar-section-header"><span class="sidebar-section-label">Pages</span></div>
      <nav class="page-list">
        <div class="page-row"><button class="page-list-item"><span class="page-list-title">First page</span></button></div>
        <div class="page-row"><div class="page-list-item folder-main" role="button"><span class="page-list-title">Folder</span></div></div>
      </nav>`
    document.body.append(sidebar)

    const pageTitle = sidebar.querySelector('.page-row .page-list-title')
    const folder = sidebar.querySelector('.folder-main')
    const header = sidebar.querySelector('.sidebar-section-label')

    // FR-SIDEBAR-007
    expect(userSelect(pageTitle)).toBe('none')
    expect(userSelect(folder)).toBe('none')
    expect(userSelect(header)).toBe('none')
  })

  it('keeps search and rename text selectable', () => {
    const sidebar = document.createElement('div')
    sidebar.className = 'sidebar'
    sidebar.innerHTML = `
      <div class="sidebar-search"><input aria-label="Search pages and folders" /></div>
      <div class="folder-edit-row"><input aria-label="Folder name" /></div>`
    document.body.append(sidebar)

    // FR-SIDEBAR-008
    expect(userSelect(sidebar.querySelector('.sidebar-search input'))).toBe(
      'text',
    )
    expect(userSelect(sidebar.querySelector('.folder-edit-row input'))).toBe(
      'text',
    )
  })
})
