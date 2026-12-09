/**
 * Ephemeral local OTLP/HTTP JSON receiver and token-efficient progressive-
 * disclosure query CLI for `scripts/agent-env.sh` (DR-0088).
 *
 * Subcommands:
 *   serve   --db <file> --host 127.0.0.1 --port <n> [--forward <url>] [--max-rows <n>]
 *   mark    --db <file>
 *   footer  --db <file> [--since <seq|dur>] [--vite-log ...] ...
 *   inspect --db <file> [digest|errors|http|sql|auth|ws|crdt|cache|automation|
 *                        plugins|audit|frontend|traces|logs|metrics|
 *                        trace <id>|span <id>|baseline save <name>|diff <name>|
 *                        query "<SELECT ...>"] [flags]
 */

import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  ASPECT_NAMES,
  type AspectQuery,
  currentMark,
  diffBaseline,
  formatAspect,
  formatFooter,
  formatSpan,
  formatTrace,
  type PreviewLogFiles,
  type QueryOptions,
  runReadOnlySql,
  saveBaseline,
} from './agent-otel/query'
import {
  openTelemetryDb,
  type OtlpLogRequest,
  type OtlpMetricRequest,
  type OtlpTraceRequest,
  TelemetryStore,
} from './agent-otel/store'

const MAX_BODY_BYTES = 8 * 1024 * 1024

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        req.destroy()
        reject(new Error('OTLP request body exceeded 8 MiB limit'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function forwardAsync(
  forwardBase: string,
  path: string,
  contentType: string,
  rawBody: Buffer,
): void {
  const target = `${forwardBase.replace(/\/+$/, '')}${path}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  void fetch(target, {
    method: 'POST',
    headers: { 'content-type': contentType || 'application/json' },
    body: new Uint8Array(rawBody),
    signal: controller.signal,
  })
    .catch(() => {
      // Best-effort tee to an optional human viewer; never block preview.
    })
    .finally(() => clearTimeout(timer))
}

export interface ServeConfig {
  dbPath: string
  host: string
  port: number
  forwardUrl?: string
  maxRows?: number
}

export function startOtlpServer(config: ServeConfig): Promise<{
  close: () => Promise<void>
  port: number
}> {
  const db = openTelemetryDb(config.dbPath, { readOnly: false })
  const store = new TelemetryStore(db, {
    maxSpans: config.maxRows,
    maxLogs: config.maxRows,
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${config.host}:${config.port}`)
    const path = url.pathname

    if (req.method === 'GET' && path === '/healthz') {
      sendJson(res, 200, { ok: true, mark: currentMark(db) })
      return
    }

    if (
      req.method === 'POST' &&
      (path === '/v1/traces' || path === '/v1/logs' || path === '/v1/metrics')
    ) {
      void readBody(req)
        .then((raw) => {
          const contentType = req.headers['content-type'] ?? ''
          if (config.forwardUrl) {
            forwardAsync(config.forwardUrl, path, contentType, raw)
          }
          if (raw.length === 0) {
            sendJson(res, 200, { partialSuccess: {} })
            return
          }
          let parsed: unknown
          try {
            parsed = JSON.parse(raw.toString('utf8'))
          } catch {
            sendJson(res, 400, {
              error:
                'Expected OTLP/HTTP JSON payload (set OTEL_EXPORTER_OTLP_PROTOCOL=http/json)',
            })
            return
          }
          try {
            if (path === '/v1/traces') {
              store.ingestTraces(parsed as OtlpTraceRequest)
            } else if (path === '/v1/logs') {
              store.ingestLogs(parsed as OtlpLogRequest)
            } else {
              store.ingestMetrics(parsed as OtlpMetricRequest)
            }
          } catch (ingestError) {
            sendJson(res, 500, {
              error:
                ingestError instanceof Error
                  ? ingestError.message
                  : String(ingestError),
            })
            return
          }
          sendJson(res, 200, { partialSuccess: {} })
        })
        .catch((error: unknown) => {
          sendJson(res, 413, {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      return
    }

    sendJson(res, 404, { error: 'Not found' })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      const addr = server.address()
      const boundPort =
        typeof addr === 'object' && addr ? addr.port : config.port
      resolve({
        port: boundPort,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              try {
                db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
              } catch {
                // Ignore checkpoint error during exit.
              }
              db.close()
              done()
            })
          }),
      })
    })
  })
}

function usage(): string {
  return [
    'Token-efficient ephemeral OpenTelemetry inspector (DR-0088)',
    '',
    '  agent-env.sh mark',
    '  agent-env.sh inspect [digest] [--since SEQ|DUR] [--json]',
    '  agent-env.sh inspect <aspect> [--since SEQ|DUR] [--limit N] [--min-ms N] [--json]',
    '      aspects: errors | http | sql | auth | ws | crdt | cache |',
    '               automation | plugins | audit | frontend | traces | logs | metrics',
    '  agent-env.sh inspect trace <id-prefix> [--raw] [--logs] [--json]',
    '  agent-env.sh inspect span <span-id-prefix> [--json]',
    '  agent-env.sh inspect baseline save <name> [--since SEQ|DUR]',
    '  agent-env.sh inspect diff <name> [--since SEQ|DUR] [--json]',
    '  agent-env.sh inspect query "<SELECT ...>" [--limit N] [--json]',
    '',
    'Common filters: --since 412 | 30s, --route PAT, --status 4xx|5xx|err|200,',
    '  --trace PREFIX, --level warn|error|info|debug, --target PAT, --source SRC,',
    '  --grep TEXT, --span PAT, --aspect NAME, --include-idle, --limit N, --json',
  ].join('\n')
}

