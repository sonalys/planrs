import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import AccessGraph from './AccessGraph.svelte'
import { getAccessGraphCanvasEngine } from './accessGraphCanvasEngine'
import {
  folderKey,
  INHERIT_SUBJECT,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { GroupSummary, UserDirectoryEntry } from '@/lib/models/types'

const alice = userId('0190a000-0000-7000-8000-000000000501')
const bob = userId('0190a000-0000-7000-8000-000000000502')
const carol = userId('0190a000-0000-7000-8000-000000000503')

const PROJECTS = folderKey(
  `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000511`,
)

const USERS: UserDirectoryEntry[] = [
  { id: alice, username: 'alice', first_name: 'Alice', groups: ['admin', 'member'] },
  { id: bob, username: 'bob', first_name: 'Bob', groups: ['member'] },
  { id: carol, username: 'carol', first_name: 'Carol', groups: ['member'] },
]

const GROUPS: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
]

function requireEngine(container: HTMLElement) {
  const surface = container.querySelector<HTMLElement>('.access-graph-viewport')
  if (!surface) throw new Error('expected .access-graph-viewport')
  const engine = getAccessGraphCanvasEngine(surface)
  if (!engine) throw new Error('expected AccessGraphCanvasEngine')
  return { surface, engine }
}

function worldToClient(
  surface: HTMLElement,
  wx: number,
  wy: number,
): { x: number; y: number } {
  const engine = getAccessGraphCanvasEngine(surface)
  if (!engine) throw new Error('expected AccessGraphCanvasEngine')
  const vp = engine.getViewport()
  const rect = surface.getBoundingClientRect()
  return {
    x: rect.left + vp.x + wx * vp.zoom,
    y: rect.top + vp.y + wy * vp.zoom,
  }
}

async function clickCanvasPoint(
  surface: HTMLElement,
  wx: number,
  wy: number,
): Promise<void> {
  const pt = worldToClient(surface, wx, wy)
  await fireEvent.pointerDown(surface, {
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    clientX: pt.x,
    clientY: pt.y,
  })
  await fireEvent.pointerUp(surface, {
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: pt.x,
    clientY: pt.y,
  })
}

describe('AccessGraph', () => {
  it('renders on the HiDPI canvas engine with merged column, pointer hit-testing, arrow navigation, Escape, ZoomControl, Fit, and fullscreen', async () => {
    const user = userEvent.setup()
    const { container } = render(AccessGraph, {
      props: {
        target: { kind: 'document', id: 'doc-1', label: 'Launch Plan' },
        ancestors: [
          { key: WORKSPACE_FOLDER_KEY, label: 'Workspace' },
          { key: PROJECTS, label: 'Projects' },
        ],
        users: USERS,
        groups: GROUPS,
        relations: { [bob]: 'none' },
        ownerId: alice,
        currentUserId: alice,
        inherited: [
          {
            subject_id: 'group:member',
            relation: 'viewer',
            folder: PROJECTS,
            folderLabel: 'Projects',
          },
        ],
        dirty: true,
      },
    })

    expect(container.querySelector('canvas.access-graph-canvas')).not.toBeNull()
    expect(screen.getByText('Unsaved preview')).toBeInTheDocument()

    const { surface, engine } = requireEngine(container)
    const nodeIds = engine.getNodes().map((n) => n.id)
    expect(nodeIds).toContain(`user:${alice}`)
    expect(nodeIds).toContain(`user:${bob}`)
    expect(nodeIds).toContain('group:member')
    expect(nodeIds).toContain('public:*')
    expect(nodeIds).not.toContain(`user:${carol}`)
    expect(engine.getSegments().length).toBeGreaterThan(0)
    expect(
      engine.getHubs().filter((h) => h.id === 'hub:scope:target|Restricted'),
    ).toHaveLength(1)

    const bobNode = engine.getNodes().find((n) => n.id === `user:${bob}`)
    if (!bobNode) throw new Error('expected bob node')
    const bobPt = worldToClient(
      surface,
      bobNode.x + bobNode.w / 2,
      bobNode.y + bobNode.h / 2,
    )
    await fireEvent.pointerMove(surface, {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: bobPt.x,
      clientY: bobPt.y,
    })
    expect(engine.getScene()?.hoveredId).toBe(`user:${bob}`)
    expect(engine.getScene()?.pinnedId).toBeNull()

    await clickCanvasPoint(
      surface,
      bobNode.x + bobNode.w / 2,
      bobNode.y + bobNode.h / 2,
    )
    expect(engine.getScene()?.pinnedId).toBe(`user:${bob}`)
    expect(document.activeElement).toBe(surface)

    await user.keyboard('{ArrowRight}')
    expect(engine.getScene()?.pinnedId).toBe('scope:target')

    await user.keyboard('{Escape}')
    expect(engine.getScene()?.pinnedId).toBeNull()
    expect(document.activeElement).not.toBe(surface)

    const restrictedHub = engine
      .getHubs()
      .find((h) => h.id === 'hub:scope:target|Restricted')
    if (!restrictedHub) throw new Error('expected Restricted hub')
    await clickCanvasPoint(surface, restrictedHub.x, restrictedHub.y)
    expect(engine.getScene()?.pinnedId).toBe(restrictedHub.id)
    await user.keyboard('{Escape}')
    expect(engine.getScene()?.pinnedId).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(
      screen.getByRole('button', { name: 'Reset zoom to 100%' }),
    ).toHaveTextContent('110%')
    expect(
      screen.getByRole('button', { name: 'Fit graph to view' }),
    ).toBeInTheDocument()

    const expandBtn = screen.getByRole('button', {
      name: 'Expand graph to full screen',
    })
    await user.click(expandBtn)
    expect(
      screen.getByRole('button', { name: 'Exit full screen' }),
    ).toHaveAttribute('aria-pressed', 'true')
    await user.keyboard('{Escape}')
    expect(
      screen.getByRole('button', { name: 'Expand graph to full screen' }),
    ).toHaveAttribute('aria-pressed', 'false')
  })

  it('omits Workspace on Private folders, groups non-granular members under Members, and searches member names', async () => {
    const { container } = render(AccessGraph, {
      props: {
        target: { kind: 'folder', id: PROJECTS, label: 'Projects' },
        ancestors: [{ key: WORKSPACE_FOLDER_KEY, label: 'Workspace' }],
        users: USERS,
        groups: GROUPS,
        relations: { [INHERIT_SUBJECT]: 'none', [carol]: 'viewer' },
        ownerId: alice,
        currentUserId: alice,
        inherited: [
          {
            subject_id: 'group:member',
            relation: 'viewer',
            folder: WORKSPACE_FOLDER_KEY,
            folderLabel: 'Workspace',
          },
        ],
      },
    })

    const { engine } = requireEngine(container)
    expect(engine.getNodes().map((n) => n.title)).not.toContain('Workspace')
    expect(engine.getNodes().map((n) => n.id)).toContain('group:member')
    expect(engine.getNodes().map((n) => n.id)).not.toContain(`user:${bob}`)

    const search = screen.getByRole('searchbox', {
      name: 'Filter authorization graph',
    })
    await fireEvent.input(search, { target: { value: 'bob' } })

    const filteredIds = engine.getNodes().map((n) => n.id)
    expect(filteredIds).toContain('group:member')
    expect(filteredIds).not.toContain(`user:${carol}`)
  })
})
