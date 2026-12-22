import '@/styles/tokens.css'
import '@/styles/base.css'
import '@/styles/controls.css'
import '@/styles/share-page.css'
import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { cdp } from 'vitest/browser'
import { folderKey, userId, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { GroupSummary, UserDirectoryEntry } from '@/lib/models/types'
import AccessGraph from './AccessGraph.svelte'
import { getAccessGraphCanvasEngine } from './accessGraphCanvasEngine'

const alice = userId('0190a000-0000-7000-8000-000000000701')
const bob = userId('0190a000-0000-7000-8000-000000000702')

const RESOURCES = folderKey(
  `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000711`,
)

const USERS: UserDirectoryEntry[] = [
  { id: alice, username: 'alice', first_name: 'Alice', groups: ['admin', 'member'] },
  { id: bob, username: 'bob', first_name: 'Bob', groups: ['member'] },
]

const GROUPS: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
]

let hostEl: HTMLDivElement | null = null

afterEach(() => {
  hostEl?.remove()
  hostEl = null
})

describe('AccessGraph crisp HiDPI canvas in a real browser', () => {
  it('fits at 100% on wide viewports and sizes the canvas backing store to the exact content box', async () => {
    await page.viewport(1280, 900)
    hostEl = document.createElement('div')
    hostEl.style.width = '1120px'
    hostEl.style.height = '640px'
    hostEl.style.display = 'flex'
    hostEl.style.flexDirection = 'column'
    document.body.appendChild(hostEl)

    const { container } = render(AccessGraph, {
      target: hostEl,
      props: {
        target: { kind: 'document', id: 'doc-1', label: 'Shared resources' },
        ancestors: [
          { key: WORKSPACE_FOLDER_KEY, label: 'Workspace' },
          { key: RESOURCES, label: 'Resources' },
        ],
        users: USERS,
        groups: GROUPS,
        relations: { [bob]: 'none' },
        ownerId: alice,
        currentUserId: alice,
        inherited: [
          {
            subject_id: '*',
            relation: 'viewer',
            folder: RESOURCES,
            folderLabel: 'Resources',
          },
        ],
      },
    })

    const graphSection = container.querySelector<HTMLElement>('.access-graph')
    if (graphSection) {
      graphSection.style.flex = '1 1 auto'
      graphSection.style.minHeight = '0'
    }

    const surface = container.querySelector<HTMLElement>('.access-graph-viewport')
    const canvas = container.querySelector<HTMLCanvasElement>(
      'canvas.access-graph-canvas',
    )
    expect(surface).not.toBeNull()
    expect(canvas).not.toBeNull()
    if (!surface || !canvas) return

    await waitFor(() => {
      const rect = canvas.getBoundingClientRect()
      expect(rect.width).toBeGreaterThan(1000)
      expect(rect.height).toBeGreaterThan(500)
      expect(canvas.width).toBe(
        Math.round(rect.width * window.devicePixelRatio),
      )
      expect(canvas.height).toBe(
        Math.round(rect.height * window.devicePixelRatio),
      )
    })

    const engine = getAccessGraphCanvasEngine(surface)
    expect(engine).not.toBeNull()
    expect(engine?.getViewport().zoom).toBe(1)
    expect(
      screen.getByRole('button', { name: 'Reset zoom to 100%' }),
    ).toHaveTextContent('100%')
    expect(canvas.style.width).toBe('')
    expect(canvas.style.height).toBe('')

    for (const hub of engine?.getHubs() ?? []) {
      expect(hub.w % 2).toBe(0)
      expect(Number.isInteger(hub.halfWidth)).toBe(true)
    }

    hostEl.style.width = '520px'
    await waitFor(() => {
      const zoom = engine?.getViewport().zoom ?? 1
      expect(zoom).toBeLessThan(1)
      expect(zoom).toBeGreaterThanOrEqual(0.35)
    })
  })

  it('animates hero expand and collapse smoothly with zero black frames and opaque expand button hover', async () => {
    await page.viewport(1080, 720)
    const session = cdp() as unknown as {
      send: (method: string, params?: object) => Promise<unknown>
    }
    await session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    })
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1080,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    hostEl = document.createElement('div')
    hostEl.style.cssText =
      'padding: 40px; width: 760px; height: 420px; display: flex; flex-direction: column;'
    document.body.appendChild(hostEl)

    const { container } = render(AccessGraph, {
      target: hostEl,
      props: {
        target: { kind: 'document', id: 'doc-hero', label: 'Hero Graph' },
        ancestors: [
          { key: WORKSPACE_FOLDER_KEY, label: 'Workspace' },
          { key: RESOURCES, label: 'Resources' },
        ],
        users: USERS,
        groups: GROUPS,
        relations: { [bob]: 'none' },
        ownerId: alice,
        currentUserId: alice,
        inherited: [],
      },
    })

    const graphSection = container.querySelector<HTMLElement>('.access-graph')
    if (graphSection) {
      graphSection.style.flex = '1 1 auto'
      graphSection.style.minHeight = '0'
    }

    const canvas = container.querySelector<HTMLCanvasElement>(
      'canvas.access-graph-canvas',
    )
    const expandBtn = screen.getByRole('button', {
      name: 'Expand graph to full screen',
    })
    if (!canvas) throw new Error('expected access graph canvas')

    const observedWidths = new Set<number>()
    const blackFrames: Array<{ width: number; height: number }> = []
    let sampling = false
    let rafId = 0

    const samplePixel = () => {
      if (canvas.width < 4 || canvas.height < 4) return
      observedWidths.add(canvas.width)
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const data = ctx.getImageData(
        Math.floor(canvas.width / 2),
        Math.floor(canvas.height / 2),
        1,
        1,
      ).data
      if ((data[0] ?? 0) === 0 && (data[1] ?? 0) === 0 && (data[2] ?? 0) === 0) {
        blackFrames.push({ width: canvas.width, height: canvas.height })
      }
    }
    const tickSample = () => {
      if (!sampling) return
      samplePixel()
      rafId = requestAnimationFrame(tickSample)
    }

    try {
      await userEvent.hover(expandBtn)
      const hoverStyle = getComputedStyle(expandBtn)
      expect(hoverStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
      expect(hoverStyle.backgroundImage).toContain('linear-gradient')
      expect(hoverStyle.filter).toBe('none')

      await waitFor(() => expect(canvas.width).toBeGreaterThan(500))
      samplePixel()
      sampling = true
      rafId = requestAnimationFrame(tickSample)

      await userEvent.click(expandBtn)
      await waitFor(() => {
        expect(
          container.querySelector('.access-graph-viewport.expanded'),
        ).not.toBeNull()
      })
      await new Promise((resolve) => setTimeout(resolve, 340))

      const collapseBtn = screen.getByRole('button', {
        name: 'Exit full screen',
      })
      await userEvent.click(collapseBtn)
      await waitFor(() => {
        expect(
          container.querySelector('.access-graph-viewport.expanded'),
        ).toBeNull()
      })
      await new Promise((resolve) => setTimeout(resolve, 60))

      sampling = false
      cancelAnimationFrame(rafId)
      expect(observedWidths.size).toBeGreaterThan(2)
      expect(blackFrames).toEqual([])
    } finally {
      sampling = false
      cancelAnimationFrame(rafId)
      await session.send('Emulation.setEmulatedMedia', { features: [] })
      await session.send('Emulation.clearDeviceMetricsOverride')
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    }
  })
})
