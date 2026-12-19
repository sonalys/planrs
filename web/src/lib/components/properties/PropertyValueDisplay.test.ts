import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueDisplay from './PropertyValueDisplay.svelte'
import { documentId } from '@/lib/models/ids'
import {
  REDACTED_REASON,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'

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
      value: { type: 'url', value: { href: 'https://example.com/' } },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(
      screen.getByRole('link', { name: 'https://example.com/' }),
    ).toHaveAttribute('draggable', 'false')
  })

  it('renders trashed, missing, and circular references with distinct broken error styling (UR-2)', () => {
    const first = render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: READABLE } },
      documents: [{ id: READABLE, title: 'Old Roadmap' }],
      referenceAccess: () => 'trashed',
      onOpenDocument: vi.fn(),
    })
    const trashed = screen.getByText('Old Roadmap (In Trash)')
    expect(trashed).toHaveClass('property-reference-broken')
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    first.unmount()

    const second = render(PropertyValueDisplay, {
      value: { type: 'reference', value: { $ref: UNREADABLE } },
      documents: [],
      referenceAccess: () => 'missing',
      onOpenDocument: vi.fn(),
    })
    const missing = screen.getByText('Broken reference · Page not found')
    expect(missing).toHaveClass('property-reference-broken')
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    second.unmount()

    const third = render(PropertyValueDisplay, {
      value: {
        type: 'reference',
        value: { $ref: READABLE, property: 'loop' },
      },
      documents: [{ id: READABLE, title: 'Loop Page' }],
      referenceValues: {
        [referenceValueKey(READABLE, null, 'loop')]: '[CIRCULAR REF]',
      },
      referenceAccess: () => 'readable',
      onOpenDocument: vi.fn(),
    })
    const circular = screen.getByText('[CIRCULAR REF]')
    expect(circular).toHaveClass('property-reference-broken')
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    third.unmount()
  })
})

