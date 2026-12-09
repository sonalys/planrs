/**
 * Dev-only browser telemetry bridge for `scripts/agent-env.sh` previews
 * (DR-0088). Tree-shaken out of production builds (`__PLANRS_AGENT_OTEL__` is
 * false when building `dist/`).
 *
 * - Propagates W3C `traceparent` on same-origin `/api/` fetches so browser
 *   requests connect directly to backend Axum + SQLx traces.
 * - Captures Long Animation Frames (`long-animation-frame`, separating style
 *   vs layout durations with combined fallback) and Event Timing INP subparts.
 * - Captures `console.warn`, `console.error`, `error`, and `unhandledrejection`.
 * - Ships OTLP/HTTP JSON batches via `fetchLater()` (with a minimal
 *   `keepalive`/`sendBeacon` polyfill) through Vite's `/__agent_otel` proxy.
 */

interface FetchLaterInit extends RequestInit {
  activateAfter?: number
}

interface FetchLaterResult {
  readonly activated: boolean
}

type FetchLaterFn = (url: string, init?: FetchLaterInit) => FetchLaterResult

interface PerfScriptTiming {
  sourceURL?: string
  sourceFunctionName?: string
  invokerType?: string
  duration: number
  forcedStyleDuration?: number
  forcedLayoutDuration?: number
  forcedStyleAndLayoutDuration?: number
}

interface PerfLoafEntry extends PerformanceEntry {
  paintTime?: number
  styleAndLayoutStart?: number
  styleDuration?: number
  layoutDuration?: number
  scripts?: PerfScriptTiming[]
}

interface PerfEventEntry extends PerformanceEntry {
  processingStart?: number
  processingEnd?: number
  interactionId?: number
}

const OTEL_BASE = '/__agent_otel'
const FLUSH_AFTER_MS = 250
const MAX_PAYLOAD_BYTES = 48 * 1024

let installed = false

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  let out = ''
  for (const b of buf) out += b.toString(16).padStart(2, '0')
  return out
}

function nowUnixNano(): string {
  return String(BigInt(Date.now()) * 1_000_000n)
}

function perfTimeToUnixNano(perfMs: number): string {
  const epochMs = Math.max(0, Math.round(performance.timeOrigin + perfMs))
  return String(BigInt(epochMs) * 1_000_000n)
}

/** Minimal `fetchLater()` polyfill per modern-web-guidance `full-session-analytics`. */
function ensureFetchLater(rawFetch: typeof fetch): FetchLaterFn {
  const g = globalThis as unknown as { fetchLater?: FetchLaterFn }
  if (typeof g.fetchLater === 'function') {
    return g.fetchLater.bind(globalThis)
  }

  const polyfill: FetchLaterFn = (url, init = {}) => {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    let activated = false

    const destroy = (): void => {
      document.removeEventListener('visibilitychange', sendNow)
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    }

    const sendNow = (): void => {
      if (!init.signal?.aborted) {
        if (
          'keepalive' in Request.prototype ||
          init.method !== 'POST' ||
          init.headers
        ) {
          void rawFetch(url, { ...init, keepalive: true }).catch(() => {
            // Best-effort dev telemetry delivery.
          })
          activated = true
        } else if (typeof navigator.sendBeacon === 'function') {
          activated = navigator.sendBeacon(
            url,
            (init.body as BodyInit | null) ?? null,
          )
        }
      }
      destroy()
    }

    if (document.visibilityState === 'hidden') {
      queueMicrotask(sendNow)
    } else {
      document.addEventListener('visibilitychange', sendNow)
      if (typeof init.activateAfter === 'number' && init.activateAfter >= 0) {
        timeoutHandle = setTimeout(sendNow, init.activateAfter)
      }
    }

    if (init.signal) {
      init.signal.addEventListener('abort', destroy, { once: true })
    }

    return {
      get activated() {
        return activated
      },
    }
  }

  g.fetchLater = polyfill
  return polyfill
}

function otlpAttrs(
  record: Record<string, string | number | boolean | undefined>,
): Array<{ key: string; value: Record<string, unknown> }> {
  const out: Array<{ key: string; value: Record<string, unknown> }> = []
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue
    if (typeof value === 'string') {
      out.push({ key, value: { stringValue: value } })
    } else if (typeof value === 'boolean') {
      out.push({ key, value: { boolValue: value } })
    } else if (Number.isInteger(value)) {
      out.push({ key, value: { intValue: String(value) } })
    } else if (Number.isFinite(value)) {
      out.push({ key, value: { doubleValue: value } })
    }
  }
  return out
}

function formatConsoleArg(arg: unknown): string {
  if (typeof arg === 'string') return arg
  if (arg instanceof Error) return arg.stack ?? arg.message
  try {
    return JSON.stringify(arg)
  } catch {
    return String(arg)
  }
}

