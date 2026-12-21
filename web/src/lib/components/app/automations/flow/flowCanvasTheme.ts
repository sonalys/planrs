import type { FlowCardCategory } from './flowCardTypes'

export type DataColorBucket =
  | 'text'
  | 'number'
  | 'boolean'
  | 'time'
  | 'list'
  | 'object'
  | 'default'

export interface FlowCategoryColors {
  accent: string
  bg: string
  iconBg: string
  iconBorder: string
  skeletonBorder: string
  skeletonBar: string
}

export interface FlowCanvasTheme {
  version: number
  isDark: boolean
  canvasBg: string
  gridDot: string
  cardBg: string
  cardBgError: string
  cardBgErrorFocused: string
  cardShadowColor: string
  cardShadowBlur: number
  cardShadowOffsetY: number
  cardShadowHoverColor: string
  cardShadowHoverBlur: number
  cardShadowHoverOffsetY: number
  surface: string
  page: string
  border: string
  borderStrong: string
  borderError: string
  text: string
  muted: string
  accent: string
  accentSoft: string
  bad: string
  badBg: string
  badHalo: string
  good: string
  goodBg: string
  goodHalo: string
  warn: string
  warnBg: string
  warnBorder: string
  portBg: string
  edgeBool: string
  edgeBoolActive: string
  edgeBoolTrough: string
  edgeBoolActiveTrough: string
  edgeCrestTint: string
  edgeErrorTrough: string
  edgeGoodTrough: string
  fontSans: string
  fontMono: string
  categories: Record<FlowCardCategory, FlowCategoryColors>
  dataColors: Record<
    DataColorBucket,
    {
      fg: string
      bg: string
      trough: string
      activeTrough: string
      iconBg: string
      iconBorder: string
      skeletonBorder: string
      skeletonBar: string
    }
  >
}

export function dataTypeBucket(typeName?: string | null): DataColorBucket {
  switch (typeName) {
    case 'string':
    case 'url':
      return 'text'
    case 'integer':
    case 'float':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'time':
    case 'duration':
      return 'time'
    case 'list':
      return 'list'
    case 'record':
    case 'dict':
    case 'reference':
    case 'user':
    case 'coordinates':
    case 'color':
      return 'object'
    default:
      return 'default'
  }
}

let colorProbeCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null =
  null

function getColorProbeCtx():
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D
  | null {
  if (colorProbeCtx) return colorProbeCtx
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
    return null
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    colorProbeCtx = new OffscreenCanvas(1, 1).getContext('2d', {
      willReadFrequently: true,
    })
    return colorProbeCtx
  }
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas')
    c.width = 1
    c.height = 1
    colorProbeCtx = c.getContext('2d', { willReadFrequently: true })
    return colorProbeCtx
  }
  return null
}

