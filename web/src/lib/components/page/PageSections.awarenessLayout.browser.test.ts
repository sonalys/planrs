import { cleanup, render, waitFor } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { WasmCrdtDocument } from '@/lib/api/wasm'
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from '@/lib/collab/collabAwareness'
import { disposeCrdtChannel } from '@/lib/collab/crdtBus'
import {
  CANVAS_SELECTION_FIELD,
  CELL_FOCUS_FIELD,
  POINTER_FIELD,
  SELECTION_FIELD,
  type AwarenessSelectionReport,
} from '@/lib/collab/awareness'
import { buildSelectionReport } from '@/lib/collab/selectionReport'
import {
  lazyLinkedTableView,
  lazyLocalTableView,
} from '@/lib/components/table/lazyTables'
import type { CanvasObject } from '@/lib/models/canvas/canvas'
import {
  canvasObjectId,
  documentId,
  mapObjectId,
  type ColumnId,
  type RowId,
  type SectionId,
  userId,
} from '@/lib/models/ids'
import type { MapLinkObject, MapObject, MapPinObject } from '@/lib/models/map/map'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import type { CommentEntryState } from '@/lib/models/page/comments'
import type { PollOptionState } from '@/lib/models/page/poll'
import type {
  PageSectionEntry,
  TableSectionConfig,
  UserDirectoryEntry,
  ViewTarget,
} from '@/lib/models/types'
import AwarenessPageHarness from '@/test/AwarenessPageHarness.svelte'

vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}))
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => ({
  default: '/assets/maplibre-gl-worker-test.mjs',
}))
vi.mock('maplibre-gl', () => {
  class MockControl {
    onAdd(): HTMLElement {
      return document.createElement('div')
    }
  }
  class MockMap {
    container: HTMLElement
    center: { lat: number; lng: number }
    zoom: number
    handlers = new Map<string, Array<(event?: unknown) => void>>()
    touchZoomRotate = { disableRotation: vi.fn() }
    constructor(options: {
      container: HTMLElement
      center?: [number, number]
      zoom?: number
    }) {
      this.container = options.container
      this.center = {
        lng: options.center?.[0] ?? 4.8952,
        lat: options.center?.[1] ?? 52.3702,
      }
      this.zoom = options.zoom ?? 10
      const canvas = document.createElement('canvas')
      canvas.className = 'maplibregl-canvas'
      canvas.tabIndex = 0
      canvas.style.cssText = 'width:100%;height:100%;display:block;'
      this.container.append(canvas)
    }
    on(event: string, handler: (event?: unknown) => void) {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
      if (event === 'load') queueMicrotask(() => handler())
      return this
    }
    off() {
      return this
    }
    addControl() {
      return this
    }
    setStyle() {
      return this
    }
    setProjection() {
      return this
    }
    getStyle() {
      return { layers: [] }
    }
    getPaintProperty() {
      return undefined
    }
    setPaintProperty() {}
    setLayoutProperty() {}
    easeTo() {
      return this
    }
    jumpTo() {
      return this
    }
    fitBounds() {
      return this
    }
    panBy() {
      return this
    }
    resize() {
      return this
    }
    project([pLng, pLat]: [number, number]) {
      const w = this.container.clientWidth || 400
      const h = this.container.clientHeight || 280
      return {
        x: w / 2 + (pLng - this.center.lng) * 60,
        y: h / 2 - (pLat - this.center.lat) * 60,
      }
    }
    unproject([x, y]: [number, number]) {
      return {
        lat: this.center.lat - (y - 140) * 0.0001,
        lng: this.center.lng + (x - 200) * 0.0001,
      }
    }
    getCenter() {
      return this.center
    }
    getZoom() {
      return this.zoom
    }
    remove() {}
  }
  class MockMarker {
    lat = 0
    lng = 0
    el: HTMLElement
    constructor(options: { element?: HTMLElement } = {}) {
      this.el = options.element ?? document.createElement('div')
      this.el.classList.add('maplibregl-marker')
    }
    setLngLat([lng, lat]: [number, number]) {
      this.lng = lng
      this.lat = lat
      return this
    }
    getLngLat() {
      return { lat: this.lat, lng: this.lng }
    }
    getElement() {
      return this.el
    }
    setDraggable() {
      return this
    }
    addTo(map: {
      container?: HTMLElement
      project?: (coords: [number, number]) => { x: number; y: number }
    }) {
      const pos = map.project?.([this.lng, this.lat]) ?? { x: 180, y: 120 }
      this.el.style.transform = `translate(${Math.round(pos.x)}px, ${Math.round(pos.y)}px)`
      map.container?.append(this.el)
      return this
    }
    remove() {
      this.el.remove()
    }
    on() {
      return this
    }
  }
  const maplibregl = {
    Map: MockMap,
    Marker: MockMarker,
    AttributionControl: MockControl,
    NavigationControl: MockControl,
    setWorkerUrl: vi.fn(),
  }
  return { default: maplibregl, ...maplibregl }
})

