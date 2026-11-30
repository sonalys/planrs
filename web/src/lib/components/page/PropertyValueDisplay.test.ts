import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueDisplay from './PropertyValueDisplay.svelte'
import { documentId } from '@/lib/models/ids'
import {
  REDACTED_REASON,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/references'

const READABLE = documentId('0190a000-0000-7000-8000-000000000101')
const UNREADABLE = documentId('0190a000-0000-7000-8000-000000000102')
const ROW_PAGE = documentId('0190a000-0000-7000-8000-000000000103')

describe('PropertyValueDisplay references', () => {
  it('renders readable document references as links', async () => {
    const onOpenDocument = vi.fn()
    render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: READABLE } },
      documents: [{ id: READABLE, title: 'Readable page' }],
      onOpenDocument,
    })

    await userEvent.click(screen.getByRole('link', { name: 'Readable page' }))
    expect(onOpenDocument).toHaveBeenCalledWith(READABLE)
  })

  it('renders a reference to another page property with its live label', async () => {
    const onOpenDocument = vi.fn()
    render(PropertyValueDisplay, {
      value: {
        type: 'reference',
        value: { $ref: READABLE, property: 'owner' },
      },
      documents: [{ id: READABLE, title: 'Roadmap' }],
      referenceValues: {
        [referenceValueKey(READABLE, null, 'owner')]: 'Alice',
      },
      onOpenDocument,
    })

    const link = screen.getByRole('link', { name: 'Alice' })
    expect(link).toHaveAttribute('data-doc-ref', READABLE)
    expect(link).toHaveAttribute('data-doc-property', 'owner')
    await userEvent.click(link)
    expect(onOpenDocument).toHaveBeenCalledWith(READABLE, null, 'owner')
  })

  it('renders a reference to another page section with its live label', async () => {
    const onOpenDocument = vi.fn()
    render(PropertyValueDisplay, {
      value: {
        type: 'reference',
        value: { $ref: READABLE, section: 'overview' },
      },
      documents: [{ id: READABLE, title: 'Roadmap' }],
      referenceValues: {
        [referenceValueKey(READABLE, 'overview', null)]: 'Overview text',
      },
      onOpenDocument,
    })

    const link = screen.getByRole('link', { name: 'Overview text' })
    expect(link).toHaveAttribute('data-doc-section', 'overview')
    await userEvent.click(link)
    expect(onOpenDocument).toHaveBeenCalledWith(READABLE, 'overview', null)
  })

  it('redacts a property reference whose target is unreadable', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'reference',
        value: { $ref: UNREADABLE, property: 'owner' },
      },
      documents: [{ id: READABLE, title: 'Readable page' }],
      referenceValues: {
        [referenceValueKey(UNREADABLE, null, 'owner')]: REDACTED_REFERENCE,
      },
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(REDACTED_REFERENCE)).toHaveAttribute(
      'title',
      REDACTED_REASON,
    )
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('renders any field from an existing page as a reference to it', async () => {
    const onOpenDocument = vi.fn()
    render(PropertyValueDisplay, {
      value: { type: 'string', value: 'Alice' },
      documents: [{ id: READABLE, title: 'Roadmap' }],
      referenceTarget: READABLE,
      referenceProperty: 'owner',
      onOpenDocument,
    })

    const link = screen.getByRole('link', { name: 'Alice' })
    expect(link).toHaveAttribute('data-doc-ref', READABLE)
    expect(link).toHaveAttribute('data-doc-property', 'owner')
    await userEvent.click(link)
    expect(onOpenDocument).toHaveBeenCalledWith(READABLE)
  })

  it('keeps nested values plain inside the page reference', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'list',
        item_type: 'reference',
        value: [{ $ref: ROW_PAGE }, { $ref: READABLE }],
      },
      documents: [
        { id: ROW_PAGE, title: 'Row page' },
        { id: READABLE, title: 'Readable page' },
      ],
      referenceTarget: READABLE,
      referenceProperty: 'links',
      onOpenDocument: vi.fn(),
    })

    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('data-doc-ref', READABLE)
    expect(links[0]).toHaveTextContent('Row page')
    expect(links[0]).toHaveTextContent('Readable page')
  })

  // FR-TABLE-006
  it('opens the value target of a reference-valued cell linked to another page', async () => {
    const onOpenDocument = vi.fn()
    render(PropertyValueDisplay, {
      value: {
        type: 'reference',
        value: { $ref: READABLE, section: 'overview' },
      },
      documents: [
        { id: ROW_PAGE, title: 'Row page' },
        { id: READABLE, title: 'Roadmap' },
      ],
      referenceTarget: ROW_PAGE,
      referenceProperty: 'related',
      onOpenDocument,
    })

    const link = screen.getByRole('link', { name: 'Roadmap' })
    expect(link).toHaveAttribute('data-doc-ref', READABLE)
    expect(link).toHaveAttribute('data-doc-section', 'overview')
    await userEvent.click(link)
    expect(onOpenDocument).toHaveBeenCalledWith(READABLE, 'overview', null)
  })

  it('redacts references to documents outside the readable set', async () => {
    const onOpenDocument = vi.fn()
    render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: UNREADABLE } },
      documents: [{ id: READABLE, title: 'Readable page' }],
      onOpenDocument,
    })

    const redacted = screen.getByText(REDACTED_REFERENCE)
    expect(redacted).toHaveAttribute('title', REDACTED_REASON)
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    await userEvent.click(redacted)
    expect(onOpenDocument).not.toHaveBeenCalled()
  })

  it('keeps a reference visible when the caller resolves it as readable', () => {
    render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: UNREADABLE } },
      documents: [],
      referenceAccess: () => 'readable',
      onOpenDocument: vi.fn(),
    })

    expect(screen.queryByText(REDACTED_REFERENCE)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Untitled' })).toBeInTheDocument()
  })

  it('redacts an unresolved reference while the caller fetches its metadata', () => {
    render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: UNREADABLE } },
      documents: [{ id: UNREADABLE, title: 'Hidden page' }],
      referenceAccess: () => 'unknown',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('redacts a reference when the caller reports it unreadable', () => {
    render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: UNREADABLE } },
      documents: [{ id: UNREADABLE, title: 'Hidden page' }],
      referenceAccess: () => 'unreadable',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(REDACTED_REFERENCE)).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('redacts any value when the source document is unreadable', () => {
    render(PropertyValueDisplay, {
      value: { type: 'string', value: 'Secret row value' },
      documents: [{ id: READABLE, title: 'Readable page' }],
      redacted: true,
      onOpenDocument: vi.fn(),
    })

    const redacted = screen.getByText(REDACTED_REFERENCE)
    expect(redacted).toHaveAttribute('title', REDACTED_REASON)
    expect(screen.queryByText('Secret row value')).not.toBeInTheDocument()
  })

  it('redacts an already-redacted reference value', () => {
    render(PropertyValueDisplay, {
      value: { type: 'reference', value: REDACTED_REFERENCE },
      documents: [],
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByText(REDACTED_REFERENCE)).toHaveAttribute(
      'title',
      REDACTED_REASON,
    )
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // FR-TABLE-001
  it('keeps reference and url links out of the native drag source', () => {
    const { unmount } = render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: READABLE } },
      documents: [{ id: READABLE, title: 'Readable page' }],
      onOpenDocument: vi.fn(),
    })
    expect(screen.getByRole('link', { name: 'Readable page' })).toHaveAttribute(
      'draggable',
      'false',
    )
    unmount()

    render(PropertyValueDisplay, {
      value: { type: 'url', value: 'https://example.com' },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(
      screen.getByRole('link', { name: 'https://example.com' }),
    ).toHaveAttribute('draggable', 'false')
  })
})

