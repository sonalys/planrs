import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import TabList, { type TabItem } from './TabList.svelte'

type DemoTab = 'user' | 'offline' | 'members'

const ITEMS: readonly TabItem<DemoTab>[] = [
  { value: 'user', label: 'User', id: 'tab-user' },
  { value: 'offline', label: 'Offline', id: 'tab-offline', count: 3 },
  {
    value: 'members',
    label: 'Members',
    id: 'tab-members',
    chips: [{ label: '2 alerts', tone: 'warn', tabular: true }],
  },
]

describe('TabList', () => {
  it('marks the active tab with aria-selected and roving tabindex and invokes onchange on click', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    render(TabList, {
      props: {
        value: 'user',
        items: ITEMS,
        ariaLabel: 'Settings sections',
        onchange,
      },
    })

    expect(
      screen.getByRole('tablist', { name: 'Settings sections' }),
    ).toBeInTheDocument()
    const userTab = screen.getByRole('tab', { name: 'User' })
    const offlineTab = screen.getByRole('tab', { name: /Offline/ })
    const membersTab = screen.getByRole('tab', { name: /Members/ })

    expect(userTab).toHaveAttribute('id', 'tab-user')
    expect(userTab).toHaveAttribute('aria-selected', 'true')
    expect(userTab).toHaveAttribute('tabindex', '0')
    expect(offlineTab).toHaveAttribute('aria-selected', 'false')
    expect(offlineTab).toHaveAttribute('tabindex', '-1')
    expect(offlineTab).toHaveTextContent('3')
    expect(membersTab).toHaveTextContent('2 alerts')

    await user.click(offlineTab)
    expect(onchange).toHaveBeenCalledExactlyOnceWith('offline')
  })

  it('navigates across tabs with ArrowRight, ArrowLeft, Home, and End keys', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    render(TabList, {
      props: {
        value: 'user',
        items: ITEMS,
        ariaLabel: 'Settings sections',
        onchange,
      },
    })

    const userTab = screen.getByRole('tab', { name: 'User' })
    const offlineTab = screen.getByRole('tab', { name: /Offline/ })
    const membersTab = screen.getByRole('tab', { name: /Members/ })

    userTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(onchange).toHaveBeenLastCalledWith('offline')
    expect(offlineTab).toHaveFocus()

    await user.keyboard('{End}')
    expect(onchange).toHaveBeenLastCalledWith('members')
    expect(membersTab).toHaveFocus()

    await user.keyboard('{Home}')
    expect(onchange).toHaveBeenLastCalledWith('user')
    expect(userTab).toHaveFocus()

    await user.keyboard('{ArrowLeft}')
    expect(onchange).toHaveBeenLastCalledWith('members')
    expect(membersTab).toHaveFocus()
  })
})
