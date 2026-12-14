import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type {
  GlobalSearchGroup,
  GlobalSearchItem,
} from '@/lib/models/workspace/globalSearch'
import GlobalSearchDialog from './GlobalSearchDialog.svelte'

const PAGE_ITEM: GlobalSearchItem = {
  id: 'page:1',
  kind: 'page',
  category: 'pages',
  title: 'Quarterly Budget',
  subtitle: 'Finance',
  snippet: 'Review quarterly budget projections for Q4.',
  icon: 'page',
  score: 120,
  action: {
    kind: 'page',
    id: documentId('0190a000-0000-7000-8000-000000000001'),
  },
}

const SETTING_ITEM: GlobalSearchItem = {
  id: 'setting:appearance',
  kind: 'setting',
  category: 'settings',
  title: 'Appearance & themes',
  subtitle: 'Select installed themes and visual preferences',
  icon: 'palette',
  score: 80,
  action: {
    kind: 'settings',
    tab: 'appearance',
    appearance: { tab: 'themes' },
  },
}

const GROUPS: GlobalSearchGroup[] = [
  { key: 'pages', label: 'Pages', items: [PAGE_ITEM] },
  { key: 'settings', label: 'Settings', items: [SETTING_ITEM] },
]

function setup(overrides: Record<string, unknown> = {}) {
  const onQueryChange = vi.fn()
  const onCategoryChange = vi.fn()
  const onImmediateSearch = vi.fn()
  const onSelect = vi.fn()
  const onClose = vi.fn()
  const rendered = render(GlobalSearchDialog, {
    query: 'budget',
    category: 'all',
    groups: GROUPS,
    loading: false,
    error: '',
    networkOnline: true,
    signedIn: true,
    isAdmin: true,
    onQueryChange,
    onCategoryChange,
    onImmediateSearch,
    onSelect,
    onClose,
    ...overrides,
  })
  return {
    ...rendered,
    onQueryChange,
    onCategoryChange,
    onImmediateSearch,
    onSelect,
    onClose,
  }
}

describe('GlobalSearchDialog', () => {
  it('navigates options with arrows and activates selected option on Enter while staying IME-safe', async () => {
    const { container, onSelect } = setup()
    const dialog = container.querySelector('dialog')
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('role')).toBeNull()
    expect(dialog?.getAttribute('aria-modal')).toBeNull()

    const input = screen.getByRole('combobox')
    expect(
      screen.getByRole('option', { name: /Quarterly Budget/ }),
    ).toHaveAttribute('aria-selected', 'true')

    await fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    await fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(onSelect).not.toHaveBeenCalled()

    await fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(
      screen.getByRole('option', { name: /Appearance & themes/ }),
    ).toHaveAttribute('aria-selected', 'true')

    await fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(SETTING_ITEM)
  })

  it('shows offline scope banner when offline and switches search categories', async () => {
    const { onCategoryChange, onClose } = setup({
      networkOnline: false,
      signedIn: true,
      isAdmin: false,
    })

    expect(
      screen.getByText(/Offline · Searching saved pages on this device only/),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Extensions' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Themes' })).toBeVisible()

    await fireEvent.click(screen.getByRole('button', { name: 'Themes' }))
    expect(onCategoryChange).toHaveBeenCalledWith('themes')

    await fireEvent.click(screen.getByRole('button', { name: 'Close search' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
