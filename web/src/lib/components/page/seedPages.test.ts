import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { documentId, userId } from '@/lib/models/ids'
import { splitPageName } from '@/lib/models/pageModel'
import { REDACTED_REASON, REDACTED_REFERENCE } from '@/lib/models/references'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import ChecklistBlock from './ChecklistBlock.svelte'
import PageTitle from './PageTitle.svelte'
import PropertyValueDisplay from './PropertyValueDisplay.svelte'

/*
 * Requirements: an administrator adds the demo workspace from the client
 * (FR-SEED in `workspaceSeed.spec.md`): **Welcome to
 * planrs** in `workspace`, **Project hub**, **Feature tour**, **Launch
 * checklist**, and **Release tracker** in `workspace/projects`, and **Shared
 * resources** in `workspace/resources`. The project hub renders the launch
 * checklist as a live view, the release tracker is a document-backed table
 * with per-cell property links and user-defined Title/Status/Due columns, and
 * the welcome page uses inline page and property references, all property
 * types, and the Resources folder is public to anyone with the link. Guests
 * can open the shared page but not workspace-only pages. The welcome page is
 * selected on first load.
 */

const TOUR = documentId('0190a000-0000-7000-8000-000000000001')
const PROJECT = documentId('0190a000-0000-7000-8000-000000000002')
const LAUNCH = documentId('0190a000-0000-7000-8000-000000000003')
const RESTRICTED = documentId('0190a000-0000-7000-8000-000000000004')
const OWNER = userId('0190a000-0000-7000-8000-000000000005')

function reference(
  id: string,
  label: string,
  property = 'title',
  section: string | null = null,
): string {
  const sectionAttribute = section ? ` data-doc-section="${section}"` : ''
  return `<span data-doc-ref="${id}"${sectionAttribute} data-doc-property="${property}" class="document-reference">${label}</span>`
}

function checklistItem(
  key: string,
  label: string,
  done: boolean,
): ChecklistItemState {
  const targetId = documentId(key)
  return {
    key: `checklist:${targetId}`,
    index: 0,
    indent: 0,
    targetId,
    mapping: { label: 'label', done: 'done' },
    labelIsProperty: false,
    label,
    done,
    loaded: false,
    status: 'live',
  }
}

