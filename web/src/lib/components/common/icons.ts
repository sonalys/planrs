/**
 * Single source of truth for the application's line icons.
 *
 * `Icon.svelte` renders these definitions, and places that need raw SVG (for
 * example TipTap tooltips) can call `iconMarkup` so they reuse the exact same
 * artwork instead of embedding their own copy.
 */

interface IconShape {
  type: 'path' | 'circle' | 'rect'
  d?: string
  cx?: number
  cy?: number
  r?: number
  x?: number
  y?: number
  width?: number
  height?: number
  rx?: number
  fill?: 'currentColor' | 'none'
  stroke?: 'currentColor' | 'none'
  strokeWidth?: number
}

export interface IconDefinition {
  viewBox: string
  width: number
  height: number
  fill?: 'currentColor' | 'none'
  stroke?: 'currentColor' | 'none'
  strokeWidth?: number
  strokeLinecap?: 'round' | 'butt' | 'square'
  strokeLinejoin?: 'round' | 'miter' | 'bevel'
  /** Default class used when the caller does not supply one. */
  className?: string
  shapes: IconShape[]
  /** Replacement shapes for the saved state of the offline icon. */
  savedShapes?: IconShape[]
}

const defaultStroke = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

const iconDefinitions = {
  grip: {
    viewBox: '0 0 12 20',
    width: 12,
    height: 20,
    fill: 'currentColor',
    stroke: 'none',
    shapes: [
      { type: 'circle', cx: 3.5, cy: 3.5, r: 1.2 },
      { type: 'circle', cx: 8.5, cy: 3.5, r: 1.2 },
      { type: 'circle', cx: 3.5, cy: 10, r: 1.2 },
      { type: 'circle', cx: 8.5, cy: 10, r: 1.2 },
      { type: 'circle', cx: 3.5, cy: 16.5, r: 1.2 },
      { type: 'circle', cx: 8.5, cy: 16.5, r: 1.2 },
    ],
  },
  pencil: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    className: 'pencil-icon',
    shapes: [
      { type: 'path', d: 'M12 20h9' },
      { type: 'path', d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' },
    ],
  },
  plus: {
    viewBox: '0 0 16 16',
    width: 14,
    height: 14,
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    shapes: [{ type: 'path', d: 'M8 2v12M2 8h12' }],
  },
  trash: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M4 7h16' },
      { type: 'path', d: 'M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2' },
      { type: 'path', d: 'M6 7v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7' },
    ],
  },
  close: {
    viewBox: '0 0 16 16',
    width: 14,
    height: 14,
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    shapes: [{ type: 'path', d: 'M4 4l8 8M12 4l-8 8' }],
  },
  share: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' },
      { type: 'circle', cx: 9, cy: 7, r: 4 },
      { type: 'path', d: 'M23 21v-2a4 4 0 0 0-3-3.87' },
      { type: 'path', d: 'M16 3.13a4 4 0 0 1 0 7.75' },
    ],
  },
  copy: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 9, y: 9, width: 12, height: 12, rx: 2 },
      { type: 'path', d: 'M5 15V5a2 2 0 0 1 2-2h10' },
    ],
  },
  download: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M12 3v12' },
      { type: 'path', d: 'm7 10 5 5 5-5' },
      { type: 'path', d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' },
    ],
  },
  offline: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M4.4 15.3A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.4 8.3',
      },
      { type: 'path', d: 'M12 13v8' },
      { type: 'path', d: 'm8 17 4 4 4-4' },
    ],
    savedShapes: [
      {
        type: 'path',
        d: 'M4.4 15.3A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.4 8.3',
      },
      { type: 'path', d: 'm8 17 3 3 5-6' },
    ],
  },
  more: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    fill: 'currentColor',
    stroke: 'none',
    shapes: [
      { type: 'circle', cx: 3, cy: 8, r: 1.4 },
      { type: 'circle', cx: 8, cy: 8, r: 1.4 },
      { type: 'circle', cx: 13, cy: 8, r: 1.4 },
    ],
  },
  clip: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71',
      },
      {
        type: 'path',
        d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
      },
    ],
  },
  link: {
    viewBox: '0 0 24 24',
    width: 15,
    height: 15,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1' },
      { type: 'path', d: 'M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1' },
    ],
  },
  // FR-LINK-042: a card with its image beside the text, and above it.
  'layout-side': {
    viewBox: '0 0 20 20',
    width: 16,
    height: 16,
    strokeWidth: 1.6,
    shapes: [
      { type: 'rect', x: 2.5, y: 4.5, width: 6, height: 11, rx: 1.5 },
      { type: 'path', d: 'M11.5 7h6M11.5 10h6M11.5 13h4' },
    ],
  },
  'layout-stacked': {
    viewBox: '0 0 20 20',
    width: 16,
    height: 16,
    strokeWidth: 1.6,
    shapes: [
      { type: 'rect', x: 3.5, y: 2.5, width: 13, height: 7, rx: 1.5 },
      { type: 'path', d: 'M3.5 13h13M3.5 16.5h8' },
    ],
  },
  // FR-CANVAS-196: an image fitted whole inside its box, and one filling it.
  'image-fit': {
    viewBox: '0 0 20 20',
    width: 16,
    height: 16,
    strokeWidth: 1.6,
    shapes: [
      { type: 'rect', x: 2.5, y: 2.5, width: 15, height: 15, rx: 1.5 },
      { type: 'rect', x: 5.5, y: 7, width: 9, height: 6, rx: 1 },
    ],
  },
  'image-fill': {
    viewBox: '0 0 20 20',
    width: 16,
    height: 16,
    strokeWidth: 1.6,
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 2.5, y: 2.5, width: 15, height: 15, rx: 1.5 },
      { type: 'path', d: 'M2.5 14l4.5-4.5 4 4 2-2 4.5 4.5' },
      { type: 'circle', cx: 13, cy: 6.5, r: 1.5 },
    ],
  },
  page: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M4 2h5l3 3v9H4Z' },
      { type: 'path', d: 'M9 2v3h3' },
      { type: 'path', d: 'M6 8h4M6 11h4' },
    ],
  },
  folder: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'M2 4h4l1.5 2H14v6.5H2Z' }],
  },
  'folder-plus': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M2 4h4l1.5 2H14v6.5H2Z' },
      { type: 'path', d: 'M8 8.5v3M6.5 10h3' },
    ],
  },
  palette: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M8 2a6 6 0 1 0 0 12c1 0 1.5-.7 1.5-1.5S8.8 11 8.8 10.2 9.5 9 10.5 9H12a2 2 0 0 0 2-2A5 5 0 0 0 8 2Z',
      },
      {
        type: 'circle',
        cx: 5.5,
        cy: 6,
        r: 0.8,
        fill: 'currentColor',
        stroke: 'none',
      },
      {
        type: 'circle',
        cx: 8,
        cy: 4.6,
        r: 0.8,
        fill: 'currentColor',
        stroke: 'none',
      },
      {
        type: 'circle',
        cx: 10.6,
        cy: 6,
        r: 0.8,
        fill: 'currentColor',
        stroke: 'none',
      },
    ],
  },
  pipette: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M10.2 3.6 11.6 2.2a1.7 1.7 0 0 1 2.4 2.4l-1.4 1.4' },
      { type: 'path', d: 'M9 2.8l4.2 4.2' },
      { type: 'path', d: 'M10 4.2 4 10.2V12h1.8l6-6' },
      { type: 'path', d: 'M4 12 2 14' },
    ],
  },
  refresh: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M13 6.5A5.5 5.5 0 0 0 3 4' },
      { type: 'path', d: 'M3 2v3h3' },
      { type: 'path', d: 'M3 9.5A5.5 5.5 0 0 0 13 12' },
      { type: 'path', d: 'M13 14v-3h-3' },
    ],
  },
  settings: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      // Six-tooth gear around a hub.
      {
        type: 'path',
        d: 'M6.4 3.37L6.63 1.54A6.6 6.6 0 0 1 9.37 1.54L9.6 3.37A4.9 4.9 0 0 1 11.21 4.3L12.9 3.58A6.6 6.6 0 0 1 14.28 5.96L12.81 7.07A4.9 4.9 0 0 1 12.81 8.93L14.28 10.04A6.6 6.6 0 0 1 12.9 12.42L11.21 11.7A4.9 4.9 0 0 1 9.6 12.63L9.37 14.46A6.6 6.6 0 0 1 6.63 14.46L6.4 12.63A4.9 4.9 0 0 1 4.79 11.7L3.1 12.42A6.6 6.6 0 0 1 1.72 10.04L3.19 8.93A4.9 4.9 0 0 1 3.19 7.07L1.72 5.96A6.6 6.6 0 0 1 3.1 3.58L4.79 4.3A4.9 4.9 0 0 1 6.4 3.37Z',
      },
      { type: 'circle', cx: 8, cy: 8, r: 2.2 },
    ],
  },
  'log-out': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M6 14H3.5A1.5 1.5 0 0 1 2 12.5v-9A1.5 1.5 0 0 1 3.5 2H6' },
      { type: 'path', d: 'M10.5 11.5L14 8l-3.5-3.5' },
      { type: 'path', d: 'M14 8H6' },
    ],
  },
  'log-in': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M10 14h2.5A1.5 1.5 0 0 0 14 12.5v-9A1.5 1.5 0 0 0 12.5 2H10' },
      { type: 'path', d: 'M6.5 11.5L10 8 6.5 4.5' },
      { type: 'path', d: 'M10 8H2' },
    ],
  },
  check: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'm3 8.5 3 3 7-7' }],
  },
  // Warning tone of a notice (FR-NOTICE-005).
  'alert-triangle': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M7.13 2.5a1 1 0 0 1 1.74 0l5.5 9.5a1 1 0 0 1-.87 1.5H2.5a1 1 0 0 1-.87-1.5Z',
      },
      { type: 'path', d: 'M8 6.25v3' },
      { type: 'path', d: 'M8 11.25h.01' },
    ],
  },
  // Error tone of a notice (FR-NOTICE-005).
  'alert-circle': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'circle', cx: 8, cy: 8, r: 6.25 },
      { type: 'path', d: 'M8 4.75v3.75' },
      { type: 'path', d: 'M8 11h.01' },
    ],
  },
  // A notice's time left around its Dismiss button (FR-NOTICE-013). The
  // circumference, 2π × 10.5 ≈ 66, is the stroke dash length in app.css.
  ring: {
    viewBox: '0 0 24 24',
    width: 24,
    height: 24,
    strokeWidth: 1.5,
    strokeLinecap: 'butt',
    shapes: [{ type: 'circle', cx: 12, cy: 12, r: 10.5 }],
  },
  pin: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'm6 2 4 0-1 4 2.5 2.5H6.5L8 15 4.5 8.5H2L4.5 6Z',
      },
    ],
  },
  /** A lightning bolt: the page's automations (FR-AUTO-030). */
  bolt: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'M9 1.75 3.5 9h4l-.5 5.25L12.5 7h-4z' }],
  },
  clock: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'circle', cx: 8, cy: 8, r: 6 },
      { type: 'path', d: 'M8 4.5V8l2.5 1.5' },
    ],
  },
  'cloud-off': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M4.3 10.7A3.5 3.5 0 0 1 5 4.1a4.5 4.5 0 0 1 7 1.6 3 3 0 0 1 1 5.3',
      },
      { type: 'path', d: 'm2.5 2.5 11 11' },
    ],
  },
  'chevron-down': {
    viewBox: '0 0 16 16',
    width: 12,
    height: 12,
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'M3 5l5 5 5-5' }],
  },
  'chevron-right': {
    viewBox: '0 0 16 16',
    width: 12,
    height: 12,
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'M6 4l4 4-4 4' }],
  },
  'chevron-left': {
    viewBox: '0 0 16 16',
    width: 12,
    height: 12,
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'M10 4L6 8l4 4' }],
  },
  'arrow-left': {
    viewBox: '0 0 24 24',
    width: 12,
    height: 12,
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M19 12H5' },
      { type: 'path', d: 'M11 18l-6-6 6-6' },
    ],
  },
  search: {
    viewBox: '0 0 24 24',
    width: 13,
    height: 13,
    strokeWidth: 2,
    strokeLinecap: 'round',
    shapes: [
      { type: 'circle', cx: 11, cy: 11, r: 7 },
      { type: 'path', d: 'm16.5 16.5 4 4' },
    ],
  },
  menu: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    shapes: [{ type: 'path', d: 'M4 7h16M4 12h16M4 17h16' }],
  },
  calendar: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 3, y: 5, width: 18, height: 16, rx: 2 },
      { type: 'path', d: 'M16 3v4M8 3v4M3 11h18' },
    ],
  },
  list: {
    viewBox: '0 0 24 24',
    width: 15,
    height: 15,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M8 6h13M8 12h13M8 18h13' },
      { type: 'path', d: 'M3 6h.01M3 12h.01M3 18h.01' },
    ],
  },
  user: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'circle', cx: 12, cy: 8, r: 4 },
      { type: 'path', d: 'M4.5 20.5a7.5 7.5 0 0 1 15 0' },
    ],
  },
  // Canvas tools (FR-CANVAS-020), on a 20 unit grid.
  hand: {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.4,
    shapes: [
      {
        type: 'path',
        d: 'M7 10V4.5a1.2 1.2 0 0 1 2.4 0V9m0-4.8V3.4a1.2 1.2 0 0 1 2.4 0V9m0-4.6a1.2 1.2 0 0 1 2.4 0V10m0-3.2a1.2 1.2 0 0 1 2.3 0v5.4c0 3-2 5.3-5 5.3-2.3 0-3.5-.9-4.7-2.8L4.2 11.7a1.2 1.2 0 0 1 2-1.3L7 11.5',
      },
    ],
  },
  pointer: {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.4,
    shapes: [{ type: 'path', d: 'M5 3l10 7-4.4.9L13 16l-2 .9-2.3-5L5.5 15z' }],
  },
  rectangle: {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'rect', x: 3.5, y: 4.5, width: 13, height: 11, rx: 2 }],
  },
  diamond: {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'path', d: 'M10 3l7 7-7 7-7-7z' }],
  },
  ellipse: {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'path', d: 'M3 10a7 6 0 1 0 14 0a7 6 0 1 0-14 0z' }],
  },
  arrow: {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'path', d: 'M4 16L16 4m-6 0h6v6' }],
  },
  text: {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'path', d: 'M4.5 6V4.5h11V6M10 4.5v11m-2 0h4' }],
  },
  // Canvas border and corner choices (FR-CANVAS-160): each draws what the
  // choice does, on a 20 unit grid. Dashes are bars, dots are round.
  'border-none': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.6,
    shapes: [
      { type: 'circle', cx: 10, cy: 10, r: 6.5 },
      { type: 'path', d: 'M5.4 14.6l9.2-9.2' },
    ],
  },
  'border-solid': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 2,
    strokeLinecap: 'butt',
    shapes: [{ type: 'path', d: 'M1.5 10h17' }],
  },
  'border-dashed': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 2,
    strokeLinecap: 'butt',
    shapes: [{ type: 'path', d: 'M1.5 10h4m2.5 0h4m2.5 0h4' }],
  },
  'border-dotted': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    fill: 'currentColor',
    stroke: 'none',
    shapes: [
      { type: 'circle', cx: 2.5, cy: 10, r: 1.1 },
      { type: 'circle', cx: 6.25, cy: 10, r: 1.1 },
      { type: 'circle', cx: 10, cy: 10, r: 1.1 },
      { type: 'circle', cx: 13.75, cy: 10, r: 1.1 },
      { type: 'circle', cx: 17.5, cy: 10, r: 1.1 },
    ],
  },
  'corner-round': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 2,
    shapes: [{ type: 'path', d: 'M4 16v-5a6 6 0 0 1 6-6h6' }],
  },
  'corner-sharp': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 2,
    strokeLinejoin: 'miter',
    shapes: [{ type: 'path', d: 'M4 16V5h12' }],
  },
  expand: {
    viewBox: '0 0 20 20',
    width: 16,
    height: 16,
    strokeWidth: 1.6,
    shapes: [{ type: 'path', d: 'M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5' }],
  },
  collapse: {
    viewBox: '0 0 20 20',
    width: 16,
    height: 16,
    strokeWidth: 1.6,
    shapes: [{ type: 'path', d: 'M8 3v5H3m14 0h-5V3M3 12h5v5m4 0v-5h5' }],
  },
  cursor: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    fill: 'currentColor',
    stroke: 'none',
    shapes: [{ type: 'path', d: 'M2 1l11 6.5-5 1.2L6 14z' }],
  },
  lock: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 4.5, y: 10.5, width: 15, height: 10, rx: 2 },
      { type: 'path', d: 'M8 10.5V7.5a4 4 0 0 1 8 0v3' },
    ],
  },
  shield: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M12 3 5 6v5.5c0 4.2 2.9 7.9 7 9.5 4.1-1.6 7-5.3 7-9.5V6l-7-3Z',
      },
    ],
  },
  eye: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z',
      },
      { type: 'circle', cx: 12, cy: 12, r: 2.8 },
    ],
  },
  'eye-off': {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M9.9 5.7A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.6 3.4M6.4 7.3A16.2 16.2 0 0 0 2.5 12s3.5 6.5 9.5 6.5a9.3 9.3 0 0 0 4.4-1.1',
      },
      { type: 'path', d: 'M10 10.1a2.8 2.8 0 0 0 3.9 3.9' },
      { type: 'path', d: 'm3.5 3.5 17 17' },
    ],
  },
  // Canvas block objects (FR-CANVAS-173), on a 24 unit grid.
  insert: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 3.5, y: 3.5, width: 17, height: 17, rx: 3 },
      { type: 'path', d: 'M12 8v8M8 12h8' },
    ],
  },
  image: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 3, y: 4, width: 18, height: 16, rx: 2 },
      { type: 'circle', cx: 9, cy: 9.5, r: 1.6 },
      { type: 'path', d: 'm21 15.5-5-5-9.5 9.5' },
    ],
  },
  table: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 3, y: 4, width: 18, height: 16, rx: 2 },
      { type: 'path', d: 'M3 9.5h18M3 14.75h18M9.5 4v16' },
    ],
  },
  checklist: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'm3.5 6.5 1.5 1.5 3-3M3.5 12.5 5 14l3-3M3.5 18.5 5 20l3-3' },
      { type: 'path', d: 'M12 7h9M12 13h9M12 19h9' },
    ],
  },
  'block-view': {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 3, y: 5, width: 18, height: 14, rx: 2 },
      { type: 'path', d: 'm9 15 6-6M10.5 9H15v4.5' },
    ],
  },
  dict: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M8 4c-2 0-3 1-3 3v2c0 1.5-.8 2.5-2 3 1.2.5 2 1.5 2 3v2c0 2 1 3 3 3M16 4c2 0 3 1 3 3v2c0 1.5.8 2.5 2 3-1.2.5-2 1.5-2 3v2c0 2-1 3-3 3',
      },
    ],
  },
  sun: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'circle', cx: 12, cy: 12, r: 4 },
      {
        type: 'path',
        d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
      },
    ],
  },
  moon: {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }],
  },
} satisfies Record<string, IconDefinition>

