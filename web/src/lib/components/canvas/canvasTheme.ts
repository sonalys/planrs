import {
  CANVAS_FONT_SIZES,
  CANVAS_INKS,
  type CanvasFontSize,
  type CanvasInk,
} from '@/lib/models/canvas/canvas'

export interface CanvasBlockTheme {
  version: number
  isDark: boolean
  paper: string
  ink: string
  muted: string
  line: string
  island: string
  accent: string
  accentSoft: string
  accentMarqueeFill: string
  accentAnchorHalo: string
  accentGroupStroke: string
  accentArrowGlow: string
  onAccent: string
  gridLine: string
  page: string
  border: string
  borderStrong: string
  text: string
  skeletonBar: string
  blockShadowKey: string
  blockShadowAmbient: string
  dragShadowKey: string
  dragShadowAmbient: string
  fontSans: string
  fontMono: string
  fonts: Record<CanvasFontSize, string>
  fontBaselines: Record<CanvasFontSize, number>
  inkStroke: Record<CanvasInk, string>
  inkFill: Record<CanvasInk, string>
}

const LIGHT_INK_STROKES: Record<CanvasInk, string> = {
  ink: '#1e1e1e',
  grey: '#495057',
  red: '#e03131',
  pink: '#c2255c',
  purple: '#9c36b5',
  violet: '#6741d9',
  indigo: '#3b5bdb',
  blue: '#1971c2',
  cyan: '#0c8599',
  teal: '#099268',
  green: '#2f9e44',
  lime: '#5c940d',
  yellow: '#d26900',
  orange: '#e8590c',
}

const LIGHT_INK_FILLS: Record<CanvasInk, string> = {
  ink: '#f1f3f5',
  grey: '#dee2e6',
  red: '#ffc9c9',
  pink: '#fcc2d7',
  purple: '#eebefa',
  violet: '#d0bfff',
  indigo: '#bac8ff',
  blue: '#a5d8ff',
  cyan: '#99e9f2',
  teal: '#96f2d7',
  green: '#b2f2bb',
  lime: '#d8f5a2',
  yellow: '#ffec99',
  orange: '#ffd8a8',
}

const DARK_INK_STROKES: Record<CanvasInk, string> = {
  ink: '#e3e3e8',
  grey: '#adb5bd',
  red: '#ff8787',
  pink: '#f783ac',
  purple: '#da77f2',
  violet: '#9775fa',
  indigo: '#748ffc',
  blue: '#4dabf7',
  cyan: '#3bc9db',
  teal: '#38d9a9',
  green: '#69db7c',
  lime: '#a9e34b',
  yellow: '#ffd43b',
  orange: '#ffa94d',
}

const DARK_INK_FILLS: Record<CanvasInk, string> = {
  ink: '#2e2e35',
  grey: '#404447',
  red: '#641e1e',
  pink: '#581a30',
  purple: '#492053',
  violet: '#342562',
  indigo: '#222f62',
  blue: '#153858',
  cyan: '#104048',
  teal: '#0e4534',
  green: '#1e4a26',
  lime: '#304610',
  yellow: '#6b430b',
  orange: '#682e10',
}

let colorProbeCtx:
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D
  | null
  | undefined

function getColorProbeCtx():
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D
  | null {
  if (colorProbeCtx !== undefined) return colorProbeCtx
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      colorProbeCtx = new OffscreenCanvas(1, 1).getContext('2d', {
        willReadFrequently: true,
      })
      if (colorProbeCtx) return colorProbeCtx
    }
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas')
      c.width = 1
      c.height = 1
      colorProbeCtx = c.getContext('2d', { willReadFrequently: true })
      return colorProbeCtx
    }
  } catch {
    colorProbeCtx = null
  }
  colorProbeCtx = null
  return null
}

function parseColorToRgba(
  cssColor: string,
  fallback: [number, number, number, number],
): [number, number, number, number] {
  const ctx = getColorProbeCtx()
  if (!ctx) return fallback
  try {
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = '#000000'
    ctx.fillStyle = cssColor
    ctx.fillRect(0, 0, 1, 1)
    const data = ctx.getImageData(0, 0, 1, 1).data
    return [
      data[0] ?? fallback[0],
      data[1] ?? fallback[1],
      data[2] ?? fallback[2],
      (data[3] ?? 255) / 255,
    ]
  } catch {
    return fallback
  }
}

function withAlpha(color: string, alpha: number): string {
  const [r, g, b] = parseColorToRgba(color, [37, 99, 235, 1])
  return `rgba(${r},${g},${b},${alpha})`
}

function mixColors(colorA: string, weightA: number, colorB: string): string {
  const a = parseColorToRgba(colorA, [128, 128, 128, 1])
  const b = parseColorToRgba(colorB, [255, 255, 255, 1])
  const wb = 1 - weightA
  const r = Math.round(a[0] * weightA + b[0] * wb)
  const g = Math.round(a[1] * weightA + b[1] * wb)
  const bl = Math.round(a[2] * weightA + b[2] * wb)
  const al = Number((a[3] * weightA + b[3] * wb).toFixed(3))
  return al >= 0.995 ? `rgb(${r},${g},${bl})` : `rgba(${r},${g},${bl},${al})`
}