describe('seed page rendering', () => {
  it('parses every seeded page name into its icon and title', () => {
    const pages = [
      ['👋 Welcome to planrs', '👋', 'Welcome to planrs'],
      ['🧭 Feature tour', '🧭', 'Feature tour'],
      ['📚 Project hub', '📚', 'Project hub'],
      ['🚀 Launch checklist', '🚀', 'Launch checklist'],
      ['📊 Release tracker', '📊', 'Release tracker'],
      ['🌐 Shared resources', '🌐', 'Shared resources'],
      ['🔒 Read-only checklist', '🔒', 'Read-only checklist'],
      ['🔒 Read-only table entry', '🔒', 'Read-only table entry'],
      ['🔐 Private notes', '🔐', 'Private notes'],
      ['🧪 All features', '🧪', 'All features'],
    ] as const

    for (const [value, icon, title] of pages) {
      expect(splitPageName(value)).toEqual({ icon, title })
    }
  })

  it('renders the welcome page title in view-only mode', () => {
    render(PageTitle, {
      value: '👋 Welcome to planrs',
      editable: false,
      onchange: vi.fn(),
      oncommit: vi.fn(),
      onfocus: vi.fn(),
      oniconclick: vi.fn(),
    })

    expect(
      screen.getByRole('button', { name: 'Change page icon' }),
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Change page icon' }),
    ).toHaveTextContent('👋')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    expect(input).toHaveValue('Welcome to planrs')
    expect(input).toHaveAttribute('readonly')
  })

  it('resolves seeded inline references and redacts inaccessible pages in view-only mode', async () => {
    const onOpenReference = vi.fn()
    const value = `<p>Start with ${reference(TOUR, 'Tour')} or open ${reference(
      PROJECT,
      'Hub',
    )}. The Project hub is currently ${reference(
      PROJECT,
      'State',
      'Status',
    )} and its checklist is a live view of the ${reference(
      LAUNCH,
      'Checklist',
    )}. Compare it with ${reference(RESTRICTED, 'Restricted notes')} while signed out.</p>`

    render(RichTextEditor, {
      value,
      readOnly: true,
      referenceValues: {
        [`${TOUR}||title`]: '🧭 Feature tour',
        [`${PROJECT}||title`]: '📚 Project hub',
        [`${PROJECT}||Status`]: 'Active',
        [`${LAUNCH}||title`]: '🚀 Launch checklist',
        [`${RESTRICTED}||title`]: REDACTED_REFERENCE,
      },
      onOpenReference,
      onchange: vi.fn(),
    })

    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => {
      expect(editor).toHaveTextContent('🧭 Feature tour')
    })
    expect(editor).toHaveTextContent('📚 Project hub')
    expect(editor).toHaveTextContent('Active')
    expect(editor).toHaveTextContent('🚀 Launch checklist')
    expect(editor).toHaveAttribute('contenteditable', 'false')
    expect(editor).not.toHaveTextContent('Restricted notes')

    const redacted = screen.getByText(REDACTED_REFERENCE)
    expect(redacted.closest('.document-reference')).toHaveClass(
      'reference-redacted',
    )
    expect(redacted.closest('.document-reference')).toHaveAttribute(
      'title',
      REDACTED_REASON,
    )
    expect(
      screen.queryByRole('button', { name: /Edit reference/ }),
    ).not.toBeInTheDocument()

    await userEvent.click(screen.getByText('🧭 Feature tour'))
    expect(onOpenReference).toHaveBeenCalledWith(TOUR, null, 'title')
  })

  it('renders seeded document and user property references', async () => {
    const onOpenDocument = vi.fn()
    const onOpenUser = vi.fn()
    const documents = [{ id: PROJECT, title: '📚 Project hub' }]
    const users = [{ id: OWNER, username: 'admin' }]

    render(PropertyValueDisplay, {
      value: {
        type: 'reference',
        value: { $ref: PROJECT },
      },
      documents,
      users,
      onOpenDocument,
      onOpenUser,
    })
    await userEvent.click(screen.getByRole('link', { name: '📚 Project hub' }))
    expect(onOpenDocument).toHaveBeenCalledWith(PROJECT)

    render(PropertyValueDisplay, {
      value: {
        type: 'user',
        value: { $user: OWNER },
      },
      documents,
      users,
      onOpenDocument,
      onOpenUser,
    })
    await userEvent.click(screen.getByRole('button', { name: '@admin' }))
    expect(onOpenUser).toHaveBeenCalledWith(OWNER)
  })

  it('renders the seeded launch checklist without write controls', () => {
    const items = [
      checklistItem(
        '0190a000-0000-7000-8000-000000000011',
        'Ship the generic page-section model',
        true,
      ),
      checklistItem(
        '0190a000-0000-7000-8000-000000000012',
        'Verify offline edits replay',
        true,
      ),
      checklistItem(
        '0190a000-0000-7000-8000-000000000013',
        'Review sharing rules',
        false,
      ),
    ]

    render(ChecklistBlock, {
      items,
      draft: null,
      supported: true,
      labelName: 'Checklist item',
      editor: null,
      dragKey: null,
      drop: null,
      dropActive: false,
      canWriteSource: () => false,
      itemCanWrite: () => false,
      collaborationFor: () => null,
      remoteSelections: {},
      linkOptions: [],
      currentUser: null,
      users: [],
      referenceValues: {},
      resolveReferenceValue: async () => '',
      resolveReferencePropertyValue: async () => '',
      openDocumentReference: vi.fn(),
      openUser: vi.fn(),
      loadReferenceTarget: async () => ({ properties: [], sections: [] }),
      onToggle: vi.fn(),
      onIndent: vi.fn(),
      onSaveLabel: vi.fn(),
      onEdit: vi.fn(),
      onRemove: vi.fn(),
      onEnterItem: vi.fn(),
      onDraftEnter: vi.fn(),
      onDraftLabel: vi.fn(),
      onDraftBlur: vi.fn(),
      onDraftNavigate: vi.fn(),
      onDraftIndent: vi.fn(),
      onReferencesChange: vi.fn(),
      onPasteEntries: vi.fn(),
      onFocusAdjacent: vi.fn(),
      onDragStart: vi.fn(),
      onDragEnd: vi.fn(),
      onSlotDragOver: vi.fn(),
      onSlotDrop: vi.fn(),
      onReorderKeydown: vi.fn(),
      editorPanel: vi.fn(),
    })

    expect(
      screen.getByRole('checkbox', {
        name: 'Mark Ship the generic page-section model complete',
      }),
    ).toBeChecked()
    expect(
      screen.getByRole('checkbox', {
        name: 'Mark Ship the generic page-section model complete',
      }),
    ).toBeDisabled()
    expect(
      screen.getByRole('checkbox', {
        name: 'Mark Review sharing rules complete',
      }),
    ).not.toBeChecked()
    expect(
      screen.queryByRole('button', { name: 'Edit entry' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Remove checklist item' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: '+ Add' }),
    ).not.toBeInTheDocument()
  })
})