export type IconName = keyof typeof iconDefinitions

export const ICONS: Record<IconName, IconDefinition> = iconDefinitions

const ICON_ATTRIBUTES: Array<keyof IconShape> = [
  'd',
  'cx',
  'cy',
  'r',
  'x',
  'y',
  'width',
  'height',
  'rx',
  'fill',
  'stroke',
  'strokeWidth',
]

function shapeMarkup(shape: IconShape): string {
  const attributes = ICON_ATTRIBUTES.filter((key) => shape[key] !== undefined)
    .map((key) => {
      const name = key === 'strokeWidth' ? 'stroke-width' : key
      return `${name}="${String(shape[key])}"`
    })
    .join(' ')
  return `<${shape.type} ${attributes} />`
}

/** Renders an icon definition as a standalone SVG string. */
export function iconMarkup(
  name: IconName,
  options: { size?: number; className?: string } = {},
): string {
  const icon = ICONS[name]
  const size = options.size
  const width = size ?? icon.width
  const height = size ?? icon.height
  const className = options.className ?? icon.className
  const classAttribute = className ? ` class="${className}"` : ''
  const fill = icon.fill ?? defaultStroke.fill
  const strokeColor = icon.stroke ?? defaultStroke.stroke
  const strokeWidth = icon.strokeWidth ?? defaultStroke.strokeWidth
  const strokeLinecap = icon.strokeLinecap ?? defaultStroke.strokeLinecap
  const strokeLinejoin = icon.strokeLinejoin ?? defaultStroke.strokeLinejoin
  return `<svg${classAttribute} viewBox="${icon.viewBox}" width="${width}" height="${height}" fill="${fill}" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="${strokeLinecap}" stroke-linejoin="${strokeLinejoin}" aria-hidden="true">${icon.shapes.map(shapeMarkup).join('')}</svg>`
}