const ALICE_ID = userId('0190a000-0000-7000-8000-00000000aa01')
const BOB_ID = userId('0190a000-0000-7000-8000-00000000aa02')
const REF_DOC_ID = documentId('0190a000-0000-7000-8000-00000000bb01')
const IMAGE_BLOB_ID = documentId('0190a000-0000-7000-8000-00000000bb02')
const FILE_BLOB_ID = documentId('0190a000-0000-7000-8000-00000000bb03')
const CHECKLIST_SOURCE_ID = documentId('0190a000-0000-7000-8000-00000000bb04')

const INLINE_SVG_DATA_URI =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="180" viewBox="0 0 480 180"><rect width="480" height="180" fill="#1e293b"/><text x="24" y="96" fill="#e2e8f0" font-size="20">Architecture diagram</text></svg>',
  )

const sectionId = (value: string) => value as SectionId
const columnId = (value: string) => value as ColumnId
const rowId = (value: string) => value as RowId

const HEADING_ID = sectionId('0190a000-0000-7000-8000-00000000c001')
const TEXT_ID = sectionId('0190a000-0000-7000-8000-00000000c002')
const CHECKLIST_ID = sectionId('0190a000-0000-7000-8000-00000000c003')
const TABLE_ID = sectionId('0190a000-0000-7000-8000-00000000c004')
const VIEW_ID = sectionId('0190a000-0000-7000-8000-00000000c005')
const CANVAS_ID = sectionId('0190a000-0000-7000-8000-00000000c006')
const MAP_ID = sectionId('0190a000-0000-7000-8000-00000000c007')
const IMAGE_ID = sectionId('0190a000-0000-7000-8000-00000000c008')
const FILE_ID = sectionId('0190a000-0000-7000-8000-00000000c009')
const LINK_ID = sectionId('0190a000-0000-7000-8000-00000000c00a')
const POLL_ID = sectionId('0190a000-0000-7000-8000-00000000c00b')
const MATH_ID = sectionId('0190a000-0000-7000-8000-00000000c00c')
const EMBED_ID = sectionId('0190a000-0000-7000-8000-00000000c00d')
const COMMENTS_ID = sectionId('0190a000-0000-7000-8000-00000000c00e')
const TRAILING_TEXT_ID = sectionId('0190a000-0000-7000-8000-00000000c00f')
const VIEW_SOURCE_BLOCK_ID = sectionId('0190a000-0000-7000-8000-00000000c010')

const COL_NAME = columnId('0190a000-0000-7000-8000-00000000d001')
const COL_OWNER = columnId('0190a000-0000-7000-8000-00000000d002')
const COL_NOTES = columnId('0190a000-0000-7000-8000-00000000d003')
const ROW_1 = rowId('0190a000-0000-7000-8000-00000000d101')
const ROW_2 = rowId('0190a000-0000-7000-8000-00000000d102')
const ROW_3 = rowId('0190a000-0000-7000-8000-00000000d103')

const CANVAS_BOX_A = canvasObjectId('0190a000-0000-7000-8000-00000000e001')
const CANVAS_BOX_B = canvasObjectId('0190a000-0000-7000-8000-00000000e002')
const CANVAS_ARROW = canvasObjectId('0190a000-0000-7000-8000-00000000e003')

const PIN_AMS_ID = mapObjectId('0190a000-0000-7000-8000-00000000f001')
const PIN_BER_ID = mapObjectId('0190a000-0000-7000-8000-00000000f002')
const MAP_LINK_ID = mapObjectId('0190a000-0000-7000-8000-00000000f003')

const COMMENT_ROOT_ID = sectionId('0190a000-0000-7000-8000-00000000f101')
const COMMENT_REPLY_ID = sectionId('0190a000-0000-7000-8000-00000000f102')
const COMMENT_SECOND_ID = sectionId('0190a000-0000-7000-8000-00000000f103')

const USERS: UserDirectoryEntry[] = [
  {
    id: ALICE_ID,
    username: 'alice',
    first_name: 'Alice',
    last_name: 'Chen',
    avatar_url: null,
  },
  {
    id: BOB_ID,
    username: 'bob',
    first_name: 'Bob',
    last_name: 'Rivera',
    avatar_url: null,
  },
]

