import '@/styles/tokens.css'
import '@/styles/base.css'
import '@/styles/controls.css'
import '@/styles/canvas.css'
import '@/styles/share-page.css'
import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import {
  clearThemePreview,
  setThemePreference,
  setThemePreview,
} from '@/lib/app/core/theme.svelte'
import { resolveCanvasBlockTheme } from '@/lib/components/canvas/canvasTheme'
import { folderKey, userId, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { ThemeManifest } from '@/lib/models/theme/schema'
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
let refCanvasRoot: HTMLDivElement | null = null

afterEach(() => {
  clearThemePreview()
  setThemePreference('system')
  hostEl?.remove()
  hostEl = null
  refCanvasRoot?.remove()
  refCanvasRoot = null
})

function renderReferenceColor(
  bgColor: string,
  overlayColor?: string,
): [number, number, number] {
  const probe = document.createElement('canvas')
  probe.width = 1
  probe.height = 1
  const ctx = probe.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('expected 2d context')
  ctx.fillStyle = bgColor
  ctx.fillRect(0, 0, 1, 1)
  if (overlayColor) {
    ctx.fillStyle = overlayColor
    ctx.fillRect(0, 0, 1, 1)
  }
  const d = ctx.getImageData(0, 0, 1, 1).data
  return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0]
}

function readCanvasRgb(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
): [number, number, number] {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('expected 2d context')
  const d = ctx.getImageData(x, y, 1, 1).data
  return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0]
}

function expectRgbClose(
  actual: [number, number, number],
  expected: [number, number, number],
): void {
  expect(Math.abs(actual[0] - expected[0])).toBeLessThanOrEqual(1)
  expect(Math.abs(actual[1] - expected[1])).toBeLessThanOrEqual(1)
  expect(Math.abs(actual[2] - expected[2])).toBeLessThanOrEqual(1)
}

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
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      })
      await session.send('Emulation.clearDeviceMetricsOverride')
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await page.viewport(1079, 720)
      await page.viewport(1080, 720)
    }
  })

  it('matches canvas block background color and grid lines across light, dark, and custom themes', async () => {
    await page.viewport(1280, 900)
    setThemePreference('light')

    refCanvasRoot = document.createElement('div')
    refCanvasRoot.className = 'canvas-root'
    refCanvasRoot.style.width = '200px'
    refCanvasRoot.style.height = '200px'
    document.body.appendChild(refCanvasRoot)

    hostEl = document.createElement('div')
    hostEl.style.width = '1120px'
    hostEl.style.height = '640px'
    hostEl.style.display = 'flex'
    hostEl.style.flexDirection = 'column'
    document.body.appendChild(hostEl)

    const { container } = render(AccessGraph, {
      target: hostEl,
      props: {
        target: { kind: 'document', id: 'doc-theme', label: 'Themed Graph' },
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

    const surface = container.querySelector<HTMLElement>('.access-graph-viewport')
    const canvas = container.querySelector<HTMLCanvasElement>(
      'canvas.access-graph-canvas',
    )
    if (!surface || !canvas || !refCanvasRoot) {
      throw new Error('expected access graph and reference canvas root')
    }
    const refRoot = refCanvasRoot

    await waitFor(() => {
      expect(canvas.width).toBeGreaterThan(1000)
      expect(canvas.height).toBeGreaterThan(500)
    })

    const engine = getAccessGraphCanvasEngine(surface)
    if (!engine) throw new Error('expected AccessGraphCanvasEngine')

    const assertMatchesCanvasBlock = async () => {
      const refTheme = resolveCanvasBlockTheme(refRoot)
      const graphTheme = resolveCanvasBlockTheme(surface)
      expect(graphTheme.paper).toBe(refTheme.paper)
      expect(graphTheme.gridLine).toBe(refTheme.gridLine)
      expect(getComputedStyle(surface).backgroundColor).toBe(
        getComputedStyle(refRoot).backgroundColor,
      )

      const expectedBg = renderReferenceColor(refTheme.paper)
      const expectedGrid = renderReferenceColor(
        refTheme.paper,
        refTheme.gridLine,
      )
      expect(expectedGrid).not.toEqual(expectedBg)

      await waitFor(() => {
        const rect = canvas.getBoundingClientRect()
        const scaleX = canvas.width / rect.width
        const scaleY = canvas.height / rect.height
        const vp = engine.getViewport()
        const baseStep = vp.zoom < 0.5 ? 100 : 20
        const stepX = Math.max(4, baseStep * vp.zoom * scaleX)
        const stepY = Math.max(4, baseStep * vp.zoom * scaleY)
        const ox = Math.round(vp.x * scaleX)
        const oy = Math.round(vp.y * scaleY)
        let gx = Math.round(((ox % stepX) + stepX) % stepX)
        let gy = Math.round(((oy % stepY) + stepY) % stepY)
        if (gx < 2) gx += Math.round(stepX)
        if (gy < 2) gy += Math.round(stepY)
        const midX = gx + Math.round(stepX / 2)
        const midY = gy + Math.round(stepY / 2)

        expectRgbClose(readCanvasRgb(canvas, midX, midY), expectedBg)
        expectRgbClose(readCanvasRgb(canvas, gx, midY), expectedGrid)
        expectRgbClose(readCanvasRgb(canvas, midX, gy), expectedGrid)
      })
    }

    await assertMatchesCanvasBlock()

    setThemePreference('dark')
    await assertMatchesCanvasBlock()

    const customTheme: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.access-graph-canvas',
      name: 'Access Graph Canvas Test',
      version: '1.0.0',
      schemes: 'both',
      variants: {
        light: {
          tokens: {
            '--card-bg': 'rgba(255, 255, 255, 0.58)',
            '--canvas-paper': '#eef4ff',
            '--canvas-grid-line': 'rgba(20, 40, 80, 0.14)',
          },
        },
        dark: {
          tokens: {
            '--card-bg': 'rgba(28, 34, 50, 0.58)',
            '--canvas-paper': '#121724',
            '--canvas-grid-line': 'rgba(255, 255, 255, 0.14)',
          },
        },
      },
    }

    setThemePreview(customTheme, {}, 'light')
    await assertMatchesCanvasBlock()

    setThemePreview(customTheme, {}, 'dark')
    await assertMatchesCanvasBlock()
  })
})
