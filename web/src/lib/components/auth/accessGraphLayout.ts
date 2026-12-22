import type { Point } from '@/lib/models/canvas/canvas'
import {
  type AccessGraphEdge,
  type AccessGraphScopeNode,
  type AccessGraphSubjectNode,
  type AccessPathStatus,
  accessLevelLabel,
  type EffectiveAccessLevel,
} from '@/lib/models/workspace/accessGraph'
import { nameInitial } from '@/lib/models/workspace/users'
import { avatarColor } from '@/lib/utils/avatar'

const ACCESS_GRAPH_NODE_WIDTH = 240
const ACCESS_GRAPH_NODE_HEIGHT = 62

const ROW_GAP = 16
const CHAIN_GAP = 28
const INHERIT_GAP = 56
const HEADER_HEIGHT = 28
const HUB_MIN_GAP = 40
const HUB_PILL_HEIGHT = 24
const HUB_HORIZONTAL_PAD = 20
const HUB_MIN_WIDTH = 52

type AccessGraphNodeKind = 'subject' | 'ancestor' | 'target'

export type AccessGraphNodeIcon = 'users' | 'link' | 'folder' | 'page' | 'avatar'

export interface AccessGraphNodeVisual {
  id: string
  kind: AccessGraphNodeKind
  x: number
  y: number
  w: number
  h: number
  title: string
  subtitle: string
  icon: AccessGraphNodeIcon
  avatarInitial?: string
  avatarColor?: string
  isPublic: boolean
  isTarget: boolean
  isIsolated: boolean
  subject?: AccessGraphSubjectNode
}

export interface AccessGraphHubVisual {
  id: string
  scopeId: string
  scopeLabel: string
  relationLabel: string
  status: AccessPathStatus
  level: EffectiveAccessLevel
  x: number
  y: number
  w: number
  h: number
  halfWidth: number
  subjectIds: string[]
}

export interface AccessGraphSegmentVisual {
  id: string
  kind: 'to-hub' | 'from-hub'
  fromId: string
  toId: string
  hubId: string
  scopeId: string
  subjectIds: string[]
  status: AccessPathStatus
  level: EffectiveAccessLevel
  x1: number
  y1: number
  cx1: number
  cy1: number
  cx2: number
  cy2: number
  ax: number
  ay: number
  x2: number
  y2: number
}

interface AccessGraphChainLink {
  x: number
  y1: number
  y2: number
}

interface AccessGraphInheritBadge {
  x: number
  y: number
  top: number
  bottom: number
}

export interface AccessGraphLayout {
  hasSubjects: boolean
  colSubjectsX: number
  colScopesX: number
  headerY: number
  width: number
  height: number
  nodes: readonly AccessGraphNodeVisual[]
  nodeById: ReadonlyMap<string, AccessGraphNodeVisual>
  hubs: readonly AccessGraphHubVisual[]
  hubById: ReadonlyMap<string, AccessGraphHubVisual>
  segments: readonly AccessGraphSegmentVisual[]
  chainLinks: readonly AccessGraphChainLink[]
  inheritBadge: AccessGraphInheritBadge | null
}

interface AccessGraphHighlight {
  active: boolean
  segments: ReadonlySet<string>
  hubs: ReadonlySet<string>
  nodes: ReadonlySet<string>
}

export type AccessGraphHitResult =
  | { kind: 'node'; id: string }
  | { kind: 'hub'; id: string }
  | { kind: 'empty' }

function subjectBadge(
  subject: AccessGraphSubjectNode,
  targetKind: 'document' | 'folder',
): string {
  if (subject.isPendingOwner) return 'Owner (on save)'
  if (subject.effectiveLevel !== 'none') {
    return accessLevelLabel(subject.effectiveLevel, targetKind)
  }
  return 'Restricted'
}

function subjectSubtitle(
  subject: AccessGraphSubjectNode,
  targetKind: 'document' | 'folder',
): string {
  if (subject.kind === 'group' || subject.kind === 'public') {
    return subject.subtitle
  }
  const badge = subjectBadge(subject, targetKind)
  return subject.subtitle ? `${badge} · ${subject.subtitle}` : badge
}