export function installDevTelemetry(): void {
  if (installed || typeof window === 'undefined') return
  installed = true

  const rawFetch = window.fetch.bind(window)
  const scheduleLater = ensureFetchLater(rawFetch)

  let pendingSpans: unknown[] = []
  let pendingLogs: unknown[] = []
  let spanCtrl: AbortController | null = null
  let logCtrl: AbortController | null = null

  const queueSpans = (): void => {
    if (pendingSpans.length === 0) return
    if (spanCtrl) spanCtrl.abort()
    spanCtrl = new AbortController()
    const payload = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: otlpAttrs({ 'service.name': 'planrs-web' }) },
          scopeSpans: [
            { scope: { name: 'planrs-web' }, spans: pendingSpans },
          ],
        },
      ],
    })
    if (payload.length > MAX_PAYLOAD_BYTES) {
      pendingSpans = pendingSpans.slice(-20)
    }
    try {
      const result = scheduleLater(`${OTEL_BASE}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: spanCtrl.signal,
        activateAfter: FLUSH_AFTER_MS,
      })
      if (result.activated) pendingSpans = []
      else {
        setTimeout(() => {
          if (result.activated) pendingSpans = []
        }, FLUSH_AFTER_MS + 50)
      }
    } catch {
      pendingSpans = []
    }
  }

  const queueLogs = (): void => {
    if (pendingLogs.length === 0) return
    if (logCtrl) logCtrl.abort()
    logCtrl = new AbortController()
    const payload = JSON.stringify({
      resourceLogs: [
        {
          resource: { attributes: otlpAttrs({ 'service.name': 'planrs-web' }) },
          scopeLogs: [
            { scope: { name: 'planrs-web' }, logRecords: pendingLogs },
          ],
        },
      ],
    })
    if (payload.length > MAX_PAYLOAD_BYTES) {
      pendingLogs = pendingLogs.slice(-20)
    }
    try {
      const result = scheduleLater(`${OTEL_BASE}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: logCtrl.signal,
        activateAfter: FLUSH_AFTER_MS,
      })
      if (result.activated) pendingLogs = []
      else {
        setTimeout(() => {
          if (result.activated) pendingLogs = []
        }, FLUSH_AFTER_MS + 50)
      }
    } catch {
      pendingLogs = []
    }
  }

  const pushSpan = (span: unknown): void => {
    pendingSpans.push(span)
    if (pendingSpans.length > 64) pendingSpans = pendingSpans.slice(-64)
    queueSpans()
  }

  const pushLog = (
    severityNumber: number,
    severityText: string,
    target: string,
    body: string,
    traceId = '',
  ): void => {
    pendingLogs.push({
      timeUnixNano: nowUnixNano(),
      severityNumber,
      severityText,
      traceId,
      body: { stringValue: body.slice(0, 1000) },
      attributes: otlpAttrs({
        target,
        'planrs.source': 'browser',
      }),
    })
    if (pendingLogs.length > 64) pendingLogs = pendingLogs.slice(-64)
    queueLogs()
  }

  // 1. Propagate W3C `traceparent` on same-origin `/api/` fetches.
  window.fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    if (urlStr.includes(OTEL_BASE)) {
      return rawFetch(input, init)
    }
    let isApi = false
    let pathOnly = urlStr
    try {
      const resolved = new URL(urlStr, window.location.origin)
      isApi =
        resolved.origin === window.location.origin &&
        resolved.pathname.startsWith('/api/')
      pathOnly = resolved.pathname
    } catch {
      isApi = urlStr.startsWith('/api/')
    }
    if (!isApi) return rawFetch(input, init)

    const traceId = randomHex(16)
    const spanId = randomHex(8)
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    )
    if (!headers.has('traceparent')) {
      headers.set('traceparent', `00-${traceId}-${spanId}-01`)
    }
    const method = (
      init?.method ??
      (input instanceof Request ? input.method : 'GET')
    ).toUpperCase()
    const startNs = nowUnixNano()
    try {
      const response = await rawFetch(input, { ...init, headers })
      const endNs = nowUnixNano()
      pushSpan({
        traceId,
        spanId,
        name: 'browser.fetch',
        kind: 3,
        startTimeUnixNano: startNs,
        endTimeUnixNano: endNs,
        status: response.status >= 500 ? { code: 2 } : { code: 0 },
        attributes: otlpAttrs({
          'http.request.method': method,
          'url.path': pathOnly,
          'http.response.status_code': response.status,
          'http.traceresponse': response.headers.get('traceresponse') ?? undefined,
          'http.server_timing': response.headers.get('server-timing') ?? undefined,
        }),
      })
      return response
    } catch (error) {
      pushSpan({
        traceId,
        spanId,
        name: 'browser.fetch',
        kind: 3,
        startTimeUnixNano: startNs,
        endTimeUnixNano: nowUnixNano(),
        status: { code: 2, message: String(error) },
        attributes: otlpAttrs({
          'http.request.method': method,
          'url.path': pathOnly,
          'error.type': 'network',
        }),
      })
      throw error
    }
  }

  // 2. Capture console.warn / console.error and uncaught runtime errors.
  const origError = console.error.bind(console)
  console.error = (...args: unknown[]) => {
    pushLog(17, 'ERROR', 'console.error', args.map(formatConsoleArg).join(' '))
    origError(...args)
  }
  const origWarn = console.warn.bind(console)
  console.warn = (...args: unknown[]) => {
    pushLog(13, 'WARN', 'console.warn', args.map(formatConsoleArg).join(' '))
    origWarn(...args)
  }
  window.addEventListener('error', (event) => {
    pushLog(
      17,
      'ERROR',
      'window.error',
      `${event.message} (${event.filename}:${event.lineno})`,
    )
  })
  window.addEventListener('unhandledrejection', (event) => {
    pushLog(
      17,
      'ERROR',
      'unhandledrejection',
      formatConsoleArg(event.reason),
    )
  })

  // 3. Observe Long Animation Frames (LoAF) with style vs layout attribution.
  const supported =
    typeof PerformanceObserver !== 'undefined'
      ? (PerformanceObserver.supportedEntryTypes ?? [])
      : []

  if (supported.includes('long-animation-frame')) {
    try {
      const loafObserver = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerfLoafEntry
          const scripts = entry.scripts ?? []
          let topScript: PerfScriptTiming | undefined
          for (const s of scripts) {
            if (!topScript || s.duration > topScript.duration) topScript = s
          }
          const combinedRender =
            entry.styleAndLayoutStart !== undefined
              ? Math.max(
                  0,
                  (entry.paintTime ?? entry.startTime + entry.duration) -
                    entry.styleAndLayoutStart,
                )
              : undefined
          const topLabel = topScript
            ? `${topScript.sourceFunctionName || topScript.invokerType || 'script'}@${topScript.sourceURL || 'inline'}`
            : undefined
          pushSpan({
            traceId: randomHex(16),
            spanId: randomHex(8),
            name: 'browser.loaf',
            kind: 1,
            startTimeUnixNano: perfTimeToUnixNano(entry.startTime),
            endTimeUnixNano: perfTimeToUnixNano(
              entry.startTime + entry.duration,
            ),
            attributes: otlpAttrs({
              'loaf.script_count': scripts.length,
              'loaf.top_script': topLabel,
              'loaf.top_script_ms': topScript
                ? Math.round(topScript.duration * 10) / 10
                : undefined,
              'loaf.style_ms':
                entry.styleDuration !== undefined
                  ? Math.round(entry.styleDuration * 10) / 10
                  : undefined,
              'loaf.layout_ms':
                entry.layoutDuration !== undefined
                  ? Math.round(entry.layoutDuration * 10) / 10
                  : undefined,
              'loaf.style_layout_ms':
                entry.styleDuration === undefined &&
                combinedRender !== undefined
                  ? Math.round(combinedRender * 10) / 10
                  : undefined,
              'loaf.forced_style_ms': topScript?.forcedStyleDuration,
              'loaf.forced_layout_ms': topScript?.forcedLayoutDuration,
              'loaf.forced_style_layout_ms':
                topScript?.forcedStyleDuration === undefined
                  ? topScript?.forcedStyleAndLayoutDuration
                  : undefined,
            }),
          })
        }
      })
      loafObserver.observe({ type: 'long-animation-frame', buffered: true })
    } catch {
      // Unsupported browser or restricted observer options.
    }
  }

  // 4. Observe Event Timing for slow interactions (INP subparts).
  if (supported.includes('event')) {
    try {
      const eventObserver = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerfEventEntry
          if (!entry.interactionId || entry.duration < 80) continue
          const inputDelay =
            entry.processingStart !== undefined
              ? Math.max(0, entry.processingStart - entry.startTime)
              : 0
          const processing =
            entry.processingStart !== undefined &&
            entry.processingEnd !== undefined
              ? Math.max(0, entry.processingEnd - entry.processingStart)
              : 0
          const presentation = Math.max(
            0,
            entry.duration - inputDelay - processing,
          )
          pushSpan({
            traceId: randomHex(16),
            spanId: randomHex(8),
            name: 'browser.interaction',
            kind: 1,
            startTimeUnixNano: perfTimeToUnixNano(entry.startTime),
            endTimeUnixNano: perfTimeToUnixNano(
              entry.startTime + entry.duration,
            ),
            attributes: otlpAttrs({
              'inp.name': entry.name,
              'inp.input_delay_ms': Math.round(inputDelay * 10) / 10,
              'inp.processing_ms': Math.round(processing * 10) / 10,
              'inp.presentation_delay_ms': Math.round(presentation * 10) / 10,
            }),
          })
        }
      })
      eventObserver.observe({
        type: 'event',
        buffered: true,
        ...({ durationThreshold: 40 } as PerformanceObserverInit),
      })
    } catch {
      // Unsupported browser or restricted observer options.
    }
  }
}
