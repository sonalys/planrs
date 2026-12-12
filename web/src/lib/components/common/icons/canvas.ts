import type { IconDefinition } from './types'

export const canvasIcons = {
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
  // FR-CANVAS-228: straight, curved, and elbow arrow bend icons.
  'arrow-straight': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'path', d: 'M4 16L16 4m-5.5 0H16v5.5' }],
  },
  'arrow-curved': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'path', d: 'M3.5 15.5C3.5 9.5 9.5 4.5 16 4.5m-4.5-2L16 4.5l-2 4.5' }],
  },
  'arrow-elbow': {
    viewBox: '0 0 20 20',
    width: 18,
    height: 18,
    strokeWidth: 1.5,
    shapes: [{ type: 'path', d: 'M3.5 15.5h6.5v-11h6.5m-3.5-3 3.5 3-3.5 3' }],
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
  // Shared fit-to-view icon matching FlowIcon (`fit`) for map and flow controls.
  fit: {
    viewBox: '0 0 16 16',
    width: 15,
    height: 15,
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    shapes: [
      {
        type: 'path',
        d: 'M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10',
      },
      { type: 'rect', x: 5.75, y: 5.75, width: 4.5, height: 4.5, rx: 0.8 },
    ],
  },
  cursor: {
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    fill: 'currentColor',
    stroke: 'none',
    shapes: [{ type: 'path', d: 'M2 1l11 6.5-5 1.2L6 14z' }],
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
      {
        type: 'path',
        d: 'm3.5 6.5 1.5 1.5 3-3M3.5 12.5 5 14l3-3M3.5 18.5 5 20l3-3',
      },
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
} satisfies Record<string, IconDefinition>
