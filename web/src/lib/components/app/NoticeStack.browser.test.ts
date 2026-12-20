import { render, screen, waitFor, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import {
  clearNotices,
  dismissNotice,
  holdNotices,
  NOTICE_DURATION_MS,
  noticesState,
  releaseNotices,
  showError,
  showNotice,
  showWarning,
} from '@/lib/app/core/notices.svelte'
import NoticeStackHarness from '@/test/NoticeStackHarness.svelte'
import AutomationEditor from '@/lib/components/app/automations/AutomationEditor.svelte'
import { newAutomationDraft } from '@/lib/models/automations/automations'

function devtools(): {
  send: (method: string, params?: object) => Promise<unknown>
} {
  return cdp() as unknown as ReturnType<typeof devtools>
}

async function noticeItems(count: number): Promise<HTMLElement[]> {
  const region = screen.getByRole('region', { name: 'Notifications' })
  await waitFor(() =>
    expect(within(region).getAllByRole('listitem')).toHaveLength(count),
  )
  return within(region).getAllByRole('listitem')
}

function noticeItemsNow(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '.notice-item:not([data-leaving])',
    ),
  ]
}

async function settledItems(count: number): Promise<HTMLElement[]> {
  const items = await noticeItems(count)
  await Promise.all(
    items.flatMap((item) =>
      item
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished),
    ),
  )
  return items
}

function popoverProbe(): HTMLElement {
  const probe = document.createElement('div')
  probe.className = 'floating-menu context-menu'
  probe.style.color = 'var(--text)'
  document.body.append(probe)
  return probe
}

beforeEach(() => clearNotices())

afterEach(async () => {
  releaseNotices()
  clearNotices()
  await devtools().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  })
})

