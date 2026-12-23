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
import {
  createServer as createViteServer,
  loadConfigFromFile,
  type Plugin,
  type ViteDevServer,
} from 'vite'
import { waitForShotTarget } from './agent-shot.mjs'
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
    assert.equal(
      rewriteRequestCookieHeader(
        'session=stale; planrs_session_5174=other; planrs_preview_5173=wt-a',
        'planrs_session_5173',
      ),
      undefined,
    )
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
    assert.deepEqual(
      previewResetSetCookies(
        'planrs_preview_5173=wt-a-1',
        'planrs_session_5173',
        'bad; value',
      ),
      [],
    )
    assert.deepEqual(
      previewResetSetCookies(
        'planrs_session_5173=fresh-token',
        'planrs_session_5173',
        'wt-b-2',
      ),
      [expectedMarker],
    )
    assert.deepEqual(
      previewResetSetCookies(
        'planrs_preview_5173=wt-b-2; planrs_session_5173=fresh-token',
        'planrs_session_5173',
        'wt-b-2',
      ),
      [],
    )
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
    ls1.setItem('planrs:theme', 'dark')
    runScript('wt-1', ls1, ss1, {
      deleteDatabase: (name) => deleted1.push(name),
    })
    assert.equal(ls1.cleared, 0)
    assert.equal(ss1.cleared, 0)
    assert.equal(deleted1.length, 0)
    assert.equal(ls1.getItem('planrs:theme'), 'dark')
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

    const loaded = await loadConfigFromFile(
      { command: 'serve', mode: 'development' },
      join(webRoot, 'vite.config.ts'),
      webRoot,
      'silent',
    )
    assert.ok(loaded?.config, 'expected vite.config.ts to load')
    const isolationPlugin = (loaded.config.plugins ?? [])
      .flat()
      .find(
        (plugin): plugin is Plugin =>
          Boolean(
            plugin &&
              typeof plugin === 'object' &&
              'name' in plugin &&
              plugin.name === 'planrs-agent-preview-isolation',
          ),
      )
    assert.ok(isolationPlugin, 'expected planrs-agent-preview-isolation plugin')
    vite = await createViteServer({
      root: webRoot,
      configFile: false,
      logLevel: 'silent',
      plugins: [isolationPlugin],
      optimizeDeps: {
        noDiscovery: true,
        include: [],
      },
      server: {
        host: 'localhost',
        port: 0,
        strictPort: false,
        watch: null,
        proxy: loaded.config.server?.proxy,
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
    const logoutRes = await fetch(`http://localhost:${vitePort}/api/logout`, {
      method: 'POST',
    })
    assert.equal(logoutRes.status, 204)
    const logoutCookies = logoutRes.headers.getSetCookie()
    assert.deepEqual(logoutCookies, [
      'planrs_session_5173=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    ])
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
    lastHttpCookie = 'sentinel'
    const emptyMeRes = await fetch(`http://localhost:${vitePort}/api/me`, {
      headers: {
        Cookie: 'session=stale; planrs_session_5174=other',
      },
    })
    assert.equal(emptyMeRes.status, 200)
    assert.equal(lastHttpCookie, undefined)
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
    const freshRes = await fetch(`http://localhost:${vitePort}/`, {
      headers: {
        Accept: 'text/html',
        Cookie: 'planrs_session_5173=playwright-token',
      },
    })
    assert.equal(freshRes.status, 200)
    assert.deepEqual(freshRes.headers.getSetCookie(), [expectedMarker])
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
    let documentsCalls = 0
    let lastInviteVariables: Record<string, unknown> | null = null
    let lastAccept: {
      url?: string
      cookie?: string
      body?: Record<string, unknown>
    } | null = null
    let conflictOnAccept = false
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
      if (req.method === 'POST' && req.url === '/api/invitations/code/inv-code-7/accept') {
        lastAccept = {
          url: req.url,
          cookie: req.headers.cookie,
          body: JSON.parse(bodyText) as Record<string, unknown>,
        }
        if (conflictOnAccept) {
          res.statusCode = 409
          res.end('Username is already taken')
          return
        }
        res.statusCode = 200
        res.setHeader(
          'Set-Cookie',
          'planrs_session_5179=invited-user-cookie; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600',
        )
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/graphql') {
        assert.equal(req.headers.cookie, 'planrs_session_5179=stub-tok-9')
        const parsed = JSON.parse(bodyText) as {
          query?: string
          variables?: Record<string, unknown>
        }
        res.setHeader('Content-Type', 'application/json')
        if (parsed.query?.includes('query Me')) {
          res.end(
            JSON.stringify({
              data: { me: { id: 'user-1', username: 'admin' } },
            }),
          )
          return
        }
        if (parsed.query?.includes('createInvitation')) {
          lastInviteVariables = parsed.variables ?? null
          res.end(
            JSON.stringify({
              data: { createInvitation: { code: 'inv-code-7' } },
            }),
          )
          return
        }
        if (parsed.query?.includes('query Documents')) {
          documentsCalls += 1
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

      const callsBeforeRoute = documentsCalls
      const { stdout: routeRaw } = await execFileAsync(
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
          '--route',
          'notifications',
        ],
        { cwd: webRoot, encoding: 'utf8' },
      )
      const routeTarget = JSON.parse(routeRaw.trim()) as {
        url?: string
        pageId?: string | null
        blockId?: string | null
        slug?: string
        cookie?: string
      }
      assert.equal(routeTarget.url, `${baseUrl}#/notifications`)
      assert.equal(routeTarget.pageId, null)
      assert.equal(routeTarget.blockId, null)
      assert.equal(routeTarget.slug, 'notifications')
      assert.equal(routeTarget.cookie, 'stub-tok-9')
      assert.equal(documentsCalls, callsBeforeRoute)

      const bothArgs = spawnSync(
        'bun',
        [
          '--tsconfig-override=./tsconfig.app.json',
          'run',
          './scripts/agent-session.ts',
          '--url',
          baseUrl,
          '--credentials',
          creds,
          '--cookies',
          cookies,
          '--log',
          logFile,
          '--page',
          'Welcome to planrs',
          '--route',
          '#/notifications',
        ],
        { cwd: webRoot, encoding: 'utf8' },
      )
      assert.equal(bothArgs.status, 2)
      assert.ok(bothArgs.stderr.includes('--page and --route'))

      const { stdout: userOut } = await execFileAsync(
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
          '--create-user',
          'bob',
          '--group',
          'member,editor',
          '--password',
          'secretpass123',
        ],
        { cwd: webRoot, encoding: 'utf8' },
      )
      assert.ok(userOut.includes('username: bob'))
      assert.ok(userOut.includes('password: secretpass123'))
      assert.ok(userOut.includes('groups: member,editor'))
      assert.deepEqual(lastInviteVariables, {
        groups: ['member', 'editor'],
        username: 'bob',
        pinUsername: true,
      })
      assert.deepEqual(lastAccept, {
        url: '/api/invitations/code/inv-code-7/accept',
        cookie: undefined,
        body: { username: 'bob', password: 'secretpass123' },
      })
      assert.ok(
        readFileSync(cookies, 'utf8').includes(
          '\tplanrs_session_5179\tstub-tok-9',
        ),
      )

      conflictOnAccept = true
      let dupCode: number | undefined
      let dupStderr = ''
      try {
        await execFileAsync(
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
            '--create-user',
            'bob',
          ],
          { cwd: webRoot, encoding: 'utf8' },
        )
      } catch (error) {
        const failed = error as { code?: number; stderr?: string }
        dupCode = failed.code
        dupStderr = failed.stderr ?? ''
      }
      assert.equal(dupCode, 1)
      assert.ok(dupStderr.includes('already exists'))
    } finally {
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      )
    }
  })

  it('waits for agent-shot.mjs #/p/<id> page routes without requiring /w/', async () => {
    const pageId = '0190a000-0000-7000-8000-000000000123'
    const blockId = '0190a000-0000-7000-8000-000000000456'

    const createStubPage = () => {
      const steps: string[] = []
      const urlPredicates: Array<(url: URL) => boolean> = []
      return {
        steps,
        urlPredicates,
        locator(selector: string) {
          return {
            async waitFor(options?: { timeout?: number }) {
              steps.push(`locator:${selector}:${options?.timeout ?? 'none'}`)
            },
            first() {
              return {
                async waitFor(options?: { timeout?: number }) {
                  steps.push(
                    `locator.first:${selector}:${options?.timeout ?? 'none'}`,
                  )
                },
              }
            },
          }
        },
        async waitForURL(
          predicate: (url: URL) => boolean,
          options?: { timeout?: number },
        ) {
          urlPredicates.push(predicate)
          steps.push(`waitForURL:${options?.timeout ?? 'none'}`)
        },
      }
    }

    const withBlock = createStubPage()
    await waitForShotTarget(withBlock, { pageId, blockId }, 1234)
    assert.deepEqual(withBlock.steps, [
      'locator:button.sidebar-user[title]:1234',
      'waitForURL:1234',
      `locator:[data-page-section="${blockId}"]:1234`,
    ])
    assert.equal(withBlock.urlPredicates.length, 1)
    assert.equal(
      withBlock.urlPredicates[0](
        new URL(`http://127.0.0.1:5173/#/p/${pageId}`),
      ),
      true,
    )
    assert.equal(
      withBlock.urlPredicates[0](
        new URL(`http://127.0.0.1:5173/#/w/ws-1/p/${pageId}`),
      ),
      true,
    )
    assert.equal(
      withBlock.urlPredicates[0](new URL('http://127.0.0.1:5173/#/p/other')),
      false,
    )
    assert.equal(
      withBlock.urlPredicates[0](
        new URL('http://127.0.0.1:5173/#/notifications'),
      ),
      false,
    )

    const withoutBlock = createStubPage()
    await waitForShotTarget(withoutBlock, { pageId }, 1234)
    assert.deepEqual(withoutBlock.steps, [
      'locator:button.sidebar-user[title]:1234',
      'waitForURL:1234',
      'locator.first:.page-title-input, .page-title-readonly, [data-page-section]:1234',
    ])

    const routeOnly = createStubPage()
    await waitForShotTarget(routeOnly, {}, 1234)
    assert.deepEqual(routeOnly.steps, [
      'locator:button.sidebar-user[title]:1234',
    ])

    const missingEnv = spawnSync('node', ['./scripts/agent-shot.mjs'], {
      cwd: webRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        SHOT_TARGET: '',
        SHOT_OUT: '',
      },
    })
    assert.equal(missingEnv.status, 2)
    assert.ok(missingEnv.stderr.includes('SHOT_TARGET'))
  })
})