const CURRENT_USER: UserDirectoryEntry = {
  id: ALICE_ID,
  username: 'alice',
  first_name: 'Alice',
  last_name: 'Chen',
  avatar_url: null,
}

function makeCanvasObject(
  id: ReturnType<typeof canvasObjectId>,
  overrides: Partial<CanvasObject> = {},
): CanvasObject {
  return {
    id,
    shape: 'rectangle',
    x: 32,
    y: 36,
    width: 140,
    height: 72,
    text: 'CRDT sync node',
    fill: 'transparent',
    stroke: 'ink',
    text_color: 'ink',
    font_size: 'm',
    stroke_width: 2,
    stroke_style: 'solid',
    arrow_style: 'elbow',
    corner: 'round',
    text_align: 'center',
    text_valign: 'middle',
    scale: 1,
    links: {},
    locked: [],
    start: null,
    end: null,
    start_anchor: null,
    end_anchor: null,
    points: [],
    group: null,
    ...overrides,
  }
}

function makeChecklistItems(): ChecklistItemState[] {
  const entries = [
    {
      id: '0190a000-0000-7000-8000-00000000a101',
      label: '<p>Verify CRDT prose and checklist awareness spacing</p>',
      done: false,
      indent: 0,
    },
    {
      id: '0190a000-0000-7000-8000-00000000a102',
      label: `<p>Check inline <span data-doc-ref="${REF_DOC_ID}" data-doc-property="title" class="document-reference">Release guide</span> reference chip</p>`,
      done: true,
      indent: 1,
    },
    {
      id: '0190a000-0000-7000-8000-00000000a103',
      label: '<p>Ensure multi-line remote carets never push rows vertically</p>',
      done: false,
      indent: 0,
    },
    {
      id: '0190a000-0000-7000-8000-00000000a104',
      label: '<p>Confirm backward selection sweeps remain pixel-stable</p>',
      done: true,
      indent: 0,
    },
  ]
  return entries.map((entry, index) => ({
    key: `checklist:${entry.id}`,
    index,
    indent: entry.indent,
    targetId: documentId(entry.id),
    mapping: { label: 'title', done: 'done' },
    values: {},
    labelIsProperty: false,
    label: entry.label,
    done: entry.done,
    loaded: true,
    status: 'live',
  }))
}

function makeTableConfig(): TableSectionConfig {
  return {
    columns: [
      { id: COL_NAME, name: 'Feature', type: 'string' },
      { id: COL_OWNER, name: 'Owner', type: 'string' },
      { id: COL_NOTES, name: 'Verification notes', type: 'string' },
    ],
    rows: [
      {
        id: ROW_1,
        cells: {
          [COL_NAME]: 'Presence carets',
          [COL_OWNER]: 'Alice Chen',
          [COL_NOTES]: 'Inline badge stays flush on the active text line',
        },
      },
      {
        id: ROW_2,
        cells: {
          [COL_NAME]: 'Table highlights',
          [COL_OWNER]: 'Bob Rivera',
          [COL_NOTES]: 'Zero layout shift when remote user selects cell text',
        },
      },
      {
        id: ROW_3,
        cells: {
          [COL_NAME]: 'Canvas pointers',
          [COL_OWNER]: 'Alice Chen',
          [COL_NOTES]: 'Live selection boxes stay inside fixed canvas viewport',
        },
      },
    ],
  }
}

function makeCanvasObjects(): CanvasObject[] {
  return [
    makeCanvasObject(CANVAS_BOX_A, {
      x: 24,
      y: 36,
      width: 150,
      height: 70,
      text: 'Client Tab A',
    }),
    makeCanvasObject(CANVAS_BOX_B, {
      x: 260,
      y: 36,
      width: 150,
      height: 70,
      text: 'SharedWorker Hub',
    }),
    makeCanvasObject(CANVAS_ARROW, {
      shape: 'arrow',
      text: '',
      start: CANVAS_BOX_A,
      end: CANVAS_BOX_B,
      start_anchor: 'e',
      end_anchor: 'w',
    }),
  ]
}

function makeMapObjects(): MapObject[] {
  const ams: MapPinObject = {
    id: PIN_AMS_ID,
    kind: 'pin',
    coordinates: { lat: 52.3702, lng: 4.8952 },
    coordinatesStatus: 'resolved',
    name: 'Amsterdam HQ',
    icon: 'star',
    color: 'red',
    links: {},
    locked: [],
  }
  const ber: MapPinObject = {
    id: PIN_BER_ID,
    kind: 'pin',
    coordinates: { lat: 52.52, lng: 13.405 },
    coordinatesStatus: 'resolved',
    name: 'Berlin Hub',
    icon: 'flag',
    color: 'blue',
    links: {},
    locked: [],
  }
  const route: MapLinkObject = {
    id: MAP_LINK_ID,
    kind: 'link',
    start: PIN_AMS_ID,
    end: PIN_BER_ID,
    name: 'AMS to BER',
    color: 'blue',
    stroke_style: 'solid',
    arrow: 'end',
    links: {},
    locked: [],
  }
  return [ams, ber, route]
}

