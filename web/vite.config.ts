import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig, type Plugin } from 'vite'
import {
  buildPreviewStorageResetScript,
  previewResetSetCookies,
  resolveDevPreviewId,
  resolveDevSessionCookieName,
  rewriteRequestCookieHeader,
  rewriteSetCookieHeaders,
} from './scripts/devSessionCookie.ts'
import {
  buildOfflineAssetManifest,
  isPrecompressibleAsset,
  REQUIRED_SHELL_FILES,
  SW_VERSION_PLACEHOLDER,
  stampServiceWorkerVersion,
} from './src/lib/api/swAssets.ts'

function walkRelativeFiles(rootDir: string, currentDir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkRelativeFiles(rootDir, fullPath))
    } else if (entry.isFile()) {
      results.push(relative(rootDir, fullPath).replaceAll('\\', '/'))
    }
  }
  return results
}

function offlineAssetManifest(buildVersion: string): Plugin {
  let outDir = 'dist'
  let emittedKeys: string[] = []
  return {
    name: 'planrs-offline-assets',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    generateBundle(_options, bundle) {
      emittedKeys = Object.keys(bundle)
    },
    closeBundle() {
      const candidateFiles = new Set<string>()
      const assetsDir = join(outDir, 'assets')
      if (existsSync(assetsDir)) {
        for (const rel of walkRelativeFiles(outDir, assetsDir)) {
          candidateFiles.add(rel)
        }
      }
      for (const key of emittedKeys) {
        const cleaned = key.replaceAll('\\', '/').replace(/^\/+/, '')
        if (existsSync(join(outDir, cleaned))) {
          candidateFiles.add(cleaned)
        }
      }

      const manifest = buildOfflineAssetManifest(candidateFiles, buildVersion)
      if (manifest.assets.length === 0) {
        throw new Error(
          `Offline asset manifest for build ${buildVersion} contains no assets`,
        )
      }
      for (const assetUrl of [...manifest.assets, ...manifest.optionalAssets]) {
        const diskPath = join(outDir, assetUrl.replace(/^\/+/, ''))
        if (!existsSync(diskPath)) {
          throw new Error(
            `Offline asset manifest references missing file: ${assetUrl}`,
          )
        }
      }
      for (const required of REQUIRED_SHELL_FILES) {
        if (!existsSync(join(outDir, required))) {
          throw new Error(
            `Build output is missing required shell file: ${required}`,
          )
        }
      }

      writeFileSync(join(outDir, 'sw-assets.json'), JSON.stringify(manifest))

      const swPath = join(outDir, 'sw.js')
      const source = readFileSync(swPath, 'utf8')
      const stamped = stampServiceWorkerVersion(source, buildVersion)
      if (
        !stamped.includes(buildVersion) ||
        stamped.includes(SW_VERSION_PLACEHOLDER)
      ) {
        throw new Error(`Failed to stamp service worker version ${buildVersion}`)
      }
      writeFileSync(swPath, stamped)
    },
    transformIndexHtml(html) {
      return html.replace(
        /<script type="module" crossorigin src="(\/assets\/index-[^"]+\.js)"><\/script>/,
        '<script type="module" crossorigin fetchpriority="high" src="$1"></script>',
      )
    },
  }
}

function precompressAssets(): Plugin {
  let outDir = 'dist'
  return {
    name: 'planrs-precompress-assets',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      const walk = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const fullPath = join(directory, entry.name)
          if (entry.isDirectory()) {
            walk(fullPath)
            continue
          }
          const relPath = relative(outDir, fullPath)
          const raw = readFileSync(fullPath)
          if (!isPrecompressibleAsset(relPath, raw.byteLength)) continue

          const mode = relPath.endsWith('.wasm')
            ? constants.BROTLI_MODE_GENERIC
            : constants.BROTLI_MODE_TEXT
          const brotli = brotliCompressSync(raw, {
            params: {
              [constants.BROTLI_PARAM_MODE]: mode,
              [constants.BROTLI_PARAM_QUALITY]: 6,
              [constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
            },
          })
          if (brotli.byteLength < raw.byteLength) {
            writeFileSync(`${fullPath}.br`, brotli)
          }

          const gzip = gzipSync(raw, { level: 9 })
          if (gzip.byteLength < raw.byteLength) {
            writeFileSync(`${fullPath}.gz`, gzip)
          }
        }
      }
      walk(outDir)
    },
  }
}
const PREBUNDLED_DEPENDENCIES = [
  '@tanstack/svelte-table',
  '@tiptap/pm/commands',
  '@tiptap/pm/dropcursor',
  '@tiptap/pm/gapcursor',
  '@tiptap/pm/history',
  '@tiptap/pm/inputrules',
  '@tiptap/pm/keymap',
  '@tiptap/pm/model',
  '@tiptap/pm/schema-list',
  '@tiptap/pm/state',
  '@tiptap/pm/transform',
  '@tiptap/pm/view',
  'emoji-picker-element/database',
  'emoji-picker-element/picker',
]

function agentOtelProxy(otelUrl: string): Plugin {
  const targetBase = otelUrl.replace(/\/+$/, '')
  return {
    name: 'planrs-agent-otel-proxy',
    apply: 'serve',
    configureServer(server) {
      if (!targetBase) return
      server.middlewares.use('/__agent_otel', (req, res, next) => {
        const subPath = req.url ?? ''
        if (
          req.method !== 'POST' ||
          (subPath !== '/v1/traces' &&
            subPath !== '/v1/logs' &&
            subPath !== '/v1/metrics')
        ) {
          next()
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          void fetch(`${targetBase}${subPath}`, {
            method: 'POST',
            headers: {
              'content-type': req.headers['content-type'] ?? 'application/json',
            },
            body: new Uint8Array(body),
          }).catch(() => {})
          res.statusCode = 200
          res.setHeader('content-type', 'application/json')
          res.end('{}')
        })
      })
    },
  }
}

