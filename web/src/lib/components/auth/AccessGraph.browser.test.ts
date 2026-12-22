import '@/styles/tokens.css'
import '@/styles/base.css'
import '@/styles/share-page.css'
import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { page } from 'vitest/browser'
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
})