function makePollOptions(): PollOptionState[] {
  return [
    {
      id: sectionId('0190a000-0000-7000-8000-00000000f201'),
      label: 'Ship awareness regression suite',
      voters: [ALICE_ID, BOB_ID],
    },
    {
      id: sectionId('0190a000-0000-7000-8000-00000000f202'),
      label: 'Add extra canvas shapes',
      voters: [BOB_ID],
    },
    {
      id: sectionId('0190a000-0000-7000-8000-00000000f203'),
      label: 'Re-run full workspace checks',
      voters: [ALICE_ID],
    },
  ]
}

function makeComments(): CommentEntryState[] {
  return [
    {
      id: COMMENT_ROOT_ID,
      author: ALICE_ID,
      body: `<p><span data-user-id="${BOB_ID}" data-user-label="bob" class="user-mention">@bob</span> verified the checklist caret placement on <span data-doc-ref="${REF_DOC_ID}" data-doc-property="title" class="document-reference">Release guide</span>.</p>`,
      createdAt: '2026-12-14T10:15:00.000Z',
      likes: [ALICE_ID, BOB_ID],
      dislikes: [],
      reactions: [
        { emoji: '🎉', users: [ALICE_ID, BOB_ID] },
        { emoji: '🚀', users: [BOB_ID] },
      ],
    },
    {
      id: COMMENT_REPLY_ID,
      author: BOB_ID,
      replyTo: COMMENT_ROOT_ID,
      body: '<p>Confirmed zero vertical bounce while selecting upwards across every block.</p>',
      createdAt: '2026-12-14T10:22:00.000Z',
      likes: [ALICE_ID],
      dislikes: [BOB_ID],
      reactions: [{ emoji: '👍', users: [ALICE_ID] }],
    },
    {
      id: COMMENT_SECOND_ID,
      author: BOB_ID,
      body: '<p>Second standalone thread with resolved status and reaction pill.</p>',
      createdAt: '2026-12-14T11:05:00.000Z',
      resolved: true,
      likes: [],
      dislikes: [],
      reactions: [{ emoji: '🔥', users: [ALICE_ID] }],
    },
  ]
}

function makeAllSections(): PageSectionEntry[] {
  return [
    {
      id: HEADING_ID,
      type: 'heading',
      level: 2,
      value: 'All block types awareness stability',
    },
    {
      id: TEXT_ID,
      type: 'text',
      value: `<p>First paragraph with <strong>bold emphasis</strong>, <em>italic prose</em>, <span data-user-id="${ALICE_ID}" data-user-label="alice" class="user-mention">@alice</span>, and <span data-doc-ref="${REF_DOC_ID}" data-doc-property="title" class="document-reference">Release guide</span> inline.</p><p>Second prose line verifying that wrapping text and collaborative carets never shift block geometry across lines.</p><ul><li>Bullet item alpha with rich formatting</li><li>Bullet item beta for multi-line selection sweeps</li></ul>`,
    },
    {
      id: CHECKLIST_ID,
      type: 'checklist',
      checklist: { $ref: CHECKLIST_SOURCE_ID },
    },
    {
      id: TABLE_ID,
      type: 'table',
    },
    {
      id: VIEW_ID,
      type: 'view',
      view: { $ref: REF_DOC_ID, block: VIEW_SOURCE_BLOCK_ID },
    },
    {
      id: CANVAS_ID,
      type: 'canvas',
    },
    {
      id: MAP_ID,
      type: 'map',
      height: 280,
    },
    {
      id: IMAGE_ID,
      type: 'image',
      image: {
        blob: IMAGE_BLOB_ID,
        width: 480,
        height: 180,
        alt: 'Architecture diagram',
        displayWidth: 480,
      },
    },
    {
      id: FILE_ID,
      type: 'file',
      file: {
        blob: FILE_BLOB_ID,
        name: 'crdt-architecture-notes.pdf',
        mediaType: 'application/pdf',
        size: 245_760,
      },
    },
    {
      id: LINK_ID,
      type: 'link',
      link: {
        href: 'https://planrs.example.org/docs/crdt',
        preview: {
          title: 'planrs CRDT Architecture',
          description:
            'Collaborative editing with Yjs, awareness overlays, and SharedWorker pooling.',
          site: 'planrs.example.org',
        },
      },
    },
    {
      id: POLL_ID,
      type: 'poll',
      poll: {
        question: 'Which collaborative block should we verify next?',
        multiple: true,
      },
    },
    {
      id: MATH_ID,
      type: 'math',
      math: {
        latex: '\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
      },
    },
    {
      id: EMBED_ID,
      type: 'embed',
      embed: {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
        provider: 'youtube',
        title: 'CRDT Live Demo Recording',
      },
    },
    {
      id: COMMENTS_ID,
      type: 'comments',
      comments: {
        title: 'Review discussion',
      },
    },
    {
      id: TRAILING_TEXT_ID,
      type: 'text',
      value:
        '<p>Final closing paragraph anchoring bottom-up awareness selection sweeps.</p>',
    },
  ]
}