describe('PropertyValueDisplay booleans', () => {
  // FR-PROP-003
  it('renders a boolean value as a checkbox that reflects the stored value', () => {
    render(PropertyValueDisplay, {
      value: { type: 'boolean', value: true },
      documents: [],
      onOpenDocument: vi.fn(),
      booleanLabel: 'Done',
    })

    expect(screen.getByRole('checkbox', { name: 'Done' })).toBeChecked()
  })

  // FR-PROP-004
  it('toggles a writable boolean through its checkbox', async () => {
    const onToggleBoolean = vi.fn()
    render(PropertyValueDisplay, {
      value: { type: 'boolean', value: true },
      documents: [],
      onOpenDocument: vi.fn(),
      onToggleBoolean,
      booleanLabel: 'Done',
    })

    await userEvent.click(screen.getByRole('checkbox', { name: 'Done' }))
    expect(onToggleBoolean).toHaveBeenCalledWith(false)
  })

  it('keeps a read-only boolean disabled', () => {
    render(PropertyValueDisplay, {
      value: { type: 'boolean', value: false },
      documents: [],
      onOpenDocument: vi.fn(),
      booleanLabel: 'Done',
    })

    expect(screen.getByRole('checkbox', { name: 'Done' })).toBeDisabled()
  })

  it('keeps nested list booleans as read-only checkboxes', () => {
    render(PropertyValueDisplay, {
      value: { type: 'list', item_type: 'boolean', value: [true, false] },
      documents: [],
      onOpenDocument: vi.fn(),
      onToggleBoolean: vi.fn(),
    })

    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()
    for (const checkbox of checkboxes) expect(checkbox).toBeDisabled()
  })

  it('shows a boolean page field as link text when the whole field is a reference', () => {
    render(PropertyValueDisplay, {
      value: { type: 'boolean', value: true },
      documents: [{ id: READABLE, title: 'Roadmap' }],
      referenceTarget: READABLE,
      referenceProperty: 'done',
      onOpenDocument: vi.fn(),
    })

    expect(screen.getByRole('link', { name: 'true' })).toBeInTheDocument()
  })
})

describe('PropertyValueDisplay users', () => {
  // FR-PROP-027
  it('shows the empty marker for a user property without a user', () => {
    const { container } = render(PropertyValueDisplay, {
      value: { type: 'user', value: null },
      documents: [],
      onOpenDocument: vi.fn(),
      onOpenUser: vi.fn(),
    })

    expect(screen.queryByRole('button')).toBeNull()
    expect(container).toHaveTextContent('—')
    expect(container).not.toHaveTextContent('@')
  })
})