export function computeAccessGraphLayout(params: {
  targetKind: 'document' | 'folder'
  targetLabel: string
  subjects: readonly AccessGraphSubjectNode[]
  scopes: readonly AccessGraphScopeNode[]
  edges: readonly AccessGraphEdge[]
  measureLabelWidth?: (label: string) => number
}): AccessGraphLayout {
  const { targetKind, targetLabel, subjects, scopes, edges, measureLabelWidth } =
    params

  const ancestorScopes = scopes.filter((scope) => !scope.isTarget)
  const targetScope = scopes.find((scope) => scope.isTarget) ?? null

  const hasSubjects = subjects.length > 0
  const colSubjectsX = 0
  const hubCenterX = hasSubjects ? ACCESS_GRAPH_NODE_WIDTH + 132 : 0
  const colScopesX = hasSubjects ? hubCenterX + 132 : 0

  const scopeLabelById = new Map<string, string>()
  for (const scope of scopes) {
    scopeLabelById.set(scope.id, scope.label)
  }

  const hubBuilders = new Map<
    string,
    {
      id: string
      scopeId: string
      scopeLabel: string
      relationLabel: string
      status: AccessPathStatus
      level: EffectiveAccessLevel
      edges: AccessGraphEdge[]
      subjectIds: Set<string>
    }
  >()

  for (const edge of edges) {
    const hubId = `hub:${edge.scopeId}|${edge.relationLabel}`
    let builder = hubBuilders.get(hubId)
    if (!builder) {
      builder = {
        id: hubId,
        scopeId: edge.scopeId,
        scopeLabel: scopeLabelById.get(edge.scopeId) ?? targetLabel,
        relationLabel: edge.relationLabel,
        status: edge.status,
        level: edge.level,
        edges: [],
        subjectIds: new Set<string>(),
      }
      hubBuilders.set(hubId, builder)
    } else if (
      edge.status === 'effective' ||
      (edge.status === 'blocked' && builder.status !== 'effective')
    ) {
      builder.status = edge.status
    }
    builder.edges.push(edge)
    builder.subjectIds.add(edge.subjectId)
  }

  const boxes = new Map<string, { x: number; y: number; w: number; h: number }>()
  const columnTop = HEADER_HEIGHT
  let cursorY = columnTop
  const chainLinks: AccessGraphChainLink[] = []
  const chainCenterX = colScopesX + ACCESS_GRAPH_NODE_WIDTH / 2

  for (let i = 0; i < ancestorScopes.length; i += 1) {
    const scope = ancestorScopes[i]
    boxes.set(scope.id, {
      x: colScopesX,
      y: cursorY,
      w: ACCESS_GRAPH_NODE_WIDTH,
      h: ACCESS_GRAPH_NODE_HEIGHT,
    })
    if (i < ancestorScopes.length - 1) {
      chainLinks.push({
        x: chainCenterX,
        y1: cursorY + ACCESS_GRAPH_NODE_HEIGHT,
        y2: cursorY + ACCESS_GRAPH_NODE_HEIGHT + CHAIN_GAP,
      })
      cursorY += ACCESS_GRAPH_NODE_HEIGHT + CHAIN_GAP
    } else {
      cursorY += ACCESS_GRAPH_NODE_HEIGHT
    }
  }

  let inheritBadge: AccessGraphInheritBadge | null = null
  if (ancestorScopes.length > 0 && targetScope) {
    inheritBadge = {
      x: chainCenterX,
      y: cursorY + INHERIT_GAP / 2,
      top: cursorY,
      bottom: cursorY + INHERIT_GAP,
    }
    cursorY += INHERIT_GAP
  }

  if (targetScope) {
    boxes.set(targetScope.id, {
      x: colScopesX,
      y: cursorY,
      w: ACCESS_GRAPH_NODE_WIDTH,
      h: ACCESS_GRAPH_NODE_HEIGHT,
    })
  }

  const centerY = (id: string): number => {
    const box = boxes.get(id)
    return box
      ? box.y + box.h / 2
      : columnTop + ACCESS_GRAPH_NODE_HEIGHT / 2
  }

  const orderedSubjects = [...subjects]
  const subjectBaseIdx = new Map(
    orderedSubjects.map((subject, idx) => [subject.id, idx]),
  )
  const subjectBarycenter = new Map<string, number>()
  for (const subject of orderedSubjects) {
    const targets = edges
      .filter((edge) => edge.subjectId === subject.id)
      .map((edge) => centerY(edge.scopeId))
    const avg =
      targets.length > 0
        ? targets.reduce((sum, val) => sum + val, 0) / targets.length
        : Number.POSITIVE_INFINITY
    subjectBarycenter.set(subject.id, avg)
  }
  orderedSubjects.sort((left, right) => {
    const diff =
      (subjectBarycenter.get(left.id) ?? 0) -
      (subjectBarycenter.get(right.id) ?? 0)
    if (Math.abs(diff) > 1) return diff
    return (
      (subjectBaseIdx.get(left.id) ?? 0) - (subjectBaseIdx.get(right.id) ?? 0)
    )
  })
  for (let i = 0; i < orderedSubjects.length; i += 1) {
    boxes.set(orderedSubjects[i].id, {
      x: colSubjectsX,
      y: columnTop + i * (ACCESS_GRAPH_NODE_HEIGHT + ROW_GAP),
      w: ACCESS_GRAPH_NODE_WIDTH,
      h: ACCESS_GRAPH_NODE_HEIGHT,
    })
  }

  const rawHubs = [...hubBuilders.values()].map((builder) => {
    const sourceYs = [...builder.subjectIds].map((id) => centerY(id))
    const avgSourceY =
      sourceYs.length > 0
        ? sourceYs.reduce((sum, val) => sum + val, 0) / sourceYs.length
        : centerY(builder.scopeId)
    const targetY = centerY(builder.scopeId)
    const desiredY = avgSourceY * 0.65 + targetY * 0.35
    const measuredLabelW = measureLabelWidth
      ? measureLabelWidth(builder.relationLabel)
      : builder.relationLabel.length * 6.5
    const rawW = Math.max(
      HUB_MIN_WIDTH,
      Math.ceil(measuredLabelW) + HUB_HORIZONTAL_PAD,
    )
    const w = rawW + (rawW % 2)
    return {
      builder,
      targetY,
      avgSourceY,
      desiredY,
      w,
      halfWidth: w / 2,
    }
  })

  rawHubs.sort(
    (left, right) =>
      left.targetY - right.targetY ||
      left.avgSourceY - right.avgSourceY ||
      left.desiredY - right.desiredY,
  )

  const hubPositionsY: number[] = []
  const minHubY = columnTop + 18
  for (let i = 0; i < rawHubs.length; i += 1) {
    let y = Math.max(minHubY, rawHubs[i].desiredY)
    if (i > 0 && y < hubPositionsY[i - 1] + HUB_MIN_GAP) {
      y = hubPositionsY[i - 1] + HUB_MIN_GAP
    }
    hubPositionsY.push(y)
  }

  const hubs: AccessGraphHubVisual[] = rawHubs.map((item, idx) => ({
    id: item.builder.id,
    scopeId: item.builder.scopeId,
    scopeLabel: item.builder.scopeLabel,
    relationLabel: item.builder.relationLabel,
    status: item.builder.status,
    level: item.builder.level,
    x: hubCenterX,
    y: Math.round(hubPositionsY[idx]),
    w: item.w,
    h: HUB_PILL_HEIGHT,
    halfWidth: item.halfWidth,
    subjectIds: [...item.builder.subjectIds],
  }))

  const allYs = [
    0,
    ...[...boxes.values()].map((b) => b.y + b.h),
    ...hubs.map((h) => h.y - h.h / 2),
    ...hubs.map((h) => h.y + h.h / 2),
  ]
  const minY = Math.min(...allYs)
  const maxY = Math.max(120, ...allYs)
  const shiftY = minY < 0 ? -minY : 0

  if (shiftY > 0) {
    for (const box of boxes.values()) box.y += shiftY
    for (const link of chainLinks) {
      link.y1 += shiftY
      link.y2 += shiftY
    }
    if (inheritBadge) {
      inheritBadge.y += shiftY
      inheritBadge.top += shiftY
      inheritBadge.bottom += shiftY
    }
    for (const hub of hubs) {
      hub.y += shiftY
    }
  }

  const nodes: AccessGraphNodeVisual[] = []
  const nodeById = new Map<string, AccessGraphNodeVisual>()

  for (const subject of orderedSubjects) {
    const box = boxes.get(subject.id)
    if (!box) continue
    const icon: AccessGraphNodeIcon =
      subject.kind === 'group'
        ? 'users'
        : subject.kind === 'public'
          ? 'link'
          : 'avatar'
    const visual: AccessGraphNodeVisual = {
      id: subject.id,
      kind: 'subject',
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      title: subject.label,
      subtitle: subjectSubtitle(subject, targetKind),
      icon,
      avatarInitial: icon === 'avatar' ? nameInitial(subject.label) : undefined,
      avatarColor:
        icon === 'avatar' && subject.userId
          ? avatarColor(subject.userId)
          : undefined,
      isPublic: subject.kind === 'public',
      isTarget: false,
      isIsolated: false,
      subject,
    }
    nodes.push(visual)
    nodeById.set(visual.id, visual)
  }

  for (const scope of ancestorScopes) {
    const box = boxes.get(scope.id)
    if (!box) continue
    const visual: AccessGraphNodeVisual = {
      id: scope.id,
      kind: 'ancestor',
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      title: scope.label,
      subtitle: scope.subtitle,
      icon: 'folder',
      isPublic: false,
      isTarget: false,
      isIsolated: false,
    }
    nodes.push(visual)
    nodeById.set(visual.id, visual)
  }

  if (targetScope) {
    const box = boxes.get(targetScope.id)
    if (box) {
      const visual: AccessGraphNodeVisual = {
        id: targetScope.id,
        kind: 'target',
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
        title: targetScope.label,
        subtitle: targetScope.subtitle,
        icon: targetKind === 'folder' ? 'folder' : 'page',
        isPublic: false,
        isTarget: true,
        isIsolated: targetScope.isolated,
      }
      nodes.push(visual)
      nodeById.set(visual.id, visual)
    }
  }

  const outPorts = new Map<string, Array<{ key: string; targetY: number }>>()
  const inPorts = new Map<string, Array<{ key: string; targetY: number }>>()

  const addPort = (
    map: Map<string, Array<{ key: string; targetY: number }>>,
    nodeId: string,
    key: string,
    y: number,
  ) => {
    const list = map.get(nodeId) ?? []
    list.push({ key, targetY: y })
    map.set(nodeId, list)
  }

  for (const hub of hubs) {
    const builder = hubBuilders.get(hub.id)
    if (!builder) continue
    for (const edge of builder.edges) {
      addPort(outPorts, edge.from, edge.id, hub.y)
    }
    addPort(inPorts, hub.scopeId, hub.id, hub.y)
  }

  const computeOffsets = (
    map: Map<string, Array<{ key: string; targetY: number }>>,
  ): Map<string, number> => {
    const offsets = new Map<string, number>()
    for (const [nodeId, list] of map) {
      list.sort((left, right) => left.targetY - right.targetY)
      const box = boxes.get(nodeId)
      const spread = Math.min(
        18,
        Math.round((box?.h ?? ACCESS_GRAPH_NODE_HEIGHT) * 0.28),
      )
      for (let idx = 0; idx < list.length; idx += 1) {
        const frac = list.length === 1 ? 0 : idx / (list.length - 1) - 0.5
        offsets.set(`${nodeId}|${list[idx].key}`, Math.round(frac * spread * 2))
      }
    }
    return offsets
  }

  const outOffset = computeOffsets(outPorts)
  const inOffset = computeOffsets(inPorts)

  const segments: AccessGraphSegmentVisual[] = []
  for (const hub of hubs) {
    const builder = hubBuilders.get(hub.id)
    if (!builder) continue
    const approachOffset = Math.max(16, hub.halfWidth - 4)
    const approachLeft = hub.x - approachOffset
    const approachRight = hub.x + approachOffset

    for (const edge of builder.edges) {
      const fromBox = boxes.get(edge.from)
      if (!fromBox) continue
      const x1 = fromBox.x + fromBox.w
      const y1 =
        fromBox.y +
        fromBox.h / 2 +
        (outOffset.get(`${edge.from}|${edge.id}`) ?? 0)
      const x2 = hub.x
      const y2 = hub.y
      const dx = Math.max(32, (approachLeft - x1) * 0.5)
      segments.push({
        id: `seg:in:${edge.id}`,
        kind: 'to-hub',
        fromId: edge.from,
        toId: hub.id,
        hubId: hub.id,
        scopeId: hub.scopeId,
        subjectIds: [edge.subjectId],
        status: edge.status,
        level: edge.level,
        x1,
        y1,
        cx1: x1 + dx,
        cy1: y1,
        cx2: approachLeft - dx,
        cy2: y2,
        ax: approachLeft,
        ay: y2,
        x2,
        y2,
      })
    }

    const scopeBox = boxes.get(hub.scopeId)
    if (scopeBox) {
      const x1 = hub.x
      const y1 = hub.y
      const x2 = scopeBox.x
      const y2 =
        scopeBox.y +
        scopeBox.h / 2 +
        (inOffset.get(`${hub.scopeId}|${hub.id}`) ?? 0)
      const dx = Math.max(32, (x2 - approachRight) * 0.5)
      segments.push({
        id: `seg:out:${hub.id}`,
        kind: 'from-hub',
        fromId: hub.id,
        toId: hub.scopeId,
        hubId: hub.id,
        scopeId: hub.scopeId,
        subjectIds: hub.subjectIds,
        status: hub.status,
        level: hub.level,
        x1,
        y1,
        cx1: approachRight + dx,
        cy1: y1,
        cx2: x2 - dx,
        cy2: y2,
        ax: approachRight,
        ay: y1,
        x2,
        y2,
      })
    }
  }

  const hubById = new Map<string, AccessGraphHubVisual>(
    hubs.map((hub) => [hub.id, hub] as const),
  )

  return {
    hasSubjects,
    colSubjectsX,
    colScopesX,
    headerY: shiftY,
    width: colScopesX + ACCESS_GRAPH_NODE_WIDTH,
    height: maxY + shiftY,
    nodes,
    nodeById,
    hubs,
    hubById,
    segments,
    chainLinks,
    inheritBadge,
  }
}