interface LayoutSnapshot {
  pageHeight: number
  scrollHeight: number
  sections: Map<string, { top: number; height: number }>
  checklistRows: Array<{ top: number; height: number }>
  tableRows: Array<{ top: number; height: number }>
  lineCounts: Map<string, number>
}

interface VisualLinePoint {
  node: Text
  offset: number
  y: number
  label: string
  focusKey: string | null
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  )
}

function captureLayout(root: HTMLElement): LayoutSnapshot {
  const rootRect = root.getBoundingClientRect()
  const sections = new Map<string, { top: number; height: number }>()
  for (const el of root.querySelectorAll<HTMLElement>('[data-page-section]')) {
    const id = el.dataset.pageSection ?? ''
    const r = el.getBoundingClientRect()
    sections.set(id, {
      top: r.top - rootRect.top,
      height: r.height,
    })
  }
  const checklistRows = [
    ...root.querySelectorAll<HTMLElement>('.check-row'),
  ].map((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top - rootRect.top, height: r.height }
  })
  const tableRows = [
    ...root.querySelectorAll<HTMLElement>('.data-table tbody tr'),
  ].map((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top - rootRect.top, height: r.height }
  })
  const lineCounts = new Map<string, number>()
  const textBlocks = root.querySelectorAll<HTMLElement>(
    '[data-flow-editor] p, [data-flow-editor] h1, [data-flow-editor] h2, [data-flow-editor] h3, [data-flow-editor] li, .check-label-editor p, .table-cell > span:not(.remote-selection-layer)',
  )
  for (const [index, el] of textBlocks.entries()) {
    const ys: number[] = []
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let textNode = walker.nextNode()
    while (textNode) {
      const parent = textNode.parentElement
      if (
        (textNode.textContent ?? '').replace(/\u2060/g, '').trim() !== '' &&
        !parent?.closest(
          '.collaboration-caret, .collaboration-caret-label, .collaboration-caret-anchor, .remote-selection-layer',
        )
      ) {
        const range = document.createRange()
        range.selectNodeContents(textNode)
        for (const rect of [...range.getClientRects()]) {
          if (rect.width < 1 || rect.height < 1) continue
          if (!ys.some((seen) => Math.abs(seen - rect.top) < 3)) {
            ys.push(rect.top)
          }
        }
      }
      textNode = walker.nextNode()
    }
    lineCounts.set(`block-${index}`, ys.length)
  }
  return {
    pageHeight: rootRect.height,
    scrollHeight: root.scrollHeight,
    sections,
    checklistRows,
    tableRows,
    lineCounts,
  }
}