function parseColorToRgba(
  cssColor: string,
  fallback: [number, number, number, number],
): [number, number, number, number] {
  const ctx = getColorProbeCtx()
  if (!ctx) return fallback
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillStyle = '#000000'
  ctx.fillStyle = cssColor
  ctx.fillRect(0, 0, 1, 1)
  const data = ctx.getImageData(0, 0, 1, 1).data
  return [data[0], data[1], data[2], data[3] / 255]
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

function withAlpha(color: string, alpha: number): string {
  const [r, g, b] = parseColorToRgba(color, [128, 128, 128, 1])
  return `rgba(${r},${g},${b},${alpha})`
}

function readVar(
  style: CSSStyleDeclaration | null,
  name: string,
  fallback: string,
): string {
  const raw = style?.getPropertyValue(name).trim()
  return raw || fallback
}

let probeHostEl: HTMLDivElement | null = null

function resolveCssColorsBatch(
  style: CSSStyleDeclaration | null,
  entries: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const result: Record<string, string> = {}
  const toProbe: Array<{ name: string; fallback: string; el: HTMLSpanElement }> = []

  for (let i = 0; i < entries.length; i += 1) {
    const [name, fallback] = entries[i]
    const raw = readVar(style, name, fallback)
    if (!raw.includes('light-dark(') && !raw.includes('var(')) {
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
    if (!probeHostEl?.isConnected) {
      probeHostEl = document.createElement('div')
      probeHostEl.style.display = 'none'
      document.documentElement.appendChild(probeHostEl)
    }
    const frag = document.createDocumentFragment()
    for (let i = 0; i < toProbe.length; i += 1) {
      frag.appendChild(toProbe[i].el)
    }
    probeHostEl.appendChild(frag)
    for (let i = 0; i < toProbe.length; i += 1) {
      const item = toProbe[i]
      result[item.name] = getComputedStyle(item.el).color || item.fallback
    }
    probeHostEl.textContent = ''
  }

  return result
}

let themeVersionSeq = 1

export function resolveFlowCanvasTheme(
  host: HTMLElement | null,
): FlowCanvasTheme {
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
  const isDark =
    metaScheme === 'dark'
      ? true
      : metaScheme === 'light'
        ? false
        : typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
          : false

  const probed = resolveCssColorsBatch(style, [
    ['--page', isDark ? '#18181b' : '#ffffff'],
    ['--surface', isDark ? '#111114' : '#f7f7f8'],
    ['--flow-canvas-bg', isDark ? '#111114' : '#f7f7f8'],
    [
      '--flow-grid-dot',
      isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.045)',
    ],
    ['--flow-card-bg', isDark ? '#18181b' : '#ffffff'],
    ['--border', isDark ? '#2c2c34' : '#e4e4e7'],
    ['--border-strong', isDark ? '#3f3f49' : '#d1d5db'],
    ['--text', isDark ? '#f4f4f5' : '#18181b'],
    ['--muted', isDark ? '#a1a1aa' : '#6b7280'],
    ['--accent', isDark ? '#60a5fa' : '#2563eb'],
    ['--accent-soft', isDark ? 'rgba(96,165,250,0.22)' : 'rgba(37,99,235,0.14)'],
    ['--bad', isDark ? '#f87171' : '#dc2626'],
    ['--bad-bg', isDark ? '#3a1b1b' : '#fef2f2'],
    ['--good', isDark ? '#4ade80' : '#16a34a'],
    ['--good-bg', isDark ? '#173322' : '#f0fdf4'],
    ['--warn', isDark ? '#fbbf24' : '#b45309'],
    ['--warn-bg', isDark ? '#362811' : '#fffbeb'],
    ['--flow-port-bg', isDark ? '#18181b' : '#ffffff'],
    ['--flow-edge-bool', isDark ? '#fbc458' : '#633300'],
    ['--flow-edge-bool-active', isDark ? '#ffe4a3' : '#3c1e00'],
    ['--flow-edge-crest-tint', isDark ? '#ffffff' : '#000000'],
    ['--flow-cat-trigger', isDark ? '#8c9ef5' : '#4658b5'],
    ['--flow-cat-trigger-bg', isDark ? '#222742' : '#eef0fa'],
    ['--flow-cat-formula', isDark ? '#a8a69f' : '#5c5a54'],
    ['--flow-cat-formula-bg', isDark ? '#2f2e2b' : '#f1f0ed'],
    ['--flow-cat-condition', isDark ? '#e0a958' : '#a66314'],
    ['--flow-cat-condition-bg', isDark ? '#382d1d' : '#fbf3e4'],
    ['--flow-cat-logic_gate', isDark ? '#d98ac3' : '#8e3c78'],
    ['--flow-cat-logic_gate-bg', isDark ? '#362131' : '#f8ecf5'],
    ['--flow-cat-transform', isDark ? '#be93eb' : '#7c49a8'],
    ['--flow-cat-transform-bg', isDark ? '#31263d' : '#f4eefb'],
    ['--flow-cat-action', isDark ? '#6cc796' : '#1d7a4f'],
    ['--flow-cat-action-bg', isDark ? '#1b3327' : '#e8f5ee'],
    ['--flow-cat-plugin', isDark ? '#75b0ec' : '#2466a8'],
    ['--flow-cat-plugin-bg', isDark ? '#1e2d3f' : '#eaf2fb'],
    ['--flow-type-text', isDark ? '#6eb1f7' : '#2568b8'],
    ['--flow-type-text-bg', isDark ? '#1e2d3f' : '#eaf2fb'],
    ['--flow-type-number', isDark ? '#56c9b8' : '#0e7a6d'],
    ['--flow-type-number-bg', isDark ? '#1b3431' : '#e7f6f3'],
    ['--flow-type-boolean', isDark ? '#e0a958' : '#a66314'],
    ['--flow-type-boolean-bg', isDark ? '#382d1d' : '#fbf3e4'],
    ['--flow-type-time', isDark ? '#5ec5e0' : '#0d7490'],
    ['--flow-type-time-bg', isDark ? '#18313a' : '#e6f5fa'],
    ['--flow-type-list', isDark ? '#be93eb' : '#7c49a8'],
    ['--flow-type-list-bg', isDark ? '#31263d' : '#f4eefb'],
    ['--flow-type-object', isDark ? '#df8ab7' : '#9e3f72'],
    ['--flow-type-object-bg', isDark ? '#392330' : '#faedf4'],
    ['--flow-type-default', isDark ? '#9aa3b2' : '#5c6470'],
    ['--flow-type-default-bg', isDark ? '#2e3138' : '#f1f2f5'],
  ])

  const page = probed['--page']
  const surface = probed['--surface']
  const canvasBg = probed['--flow-canvas-bg']
  const gridDot = probed['--flow-grid-dot']
  const cardBg = probed['--flow-card-bg']
  const border = probed['--border']
  const borderStrong = probed['--border-strong']
  const text = probed['--text']
  const muted = probed['--muted']
  const accent = probed['--accent']
  const accentSoft = probed['--accent-soft']
  const bad = probed['--bad']
  const badBg = probed['--bad-bg']
  const good = probed['--good']
  const goodBg = probed['--good-bg']
  const warn = probed['--warn']
  const warnBg = probed['--warn-bg']
  const portBg = probed['--flow-port-bg']
  const edgeBool = probed['--flow-edge-bool']
  const edgeBoolActive = probed['--flow-edge-bool-active']
  const edgeCrestTint = probed['--flow-edge-crest-tint']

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

  const makeCat = (accentVar: string, bgVar: string): FlowCategoryColors => {
    const cAccent = probed[accentVar]
    const cBg = probed[bgVar]
    return {
      accent: cAccent,
      bg: cBg,
      iconBg: mixColors(cBg, 0.55, page),
      iconBorder: withAlpha(cAccent, 0.3),
      skeletonBorder: mixColors(cAccent, 0.45, borderStrong),
      skeletonBar: withAlpha(cAccent, 0.32),
    }
  }

  const categories: Record<FlowCardCategory, FlowCategoryColors> = {
    trigger: makeCat('--flow-cat-trigger', '--flow-cat-trigger-bg'),
    formula: makeCat('--flow-cat-formula', '--flow-cat-formula-bg'),
    value_source: makeCat('--flow-type-default', '--flow-type-default-bg'),
    condition: makeCat('--flow-cat-condition', '--flow-cat-condition-bg'),
    logic_gate: makeCat('--flow-cat-logic_gate', '--flow-cat-logic_gate-bg'),
    transform: makeCat('--flow-cat-transform', '--flow-cat-transform-bg'),
    map_anchor: makeCat('--flow-cat-transform', '--flow-cat-transform-bg'),
    action: makeCat('--flow-cat-action', '--flow-cat-action-bg'),
    plugin: makeCat('--flow-cat-plugin', '--flow-cat-plugin-bg'),
  }

  const makeData = (name: string) => {
    const fg = probed[`--flow-type-${name}`]
    const bg = probed[`--flow-type-${name}-bg`]
    return {
      fg,
      bg,
      trough: mixColors(fg, 0.66, canvasBg),
      activeTrough: mixColors(fg, 0.74, canvasBg),
      iconBg: mixColors(bg, 0.55, page),
      iconBorder: withAlpha(fg, 0.3),
      skeletonBorder: mixColors(fg, 0.45, borderStrong),
      skeletonBar: withAlpha(fg, 0.32),
    }
  }

  const dataColors: FlowCanvasTheme['dataColors'] = {
    text: makeData('text'),
    number: makeData('number'),
    boolean: makeData('boolean'),
    time: makeData('time'),
    list: makeData('list'),
    object: makeData('object'),
    default: makeData('default'),
  }

  return {
    version: themeVersionSeq++,
    isDark,
    canvasBg,
    gridDot,
    cardBg,
    cardBgError: mixColors(bad, 0.09, cardBg),
    cardBgErrorFocused: mixColors(bad, 0.13, cardBg),
    cardShadowColor: isDark ? 'rgba(0, 0, 0, 0.35)' : 'rgba(15, 15, 15, 0.07)',
    cardShadowBlur: isDark ? 10 : 8,
    cardShadowOffsetY: 2,
    cardShadowHoverColor: isDark
      ? 'rgba(0, 0, 0, 0.48)'
      : 'rgba(15, 15, 15, 0.11)',
    cardShadowHoverBlur: isDark ? 20 : 16,
    cardShadowHoverOffsetY: 5,
    surface,
    page,
    border,
    borderStrong,
    borderError: mixColors(bad, 0.36, border),
    text,
    muted,
    accent,
    accentSoft,
    bad,
    badBg,
    badHalo: withAlpha(bad, 0.35),
    good,
    goodBg,
    goodHalo: withAlpha(good, 0.28),
    warn,
    warnBg,
    warnBorder: withAlpha(warn, 0.45),
    portBg,
    edgeBool,
    edgeBoolActive,
    edgeBoolTrough: mixColors(edgeBool, 0.66, canvasBg),
    edgeBoolActiveTrough: mixColors(edgeBoolActive, 0.74, canvasBg),
    edgeCrestTint,
    edgeErrorTrough: mixColors(bad, 0.66, canvasBg),
    edgeGoodTrough: mixColors(good, 0.66, canvasBg),
    fontSans,
    fontMono,
    categories,
    dataColors,
  }
}

export function nodeAccentColors(
  theme: FlowCanvasTheme,
  category: FlowCardCategory,
  valueTypeName?: string | null,
): FlowCategoryColors {
  if (category === 'value_source' && valueTypeName) {
    const dc = theme.dataColors[dataTypeBucket(valueTypeName)]
    return {
      accent: dc.fg,
      bg: dc.bg,
      iconBg: dc.iconBg,
      iconBorder: dc.iconBorder,
      skeletonBorder: dc.skeletonBorder,
      skeletonBar: dc.skeletonBar,
    }
  }
  return theme.categories[category]
}