export function computeAccessGraphHighlight(
  layout: AccessGraphLayout,
  focusId: string | null,
): AccessGraphHighlight {
  if (!focusId) {
    return {
      active: false,
      segments: new Set<string>(),
      hubs: new Set<string>(),
      nodes: new Set<string>(),
    }
  }

  const focusNode = layout.nodeById.get(focusId)
  const focusHub = layout.hubById.get(focusId)
  if (!focusNode && !focusHub) {
    return {
      active: false,
      segments: new Set<string>(),
      hubs: new Set<string>(),
      nodes: new Set<string>(),
    }
  }

  const segments = new Set<string>()
  const hubs = new Set<string>()
  const nodes = new Set<string>([focusId])

  if (focusNode?.kind === 'subject') {
    for (const seg of layout.segments) {
      if (seg.subjectIds.includes(focusId)) {
        segments.add(seg.id)
        hubs.add(seg.hubId)
        nodes.add(seg.fromId)
        nodes.add(seg.toId)
      }
    }
  } else if (focusNode) {
    for (const seg of layout.segments) {
      if (seg.scopeId === focusId) {
        segments.add(seg.id)
        hubs.add(seg.hubId)
        nodes.add(seg.fromId)
        nodes.add(seg.toId)
      }
    }
  } else if (focusHub) {
    hubs.add(focusId)
    for (const seg of layout.segments) {
      if (seg.hubId === focusId) {
        segments.add(seg.id)
        nodes.add(seg.fromId)
        nodes.add(seg.toId)
      }
    }
  }

  return { active: true, segments, hubs, nodes }
}

