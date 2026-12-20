import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  closeConfirm,
  dialogsState,
  requestConfirm,
} from '@/lib/app/core/dialogs.svelte'
import { registerCoreLifecycle } from '@/lib/app/core/lifecycle'
import { routingState } from '@/lib/app/core/routing.svelte'
import { documentId } from '@/lib/models/ids'
import type { AutomationsRoute } from '@/lib/navigation/router'
import AppOverlays from './AppOverlays.svelte'

const PAGE_A = documentId('0190a000-0000-7000-8000-000000000501')
const PAGE_B = documentId('0190a000-0000-7000-8000-000000000502')
const BLOCK_1 = '0190a000-0000-7000-8000-000000000601'
const BLOCK_2 = '0190a000-0000-7000-8000-000000000602'

describe('AppOverlays', () => {
  afterEach(() => {
    dialogsState.confirmBusy = false
    closeConfirm()
    routingState.selectedId = null
    routingState.selectedFolderId = null
    routingState.focusedSectionKey = null
    window.history.replaceState(null, '', '#/')
  })

  it('keeps a confirm dialog open when intra-page block focus changes or clears on the same page', async () => {
    routingState.selectedId = PAGE_A
    routingState.focusedSectionKey = BLOCK_1
    render(AppOverlays)

    requestConfirm({
      title: 'Delete property “Score”?',
      message: 'This removes the property from the page.',
      confirmLabel: 'Delete',
      action: vi.fn(),
    })

    expect(
      await screen.findByRole('dialog', { name: 'Delete property “Score”?' }),
    ).toBeInTheDocument()

    routingState.focusedSectionKey = null
    await Promise.resolve()
    expect(dialogsState.confirmDialog).not.toBeNull()
    expect(
      screen.getByRole('dialog', { name: 'Delete property “Score”?' }),
    ).toBeInTheDocument()

    routingState.focusedSectionKey = BLOCK_2
    await Promise.resolve()
    expect(dialogsState.confirmDialog).not.toBeNull()
  })

  it('closes a pending global confirm dialog when navigating to a different route', async () => {
    routingState.selectedId = PAGE_A
    render(AppOverlays)

    requestConfirm({
      title: 'Delete property “Score”?',
      message: 'This removes the property from the page.',
      confirmLabel: 'Delete',
      action: vi.fn(),
    })

    expect(
      await screen.findByRole('dialog', { name: 'Delete property “Score”?' }),
    ).toBeInTheDocument()

    routingState.selectedId = PAGE_B
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'Delete property “Score”?' }),
      ).toBeNull()
    })
    expect(dialogsState.confirmDialog).toBeNull()
  })

  it('closes on route hashchange while ignoring non-route and same-page block-focus hashes', async () => {
    routingState.selectedId = PAGE_A
    window.history.replaceState(null, '', `#/p/${PAGE_A}`)
    render(AppOverlays)

    requestConfirm({
      title: 'Delete property “Score”?',
      message: 'This removes the property from the page.',
      confirmLabel: 'Delete',
      action: vi.fn(),
    })

    expect(
      await screen.findByRole('dialog', { name: 'Delete property “Score”?' }),
    ).toBeInTheDocument()

    window.history.replaceState(null, '', '#not-a-route')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await Promise.resolve()
    expect(dialogsState.confirmDialog).not.toBeNull()

    window.history.replaceState(null, '', `#/p/${PAGE_A}/b/${BLOCK_1}`)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await Promise.resolve()
    expect(dialogsState.confirmDialog).not.toBeNull()

    window.history.replaceState(null, '', `#/p/${PAGE_B}`)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await waitFor(() => {
      expect(dialogsState.confirmDialog).toBeNull()
    })
  })

  it('keeps an in-flight confirmBusy dialog open across route and hashchange transitions', async () => {
    routingState.selectedId = PAGE_A
    window.history.replaceState(null, '', `#/p/${PAGE_A}`)
    render(AppOverlays)

    requestConfirm({
      title: 'Delete property “Score”?',
      message: 'This removes the property from the page.',
      confirmLabel: 'Delete',
      action: vi.fn(),
    })

    expect(
      await screen.findByRole('dialog', { name: 'Delete property “Score”?' }),
    ).toBeInTheDocument()

    dialogsState.confirmBusy = true
    routingState.selectedId = PAGE_B
    window.history.replaceState(null, '', `#/p/${PAGE_B}`)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await Promise.resolve()

    expect(dialogsState.confirmDialog).not.toBeNull()
    expect(
      screen.getByRole('dialog', { name: 'Delete property “Score”?' }),
    ).toBeInTheDocument()
  })

  it('re-arms route tracking cleanly on back-to-back requestConfirm replacement', async () => {
    routingState.selectedId = PAGE_A
    render(AppOverlays)

    requestConfirm({
      title: 'First confirm',
      message: 'First prompt.',
      confirmLabel: 'Confirm',
      action: vi.fn(),
    })
    expect(
      await screen.findByRole('dialog', { name: 'First confirm' }),
    ).toBeInTheDocument()

    requestConfirm({
      title: 'Second confirm',
      message: 'Second prompt.',
      confirmLabel: 'Confirm',
      action: vi.fn(),
    })
    expect(
      await screen.findByRole('dialog', { name: 'Second confirm' }),
    ).toBeInTheDocument()

    routingState.selectedId = PAGE_B
    await waitFor(() => {
      expect(dialogsState.confirmDialog).toBeNull()
    })
  })

  it('does not strip /b/ suffixes on non-block routes while stripping block focus on page routes', async () => {
    let automationsRoute: AutomationsRoute | null = {
      view: 'edit',
      id: 'rule-1',
      mapPath: ['a'],
    }
    const dispose = registerCoreLifecycle({
      getAutomationsRoute: () => automationsRoute,
    })
    try {
      routingState.selectedId = PAGE_A
      window.history.replaceState(
        null,
        '',
        `#/p/${PAGE_A}/automations/rule-1/map/a`,
      )
      render(AppOverlays)

      requestConfirm({
        title: 'Delete automation “Rule 1”?',
        message: 'This removes the automation.',
        confirmLabel: 'Delete',
        action: vi.fn(),
      })

      expect(
        await screen.findByRole('dialog', {
          name: 'Delete automation “Rule 1”?',
        }),
      ).toBeInTheDocument()

      window.history.replaceState(
        null,
        '',
        `#/p/${PAGE_A}/automations/rule-1/map/a/b/notes`,
      )
      window.dispatchEvent(new HashChangeEvent('hashchange'))
      await waitFor(() => {
        expect(dialogsState.confirmDialog).toBeNull()
      })

      automationsRoute = null
      routingState.selectedId = null
      await Promise.resolve()
      routingState.selectedId = PAGE_A
      window.history.replaceState(null, '', `#/p/${PAGE_A}`)

      requestConfirm({
        title: 'Delete property “Score”?',
        message: 'This removes the property from the page.',
        confirmLabel: 'Delete',
        action: vi.fn(),
      })

      expect(
        await screen.findByRole('dialog', { name: 'Delete property “Score”?' }),
      ).toBeInTheDocument()

      window.history.replaceState(null, '', `#/p/${PAGE_A}/b/${BLOCK_1}`)
      window.dispatchEvent(new HashChangeEvent('hashchange'))
      await Promise.resolve()
      expect(dialogsState.confirmDialog).not.toBeNull()
    } finally {
      dispose()
    }
  })
})
