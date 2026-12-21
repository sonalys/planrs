import type { FlowIconName } from './FlowIcon.svelte'

interface VectorIconSpec {
  strokePaths: readonly Path2D[]
  fillPaths?: readonly Path2D[]
}

const iconCache = new Map<string, VectorIconSpec>()

function makePath(d: string): Path2D {
  return new Path2D(d)
}

function makeCirclePath(cx: number, cy: number, r: number): Path2D {
  const p = new Path2D()
  p.arc(cx, cy, r, 0, Math.PI * 2)
  return p
}

function makeRoundRectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  rx: number,
): Path2D {
  const p = new Path2D()
  if (typeof p.roundRect === 'function') {
    p.roundRect(x, y, w, h, rx)
  } else {
    p.rect(x, y, w, h)
  }
  return p
}

function buildIconSpec(name: FlowIconName | 'expand' | 'alert' | 'timer' | 'clock'): VectorIconSpec {
  switch (name) {
    case 'trigger':
      return {
        strokePaths: [makePath('M9 1.75 3.5 9h4l-.5 5.25L12.5 7h-4z')],
      }
    case 'schedule':
    case 'clock':
      return {
        strokePaths: [
          makeCirclePath(8, 8, 6),
          makePath('M8 4.5V8l2.5 1.5'),
        ],
      }
    case 'formula':
      return {
        strokePaths: [
          makePath(
            'M11.5 3.25C10.5 2.5 9.1 2.75 8.6 4.2L6.9 11.8c-.4 1.4-1.6 1.8-2.6 1.2',
          ),
          makePath('M5.25 7.25h5.25'),
        ],
      }
    case 'value':
      return {
        strokePaths: [makeRoundRectPath(2.25, 4, 9.5, 8, 4)],
        fillPaths: [makeCirclePath(12.75, 8, 1.5)],
      }
    case 'condition':
      return {
        strokePaths: [
          makePath('M2.25 3h11.5l-4.5 5.25v4.25l-2.5 1.25V8.25L2.25 3z'),
        ],
      }
    case 'gate':
      return {
        strokePaths: [
          makePath(
            'M2.5 5h3.25M2.5 11h3.25M5.75 3.5h2.5a4.5 4.5 0 0 1 0 9h-2.5zM12.75 8h1',
          ),
        ],
      }
    case 'text':
      return {
        strokePaths: [makePath('M3 4h10M8 4v8.5M5.75 12.5h4.5')],
      }
    case 'transform':
      return {
        strokePaths: [
          makePath(
            'M8 2.25 9.2 5.6 12.5 6.8 9.2 8 8 11.25 6.8 8 3.5 6.8 6.8 5.6 8 2.25z',
          ),
          makePath(
            'M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z',
          ),
        ],
      }
    case 'loop':
      return {
        strokePaths: [
          makePath('M12.5 5.5A4.75 4.75 0 0 0 4 4.2'),
          makePath('M3.5 2.5v2.5H6'),
          makePath('M3.5 10.5A4.75 4.75 0 0 0 12 11.8'),
          makePath('M12.5 13.5V11H10'),
        ],
      }
    case 'set':
      return {
        strokePaths: [
          makePath('M11 2.5a1.8 1.8 0 0 1 2.5 2.5L6 12.5 2.75 13.25 3.5 10 11 2.5z'),
        ],
      }
    case 'append':
      return {
        strokePaths: [
          makePath('M3 4.5h10M3 8h6M3 11.5h5'),
          makePath('M11.5 8.5v5M9 11h5'),
        ],
      }
    case 'bell':
      return {
        strokePaths: [
          makePath(
            'M12.25 10.5H3.75c.75-.75 1.25-1.75 1.25-3.25a3 3 0 0 1 6 0c0 1.5.5 2.5 1.25 3.25z',
          ),
          makePath('M6.75 12.75a1.5 1.5 0 0 0 2.5 0'),
        ],
      }
    case 'plugin':
      return {
        strokePaths: [
          makePath('M6 2.5v3M10 2.5v3'),
          makePath('M4.25 5.5h7.5v2a3.75 3.75 0 0 1-7.5 0v-2z'),
          makePath('M8 11.25v2.5'),
        ],
      }
    case 'play':
      return {
        strokePaths: [makePath('M5 3.5 12.5 8 5 12.5z')],
        fillPaths: [makePath('M5 3.5 12.5 8 5 12.5z')],
      }
    case 'expand':
      return {
        strokePaths: [
          makePath('M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5 9.25 6.75M2.5 13.5l4.25-4.25'),
        ],
      }
    case 'alert':
      return {
        strokePaths: [
          makeCirclePath(8, 8, 6),
          makePath('M8 5v3.5M8 11h.01'),
        ],
      }
    case 'timer':
      return {
        strokePaths: [
          makeCirclePath(8, 9, 5),
          makePath('M6 2h4M8 6.5V9l2 1'),
        ],
      }
    default:
      return {
        strokePaths: [
          makePath('M5.5 4.5 2.25 8 5.5 11.5M10.5 4.5 13.75 8l-3.25 3.5M9 3.25 7 12.75'),
        ],
      }
  }
}

export function drawFlowIcon(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  name: FlowIconName | 'expand' | 'alert' | 'timer' | 'clock',
  x: number,
  y: number,
  size: number,
  color: string,
): void {
  let spec = iconCache.get(name)
  if (!spec) {
    spec = buildIconSpec(name)
    iconCache.set(name, spec)
  }
  const scale = size / 16
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(scale, scale)
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = 1.6
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let i = 0; i < spec.strokePaths.length; i += 1) {
    ctx.stroke(spec.strokePaths[i])
  }
  if (spec.fillPaths) {
    for (let i = 0; i < spec.fillPaths.length; i += 1) {
      ctx.fill(spec.fillPaths[i])
    }
  }
  ctx.restore()
}