describe('NoticeStack in a browser', () => {
  it('draws notices on the popover surface above the page', async () => {
    await page.viewport(1024, 768)
    render(NoticeStackHarness)
    showNotice('Duplicated 1 page.')
    showWarning('Some images were not copied.')
    showError('Could not upload “a.png”.')
    const [success, warning, error] = await settledItems(3)
    const probe = popoverProbe()

    const surface = getComputedStyle(success)
    const expected = getComputedStyle(probe)
    expect(surface.backgroundColor).toBe(expected.backgroundColor)
    expect(surface.borderTopColor).toBe(expected.borderTopColor)
    expect(surface.borderTopWidth).toBe('1px')
    expect(surface.borderTopStyle).toBe('solid')
    expect(surface.boxShadow).toBe(expected.boxShadow)
    expect(surface.borderTopLeftRadius).toBe('8px')
    expect(surface.color).toBe(expected.color)

    const iconColor = (item: HTMLElement) =>
      getComputedStyle(item.querySelector('.notice-icon') as Element).color
    expect(
      new Set([iconColor(success), iconColor(warning), iconColor(error)]).size,
    ).toBe(3)
    const iconShape = (item: HTMLElement) =>
      item.querySelector('.notice-icon svg')?.innerHTML
    expect(
      new Set([iconShape(success), iconShape(warning), iconShape(error)]).size,
    ).toBe(3)

    const stack = screen.getByRole('region', { name: 'Notifications' })
    expect(stack.matches(':popover-open')).toBe(true)
    const box = stack.getBoundingClientRect()
    expect(document.documentElement.clientWidth - box.right).toBe(20)
    expect(window.innerHeight - box.bottom).toBe(20)
    expect(box.width).toBe(380)
    expect(error.getBoundingClientRect().top).toBeGreaterThan(
      success.getBoundingClientRect().top,
    )
    probe.remove()
  })
  it('wraps a long message on a narrow window', async () => {
    await page.viewport(320, 640)
    render(NoticeStackHarness)
    showError(
      'Could not upload “a-very-long-file-name-without-any-spaces-at-all.png”: the server refused it because the workspace has no room left.',
    )
    const [notice] = await settledItems(1)

    expect(notice.getBoundingClientRect().width).toBe(280)
    const message = notice.querySelector('.notice-message') as HTMLElement
    expect(message.scrollWidth).toBeLessThanOrEqual(message.clientWidth)
    expect(message.getBoundingClientRect().height).toBeGreaterThan(40)
  })
  it('pops in and out, and the stack opens and closes its room', async () => {
    await page.viewport(1024, 768)
    await devtools().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    })
    render(NoticeStackHarness)
    showNotice('Saved.')
    const [entering] = await noticeItems(1)
    const properties = (item: HTMLElement) =>
      item
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => (animation as CSSTransition).transitionProperty)

    expect(properties(entering)).toEqual(
      expect.arrayContaining(['opacity', 'translate', 'scale', 'height']),
    )

    await waitFor(() => expect(properties(entering)).toEqual([]))
    const height = entering.getBoundingClientRect().height
    dismissNotice(noticesState.notices[0].id)
    await waitFor(() => expect(entering).toHaveAttribute('data-leaving'))
    expect(properties(entering)).toEqual(
      expect.arrayContaining(['opacity', 'scale', 'height']),
    )
    await waitFor(() =>
      expect(entering.getBoundingClientRect().height).toBeLessThan(height),
    )
    await waitFor(() => expect(entering.isConnected).toBe(false))
  })
  it('only fades with reduced motion', async () => {
    await page.viewport(1024, 768)
    await devtools().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    })
    render(NoticeStackHarness)
    showNotice('Saved.')
    const [still] = await noticeItems(1)

    expect(
      still
        .getAnimations()
        .map((animation) => (animation as CSSTransition).transitionProperty),
    ).toEqual(['opacity'])
  })
  it('empties the ring as time runs out and stops it while held', async () => {
    await page.viewport(1024, 768)
    render(NoticeStackHarness)
    showWarning('Could not copy.')
    const [notice] = await noticeItems(1)
    const circle = notice.querySelector('.notice-ring circle') as SVGElement
    const [countdown] = circle.getAnimations()

    expect((countdown as CSSAnimation).animationName).toBe('notice-countdown')
    expect(countdown.effect?.getComputedTiming().duration).toBe(
      NOTICE_DURATION_MS,
    )
    await waitFor(() =>
      expect(
        Number.parseFloat(getComputedStyle(circle).strokeDashoffset),
      ).toBeGreaterThan(0),
    )

    holdNotices()
    await waitFor(() => expect(countdown.playState).toBe('paused'))
    releaseNotices()
    await waitFor(() => expect(countdown.playState).toBe('running'))
  })
  it('keeps focus on a notice a repeat moves to the bottom', async () => {
    await page.viewport(1024, 768)
    render(NoticeStackHarness)
    showWarning('Could not copy.')
    showNotice('Saved.')
    const [warning] = await settledItems(2)
    const button = warning.querySelector('.notice-dismiss') as HTMLElement
    button.focus()

    showWarning('Could not copy.')
    const [, moved] = await noticeItems(2)

    expect(moved).toBe(warning)
    await waitFor(() => expect(document.activeElement).toBe(button))
  })
  it('lets the timers run after a click on Dismiss once the pointer leaves', async () => {
    await page.viewport(1024, 768)
    render(NoticeStackHarness)
    const outside = document.createElement('div')
    outside.style.cssText =
      'position:fixed;top:0;left:0;width:200px;height:200px'
    document.body.append(outside)
    showNotice('first')
    showNotice('second')
    const [first] = await settledItems(2)
    const region = screen.getByRole('region', { name: 'Notifications' })

    await userEvent.click(first.querySelector('.notice-dismiss') as HTMLElement)
    await waitFor(() => expect(noticeItemsNow()).toHaveLength(1))
    expect(region.contains(document.activeElement)).toBe(true)
    await userEvent.hover(outside)

    await waitFor(() => expect(region).not.toHaveAttribute('data-held'))
    outside.remove()
  })

  it('shifts upward to avoid covering automation editor footers and flow docks', async () => {
    await page.viewport(1024, 768)
    render(NoticeStackHarness)
    showNotice('Enable notifications to stay updated.')
    await settledItems(1)
    const stack = screen.getByRole('region', { name: 'Notifications' })
    const defaultBottom = () =>
      Math.round(window.innerHeight - stack.getBoundingClientRect().bottom)

    expect(defaultBottom()).toBe(20)

    const legacyFooter = document.createElement('div')
    legacyFooter.className = 'automation-editor-actions'
    const flowRoot = document.createElement('div')
    flowRoot.className = 'flow-editor-root'
    try {
      document.body.append(legacyFooter)
      await waitFor(() => expect(defaultBottom()).toBeGreaterThanOrEqual(80))
      legacyFooter.remove()
      await waitFor(() => expect(defaultBottom()).toBe(20))

      document.body.append(flowRoot)
      await waitFor(() => expect(defaultBottom()).toBeGreaterThanOrEqual(120))

      const dock = document.createElement('div')
      dock.className = 'flow-bottom-dock expanded'
      flowRoot.append(dock)
      await waitFor(() => expect(defaultBottom()).toBeGreaterThanOrEqual(340))

      flowRoot.remove()
      await waitFor(() => expect(defaultBottom()).toBe(20))
    } finally {
      legacyFooter.remove()
      flowRoot.remove()
    }
  })

  it('clears a wrapped legacy AutomationEditor footer at 390x844 without overlap', async () => {
    await page.viewport(390, 844)
    render(NoticeStackHarness)

    const shell = document.createElement('div')
    shell.style.cssText =
      'position:fixed;inset:0;overflow:auto;padding:12px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:flex-end;'
    document.body.append(shell)

    const editor = render(AutomationEditor, {
      target: shell,
      props: {
        draft: newAutomationDraft('notice-mobile-qa'),
        variables: [],
        canEdit: true,
        analyze: () => ({
          problems: [],
          analysis: null,
          listing: null,
        }),
        check: () => ({
          type: { type: 'any' },
          type_name: 'any',
          understood: true,
          diagnostics: [],
        }),
        complete: () => [],
        onsave: () => true,
        oncancel: () => {},
      },
    })

    try {
      const actions = shell.querySelector(
        '.automation-editor-actions',
      ) as HTMLElement
      expect(actions).not.toBeNull()
      await waitFor(() => {
        expect(actions.getBoundingClientRect().height).toBeGreaterThan(72)
      })

      showNotice('Saved automation.')
      await settledItems(1)
      const stack = screen.getByRole('region', { name: 'Notifications' })

      await waitFor(() => {
        const noticeRect = stack.getBoundingClientRect()
        const actionsRect = actions.getBoundingClientRect()
        expect(noticeRect.bottom).toBeLessThanOrEqual(actionsRect.top)
      })
    } finally {
      editor.unmount()
      shell.remove()
    }
  })
})
