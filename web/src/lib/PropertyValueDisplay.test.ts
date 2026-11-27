import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueDisplay from './PropertyValueDisplay.svelte'
import { documentId } from './ids'
import { REDACTED_REASON, REDACTED_REFERENCE } from './references'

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
})
