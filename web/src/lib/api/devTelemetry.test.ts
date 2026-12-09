import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('devTelemetry (DR-0088)', () => {
  const originalFetch = window.fetch
  const originalConsoleError = console.error
  const originalConsoleWarn = console.warn
  const originalFetchLater = (globalThis as Record<string, unknown>).fetchLater

  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
  })

  afterEach(() => {
    window.fetch = originalFetch
    console.error = originalConsoleError
    console.warn = originalConsoleWarn
    if (originalFetchLater === undefined) {
      delete (globalThis as Record<string, unknown>).fetchLater
    } else {
      ;(globalThis as Record<string, unknown>).fetchLater = originalFetchLater
    }
    vi.useRealTimers()
  })

  it('injects W3C traceparent on same-origin /api/ fetches and ships OTLP traces via fetchLater', async () => {
    const sentApiHeaders: Headers[] = []
    const otelPosts: Array<{ url: string; body: string }> = []

    const mockFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url
        if (url.startsWith('/__agent_otel')) {
          otelPosts.push({ url, body: String(init?.body ?? '') })
          return new Response('{}', { status: 200 })
        }
        sentApiHeaders.push(new Headers(init?.headers))
        return new Response('{"ok":true}', {
          status: 200,
          headers: {
            'server-timing': 'app;dur=3.20',
            traceresponse:
              '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          },
        })
      },
    )
    window.fetch = mockFetch as unknown as typeof fetch
    delete (globalThis as Record<string, unknown>).fetchLater

    const { installDevTelemetry } = await import('./devTelemetry')
    installDevTelemetry()

    await window.fetch('/api/setup')
    await window.fetch('https://example.com/external')

    expect(sentApiHeaders.length).toBe(2)
    const tp = sentApiHeaders[0]?.get('traceparent') ?? ''
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    // Non-/api/ external requests must not receive traceparent.
    expect(sentApiHeaders[1]?.get('traceparent')).toBeNull()

    // Flush the fetchLater polyfill timer.
    vi.advanceTimersByTime(300)
    await Promise.resolve()

    const tracePost = otelPosts.find((p) => p.url === '/__agent_otel/v1/traces')
    expect(tracePost).toBeDefined()
    expect(tracePost?.body).toContain('"browser.fetch"')
    expect(tracePost?.body).toContain('"/api/setup"')
  })

  it('captures console.error and console.warn into OTLP logs', async () => {
    const otelPosts: Array<{ url: string; body: string }> = []
    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.startsWith('/__agent_otel')) {
        otelPosts.push({ url, body: String(init?.body ?? '') })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    delete (globalThis as Record<string, unknown>).fetchLater
    console.warn = vi.fn()
    console.error = vi.fn()

    const { installDevTelemetry } = await import('./devTelemetry')
    installDevTelemetry()

    console.warn('svelte hydration mismatch')
    console.error('unexpected null ref')

    vi.advanceTimersByTime(300)
    await Promise.resolve()

    const logPost = otelPosts.find((p) => p.url === '/__agent_otel/v1/logs')
    expect(logPost).toBeDefined()
    expect(logPost?.body).toContain('svelte hydration mismatch')
    expect(logPost?.body).toContain('unexpected null ref')
  })
})