function assertLayoutMatches(
  baseline: LayoutSnapshot,
  current: LayoutSnapshot,
  context: string,
): void {
  const tolerance = 0.5
  expect(
    Math.abs(current.pageHeight - baseline.pageHeight),
    `${context}: page height shifted from ${baseline.pageHeight} to ${current.pageHeight}`,
  ).toBeLessThanOrEqual(tolerance)
  expect(
    Math.abs(current.scrollHeight - baseline.scrollHeight),
    `${context}: scrollHeight shifted from ${baseline.scrollHeight} to ${current.scrollHeight}`,
  ).toBeLessThanOrEqual(tolerance)
  for (const [id, expected] of baseline.sections) {
    const actual = current.sections.get(id)
    expect(actual, `${context}: section ${id} missing`).toBeDefined()
    if (!actual) continue
    expect(
      Math.abs(actual.height - expected.height),
      `${context}: section ${id} height shifted from ${expected.height} to ${actual.height}`,
    ).toBeLessThanOrEqual(tolerance)
    expect(
      Math.abs(actual.top - expected.top),
      `${context}: section ${id} top shifted from ${expected.top} to ${actual.top}`,
    ).toBeLessThanOrEqual(tolerance)
  }
  expect(current.checklistRows.length).toBe(baseline.checklistRows.length)
  for (let i = 0; i < baseline.checklistRows.length; i += 1) {
    const expected = baseline.checklistRows[i]
    const actual = current.checklistRows[i]
    expect(
      Math.abs(actual.height - expected.height),
      `${context}: checklist row ${i} height shifted from ${expected.height} to ${actual.height}`,
    ).toBeLessThanOrEqual(tolerance)
    expect(
      Math.abs(actual.top - expected.top),
      `${context}: checklist row ${i} top shifted from ${expected.top} to ${actual.top}`,
    ).toBeLessThanOrEqual(tolerance)
  }
  expect(current.tableRows.length).toBe(baseline.tableRows.length)
  for (let i = 0; i < baseline.tableRows.length; i += 1) {
    const expected = baseline.tableRows[i]
    const actual = current.tableRows[i]
    expect(
      Math.abs(actual.height - expected.height),
      `${context}: table row ${i} height shifted from ${expected.height} to ${actual.height}`,
    ).toBeLessThanOrEqual(tolerance)
  }
  for (const [key, expectedLines] of baseline.lineCounts) {
    const actualLines = current.lineCounts.get(key)
    expect(
      actualLines,
      `${context}: line wrap count changed for "${key}" (${expectedLines} -> ${actualLines})`,
    ).toBe(expectedLines)
  }
}

function collectVisualLinesBottomUp(root: HTMLElement): VisualLinePoint[] {
  const rootTop = root.getBoundingClientRect().top
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const raw: VisualLinePoint[] = []
  let node = walker.nextNode()
  while (node) {
    const text = node as Text
    const content = text.data
    const parent = text.parentElement
    if (
      content.trim() !== '' &&
      parent &&
      !parent.closest(
        '.collaboration-caret, .collaboration-caret-label, .collaboration-caret-anchor, .remote-selection-layer, .katex-mathml, .sr-only, .visually-hidden, .page-block-rail, .page-block-arrange-frame, .block-start-caret, .block-end-caret',
      )
    ) {
      const style = getComputedStyle(parent)
      if (style.display !== 'none' && style.visibility !== 'hidden') {
        const focusKey =
          parent.closest<HTMLElement>('[data-focus-key]')?.dataset.focusKey ??
          null
        const seenYs: number[] = []
        for (let offset = 0; offset < content.length; offset += 1) {
          if (content[offset].trim() === '') continue
          const range = document.createRange()
          range.setStart(text, offset)
          range.setEnd(text, offset + 1)
          const rect = range.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) continue
          const y = rect.top - rootTop
          if (seenYs.some((seen) => Math.abs(seen - y) < 4)) continue
          seenYs.push(y)
          raw.push({
            node: text,
            offset,
            y,
            label: content.trim().slice(0, 36),
            focusKey,
          })
        }
      }
    }
    node = walker.nextNode()
  }
  raw.sort((left, right) => right.y - left.y)
  const lines: VisualLinePoint[] = []
  for (const entry of raw) {
    if (lines.some((existing) => Math.abs(existing.y - entry.y) < 4)) continue
    lines.push(entry)
  }
  return lines
}

function pushRemoteAwareness(
  remote: Awareness,
  local: Awareness,
  state: Record<string, unknown> | null,
): void {
  remote.setLocalState(state)
  const update = encodeAwarenessUpdate(remote, [remote.clientID])
  applyAwarenessUpdate(local, update, 'remote')
}