export function hitTestAccessGraph(
  layout: AccessGraphLayout,
  pt: Point,
  hubPad = 4,
): AccessGraphHitResult {
  for (let i = layout.hubs.length - 1; i >= 0; i -= 1) {
    const hub = layout.hubs[i]
    const left = hub.x - hub.halfWidth - hubPad
    const right = hub.x + hub.halfWidth + hubPad
    const top = hub.y - hub.h / 2 - hubPad
    const bottom = hub.y + hub.h / 2 + hubPad
    if (pt.x >= left && pt.x <= right && pt.y >= top && pt.y <= bottom) {
      return { kind: 'hub', id: hub.id }
    }
  }

  for (let i = layout.nodes.length - 1; i >= 0; i -= 1) {
    const node = layout.nodes[i]
    if (
      pt.x >= node.x &&
      pt.x <= node.x + node.w &&
      pt.y >= node.y &&
      pt.y <= node.y + node.h
    ) {
      return { kind: 'node', id: node.id }
    }
  }

  return { kind: 'empty' }
}

export function findAccessGraphSpatialNeighbor(
  layout: AccessGraphLayout,
  currentId: string,
  dir: 'ArrowRight' | 'ArrowLeft' | 'ArrowDown' | 'ArrowUp',
): string | null {
  const cur = layout.nodeById.get(currentId)
  if (!cur) return null
  const tol = 4
  const curCx = cur.x + cur.w / 2
  const curCy = cur.y + cur.h / 2
  const candidates: Array<{
    id: string
    overlap: boolean
    gap: number
    perp: number
  }> = []

  for (const rect of layout.nodes) {
    if (rect.id === currentId) continue
    const cx = rect.x + rect.w / 2
    const cy = rect.y + rect.h / 2
    let inDir = false
    let gap = 0
    let overlap = false
    let perp = 0

    if (dir === 'ArrowRight') {
      inDir = rect.x >= cur.x + cur.w - tol || cx > curCx + tol
      gap = Math.max(0, rect.x - (cur.x + cur.w))
      overlap = rect.y < cur.y + cur.h && rect.y + rect.h > cur.y
      perp = Math.abs(cy - curCy)
    } else if (dir === 'ArrowLeft') {
      inDir = rect.x + rect.w <= cur.x + tol || cx < curCx - tol
      gap = Math.max(0, cur.x - (rect.x + rect.w))
      overlap = rect.y < cur.y + cur.h && rect.y + rect.h > cur.y
      perp = Math.abs(cy - curCy)
    } else if (dir === 'ArrowDown') {
      inDir = rect.y >= cur.y + cur.h - tol || cy > curCy + tol
      gap = Math.max(0, rect.y - (cur.y + cur.h))
      overlap = rect.x < cur.x + cur.w && rect.x + rect.w > cur.x
      perp = Math.abs(cx - curCx)
    } else {
      inDir = rect.y + rect.h <= cur.y + tol || cy < curCy - tol
      gap = Math.max(0, cur.y - (rect.y + rect.h))
      overlap = rect.x < cur.x + cur.w && rect.x + rect.w > cur.x
      perp = Math.abs(cx - curCx)
    }

    if (inDir) candidates.push({ id: rect.id, overlap, gap, perp })
  }

  if (candidates.length === 0) return null
  const aligned = candidates.filter((c) => c.overlap)
  const pool = aligned.length > 0 ? aligned : candidates
  pool.sort((a, b) => {
    if (aligned.length > 0) return a.gap - b.gap || a.perp - b.perp
    return a.gap + 2.5 * a.perp - (b.gap + 2.5 * b.perp)
  })
  return pool[0]?.id ?? null
}
