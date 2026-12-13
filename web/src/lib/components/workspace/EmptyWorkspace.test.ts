import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import EmptyWorkspace from './EmptyWorkspace.svelte'

describe('EmptyWorkspace', () => {
  // FR-SEED-009, FR-SEED-010
  it('offers an administrator the demo content', async () => {
    const onseed = vi.fn()
    render(EmptyWorkspace, { canSeed: true, seeding: false, error: '', onseed })

    expect(
      screen.getByRole('heading', { level: 1, name: 'This workspace is empty' }),
    ).toBeInTheDocument()
    await userEvent.click(
      screen.getByRole('button', { name: 'Add demo content' }),
    )
    expect(onseed).toHaveBeenCalledOnce()
  })

  // FR-SEED-009, FR-SEED-011
  it('tells anyone else the workspace is empty without an action', () => {
    render(EmptyWorkspace, {
      canSeed: false,
      seeding: false,
      error: '',
      onseed: vi.fn(),
    })

    expect(
      screen.getByRole('heading', { level: 1, name: 'This workspace is empty' }),
    ).toBeInTheDocument()
    expect(screen.getByText(/An administrator can add/)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  // FR-SEED-013
  it('disables the action while the demo is being added', () => {
    render(EmptyWorkspace, {
      canSeed: true,
      seeding: true,
      error: '',
      onseed: vi.fn(),
    })

    const button = screen.getByRole('button', { name: 'Adding demo content…' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
  })

  // FR-SEED-013
  it('shows a failure and offers the action again', () => {
    render(EmptyWorkspace, {
      canSeed: true,
      seeding: false,
      error: 'Forbidden',
      onseed: vi.fn(),
    })

    expect(screen.getByRole('alert')).toHaveTextContent('Forbidden')
    expect(
      screen.getByRole('button', { name: 'Add demo content' }),
    ).toBeEnabled()
  })
})
