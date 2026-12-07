import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { newColumnId, newDocumentId } from '@/lib/models/ids'
import TableCellSetupPanel from './TableCellSetupPanel.svelte'

/*
 * Requirements: the cell link setup panel labels its page picker `Page`
 * directly above `Property` (FR-TABLE-098) and emits no Svelte `derived_inert`
 * warnings when unmounted while focused.
 */

describe('TableCellSetupPanel', () => {
  // FR-TABLE-098
  it('renders a Page label above Property and unmounts without derived_inert warnings', () => {
    const docId = newDocumentId()
    const anchor = document.createElement('div')
    anchor.dataset.tableCell = 'anchor-cell'
    document.body.append(anchor)

    const originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { container, unmount } = render(TableCellSetupPanel, {
        props: {
          editor: {
            rowRef: docId,
            columnId: newColumnId(),
            anchor: '[data-table-cell="anchor-cell"]',
            docId,
            path: 'Status',
            fields: [],
            loading: false,
            error: '',
            newPropertyOpen: false,
            newPropertyName: '',
            newPropertyType: 'string',
          },
          pageOptions: [{ id: docId, title: 'Alpha Task' }],
          fieldOptions: [{ value: 'Status', label: 'Status' }],
          linked: true,
          unpublished: false,
          onclose: vi.fn(),
          onChooseDoc: vi.fn(),
          onChooseProperty: vi.fn(),
          onCreateRowPage: vi.fn(),
          onOpenNewProperty: vi.fn(),
          onClearProperty: vi.fn(),
          onCreateProperty: vi.fn(),
          onCloseNewProperty: vi.fn(),
          onLink: vi.fn(),
        },
      })

      const labels = [...container.querySelectorAll('.checklist-page-field > span')].map(
        (node) => node.textContent?.trim(),
      )
      expect(labels).toEqual(['Page', 'Property'])
      expect(screen.getByLabelText('Search pages')).toBeInTheDocument()

      // Focus an element inside the popup, then unmount to trigger focusout teardown.
      const cancel = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent?.trim() === 'Cancel',
      )
      expect(cancel).toBeDefined()
      cancel?.focus()
      unmount()

      const inertWarnings = warnSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('derived_inert')),
      )
      expect(inertWarnings).toEqual([])
    } finally {
      warnSpy.mockRestore()
      globalThis.ResizeObserver = originalResizeObserver
      anchor.remove()
    }
  })
})
