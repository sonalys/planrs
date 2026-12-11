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
} satisfies Record<string, IconDefinition>