function readVar(
  style: CSSStyleDeclaration | null,
  name: string,
  fallback: string,
): string {
  const raw = style?.getPropertyValue(name).trim()
  return raw || fallback
}

function resolveCssColorsBatch(
  host: HTMLElement | null,
  style: CSSStyleDeclaration | null,
  entries: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const result: Record<string, string> = {}
  const toProbe: Array<{ name: string; fallback: string; el: HTMLSpanElement }> =
    []

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (!entry) continue
    const [name, fallback] = entry
    const raw = readVar(style, name, fallback)
    if (
      !raw.includes('light-dark(') &&
      !raw.includes('var(') &&
      !raw.includes('color-mix(')
    ) {
      result[name] = raw
    } else if (typeof document === 'undefined') {
      result[name] = fallback
    } else {
      const el = document.createElement('span')
      el.style.color = `var(${name})`
      toProbe.push({ name, fallback, el })
    }
  }

  if (toProbe.length > 0 && typeof document !== 'undefined') {
    const parent = host?.isConnected ? host : document.documentElement
    const probeContainer = document.createElement('div')
    probeContainer.style.display = 'none'
    const frag = document.createDocumentFragment()
    for (let i = 0; i < toProbe.length; i += 1) {
      const item = toProbe[i]
      if (item) frag.appendChild(item.el)
    }
    probeContainer.appendChild(frag)
    parent.appendChild(probeContainer)
    for (let i = 0; i < toProbe.length; i += 1) {
      const item = toProbe[i]
      if (!item) continue
      const computed = getComputedStyle(item.el).color
      result[item.name] =
        computed && computed !== '' && !computed.includes('light-dark(')
          ? computed
          : item.fallback
    }
    probeContainer.remove()
  }

  return result
}

let themeVersionSeq = 1