describe('PropertyValueDisplay links', () => {
  const preview = { title: 'Example Domain', description: 'An example.' }
  it('shows a compact link by its href, opening a new tab without a referrer or opener', () => {
    render(PropertyValueDisplay, {
      value: { type: 'url', value: { href: 'https://example.com/' } },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    const link = screen.getByRole('link', { name: 'https://example.com/' })
    expect(link).toHaveAttribute('href', 'https://example.com/')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(document.querySelector('.link-card')).toBeNull()
  })
  it('names a compact link by its preview title', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: { href: 'https://example.com/', display: 'compact', preview },
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(
      screen.getByRole('link', { name: 'Example Domain' }),
    ).toHaveAttribute('href', 'https://example.com/')
    expect(document.querySelector('.link-card')).toBeNull()
  })
  it('shows a previewed link as its card', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: { href: 'https://example.com/', display: 'preview', preview },
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    const card = screen.getByRole('article')
    expect(card).toHaveClass('link-card')
    expect(card).toHaveAttribute('data-layout', 'side')
    expect(card.querySelector('.link-card-actions')).toBeNull()
    expect(
      screen.getByRole('link', { name: 'Example Domain' }),
    ).toHaveAttribute('href', 'https://example.com/')
    expect(card).toHaveTextContent('An example.')
  })
  it('shows a stacked previewed link with data-layout="stacked"', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: {
          href: 'https://example.com/',
          display: 'preview',
          layout: 'stacked',
          preview,
        },
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    const card = screen.getByRole('article')
    expect(card).toHaveClass('link-card')
    expect(card).toHaveAttribute('data-layout', 'stacked')
  })
  it('shows a preview display without a preview as a compact link', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: { href: 'https://example.com/', display: 'preview' },
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(screen.queryByRole('article')).toBeNull()
    expect(
      screen.getByRole('link', { name: 'https://example.com/' }),
    ).toBeInTheDocument()
  })
  it('shows the loading card while the preview is asked for', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: { href: 'https://example.com/', display: 'preview' },
      },
      documents: [],
      onOpenDocument: vi.fn(),
      linkLoading: true,
    })
    expect(screen.getByRole('article')).toHaveAttribute('aria-busy', 'true')
  })
  it('keeps every link compact where cards do not fit', () => {
    render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: { href: 'https://example.com/', display: 'preview', preview },
      },
      documents: [],
      onOpenDocument: vi.fn(),
      compactLinks: true,
    })
    expect(screen.queryByRole('article')).toBeNull()
    expect(
      screen.getByRole('link', { name: 'Example Domain' }),
    ).toBeInTheDocument()
  })
  it('shows list and dictionary links compact', () => {
    const link = { href: 'https://example.com/', display: 'preview', preview }
    const { unmount } = render(PropertyValueDisplay, {
      value: { type: 'list', item_type: 'url', value: [link] },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(screen.queryByRole('article')).toBeNull()
    expect(
      screen.getByRole('link', { name: 'Example Domain' }),
    ).toBeInTheDocument()
    unmount()

    render(PropertyValueDisplay, {
      value: { type: 'dict', value: { docs: { type: 'url', value: link } } },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(screen.queryByRole('article')).toBeNull()
    expect(
      screen.getByRole('link', { name: 'Example Domain' }),
    ).toBeInTheDocument()
  })
  it('shows a url value that is not a link as empty', () => {
    for (const value of [
      null,
      'https://example.com/',
      { href: 'javascript:alert(1)' },
    ]) {
      const { unmount } = render(PropertyValueDisplay, {
        value: { type: 'url', value },
        documents: [],
        onOpenDocument: vi.fn(),
      })
      expect(screen.queryByRole('link')).toBeNull()
      expect(screen.getByText('—')).toHaveClass('muted')
      unmount()
    }
  })
})

describe('PropertyValueDisplay booleans', () => {
  it('renders a boolean value as a checkbox that reflects the stored value', () => {
    render(PropertyValueDisplay, {
      value: { type: 'boolean', value: true },
      documents: [],
      onOpenDocument: vi.fn(),
      booleanLabel: 'Done',
    })

    expect(screen.getByRole('checkbox', { name: 'Done' })).toBeChecked()
  })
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

describe('PropertyValueDisplay colours', () => {
  it('shows a swatch of the colour before its text', () => {
    const { container } = render(PropertyValueDisplay, {
      value: { type: 'color', value: '#FFC9C9' },
      documents: [],
      onOpenDocument: vi.fn(),
    })

    const swatch = container.querySelector<HTMLElement>('.color-swatch')
    expect(swatch).not.toBeNull()
    expect(swatch).toHaveAttribute('aria-hidden', 'true')
    expect(swatch?.style.getPropertyValue('--swatch')).toBe('#ffc9c9')
    expect(swatch?.nextElementSibling).toHaveTextContent('#ffc9c9')
    expect(container.querySelector('svg')).toBeNull()
  })
  it('shows transparent as a swatch with nothing painted over it', () => {
    const { container } = render(PropertyValueDisplay, {
      value: { type: 'color', value: 'transparent' },
      documents: [],
      onOpenDocument: vi.fn(),
    })

    const swatch = container.querySelector<HTMLElement>('.color-swatch')
    expect(swatch?.style.getPropertyValue('--swatch')).toBe('transparent')
    expect(container).toHaveTextContent('transparent')
  })
  it('shows the empty marker and no swatch without a colour', () => {
    const { container } = render(PropertyValueDisplay, {
      value: { type: 'color', value: '' },
      documents: [],
      onOpenDocument: vi.fn(),
    })

    expect(container.querySelector('.color-swatch')).toBeNull()
    expect(container).toHaveTextContent('—')
  })
  it('shows stored text that is not a colour without a swatch', () => {
    const { container } = render(PropertyValueDisplay, {
      value: { type: 'color', value: 'red; background: url(x)' },
      documents: [],
      onOpenDocument: vi.fn(),
    })

    expect(container.querySelector('.color-swatch')).toBeNull()
    expect(container).toHaveTextContent('red; background: url(x)')
  })
  it('shows a swatch for each colour of a list', () => {
    const { container } = render(PropertyValueDisplay, {
      value: {
        type: 'list',
        item_type: 'color',
        value: ['#ffc9c9', 'transparent'],
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })

    expect(container.querySelectorAll('.color-swatch')).toHaveLength(2)
  })
})

describe('PropertyValueDisplay marks', () => {
  it('marks a dictionary key and its value, and nothing without a mark', () => {
    const value = { type: 'dict', value: { stage: 'beta', owner: 'Ana' } }
    const { container, unmount } = render(PropertyValueDisplay, {
      value,
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(container.querySelector('[data-marked]')).toBeNull()
    unmount()

    const marked = render(PropertyValueDisplay, {
      value,
      documents: [],
      markKey: 'owner',
      onOpenDocument: vi.fn(),
    })
    const parts = Array.from(marked.container.querySelectorAll('[data-marked]'))
    expect(parts.map((part) => part.textContent?.trim())).toEqual([
      'owner',
      'Ana',
    ])
    expect(parts[0]).toHaveClass('property-display-key')
  })
})

describe('PropertyValueDisplay nested compounds', () => {
  it('renders nested dicts recursively and nested lists as chips without [object Object]', () => {
    const { container } = render(PropertyValueDisplay, {
      value: {
        type: 'dict',
        value: {
          meta: {
            type: 'dict',
            value: {
              env: { type: 'string', value: 'prod' },
              emptyNested: { type: 'dict', value: {} },
            },
          },
          tags: {
            type: 'list',
            item_type: 'string',
            value: ['alpha', 'beta'],
          },
        },
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })

    expect(container.textContent).not.toContain('[object Object]')
    expect(container.textContent).not.toContain('alpha,beta')
    expect(
      container.querySelector('.property-display-dict-nested'),
    ).not.toBeNull()
    expect(screen.getByText('env')).toBeInTheDocument()
    expect(screen.getByText('prod')).toBeInTheDocument()
    expect(screen.getByText('Empty')).toBeInTheDocument()

    const chips = Array.from(
      container.querySelectorAll('.property-display-chip'),
    ).map((chip) => chip.textContent?.trim())
    expect(chips).toEqual(['alpha', 'beta'])
  })

  it('shows custom link display text in both compact links and preview cards', () => {
    const compact = render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: {
          href: 'https://example.com/',
          label: 'Custom label',
          display: 'compact',
          preview: { title: 'Fetched title' },
        },
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(
      compact.getByRole('link', { name: 'Custom label' }),
    ).toHaveAttribute('href', 'https://example.com/')
    compact.unmount()

    const card = render(PropertyValueDisplay, {
      value: {
        type: 'url',
        value: {
          href: 'https://example.com/',
          label: 'Card custom label',
          display: 'preview',
          preview: { title: 'Fetched title' },
        },
      },
      documents: [],
      onOpenDocument: vi.fn(),
    })
    expect(
      card.getByRole('link', { name: 'Card custom label' }),
    ).toHaveAttribute('href', 'https://example.com/')
  })
})
