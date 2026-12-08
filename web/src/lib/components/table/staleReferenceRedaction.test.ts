import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueDisplay from '@/lib/components/properties/PropertyValueDisplay.svelte'
import { documentId, newColumnId, newRowId } from '@/lib/models/ids'
import {
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'
import {
  referenceAccessKind,
  referenceVisibility,
} from '@/lib/models/page/referenceAccess'
import type { TableColumnConfig, TableSectionConfig } from '@/lib/models/types'
import {
  tableCellReferenceTarget,
  tableCellValue,
} from '@/lib/table/tableCells'

/*
 * Regression for: an admin sees `[Redacted]` in a table reference cell until
 * a reload (`FR-TABLE-006`, `FR-TABLE-108`, `FR-ACCESS-012`).
 *
 * With DR-0060 stage 3, table rows are plain blocks holding typed values
 * directly in their fields; a `reference`-typed cell stores `{ type:
 * 'reference', value: { $ref, property? } }`. Unknown targets are requested
 * on demand while hidden until the server confirms the page, and unknown
 * targets while offline show as not available offline instead of redacted.
 */

const ROW_ID = newRowId()
const LINKED_PAGE = documentId('0190a000-0000-7000-8000-000000000202')
const column: TableColumnConfig = {
  id: newColumnId(),
  name: 'Owner',
  type: 'reference',
}

/** The local snapshot has no metadata for the linked page. */
function staleTarget(online: boolean, denied = false) {
  const kind = referenceAccessKind(null, LINKED_PAGE)
  return {
    kind,
    ...referenceVisibility(kind, { denied, online }),
  }
}

/** The linked page after the on-demand fetch confirmed it. */
function resolvedTarget() {
  const kind = referenceAccessKind(
    { canReadDocumentById: () => true },
    LINKED_PAGE,
  )
  return {
    kind,
    ...referenceVisibility(kind, { denied: false, online: true }),
  }
}

function referenceTableConfig(property?: string): TableSectionConfig {
  return {
    columns: [column],
    rows: [
      {
        id: ROW_ID,
        cells: {
          [column.id]: {
            type: 'reference',
            value: property
              ? { $ref: LINKED_PAGE, property }
              : { $ref: LINKED_PAGE },
          },
        },
      },
    ],
  }
}

describe('table reference redaction with a stale document list', () => {
  // FR-TABLE-006, FR-TABLE-108
  it('keeps a reference cell hidden until the target metadata resolves', () => {
    const pending = staleTarget(true)
    expect(pending).toEqual({
      kind: 'unknown',
      visible: false,
      request: true,
      offline: false,
    })

    const value = tableCellValue(
      referenceTableConfig('owner'),
      ROW_ID,
      column.id,
    )
    expect(tableCellReferenceTarget(value)).toBe(LINKED_PAGE)

    render(PropertyValueDisplay, {
      value,
      documents: [],
      referenceValues: { [referenceValueKey(LINKED_PAGE, null, 'owner')]: 'Alice' },
      referenceAccess: () => 'unknown',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // FR-TABLE-006, FR-TABLE-108
  it('shows the reference cell once the on-demand fetch confirms the page', async () => {
    const resolved = resolvedTarget()
    expect(resolved).toEqual({
      kind: 'readable',
      visible: true,
      request: false,
      offline: false,
    })

    const value = tableCellValue(
      referenceTableConfig('owner'),
      ROW_ID,
      column.id,
    )
    const rendered = render(PropertyValueDisplay, {
      value,
      documents: [],
      referenceValues: { [referenceValueKey(LINKED_PAGE, null, 'owner')]: 'Alice' },
      referenceAccess: () => 'unknown',
      onOpenDocument: vi.fn(),
    })
    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()

    await rendered.rerender({
      value,
      documents: [{ id: LINKED_PAGE, title: 'Roadmap' }],
      referenceValues: { [referenceValueKey(LINKED_PAGE, null, 'owner')]: 'Alice' },
      referenceAccess: () => 'readable',
      onOpenDocument: vi.fn(),
    })

    expect(screen.queryByText(REDACTED_REFERENCE)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Alice' })).toBeInTheDocument()
  })

  // FR-TABLE-104, FR-TABLE-108
  it('shows a plain string cell as text with no reference target or redaction', () => {
    const textCol: TableColumnConfig = {
      id: newColumnId(),
      name: 'Notes',
      type: 'string',
    }
    const config: TableSectionConfig = {
      columns: [textCol],
      rows: [
        { id: ROW_ID, cells: { [textCol.id]: { type: 'string', value: 'Alice' } } },
      ],
    }
    const value = tableCellValue(config, ROW_ID, textCol.id)
    expect(tableCellReferenceTarget(value)).toBeNull()

    render(PropertyValueDisplay, {
      value,
      documents: [],
      referenceAccess: () => 'unreadable',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // FR-TABLE-006
  it('shows a reference value once its target metadata resolves', async () => {
    const value = tableCellValue(referenceTableConfig(), ROW_ID, column.id)
    const rendered = render(PropertyValueDisplay, {
      value,
      documents: [],
      referenceAccess: () => 'unknown',
      onOpenDocument: vi.fn(),
    })
    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()

    await rendered.rerender({
      value,
      documents: [{ id: LINKED_PAGE, title: 'Roadmap' }],
      referenceAccess: () => 'readable',
      onOpenDocument: vi.fn(),
    })

    expect(screen.queryByText(REDACTED_REFERENCE)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Roadmap' })).toBeInTheDocument()
  })

  // FR-ACCESS-012, FR-TABLE-108
  it('shows an unknown reference target while offline as not available offline', () => {
    const pending = staleTarget(false)
    expect(pending).toEqual({
      kind: 'unknown',
      visible: false,
      request: false,
      offline: true,
    })

    render(PropertyValueDisplay, {
      value: tableCellValue(referenceTableConfig('owner'), ROW_ID, column.id),
      documents: [{ id: LINKED_PAGE, title: 'Roadmap' }],
      referenceValues: { [referenceValueKey(LINKED_PAGE, null, 'owner')]: 'Alice' },
      referenceAccess: () => 'offline',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(OFFLINE_REFERENCE)).toHaveAttribute(
      'title',
      OFFLINE_REASON,
    )
    expect(screen.queryByText(REDACTED_REFERENCE)).not.toBeInTheDocument()
    expect(screen.queryByText('Alice')).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // FR-ACCESS-012, FR-ACCESS-007
  it('resolves the reference target once the connection returns and redacts on denial', async () => {
    const value = tableCellValue(referenceTableConfig('owner'), ROW_ID, column.id)
    const offline = render(PropertyValueDisplay, {
      value,
      documents: [{ id: LINKED_PAGE, title: 'Roadmap' }],
      referenceValues: { [referenceValueKey(LINKED_PAGE, null, 'owner')]: 'Alice' },
      referenceAccess: () => 'offline',
      onOpenDocument: vi.fn(),
    })
    expect(screen.getByText(OFFLINE_REFERENCE)).toBeInTheDocument()

    const back = staleTarget(true)
    expect(back.request).toBe(true)
    expect(back.offline).toBe(false)

    await offline.rerender({
      value,
      documents: [{ id: LINKED_PAGE, title: 'Roadmap' }],
      referenceValues: { [referenceValueKey(LINKED_PAGE, null, 'owner')]: 'Alice' },
      referenceAccess: () => 'readable',
      onOpenDocument: vi.fn(),
    })
    expect(screen.queryByText(OFFLINE_REFERENCE)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Alice' })).toBeInTheDocument()

    const denied = staleTarget(true, true)
    expect(denied.offline).toBe(false)
    await offline.rerender({
      value,
      documents: [],
      referenceValues: {},
      referenceAccess: () => 'unreadable',
      onOpenDocument: vi.fn(),
    })
    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByText(OFFLINE_REFERENCE)).not.toBeInTheDocument()
  })
})