function agentPreviewIsolation(
  sessionCookieName: string | null,
  previewId: string | null,
): Plugin {
  return {
    name: 'planrs-agent-preview-isolation',
    apply: 'serve',
    configureServer(server) {
      const rewriteIncoming = (headers: Record<string, unknown>): void => {
        if (!sessionCookieName) return
        const raw = headers.cookie
        const normalized =
          typeof raw === 'string' || Array.isArray(raw)
            ? (raw as string | string[])
            : undefined
        const rewritten = rewriteRequestCookieHeader(
          normalized,
          sessionCookieName,
        )
        if (rewritten) {
          headers.cookie = rewritten
        } else {
          delete headers.cookie
        }
      }

      if (sessionCookieName) {
        server.middlewares.use('/api', (req, _res, next) => {
          rewriteIncoming(req.headers)
          next()
        })
        server.httpServer?.prependListener('upgrade', (req) => {
          const url = req.url ?? ''
          if (
            url === '/api' ||
            url.startsWith('/api/') ||
            url.startsWith('/api?')
          ) {
            rewriteIncoming(req.headers)
          }
        })
      }

      if (!sessionCookieName || !previewId) return
      return () => {
        server.middlewares.use((req, res, next) => {
          const pathname = (req.url ?? '').split('?')[0]
          if (req.method === 'GET' && pathname === '/index.html') {
            const cookies = previewResetSetCookies(
              req.headers.cookie,
              sessionCookieName,
              previewId,
            )
            if (cookies.length > 0) {
              const existing = res.getHeader('Set-Cookie')
              const merged =
                existing === undefined
                  ? cookies
                  : Array.isArray(existing)
                    ? [...existing.map(String), ...cookies]
                    : [String(existing), ...cookies]
              res.setHeader('Set-Cookie', merged)
            }
          }
          next()
        })
      }
    },
    transformIndexHtml(html) {
      if (!previewId) return html
      return {
        html,
        tags: [
          {
            tag: 'script',
            injectTo: 'head-prepend',
            children: buildPreviewStorageResetScript(previewId),
          },
        ],
      }
    },
  }
}
export default defineConfig(({ command }) => {
  const buildVersion =
    command === 'build'
      ? process.env.PLANRS_BUILD_VERSION?.trim() ||
        `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
      : ''
  const agentOtelUrl =
    command === 'serve' ? (process.env.PLANRS_AGENT_OTEL_URL?.trim() ?? '') : ''
  const devSessionCookie =
    command === 'serve'
      ? resolveDevSessionCookieName(process.env.PLANRS_DEV_SESSION_COOKIE)
      : null
  const devPreviewId =
    command === 'serve'
      ? resolveDevPreviewId(process.env.PLANRS_DEV_PREVIEW_ID)
      : null

  return {
    define: {
      __PLANRS_BUILD_VERSION__: JSON.stringify(buildVersion),
      __PLANRS_AGENT_OTEL__: JSON.stringify(Boolean(agentOtelUrl)),
    },
    plugins: [
      svelte(),
      offlineAssetManifest(buildVersion),
      precompressAssets(),
      agentOtelProxy(agentOtelUrl),
      agentPreviewIsolation(devSessionCookie, devPreviewId),
    ],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    build: {
      chunkSizeWarningLimit: 1200,
      rolldownOptions: {
        output: {
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              {
                name: 'vendor-svelte',
                test: /[\\/]node_modules[\\/]svelte[\\/]/,
                priority: 30,
              },
              {
                name: 'vendor-emoji',
                test: /[\\/]node_modules[\\/]emoji-picker-element/,
                priority: 20,
              },
            ],
          },
        },
      },
    },
    optimizeDeps: {
      include: PREBUNDLED_DEPENDENCIES,
      exclude: ['maplibre-gl'],
    },
    server: {
      host: 'localhost',
      port: 5173,
      warmup: {
        clientFiles: [
          './src/main.ts',
          './src/App.svelte',
          './src/lib/components/app/PageView.svelte',
          './src/lib/components/app/PageBody.svelte',
          './src/lib/components/app/PageTableCell.svelte',
          './src/lib/components/page/PageSections.svelte',
          './src/lib/components/editor/RichTextEditor.svelte',
          './src/lib/components/navigation/Sidebar.svelte',
          './src/lib/components/table/TableBlock.svelte',
          './src/lib/components/table/ViewTableBlock.svelte',
        ],
      },
      watch: {
        ignored: [
          '**/storybook-static/**',
          '**/.svelte-check/**',
          '**/dist/**',
          '**/coverage/**',
        ],
      },
      proxy: {
        '/api': {
          target: process.env.PLANRS_API_TARGET ?? 'http://127.0.0.1:3000',
          ws: true,
          ...(devSessionCookie
            ? {
                configure(proxy) {
                  proxy.on('proxyRes', (proxyRes) => {
                    const rewritten = rewriteSetCookieHeaders(
                      proxyRes.headers['set-cookie'],
                      devSessionCookie,
                      devPreviewId,
                    )
                    if (rewritten !== undefined) {
                      proxyRes.headers['set-cookie'] = Array.isArray(rewritten)
                        ? rewritten
                        : [rewritten]
                    }
                  })
                },
              }
            : {}),
        },
      },
    },
  }
})
