import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueDisplay from '@/lib/components/page/PropertyValueDisplay.svelte'
import { documentId, newColumnId } from '@/lib/models/ids'
import {
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
} from '@/lib/models/references'
import {
  referenceAccessKind,
  referenceVisibility,
} from '@/lib/models/referenceAccess'
import type { TableColumnConfig, TableSectionConfig } from '@/lib/models/types'
import {
  tableCellKey,
  tableCellRedacted,
  tableCellReferenceDisplay,
} from '@/lib/table/tableCells'

/*
 * Regression for: an admin sees `[Redacted]` in a table cell until a reload.
 *
 * The server filters the document list by readability, so a reference target
 * that is missing from the local snapshot may simply not be loaded yet (for
 * example a page created in another tab). Treating that as a denial redacted the
 * cell until a reload refetched the list. The policy now requests unknown
 * targets on demand while keeping them hidden until the server confirms the
 * page, then the cell renders.
 */

const ROW_PAGE = documentId('0190a000-0000-7000-8000-000000000201')
const LINKED_PAGE = documentId('0190a000-0000-7000-8000-000000000202')
// Only a reference column links its cells to the page they are read from
// (FR-TABLE-064), so that is where a stale target can hide a link.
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

/** A cell linked to a page that exists on its own (not a table-owned row page). */
function linkedCellConfig(path: string): TableSectionConfig {
  return {
    columns: [column],
    rows: [{ $ref: ROW_PAGE }],
    cells: {
      [tableCellKey(ROW_PAGE, column.id)]: { $ref: LINKED_PAGE, path },
    },
  }
}

function linkedCellProps(
  config: TableSectionConfig,
  visible: boolean,
  cellColumn: TableColumnConfig = column,
) {
  const reference = tableCellReferenceDisplay(
    config,
    ROW_PAGE,
    cellColumn,
    new Set(),
  )
  return {
    value: 'Alice',
    documents: [],
    referenceTarget: reference?.$ref ?? null,
    referenceProperty: reference?.path,
    redacted: tableCellRedacted(config, ROW_PAGE, column, () => visible, {}),
    onOpenDocument: vi.fn(),
  }
}

describe('table reference redaction with a stale document list', () => {
  it('keeps a linked cell hidden until the target metadata resolves', () => {
    const pending = staleTarget(true)
    expect(pending).toEqual({
      kind: 'unknown',
      visible: false,
      request: true,
      offline: false,
    })

    render(
      PropertyValueDisplay,
      {
        ...linkedCellProps(linkedCellConfig('owner'), pending.visible),
        referenceAccess: () => 'unknown',
      },
    )

    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('shows the linked cell once the on-demand fetch confirms the page', async () => {
    const resolved = resolvedTarget()
    expect(resolved).toEqual({
      kind: 'readable',
      visible: true,
      request: false,
      offline: false,
    })

    const config = linkedCellConfig('owner')
    const rendered = render(PropertyValueDisplay, {
      ...linkedCellProps(config, false),
      referenceAccess: () => 'unknown',
    })
    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()

    await rendered.rerender({
      ...linkedCellProps(config, resolved.visible),
      referenceAccess: () => 'readable',
    })

    expect(screen.queryByText(REDACTED_REFERENCE)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Alice' })).toBeInTheDocument()
  })

  // FR-TABLE-063
  it('shows the same field as plain text in a column that is not a reference column', () => {
    const text = { ...column, type: 'string' }
    render(PropertyValueDisplay, {
      ...linkedCellProps(linkedCellConfig('owner'), true, text),
      referenceAccess: () => 'readable',
    })

    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('shows a reference value once its target metadata resolves', async () => {
    const value = { type: 'reference', value: { $ref: LINKED_PAGE } }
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

  // FR-ACCESS-012: hidden, but as not available offline, never redacted; the
  // value is not rendered.
  it('shows an unknown target while offline as not available offline', () => {
    const pending = staleTarget(false)
    expect(pending).toEqual({
      kind: 'unknown',
      visible: false,
      request: false,
      offline: true,
    })

    render(PropertyValueDisplay, {
      ...linkedCellProps(linkedCellConfig('owner'), pending.visible),
      unavailableOffline: pending.offline,
      referenceAccess: () => 'offline',
    })

    expect(screen.getByText(OFFLINE_REFERENCE)).toHaveAttribute('title', OFFLINE_REASON)
    expect(screen.queryByText(REDACTED_REFERENCE)).not.toBeInTheDocument()
    expect(screen.queryByText('Alice')).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // FR-ACCESS-012: a reference value whose target is unknown offline.
  it('shows a reference value unknown offline as not available offline', () => {
    render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: LINKED_PAGE } },
      documents: [{ id: LINKED_PAGE, title: 'Roadmap' }],
      referenceAccess: () => 'offline',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(OFFLINE_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByText(REDACTED_REFERENCE)).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // FR-ACCESS-012, FR-ACCESS-007: back online, the target is resolved on
  // demand; it shows once the server confirms it, and is redacted only when
  // the server denies it.
  it('resolves the target once the connection returns', async () => {
    const config = linkedCellConfig('owner')
    const offline = render(PropertyValueDisplay, {
      ...linkedCellProps(config, false),
      unavailableOffline: true,
      referenceAccess: () => 'offline',
    })
    expect(screen.getByText(OFFLINE_REFERENCE)).toBeInTheDocument()

    // Back online and still unknown: asked for, hidden until it is answered.
    const back = staleTarget(true)
    expect(back.request).toBe(true)
    expect(back.offline).toBe(false)

    // The server confirms the page.
    await offline.rerender({
      ...linkedCellProps(config, true),
      unavailableOffline: false,
      referenceAccess: () => 'readable',
    })
    expect(screen.queryByText(OFFLINE_REFERENCE)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Alice' })).toBeInTheDocument()

    // The server denies it instead.
    const denied = staleTarget(true, true)
    expect(denied.offline).toBe(false)
    await offline.rerender({
      ...linkedCellProps(config, denied.visible),
      unavailableOffline: denied.offline,
      referenceAccess: () => 'unknown',
    })
    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByText(OFFLINE_REFERENCE)).not.toBeInTheDocument()
  })

  it('redacts a target the server denied', () => {
    const denied = staleTarget(true, true)
    expect(denied).toEqual({
      kind: 'unknown',
      visible: false,
      request: false,
      offline: false,
    })

    render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: LINKED_PAGE } },
      documents: [],
      referenceAccess: () => 'unreadable',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })
})