async function mountFullPage() {
  await Promise.all([
    lazyLocalTableView.preload(),
    lazyLinkedTableView.preload(),
  ])
  await page.viewport(1280, 960)
  const doc = new WasmCrdtDocument()
  const localAwareness = new Awareness(doc)
  const remoteDoc = new WasmCrdtDocument()
  const remoteAwareness = new Awareness(remoteDoc)

  const sections = makeAllSections()
  const checklistItems = makeChecklistItems()
  const tableConfigs = { [TABLE_ID]: makeTableConfig() }
  const canvasObjects = makeCanvasObjects()
  const mapObjects = makeMapObjects()
  const pollOptions = { [POLL_ID]: makePollOptions() }
  const comments = { [COMMENTS_ID]: makeComments() }
  const resolveView = (): ViewTarget => ({
    status: 'ready',
    block: {
      id: VIEW_SOURCE_BLOCK_ID,
      type: 'text',
      value: '<p>Mirrored summary block from the Release guide page.</p>',
    },
    content: {
      kind: 'text',
      doc: '<p>Mirrored summary block from the Release guide page.</p>',
    },
  })

  const rendered = render(AwarenessPageHarness, {
    title: '🚀 Full awareness layout verification page',
    sections,
    doc,
    awareness: localAwareness,
    checklistItems,
    tableConfigs,
    canvasObjects,
    mapObjects,
    pollOptions,
    comments,
    resolveView,
    blobUrl: () => INLINE_SVG_DATA_URI,
    userDirectory: USERS,
    currentUserSummary: CURRENT_USER,
    linkOptions: [{ id: REF_DOC_ID, title: 'Release guide' }],
    referenceValues: { [`${REF_DOC_ID}||title`]: 'Release guide' },
  })

  const root = rendered.getByTestId('awareness-page-root')

  await waitFor(
    () => {
      expect(root.querySelector('[data-flow-editor]')).not.toBeNull()
      expect(root.querySelectorAll('.check-row')).toHaveLength(4)
      expect(root.querySelectorAll('.data-table tbody tr')).toHaveLength(3)
      expect(root.querySelector('.canvas-surface')).not.toBeNull()
      expect(
        root.querySelectorAll('.map-canvas-pin').length,
      ).toBeGreaterThanOrEqual(2)
      expect(root.querySelector('.poll-card')).not.toBeNull()
      expect(root.querySelector('.katex')).not.toBeNull()
      expect(root.querySelector('.embed-card')).not.toBeNull()
      expect(
        root.querySelectorAll('.comments-item-header').length,
      ).toBeGreaterThanOrEqual(2)
      expect(root.querySelector('.comments-reaction-emoji')).not.toBeNull()
      const img = root.querySelector<HTMLImageElement>('img')
      expect(img?.complete).toBe(true)
      expect(doc.isSectionSeeded('body')).toBe(true)
    },
    { timeout: 6000 },
  )
  await tick()
  await nextFrame()

  return {
    root,
    doc,
    localAwareness,
    remoteAwareness,
    sections,
    getCanvasDebugState: () => rendered.component.getCanvasDebugState(),
    cleanupAll: () => {
      window.getSelection()?.removeAllRanges()
      rendered.unmount()
      localAwareness.destroy()
      remoteAwareness.destroy()
      disposeCrdtChannel(doc)
      disposeCrdtChannel(remoteDoc)
      doc.free()
      remoteDoc.free()
    },
  }
}