export function resolveCanvasBlockTheme(
  host: HTMLElement | null,
): CanvasBlockTheme {
  const style =
    host && typeof getComputedStyle === 'function'
      ? getComputedStyle(host)
      : typeof document !== 'undefined' && typeof getComputedStyle === 'function'
        ? getComputedStyle(document.documentElement)
        : null

  const metaScheme =
    typeof document !== 'undefined'
      ? document
          .querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
          ?.content?.trim()
      : undefined
  const inlineScheme =
    typeof document !== 'undefined'
      ? document.documentElement.style.colorScheme?.trim()
      : undefined
  const scheme =
    inlineScheme === 'dark' || inlineScheme === 'light'
      ? inlineScheme
      : metaScheme
  const isDark =
    scheme === 'dark'
      ? true
      : scheme === 'light'
        ? false
        : typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
          : false

  const strokeDefaults = isDark ? DARK_INK_STROKES : LIGHT_INK_STROKES
  const fillDefaults = isDark ? DARK_INK_FILLS : LIGHT_INK_FILLS

  const entries: Array<readonly [string, string]> = [
    ['--canvas-paper', isDark ? '#121212' : '#ffffff'],
    ['--canvas-ink', isDark ? '#e3e3e8' : '#1e1e1e'],
    ['--canvas-muted', isDark ? '#9a9aa3' : '#666e76'],
    ['--canvas-line', isDark ? '#3a3a42' : '#e3e3e8'],
    ['--canvas-island', isDark ? '#232329' : '#ffffff'],
    ['--canvas-accent', isDark ? '#60a5fa' : '#2563eb'],
    [
      '--canvas-accent-soft',
      isDark ? 'rgba(96, 165, 250, 0.22)' : 'rgba(37, 99, 235, 0.14)',
    ],
    ['--on-accent', '#ffffff'],
    [
      '--canvas-grid-line',
      isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.045)',
    ],
    ['--page', isDark ? '#18181b' : '#ffffff'],
    ['--border', isDark ? '#2c2c34' : '#e4e4e7'],
    ['--border-strong', isDark ? '#3f3f49' : '#d1d5db'],
    ['--text', isDark ? '#f4f4f5' : '#18181b'],
    ['--muted', isDark ? '#a1a1aa' : '#6b7280'],
    [
      '--canvas-drag-shadow-key',
      isDark ? 'rgba(0, 0, 0, 0.44)' : 'rgba(15, 15, 15, 0.16)',
    ],
    [
      '--canvas-drag-shadow-ambient',
      isDark ? 'rgba(0, 0, 0, 0.34)' : 'rgba(15, 15, 15, 0.14)',
    ],
  ]

  for (let i = 0; i < CANVAS_INKS.length; i += 1) {
    const ink = CANVAS_INKS[i]
    if (!ink) continue
    entries.push([`--ink-${ink.name}-stroke`, strokeDefaults[ink.name]])
    entries.push([`--ink-${ink.name}-fill`, fillDefaults[ink.name]])
  }

  const probed = resolveCssColorsBatch(host, style, entries)

  const inkStroke = {} as Record<CanvasInk, string>
  const inkFill = {} as Record<CanvasInk, string>
  for (let i = 0; i < CANVAS_INKS.length; i += 1) {
    const ink = CANVAS_INKS[i]
    if (!ink) continue
    inkStroke[ink.name] =
      probed[`--ink-${ink.name}-stroke`] ?? strokeDefaults[ink.name]
    inkFill[ink.name] =
      probed[`--ink-${ink.name}-fill`] ?? fillDefaults[ink.name]
  }

  const accent = probed['--canvas-accent'] ?? (isDark ? '#60a5fa' : '#2563eb')
  const border = probed['--border'] ?? (isDark ? '#2c2c34' : '#e4e4e7')
  const muted = probed['--muted'] ?? (isDark ? '#a1a1aa' : '#6b7280')

  const fontSans = readVar(
    style,
    '--sans',
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  )
  const fontMono = readVar(
    style,
    '--mono',
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  )

  const fonts = {} as Record<CanvasFontSize, string>
  const fontBaselines = {} as Record<CanvasFontSize, number>
  const probeCtx = getColorProbeCtx()
  for (let i = 0; i < CANVAS_FONT_SIZES.length; i += 1) {
    const spec = CANVAS_FONT_SIZES[i]
    if (!spec) continue
    const fontStr = `${spec.px}px ${fontSans}`
    fonts[spec.value] = fontStr
    let baseline = (spec.lineHeight + spec.px * 0.72) * 0.5
    if (probeCtx) {
      try {
        probeCtx.font = fontStr
        const m = probeCtx.measureText('Mg')
        if (
          typeof m.fontBoundingBoxAscent === 'number' &&
          typeof m.fontBoundingBoxDescent === 'number' &&
          m.fontBoundingBoxAscent > 0
        ) {
          baseline =
            (spec.lineHeight +
              m.fontBoundingBoxAscent -
              m.fontBoundingBoxDescent) *
            0.5
        }
      } catch {
      }
    }
    fontBaselines[spec.value] = baseline
  }

  return {
    version: themeVersionSeq++,
    isDark,
    paper: probed['--canvas-paper'] ?? (isDark ? '#121212' : '#ffffff'),
    ink: probed['--canvas-ink'] ?? (isDark ? '#e3e3e8' : '#1e1e1e'),
    muted: probed['--canvas-muted'] ?? (isDark ? '#9a9aa3' : '#666e76'),
    line: probed['--canvas-line'] ?? (isDark ? '#3a3a42' : '#e3e3e8'),
    island: probed['--canvas-island'] ?? (isDark ? '#232329' : '#ffffff'),
    accent,
    accentSoft:
      probed['--canvas-accent-soft'] ??
      (isDark ? 'rgba(96, 165, 250, 0.22)' : 'rgba(37, 99, 235, 0.14)'),
    accentMarqueeFill: withAlpha(accent, 0.1),
    accentAnchorHalo: withAlpha(accent, 0.25),
    accentGroupStroke: withAlpha(accent, 0.6),
    accentArrowGlow: withAlpha(accent, 0.35),
    onAccent: probed['--on-accent'] ?? '#ffffff',
    gridLine:
      probed['--canvas-grid-line'] ??
      (isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.045)'),
    page: probed['--page'] ?? (isDark ? '#18181b' : '#ffffff'),
    border,
    borderStrong:
      probed['--border-strong'] ?? (isDark ? '#3f3f49' : '#d1d5db'),
    text: probed['--text'] ?? (isDark ? '#f4f4f5' : '#18181b'),
    skeletonBar: withAlpha(mixColors(border, 0.8, muted), 0.7),
    blockShadowKey: isDark ? 'rgba(0, 0, 0, 0.22)' : 'rgba(15, 15, 15, 0.06)',
    blockShadowAmbient: isDark
      ? 'rgba(0, 0, 0, 0.28)'
      : 'rgba(15, 15, 15, 0.06)',
    dragShadowKey:
      probed['--canvas-drag-shadow-key'] ??
      (isDark ? 'rgba(0, 0, 0, 0.44)' : 'rgba(15, 15, 15, 0.16)'),
    dragShadowAmbient:
      probed['--canvas-drag-shadow-ambient'] ??
      (isDark ? 'rgba(0, 0, 0, 0.34)' : 'rgba(15, 15, 15, 0.14)'),
    fontSans,
    fontMono,
    fonts,
    fontBaselines,
    inkStroke,
    inkFill,
  }
}

export function resolveInkColor(
  theme: CanvasBlockTheme,
  ink: CanvasInk | 'transparent',
  part: 'stroke' | 'fill',
): string {
  if (ink === 'transparent') return 'transparent'
  const table = part === 'stroke' ? theme.inkStroke : theme.inkFill
  return table[ink] ?? table.ink
}