function parseFlags(args: string[]): {
  dbPath: string
  host: string
  port: number
  forwardUrl: string
  maxRows: number
  options: QueryOptions
  positionals: string[]
} {
  let dbPath = ''
  let host = '127.0.0.1'
  let port = 4318
  let forwardUrl = ''
  let maxRows = 50_000
  const previewLogs: PreviewLogFiles = {}
  const options: QueryOptions = { previewLogs }
  const positionals: string[] = []

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    const next = (): string => {
      i += 1
      if (i >= args.length) throw new Error(`${a} requires a value`)
      return args[i]
    }
    switch (a) {
      case '--db':
        dbPath = next()
        break
      case '--host':
        host = next()
        break
      case '--port':
        port = Number(next())
        break
      case '--forward':
        forwardUrl = next()
        break
      case '--max-rows':
        maxRows = Number(next())
        break
      case '--since':
        options.since = next()
        break
      case '--limit':
        options.limit = Number(next())
        break
      case '--min-ms':
        options.minMs = Number(next())
        break
      case '--route':
        options.route = next()
        break
      case '--status':
        options.status = next()
        break
      case '--trace':
        options.trace = next()
        break
      case '--level':
        options.level = next()
        break
      case '--target':
        options.target = next()
        break
      case '--source':
        options.source = next()
        break
      case '--grep':
        options.grep = next()
        break
      case '--span':
        options.span = next()
        break
      case '--aspect':
        options.aspect = next()
        break
      case '--include-idle':
        options.includeIdle = true
        break
      case '--raw':
        options.raw = true
        break
      case '--logs':
        options.allLogs = true
        break
      case '--json':
        options.json = true
        break
      case '--vite-log':
        previewLogs.vite = next()
        break
      case '--pg-log':
        previewLogs.pg = next()
        break
      case '--session-log':
        previewLogs.session = next()
        break
      case '--shot-log':
        previewLogs.shot = next()
        break
      case '--backend-log':
        previewLogs.backend = next()
        break
      default:
        if (a.startsWith('-')) {
          throw new Error(`Unknown option: ${a}`)
        }
        positionals.push(a)
        break
    }
  }

  return { dbPath, host, port, forwardUrl, maxRows, options, positionals }
}

function isAspectQuery(value: string): value is AspectQuery {
  return (ASPECT_NAMES as readonly string[]).includes(value)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(usage())
    return
  }

  const parsed = parseFlags(argv.slice(1))
  if (parsed.positionals.includes('--help') || parsed.positionals[0] === 'help') {
    console.log(usage())
    return
  }

  if (!parsed.dbPath) {
    throw new Error('--db <path> is required')
  }

  if (cmd === 'serve') {
    const running = await startOtlpServer({
      dbPath: parsed.dbPath,
      host: parsed.host,
      port: parsed.port,
      forwardUrl: parsed.forwardUrl || undefined,
      maxRows: parsed.maxRows,
    })
    console.log(`Listening on http://${parsed.host}:${running.port}`)
    const shutdown = () => {
      void running.close().finally(() => process.exit(0))
    }
    process.once('SIGTERM', shutdown)
    process.once('SIGINT', shutdown)
    return
  }

  if (!existsSync(parsed.dbPath)) {
    throw new Error(
      `No telemetry database at ${parsed.dbPath}; start the preview with 'bash scripts/agent-env.sh up'`,
    )
  }

  if (cmd === 'mark') {
    const db = openTelemetryDb(parsed.dbPath, { readOnly: true })
    try {
      console.log(String(currentMark(db)))
    } finally {
      db.close()
    }
    return
  }

  if (cmd === 'footer') {
    const db = openTelemetryDb(parsed.dbPath, { readOnly: true })
    try {
      console.log(formatFooter(db, parsed.options))
    } finally {
      db.close()
    }
    return
  }

  if (cmd === 'inspect') {
    const [sub = 'digest', arg1, arg2] = parsed.positionals

    if (sub === 'baseline') {
      if (arg1 !== 'save' || !arg2) {
        throw new Error('Usage: inspect baseline save <name> [--since SEQ|DUR]')
      }
      console.log(saveBaseline(parsed.dbPath, arg2, parsed.options))
      return
    }

    const db = openTelemetryDb(parsed.dbPath, { readOnly: true })
    try {
      if (sub === 'trace') {
        if (!arg1) throw new Error('Usage: inspect trace <trace-id-prefix>')
        console.log(formatTrace(db, arg1, parsed.options))
        return
      }
      if (sub === 'span') {
        if (!arg1) throw new Error('Usage: inspect span <span-id-prefix>')
        console.log(formatSpan(db, arg1, parsed.options))
        return
      }
      if (sub === 'diff') {
        if (!arg1) throw new Error('Usage: inspect diff <baseline-name>')
        console.log(diffBaseline(db, arg1, parsed.options))
        return
      }
      if (sub === 'query') {
        if (!arg1) throw new Error('Usage: inspect query "<SELECT ...>"')
        console.log(runReadOnlySql(db, arg1, parsed.options))
        return
      }
      if (isAspectQuery(sub)) {
        console.log(formatAspect(db, sub, parsed.options))
        return
      }
      throw new Error(
        `Unknown inspect target '${sub}'. Expected one of: ${ASPECT_NAMES.join(', ')}, trace, span, baseline, diff, query`,
      )
    } finally {
      db.close()
    }
  }

  throw new Error(`Unknown command '${cmd}'`)
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(
      `failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
}