describe('All-blocks awareness layout stability (browser)', () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges()
    cleanup()
  })

  it('preserves exact page and block heights when awareness reports everything selected and focused across all 14 block types', async () => {
    const ctx = await mountFullPage()
    try {
      const baseline = captureLayout(ctx.root)
      expect(baseline.sections.size).toBe(15)
      expect(baseline.pageHeight).toBeGreaterThan(1200)

      const range = document.createRange()
      range.selectNodeContents(ctx.root)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      const fullReport = buildSelectionReport(selection)
      selection?.removeAllRanges()
      expect(fullReport).not.toBeNull()
      expect((fullReport?.parts.length ?? 0)).toBeGreaterThanOrEqual(6)

      pushRemoteAwareness(ctx.remoteAwareness, ctx.localAwareness, {
        user: { id: BOB_ID, name: 'Bob', color: '#e11d48' },
        [SELECTION_FIELD]: fullReport,
        [POINTER_FIELD]: { block: CANVAS_ID, x: 180, y: 90 },
        [CANVAS_SELECTION_FIELD]: {
          block: CANVAS_ID,
          ids: [CANVAS_BOX_A, CANVAS_BOX_B],
        },
      })
      await tick()
      await nextFrame()

      await waitFor(() => {
        expect(
          ctx.root.querySelectorAll('[data-flow-editor] .collaboration-selection')
            .length,
        ).toBeGreaterThan(0)
        expect(
          ctx.root.querySelectorAll('.checklist .collaboration-selection')
            .length,
        ).toBeGreaterThan(0)
        expect(
          ctx.root.querySelectorAll('.collaboration-caret').length,
        ).toBeGreaterThan(0)
        expect(
          ctx.root.querySelectorAll(
            '.table-cell .collaboration-caret, .table-cell .remote-selection-highlight',
          ).length,
        ).toBe(0)
        const canvasDebug = ctx.getCanvasDebugState()
        expect(
          canvasDebug?.remotePointers.some((pointer) => pointer.name === 'Bob'),
        ).toBe(true)
        expect(
          canvasDebug?.remoteFrames.some((frame) => frame.name === 'Bob'),
        ).toBe(true)
      })

      const withFullSelection = captureLayout(ctx.root)
      assertLayoutMatches(baseline, withFullSelection, 'full-page selection')

      const focusKeys = [
        ...ctx.root.querySelectorAll<HTMLElement>('[data-focus-key]'),
      ]
        .map((el) => el.dataset.focusKey ?? '')
        .filter((key) => key !== '')
      expect(focusKeys).toContain('title')
      expect(focusKeys).toContain(CHECKLIST_ID)
      expect(focusKeys).toContain(TABLE_ID)
      expect(focusKeys).toContain(VIEW_ID)
      expect(focusKeys).toContain(CANVAS_ID)
      expect(focusKeys).toContain(MAP_ID)
      expect(focusKeys).toContain(IMAGE_ID)
      expect(focusKeys).toContain(FILE_ID)
      expect(focusKeys).toContain(LINK_ID)
      expect(focusKeys).toContain(POLL_ID)
      expect(focusKeys).toContain(MATH_ID)
      expect(focusKeys).toContain(EMBED_ID)
      expect(focusKeys).toContain(COMMENTS_ID)

      for (const key of focusKeys) {
        pushRemoteAwareness(ctx.remoteAwareness, ctx.localAwareness, {
          user: { id: BOB_ID, name: 'Bob', color: '#e11d48' },
          focus: key,
        })
        await tick()
        await nextFrame()
        assertLayoutMatches(
          baseline,
          captureLayout(ctx.root),
          `remote focus on ${key}`,
        )
      }

      pushRemoteAwareness(ctx.remoteAwareness, ctx.localAwareness, {
        user: { id: BOB_ID, name: 'Bob', color: '#e11d48' },
        [CELL_FOCUS_FIELD]: `table:${TABLE_ID}:${ROW_2}:${COL_NOTES}`,
      })
      await tick()
      await nextFrame()
      expect(
        ctx.root.querySelector(
          '.table-cell.remote-cell-focus[data-cell-focus-label="Bob"]',
        ),
      ).not.toBeNull()
      assertLayoutMatches(
        baseline,
        captureLayout(ctx.root),
        'remote table cell focus',
      )

      pushRemoteAwareness(ctx.remoteAwareness, ctx.localAwareness, null)
      await tick()
      await nextFrame()
      assertLayoutMatches(baseline, captureLayout(ctx.root), 'after clearing')
    } finally {
      ctx.cleanupAll()
    }
  })

  it('keeps page height and line breaks unchanged while sweeping awareness selection bottom-up line by line', async () => {
    const ctx = await mountFullPage()
    try {
      const baseline = captureLayout(ctx.root)
      const lines = collectVisualLinesBottomUp(ctx.root)
      expect(lines.length).toBeGreaterThan(20)

      const bottomLine = lines[0]
      const bottomOffset = bottomLine.node.data.length
      let reportedSteps = 0

      for (let i = 0; i < lines.length; i += 1) {
        const currentLine = lines[i]
        const selection = window.getSelection()
        if (!selection) throw new Error('window selection unavailable')
        selection.removeAllRanges()
        selection.setBaseAndExtent(
          bottomLine.node,
          bottomOffset,
          currentLine.node,
          currentLine.offset,
        )
        const report: AwarenessSelectionReport | null =
          buildSelectionReport(selection)
        selection.removeAllRanges()

        const nextState: Record<string, unknown> = {
          user: { id: BOB_ID, name: 'Bob', color: '#e11d48' },
        }
        if (report) {
          nextState[SELECTION_FIELD] = report
          reportedSteps += 1
        } else if (currentLine.focusKey) {
          nextState.focus = currentLine.focusKey
        }
        if (currentLine.focusKey === CANVAS_ID) {
          nextState[POINTER_FIELD] = { block: CANVAS_ID, x: 120, y: 70 }
          nextState[CANVAS_SELECTION_FIELD] = {
            block: CANVAS_ID,
            ids: [CANVAS_BOX_A],
          }
        }

        pushRemoteAwareness(ctx.remoteAwareness, ctx.localAwareness, nextState)
        await tick()
        await nextFrame()

        assertLayoutMatches(
          baseline,
          captureLayout(ctx.root),
          `bottom-up step ${i + 1}/${lines.length} ("${currentLine.label}")`,
        )
      }

      expect(reportedSteps).toBeGreaterThan(8)

      pushRemoteAwareness(ctx.remoteAwareness, ctx.localAwareness, null)
      await tick()
      await nextFrame()
      assertLayoutMatches(
        baseline,
        captureLayout(ctx.root),
        'after bottom-up sweep cleared',
      )
    } finally {
      ctx.cleanupAll()
    }
  })
})
