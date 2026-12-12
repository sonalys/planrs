import type { IconDefinition } from './types'

export const miscIcons = {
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
  timer: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M6.25 1.75h3.5' },
      { type: 'path', d: 'M8 1.75v2' },
      { type: 'circle', cx: 8, cy: 9.25, r: 5 },
      { type: 'path', d: 'M8 9.25 10.25 7' },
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
  // Generic theme icon when a theme bundles no icon (DR-0105, FR-THEME-012).
  palette: {
    viewBox: '0 0 24 24',
    width: 24,
    height: 24,
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M12 2.75a9.25 9.25 0 0 0 0 18.5h1.25a2.25 2.25 0 0 0 1.6-3.85 1.8 1.8 0 0 1 1.28-3.05h1.87a3.25 3.25 0 0 0 3.25-3.25A8.35 8.35 0 0 0 12 2.75Z',
      },
      { type: 'circle', cx: 7.5, cy: 10, r: 1, fill: 'currentColor', stroke: 'none' },
      { type: 'circle', cx: 10.5, cy: 7, r: 1, fill: 'currentColor', stroke: 'none' },
      { type: 'circle', cx: 14.5, cy: 7.5, r: 1, fill: 'currentColor', stroke: 'none' },
      { type: 'circle', cx: 17, cy: 10.5, r: 1, fill: 'currentColor', stroke: 'none' },
    ],
  },
  // Default generic plugin icon when a plugin bundles no icon (DR-0084, FR-PLUGIN-081).
  plugin: {
    viewBox: '0 0 24 24',
    width: 24,
    height: 24,
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M14 3.5a2.5 2.5 0 0 1 5 0v2h1.5A1.5 1.5 0 0 1 22 7v4.5h-2a2.5 2.5 0 0 0 0 5h2V21a1.5 1.5 0 0 1-1.5 1.5H16v-2a2.5 2.5 0 0 0-5 0v2H4.5A1.5 1.5 0 0 1 3 21v-5.5h2a2.5 2.5 0 0 0 0-5H3V7a1.5 1.5 0 0 1 1.5-1.5H14Z',
      },
    ],
  },
  // Update-available indicator in the plugin store (DR-0084, FR-PLUGIN-082).
  'arrow-up-circle': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'circle', cx: 8, cy: 8, r: 6.25 },
      { type: 'path', d: 'M8 11V5.25' },
      { type: 'path', d: 'M5.5 7.5 8 5l2.5 2.5' },
    ],
  },
  // Rich opaque blocks (DR-0099).
  poll: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M2.5 4h11' },
      { type: 'path', d: 'M2.5 8h7.5' },
      { type: 'path', d: 'M2.5 12h5' },
    ],
  },
  'map-pin': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M8 14s4.5-3.8 4.5-7.5a4.5 4.5 0 1 0-9 0C3.5 10.2 8 14 8 14Z',
      },
      { type: 'circle', cx: 8, cy: 6.5, r: 1.5 },
    ],
  },
  locate: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'circle', cx: 8, cy: 8, r: 4.5 },
      { type: 'circle', cx: 8, cy: 8, r: 1.25, fill: 'currentColor', stroke: 'none' },
      { type: 'path', d: 'M8 1.5v2' },
      { type: 'path', d: 'M8 12.5v2' },
      { type: 'path', d: 'M1.5 8h2' },
      { type: 'path', d: 'M12.5 8h2' },
    ],
  },
  'map-marker': {
    viewBox: '0 0 28 36',
    width: 28,
    height: 36,
    fill: 'currentColor',
    stroke: 'none',
    strokeWidth: 2,
    shapes: [
      {
        type: 'path',
        d: 'M14 2C7.925 2 3 6.925 3 13c0 7.75 9.5 19.2 10.22 20.05a1 1 0 0 0 1.56 0C15.5 32.2 25 20.75 25 13c0-6.075-4.925-11-11-11Z',
      },
      { type: 'circle', cx: 14, cy: 13, r: 4.2 },
    ],
  },
  file: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M4 2h5.2L12.5 5.3V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z',
      },
      { type: 'path', d: 'M9 2v3.5h3.5' },
    ],
  },
  sigma: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [{ type: 'path', d: 'M12 3H4l4.5 5L4 13h8' }],
  },
  embed: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'rect', x: 2, y: 3, width: 12, height: 10, rx: 1.5 },
      { type: 'path', d: 'M6.75 6.25 10 8l-3.25 1.75Z' },
    ],
  },
  'external-link': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M12.5 8.75v3.25a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 4 3.5h3.25',
      },
      { type: 'path', d: 'M9.75 2.5h3.75v3.75' },
      { type: 'path', d: 'M7 9 13.5 2.5' },
    ],
  },
  comment: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M3 3.5h10a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H6.5L3 14.5v-2a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 3 3.5Z',
      },
    ],
  },
  'thumbs-up': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M5 7v6.5H2.5V7H5Z' },
      {
        type: 'path',
        d: 'M5 7 7.6 2.5a1.25 1.25 0 0 1 2.15.85V6h2.6a1.4 1.4 0 0 1 1.38 1.64l-.75 4.4A1.6 1.6 0 0 1 11.4 13.5H5',
      },
    ],
  },
  // FR-COMMENT-022: strokeless filled twin matching `thumbs-up` silhouette and cuff/hand separation.
  'thumbs-up-filled': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    fill: 'currentColor',
    stroke: 'none',
    shapes: [
      { type: 'rect', x: 2, y: 6.5, width: 2, height: 7.5, rx: 0.7 },
      {
        type: 'path',
        d: 'M5 6.65 7.42 2.25a1.38 1.38 0 0 1 2.43.95V5.75h2.55a1.55 1.55 0 0 1 1.53 1.82l-.76 4.5A1.8 1.8 0 0 1 11.4 14H5.6a.6.6 0 0 1-.6-.6Z',
      },
    ],
  },
  'thumbs-down': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M5 9V2.5H2.5V9H5Z' },
      {
        type: 'path',
        d: 'M5 9 7.6 13.5a1.25 1.25 0 0 0 2.15-.85V10h2.6a1.4 1.4 0 0 0 1.38-1.64l-.75-4.4A1.6 1.6 0 0 0 11.4 2.5H5',
      },
    ],
  },
  // FR-COMMENT-022: strokeless filled twin matching `thumbs-down` silhouette and cuff/hand separation.
  'thumbs-down-filled': {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    fill: 'currentColor',
    stroke: 'none',
    shapes: [
      { type: 'rect', x: 2, y: 2, width: 2, height: 7.5, rx: 0.7 },
      {
        type: 'path',
        d: 'M5 9.35 7.42 13.75a1.38 1.38 0 0 0 2.43-.95V10.25h2.55a1.55 1.55 0 0 0 1.53-1.82l-.76-4.5A1.8 1.8 0 0 0 11.4 2H5.6a.6.6 0 0 0-.6.6Z',
      },
    ],
  },
  reply: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'path', d: 'M6 4.5 2.5 8 6 11.5' },
      { type: 'path', d: 'M2.5 8H10a3.5 3.5 0 0 1 3.5 3.5V13' },
    ],
  },
  smile: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      { type: 'circle', cx: 8, cy: 8, r: 6.25 },
      { type: 'path', d: 'M5.75 9.75a3 3 0 0 0 4.5 0' },
      { type: 'path', d: 'M6 6.25h.01' },
      { type: 'path', d: 'M10 6.25h.01' },
    ],
  },
} satisfies Record<string, IconDefinition>
