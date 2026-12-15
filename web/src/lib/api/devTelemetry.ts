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
          void rawFetch(url, { ...init, keepalive: true }).catch(() => {})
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
  let spanResult: FetchLaterResult | null = null
  let logResult: FetchLaterResult | null = null
  let spanSentCount = 0
  let logSentCount = 0
  let spanCleanupTimer: ReturnType<typeof setTimeout> | null = null
  let logCleanupTimer: ReturnType<typeof setTimeout> | null = null

  const dropActivatedSpans = (): void => {
    if (!spanResult?.activated) return
    pendingSpans = pendingSpans.slice(spanSentCount)
    spanSentCount = 0
    spanResult = null
    spanCtrl = null
  }

  const dropActivatedLogs = (): void => {
    if (!logResult?.activated) return
    pendingLogs = pendingLogs.slice(logSentCount)
    logSentCount = 0
    logResult = null
    logCtrl = null
  }

  const serializeSpans = (spans: unknown[]): string =>
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: otlpAttrs({ 'service.name': 'planrs-web' }) },
          scopeSpans: [{ scope: { name: 'planrs-web' }, spans }],
        },
      ],
    })

  const serializeLogs = (logRecords: unknown[]): string =>
    JSON.stringify({
      resourceLogs: [
        {
          resource: { attributes: otlpAttrs({ 'service.name': 'planrs-web' }) },
          scopeLogs: [{ scope: { name: 'planrs-web' }, logRecords }],
        },
      ],
    })

  const queueSpans = (): void => {
    if (spanCleanupTimer !== null) {
      clearTimeout(spanCleanupTimer)
      spanCleanupTimer = null
    }
    dropActivatedSpans()
    if (pendingSpans.length === 0) return
    if (spanCtrl) {
      spanCtrl.abort()
      spanCtrl = null
      spanResult = null
      spanSentCount = 0
    }
    spanCtrl = new AbortController()
    let payload = serializeSpans(pendingSpans)
    if (payload.length > MAX_PAYLOAD_BYTES) {
      pendingSpans = pendingSpans.slice(-20)
      payload = serializeSpans(pendingSpans)
    }
    try {
      const count = pendingSpans.length
      const result = scheduleLater(`${OTEL_BASE}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: spanCtrl.signal,
        activateAfter: FLUSH_AFTER_MS,
      })
      spanResult = result
      spanSentCount = count
      if (result.activated) {
        dropActivatedSpans()
      } else {
        spanCleanupTimer = setTimeout(() => {
          spanCleanupTimer = null
          if (spanResult === result && result.activated) {
            dropActivatedSpans()
          }
        }, FLUSH_AFTER_MS + 50)
      }
    } catch {
      pendingSpans = []
      spanSentCount = 0
      spanResult = null
      spanCtrl = null
    }
  }

  const queueLogs = (): void => {
    if (logCleanupTimer !== null) {
      clearTimeout(logCleanupTimer)
      logCleanupTimer = null
    }
    dropActivatedLogs()
    if (pendingLogs.length === 0) return
    if (logCtrl) {
      logCtrl.abort()
      logCtrl = null
      logResult = null
      logSentCount = 0
    }
    logCtrl = new AbortController()
    let payload = serializeLogs(pendingLogs)
    if (payload.length > MAX_PAYLOAD_BYTES) {
      pendingLogs = pendingLogs.slice(-20)
      payload = serializeLogs(pendingLogs)
    }
    try {
      const count = pendingLogs.length
      const result = scheduleLater(`${OTEL_BASE}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: logCtrl.signal,
        activateAfter: FLUSH_AFTER_MS,
      })
      logResult = result
      logSentCount = count
      if (result.activated) {
        dropActivatedLogs()
      } else {
        logCleanupTimer = setTimeout(() => {
          logCleanupTimer = null
          if (logResult === result && result.activated) {
            dropActivatedLogs()
          }
        }, FLUSH_AFTER_MS + 50)
      }
    } catch {
      pendingLogs = []
      logSentCount = 0
      logResult = null
      logCtrl = null
    }
  }

  const pushSpan = (span: unknown): void => {
    dropActivatedSpans()
    pendingSpans.push(span)
    if (pendingSpans.length > 64) {
      const dropped = pendingSpans.length - 64
      pendingSpans = pendingSpans.slice(-64)
      spanSentCount = Math.max(0, spanSentCount - dropped)
    }
    queueSpans()
  }

  const pushLog = (
    severityNumber: number,
    severityText: string,
    target: string,
    body: string,
    traceId = '',
  ): void => {
    dropActivatedLogs()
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
    if (pendingLogs.length > 64) {
      const dropped = pendingLogs.length - 64
      pendingLogs = pendingLogs.slice(-64)
      logSentCount = Math.max(0, logSentCount - dropped)
    }
    queueLogs()
  }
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
      init?.method ?? (input instanceof Request ? input.method : 'GET')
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
          'http.traceresponse':
            response.headers.get('traceresponse') ?? undefined,
          'http.server_timing':
            response.headers.get('server-timing') ?? undefined,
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
    pushLog(17, 'ERROR', 'unhandledrejection', formatConsoleArg(event.reason))
  })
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
    } catch {}
  }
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
    } catch {}
  }
}
