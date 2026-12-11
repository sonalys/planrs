/**
 * Tests for dev-only localhost cookie/storage isolation and sandbox-safe
 * offline page lookup used by `scripts/agent-env.sh`.
 */

import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import {
  buildPreviewStorageResetScript,
  DEFAULT_SESSION_COOKIE_NAME,
  DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS,
  DEV_PREVIEW_STORAGE_KEY,
  previewCookieName,
  previewResetSetCookies,
  resolveDevPreviewId,
  resolveDevSessionCookieName,
  rewriteRequestCookieHeader,
  rewriteSetCookieHeaders,
} from './devSessionCookie'

describe('devSessionCookie helpers', () => {
  it('validates and resolves dev session cookie names and preview ids', () => {
    assert.equal(resolveDevSessionCookieName(undefined), null)
    assert.equal(resolveDevSessionCookieName(''), null)
    assert.equal(resolveDevSessionCookieName(DEFAULT_SESSION_COOKIE_NAME), null)
    assert.equal(resolveDevSessionCookieName('bad;name'), null)
    assert.equal(resolveDevSessionCookieName('bad name'), null)
    assert.equal(
      resolveDevSessionCookieName('planrs_session_5173'),
      'planrs_session_5173',
    )

    assert.equal(resolveDevPreviewId(undefined), null)
    assert.equal(resolveDevPreviewId(''), null)
    assert.equal(resolveDevPreviewId('bad; Path=/'), null)
    assert.equal(resolveDevPreviewId('bad\r\nX: 1'), null)
    assert.equal(resolveDevPreviewId('bad space'), null)
    assert.equal(resolveDevPreviewId('wt.demo-12345_6'), 'wt.demo-12345_6')
  })

  it('rewrites incoming browser Cookie headers to isolate per-port sessions', () => {
    assert.equal(
      rewriteRequestCookieHeader(
        'session=stale; planrs_session_5174=other; planrs_preview_5174=wt-b; planrs_session_5173=mine; planrs_oidc_pending=state123',
        'planrs_session_5173',
      ),
      'session=mine; planrs_oidc_pending=state123',
    )

    // Drops bare `session` and sibling preview cookies when this port has no cookie.
    assert.equal(
      rewriteRequestCookieHeader(
        'session=stale; planrs_session_5174=other; planrs_preview_5173=wt-a',
        'planrs_session_5173',
      ),
      undefined,
    )

    // Default `session` mode is a no-op.
    assert.equal(
      rewriteRequestCookieHeader('session=abc; theme=dark', 'session'),
      'session=abc; theme=dark',
    )
  })

  it('rewrites outgoing Set-Cookie headers for login (syncing marker) and logout (no marker)', () => {
    assert.deepEqual(
      rewriteSetCookieHeaders(
        [
          'session=tok123; HttpOnly; SameSite=Lax; Path=/; Max-Age=34560000',
          'planrs_oidc_pending=xyz; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=600',
        ],
        'planrs_session_5173',
        'wt-b-2',
      ),
      [
        'planrs_session_5173=tok123; HttpOnly; SameSite=Lax; Path=/; Max-Age=34560000',
        'planrs_oidc_pending=xyz; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=600',
        `planrs_preview_5173=wt-b-2; Path=/; SameSite=Lax; Max-Age=${DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS}`,
      ],
    )

    // Logout sets an empty session value and does not append a marker cookie.
    assert.equal(
      rewriteSetCookieHeaders(
        'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
        'planrs_session_5174',
        'wt-b-2',
      ),
      'planrs_session_5174=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    )
  })

  it('sheds stale session cookies with persistent marker only when a recycled port had an older marker', () => {
    assert.equal(
      previewCookieName('planrs_session_5173'),
      'planrs_preview_5173',
    )

    const expectedMarker = `planrs_preview_5173=wt-b-2; Path=/; SameSite=Lax; Max-Age=${DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS}`

    // Rejects unsafe preview ids cleanly.
    assert.deepEqual(
      previewResetSetCookies(
        'planrs_preview_5173=wt-a-1',
        'planrs_session_5173',
        'bad; value',
      ),
      [],
    )

    // Fresh context (for example Playwright injecting session cookie directly):
    // sets persistent marker without expiring the session cookie.
    assert.deepEqual(
      previewResetSetCookies(
        'planrs_session_5173=fresh-token',
        'planrs_session_5173',
        'wt-b-2',
      ),
      [expectedMarker],
    )

    // Reload of the same preview: no-op.
    assert.deepEqual(
      previewResetSetCookies(
        'planrs_preview_5173=wt-b-2; planrs_session_5173=fresh-token',
        'planrs_session_5173',
        'wt-b-2',
      ),
      [],
    )

    // Recycled port visited previously under an older preview boot id:
    // updates persistent marker AND expires the stale session cookie.
    assert.deepEqual(
      previewResetSetCookies(
        'planrs_preview_5173=wt-a-1; planrs_session_5173=dead-token',
        'planrs_session_5173',
        'wt-b-2',
      ),
      [
        expectedMarker,
        'planrs_session_5173=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
      ],
    )
  })

  it('executes buildPreviewStorageResetScript safely across fresh, recycled, same-boot, and throwing indexedDB states', () => {
    const script = buildPreviewStorageResetScript('wt-<script>-2')
    assert.ok(!script.includes('<script>'))

    const makeStorage = (initial: Record<string, string> = {}) => {
      const data = new Map(Object.entries(initial))
      let cleared = 0
      return {
        get length() {
          return data.size
        },
        getItem(k: string) {
          return data.get(k) ?? null
        },
        setItem(k: string, v: string) {
          data.set(k, v)
        },
        clear() {
          cleared += 1
          data.clear()
        },
        get cleared() {
          return cleared
        },
        snapshot() {
          return Object.fromEntries(data)
        },
      }
    }

    const runScript = (
      previewId: string,
      ls: ReturnType<typeof makeStorage>,
      ss: ReturnType<typeof makeStorage>,
      idb: { deleteDatabase(name: string): void },
    ) => {
      const fn = new Function(
        'localStorage',
        'sessionStorage',
        'indexedDB',
        buildPreviewStorageResetScript(previewId),
      )
      fn(ls, ss, idb)
    }

    // 1. Fresh origin: records preview id without calling clear/deleteDatabase.
    const deleted1: string[] = []
    const ls1 = makeStorage()
    const ss1 = makeStorage({ keep: 'yes' })
    runScript('wt-1', ls1, ss1, {
      deleteDatabase: (name) => deleted1.push(name),
    })
    assert.equal(ls1.cleared, 0)
    assert.equal(ss1.cleared, 0)
    assert.equal(deleted1.length, 0)
    assert.equal(ls1.getItem(DEV_PREVIEW_STORAGE_KEY), 'wt-1')

    // 2. Reload of same preview: preserves localStorage, sessionStorage, IndexedDB.
    ls1.setItem('planrs:theme', 'dark')
    runScript('wt-1', ls1, ss1, {
      deleteDatabase: (name) => deleted1.push(name),
    })
    assert.equal(ls1.cleared, 0)
    assert.equal(ss1.cleared, 0)
    assert.equal(deleted1.length, 0)
    assert.equal(ls1.getItem('planrs:theme'), 'dark')

    // 3. Recycled port with new preview id: clears localStorage, sessionStorage,
    //    and IndexedDB, and persists the new preview id even if indexedDB throws.
    const ls2 = makeStorage({
      [DEV_PREVIEW_STORAGE_KEY]: 'wt-1',
      'planrs:theme': 'dark',
    })
    const ss2 = makeStorage({ 'planrs.sso.autoRedirectAt': '123' })
    let threw = false
    runScript('wt-2', ls2, ss2, {
      deleteDatabase() {
        threw = true
        throw new Error('indexedDB disabled')
      },
    })
    assert.equal(threw, true)
    assert.equal(ls2.cleared, 1)
    assert.equal(ss2.cleared, 1)
    assert.deepEqual(ls2.snapshot(), { [DEV_PREVIEW_STORAGE_KEY]: 'wt-2' })
    assert.deepEqual(ss2.snapshot(), {})
  })
})

describe('Vite dev proxy cookie and storage isolation', () => {
  const webRoot = fileURLToPath(new URL('..', import.meta.url))
  let backend: http.Server
  let backendPort = 0
  let vite: ViteDevServer
  let vitePort = 0
  let lastHttpCookie: string | undefined
  let lastWsCookie: string | undefined
  let savedApiTarget: string | undefined
  let savedCookieName: string | undefined
  let savedPreviewId: string | undefined

  before(async () => {
    backend = http.createServer((req, res) => {
      lastHttpCookie = req.headers.cookie
      if (req.url === '/api/login') {
        res.statusCode = 200
        res.setHeader(
          'Set-Cookie',
          'session=backend-token-42; HttpOnly; SameSite=Lax; Path=/; Max-Age=34560000',
        )
        res.end('ok')
        return
      }
      if (req.url === '/api/logout') {
        res.statusCode = 204
        res.setHeader(
          'Set-Cookie',
          'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
        )
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }))
    })
    backend.on('upgrade', (req, socket) => {
      lastWsCookie = req.headers.cookie
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          '\r\n',
      )
      socket.end()
    })

    await new Promise<void>((resolveListen) => {
      backend.listen(0, '127.0.0.1', () => resolveListen())
    })
    backendPort = (backend.address() as AddressInfo).port

    savedApiTarget = process.env.PLANRS_API_TARGET
    savedCookieName = process.env.PLANRS_DEV_SESSION_COOKIE
    savedPreviewId = process.env.PLANRS_DEV_PREVIEW_ID
    process.env.PLANRS_API_TARGET = `http://127.0.0.1:${backendPort}`
    process.env.PLANRS_DEV_SESSION_COOKIE = 'planrs_session_5173'
    process.env.PLANRS_DEV_PREVIEW_ID = 'wt-test-boot-1'

    vite = await createViteServer({
      root: webRoot,
      configFile: join(webRoot, 'vite.config.ts'),
      logLevel: 'silent',
      server: {
        host: 'localhost',
        port: 0,
        strictPort: false,
      },
    })
    await vite.listen()
    const addr = vite.httpServer?.address()
    assert.ok(addr && typeof addr === 'object', 'expected Vite address info')
    vitePort = addr.port
  })

  after(async () => {
    await vite?.close()
    await new Promise<void>((resolveClose) =>
      backend.close(() => resolveClose()),
    )
    if (savedApiTarget === undefined) delete process.env.PLANRS_API_TARGET
    else process.env.PLANRS_API_TARGET = savedApiTarget
    if (savedCookieName === undefined)
      delete process.env.PLANRS_DEV_SESSION_COOKIE
    else process.env.PLANRS_DEV_SESSION_COOKIE = savedCookieName
    if (savedPreviewId === undefined) delete process.env.PLANRS_DEV_PREVIEW_ID
    else process.env.PLANRS_DEV_PREVIEW_ID = savedPreviewId
  })

  const openWs = (cookieHeader: string): Promise<void> =>
    new Promise<void>((resolveWs, rejectWs) => {
      const req = http.request({
        host: 'localhost',
        port: vitePort,
        path: '/api/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          Cookie: cookieHeader,
        },
      })
      req.on('upgrade', (_res, socket) => {
        socket.destroy()
        resolveWs()
      })
      req.on('response', (res) => {
        res.resume()
        rejectWs(
          new Error(
            `expected 101 WebSocket upgrade, got HTTP ${res.statusCode}`,
          ),
        )
      })
      req.on('error', rejectWs)
      req.end()
    })

  it('rewrites Set-Cookie and Cookie headers across HTTP and WebSocket upgrades, including stripping to empty', async () => {
    // 1. Login rewrites `session` -> `planrs_session_5173` AND syncs persistent marker.
    const loginRes = await fetch(`http://localhost:${vitePort}/api/login`, {
      method: 'POST',
    })
    assert.equal(loginRes.status, 200)
    const setCookies = loginRes.headers.getSetCookie()
    assert.ok(
      setCookies.some((c) =>
        c.startsWith('planrs_session_5173=backend-token-42;'),
      ),
      `expected rewritten Set-Cookie, got: ${JSON.stringify(setCookies)}`,
    )
    assert.ok(
      setCookies.some(
        (c) =>
          c ===
          `planrs_preview_5173=wt-test-boot-1; Path=/; SameSite=Lax; Max-Age=${DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS}`,
      ),
      `expected synced persistent marker cookie, got: ${JSON.stringify(setCookies)}`,
    )

    // 2. Logout rewrites `session=;` without emitting a marker cookie.
    const logoutRes = await fetch(`http://localhost:${vitePort}/api/logout`, {
      method: 'POST',
    })
    assert.equal(logoutRes.status, 204)
    const logoutCookies = logoutRes.headers.getSetCookie()
    assert.deepEqual(logoutCookies, [
      'planrs_session_5173=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    ])

    // 3. Incoming HTTP Cookie header isolates this port's session cookie.
    const meRes = await fetch(`http://localhost:${vitePort}/api/me`, {
      headers: {
        Cookie:
          'session=stale; planrs_session_5174=other; planrs_session_5173=backend-token-42; planrs_oidc_pending=keep',
      },
    })
    assert.equal(meRes.status, 200)
    assert.equal(
      lastHttpCookie,
      'session=backend-token-42; planrs_oidc_pending=keep',
    )

    // 4. Incoming HTTP Cookie with only other ports' cookies strips Cookie completely.
    lastHttpCookie = 'sentinel'
    const emptyMeRes = await fetch(`http://localhost:${vitePort}/api/me`, {
      headers: {
        Cookie: 'session=stale; planrs_session_5174=other',
      },
    })
    assert.equal(emptyMeRes.status, 200)
    assert.equal(lastHttpCookie, undefined)

    // 5. WebSocket upgrade rewrites matching cookie and strips unrelated preview cookies.
    lastWsCookie = undefined
    await openWs(
      'session=stale; planrs_session_5174=other; planrs_session_5173=ws-token-99',
    )
    assert.equal(lastWsCookie, 'session=ws-token-99')

    lastWsCookie = 'sentinel'
    await openWs('session=stale; planrs_session_5174=other')
    assert.equal(lastWsCookie, undefined)
  })

  it('handles fresh context, recycled port, SPA fallback routes, and HMR pings on document requests', async () => {
    const expectedMarker = `planrs_preview_5173=wt-test-boot-1; Path=/; SameSite=Lax; Max-Age=${DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS}`

    // 1. Fresh context (Playwright pre-injecting session cookie without marker):
    //    preserves session cookie and sets persistent marker.
    const freshRes = await fetch(`http://localhost:${vitePort}/`, {
      headers: {
        Accept: 'text/html',
        Cookie: 'planrs_session_5173=playwright-token',
      },
    })
    assert.equal(freshRes.status, 200)
    assert.deepEqual(freshRes.headers.getSetCookie(), [expectedMarker])

    // 2. Recycled port with older marker on root `/` expires stale session cookie.
    const htmlRes = await fetch(`http://localhost:${vitePort}/`, {
      headers: {
        Accept: 'text/html',
        Cookie:
          'planrs_preview_5173=older-boot; planrs_session_5173=dead-token',
      },
    })
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.ok(html.includes(DEV_PREVIEW_STORAGE_KEY))
    assert.ok(html.includes('wt-test-boot-1'))
    assert.deepEqual(htmlRes.headers.getSetCookie(), [
      expectedMarker,
      'planrs_session_5173=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    ])

    // 3. SPA fallback route (`/some-route`) also triggers reset cookies via post-hook.
    const spaRes = await fetch(`http://localhost:${vitePort}/some-route`, {
      headers: {
        Accept: 'text/html',
        Cookie:
          'planrs_preview_5173=older-boot; planrs_session_5173=dead-token',
      },
    })
    assert.equal(spaRes.status, 200)
    assert.deepEqual(spaRes.headers.getSetCookie(), [
      expectedMarker,
      'planrs_session_5173=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    ])

    // 4. Vite HMR ping returns 204 with no Set-Cookie headers.
    const pingRes = await fetch(`http://localhost:${vitePort}/`, {
      headers: {
        Accept: 'text/x-vite-ping',
        Cookie:
          'planrs_preview_5173=older-boot; planrs_session_5173=dead-token',
      },
    })
    assert.equal(pingRes.status, 204)
    assert.deepEqual(pingRes.headers.getSetCookie(), [])
  })
})

describe('agent-session.ts cookie-name and offline pages-file behavior', () => {
  const webRoot = fileURLToPath(new URL('..', import.meta.url))
  let dir = ''

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'planrs-agent-session-test-'))
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('resolves default and titled pages offline and reports available titles on miss', () => {
    const pagesFile = join(dir, 'pages.json')
    writeFileSync(
      pagesFile,
      JSON.stringify({
        url: 'http://localhost:5173/',
        defaultPage: 'http://localhost:5173/#/p/welcome-id',
        pages: [
          { id: 'welcome-id', title: 'Welcome to planrs', topLevel: true },
          { id: 'tour-id', title: 'Feature tour', topLevel: true },
        ],
      }),
    )

    const defaultOut = execFileSync(
      'bun',
      [
        '--tsconfig-override=./tsconfig.app.json',
        'run',
        './scripts/agent-session.ts',
        '--pages-file',
        pagesFile,
        '--page-only',
      ],
      { cwd: webRoot, encoding: 'utf8' },
    ).trim()
    assert.equal(defaultOut, 'page: http://localhost:5173/#/p/welcome-id')

    const tourOut = execFileSync(
      'bun',
      [
        '--tsconfig-override=./tsconfig.app.json',
        'run',
        './scripts/agent-session.ts',
        '--pages-file',
        pagesFile,
        '--page-only',
        '--page',
        '🗺️ feature tour',
      ],
      { cwd: webRoot, encoding: 'utf8' },
    ).trim()
    assert.equal(tourOut, 'page: http://localhost:5173/#/p/tour-id')

    const missing = spawnSync(
      'bun',
      [
        '--tsconfig-override=./tsconfig.app.json',
        'run',
        './scripts/agent-session.ts',
        '--pages-file',
        pagesFile,
        '--page-only',
        '--page',
        'Does not exist',
      ],
      { cwd: webRoot, encoding: 'utf8' },
    )
    assert.equal(missing.status, 1)
    assert.ok(missing.stderr.includes('no page titled "Does not exist"'))
    assert.ok(missing.stderr.includes('Feature tour'))

    const badCookie = spawnSync(
      'bun',
      [
        '--tsconfig-override=./tsconfig.app.json',
        'run',
        './scripts/agent-session.ts',
        '--pages-file',
        pagesFile,
        '--cookie-name',
        'bad;cookie',
        '--page-only',
      ],
      { cwd: webRoot, encoding: 'utf8' },
    )
    assert.equal(badCookie.status, 2)
    assert.ok(badCookie.stderr.includes('--cookie-name'))
  })

  it('persists custom cookie names, --write-pages snapshots, and --target-json cookieName over HTTP', async () => {
    let returnPages = true
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const bodyText = Buffer.concat(chunks).toString('utf8')

      if (req.method === 'GET' && req.url === '/api/setup') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ required: true }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/setup') {
        res.setHeader(
          'Set-Cookie',
          'planrs_session_5179=stub-tok-9; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600',
        )
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/graphql') {
        assert.equal(req.headers.cookie, 'planrs_session_5179=stub-tok-9')
        const parsed = JSON.parse(bodyText) as { query?: string }
        res.setHeader('Content-Type', 'application/json')
        if (parsed.query?.includes('query Me')) {
          res.end(
            JSON.stringify({
              data: { me: { id: 'user-1', username: 'admin' } },
            }),
          )
          return
        }
        if (parsed.query?.includes('query Documents')) {
          res.end(
            JSON.stringify({
              data: {
                documents: {
                  items: returnPages
                    ? [
                        {
                          id: 'page-1',
                          properties: JSON.stringify({
                            title: 'Welcome to planrs',
                          }),
                        },
                      ]
                    : [],
                  nextCursor: null,
                },
              },
            }),
          )
          return
        }
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((resolveListen) =>
      server.listen(0, 'localhost', () => resolveListen()),
    )
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://localhost:${port}/`
    const creds = join(dir, 'live.credentials')
    const cookies = join(dir, 'live.cookies')
    const logFile = join(dir, 'live.log')
    const pagesOut = join(dir, 'live.pages.json')

    try {
      const { stdout: liveOut } = await execFileAsync(
        'bun',
        [
          '--tsconfig-override=./tsconfig.app.json',
          'run',
          './scripts/agent-session.ts',
          '--url',
          baseUrl,
          '--cookie-name',
          'planrs_session_5179',
          '--write-pages',
          pagesOut,
          '--credentials',
          creds,
          '--cookies',
          cookies,
          '--log',
          logFile,
        ],
        { cwd: webRoot, encoding: 'utf8' },
      )
      assert.ok(liveOut.includes(`page: ${baseUrl}#/p/page-1`))
      assert.ok(
        readFileSync(cookies, 'utf8').includes(
          '\tplanrs_session_5179\tstub-tok-9',
        ),
      )

      // Round-trip cached snapshot offline.
      const { stdout: offlineRaw } = await execFileAsync(
        'bun',
        [
          '--tsconfig-override=./tsconfig.app.json',
          'run',
          './scripts/agent-session.ts',
          '--pages-file',
          pagesOut,
          '--page-only',
        ],
        { cwd: webRoot, encoding: 'utf8' },
      )
      assert.equal(offlineRaw.trim(), `page: ${baseUrl}#/p/page-1`)

      // --target-json carries cookieName for agent-shot.mjs (return no pages so
      // this test stays hermetic without requiring gitignored web/src/wasm).
      returnPages = false
      const { stdout: targetRaw } = await execFileAsync(
        'bun',
        [
          '--tsconfig-override=./tsconfig.app.json',
          'run',
          './scripts/agent-session.ts',
          '--url',
          baseUrl,
          '--cookie-name',
          'planrs_session_5179',
          '--credentials',
          creds,
          '--cookies',
          cookies,
          '--log',
          logFile,
          '--target-json',
        ],
        { cwd: webRoot, encoding: 'utf8' },
      )
      const target = JSON.parse(targetRaw.trim()) as {
        cookieName?: string
        cookie?: string
        host?: string
      }
      assert.equal(target.cookieName, 'planrs_session_5179')
      assert.equal(target.cookie, 'stub-tok-9')
      assert.equal(target.host, 'localhost')
    } finally {
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      )
    }
  })
})
