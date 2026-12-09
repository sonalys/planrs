/**
 * Thin read-only stdio MCP server wrapping `web/scripts/agent-otel/query.ts`
 * (DR-0088). Dynamically locates the active checkout's ephemeral telemetry DB
 * at `/tmp/opencode/deployments/<checkout>.otel.db` and enforces progressive
 * disclosure (L0 digest -> L1 aspect lens -> L2 trace waterfall -> L3 raw).
 */

import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  ASPECT_NAMES,
  type AspectQuery,
  currentMark,
  formatAspect,
  formatSpan,
  formatTrace,
  type PreviewLogFiles,
  runReadOnlySql,
} from './agent-otel/query'
import { openTelemetryDb } from './agent-otel/store'

const MAX_OUTPUT_CHARS = 12_000
const PROTOCOL_VERSION = '2024-11-05'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

function previewPaths(): { dbPath: string; previewLogs: PreviewLogFiles } {
  const root = resolve(process.env.PLANRS_WORKTREE ?? process.cwd())
  const name = basename(root)
  const deploy = `/tmp/opencode/deployments/${name}`
  return {
    dbPath: process.env.PLANRS_OTEL_DB ?? `${deploy}.otel.db`,
    previewLogs: {
      vite: `${deploy}.vite.log`,
      pg: `${deploy}.pg.log`,
      session: `${deploy}.session.log`,
      shot: `${deploy}.shot.log`,
      backend: `${deploy}.backend.log`,
    },
  }
}

const TOOLS = [
  {
    name: 'telemetry_mark',
    description:
      'Return the current monotonic telemetry sequence cursor (#seq) for this checkout preview. Call right before triggering an action, then pass `since` to L0/L1 tools to inspect only telemetry produced by that action.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'telemetry_digest',
    description:
      'L0 health & anomaly digest (~40-80 tokens). Start here after an action to verify zero errors/warnings/anomalies or identify the cheapest L1 aspect / L2 trace to inspect next.',
    inputSchema: {
      type: 'object',
      properties: {
        since: {
          type: 'string',
          description: 'Cursor seq from telemetry_mark (e.g. "412") or duration ("30s", "5m").',
        },
        include_idle: {
          type: 'boolean',
          description: 'Include idle cache flush / automation ticks (default false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'telemetry_aspect',
    description:
      'L1 domain-focused telemetry lens (~100-250 tokens). Pick the single aspect relevant to your task instead of dumping raw logs or traces.',
    inputSchema: {
      type: 'object',
      required: ['aspect'],
      properties: {
        aspect: {
          type: 'string',
          enum: [...ASPECT_NAMES],
          description:
            'Target lens: errors, http, sql (with N+1 detection), auth (ReBAC denials), ws, crdt, cache, automation, plugins, audit, frontend (LoAF/console), traces, logs (FTS5), metrics.',
        },
        since: { type: 'string' },
        limit: { type: 'number', description: 'Max items (default 12).' },
        min_ms: { type: 'number' },
        route: { type: 'string' },
        status: { type: 'string', description: '4xx, 5xx, err, or 3-digit HTTP code.' },
        trace: { type: 'string', description: 'Trace ID prefix filter.' },
        level: { type: 'string', description: 'warn, error, info, debug.' },
        target: { type: 'string' },
        source: { type: 'string' },
        grep: { type: 'string', description: 'Full-text log search query.' },
        include_idle: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'telemetry_trace',
    description:
      'L2 folded trace waterfall (~150-400 tokens) for one trace_id prefix. Shows inclusive + self time, critical path (*), folded repetitive sibling spans, and inline warn/error logs.',
    inputSchema: {
      type: 'object',
      required: ['trace_id'],
      properties: {
        trace_id: { type: 'string', description: 'Full trace_id or 8+ hex char prefix.' },
        raw: { type: 'boolean', description: 'Disable sibling folding and show full attributes.' },
        all_logs: { type: 'boolean', description: 'Include info/debug logs in addition to warn/error.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'telemetry_raw',
    description:
      'L3 targeted raw inspection: pass `span_id` for full raw attributes/SQL of one span, or `sql` for a bounded read-only SELECT/WITH/EXPLAIN query against the SQLite telemetry DB.',
    inputSchema: {
      type: 'object',
      properties: {
        span_id: { type: 'string', description: 'Span ID prefix to inspect in full.' },
        sql: { type: 'string', description: 'Read-only SELECT / WITH / EXPLAIN SQLite query.' },
        limit: { type: 'number', description: 'Max SQL rows (default 50, max 200).' },
      },
      additionalProperties: false,
    },
  },
]

function capOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n… [truncated to ${MAX_OUTPUT_CHARS} chars; narrow with --since or --limit]`
}

function callTool(name: string, args: Record<string, unknown>): string {
  const { dbPath, previewLogs } = previewPaths()
  if (!existsSync(dbPath)) {
    return `No running preview telemetry DB at ${dbPath}. Start the preview with 'bash scripts/agent-env.sh up'.`
  }
  const db = openTelemetryDb(dbPath, { readOnly: true })
  try {
    switch (name) {
      case 'telemetry_mark':
        return String(currentMark(db))
      case 'telemetry_digest':
        return capOutput(
          formatAspect(db, 'digest', {
            since: typeof args.since === 'string' ? args.since : undefined,
            includeIdle: args.include_idle === true,
            previewLogs,
          }),
        )
      case 'telemetry_aspect': {
        const aspect = String(args.aspect ?? 'digest')
        if (!(ASPECT_NAMES as readonly string[]).includes(aspect)) {
          throw new Error(`Unknown aspect '${aspect}'`)
        }
        return capOutput(
          formatAspect(db, aspect as AspectQuery, {
            since: typeof args.since === 'string' ? args.since : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
            minMs: typeof args.min_ms === 'number' ? args.min_ms : undefined,
            route: typeof args.route === 'string' ? args.route : undefined,
            status: typeof args.status === 'string' ? args.status : undefined,
            trace: typeof args.trace === 'string' ? args.trace : undefined,
            level: typeof args.level === 'string' ? args.level : undefined,
            target: typeof args.target === 'string' ? args.target : undefined,
            source: typeof args.source === 'string' ? args.source : undefined,
            grep: typeof args.grep === 'string' ? args.grep : undefined,
            includeIdle: args.include_idle === true,
            previewLogs,
          }),
        )
      }
      case 'telemetry_trace':
        return capOutput(
          formatTrace(db, String(args.trace_id ?? ''), {
            raw: args.raw === true,
            allLogs: args.all_logs === true,
          }),
        )
      case 'telemetry_raw':
        if (typeof args.span_id === 'string' && args.span_id.trim()) {
          return capOutput(formatSpan(db, args.span_id))
        }
        if (typeof args.sql === 'string' && args.sql.trim()) {
          return capOutput(
            runReadOnlySql(db, args.sql, {
              limit: typeof args.limit === 'number' ? args.limit : undefined,
            }),
          )
        }
        throw new Error('Provide either span_id or sql')
      default:
        throw new Error(`Unknown tool '${name}'`)
    }
  } finally {
    db.close()
  }
}

let framedMode = false

function writeMessage(msg: unknown): void {
  const json = JSON.stringify(msg)
  if (framedMode) {
    process.stdout.write(
      `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`,
    )
  } else {
    process.stdout.write(`${json}\n`)
  }
}

function handleRequest(req: JsonRpcRequest): void {
  const id = req.id
  const method = req.method ?? ''
  if (method === 'notifications/initialized' || id === undefined) {
    return
  }
  try {
    if (method === 'initialize') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'planrs-telemetry', version: '0.1.0' },
        },
      })
      return
    }
    if (method === 'ping') {
      writeMessage({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }
    if (method === 'tools/call') {
      const params = req.params ?? {}
      const toolName = String(params.name ?? '')
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {}
      const text = callTool(toolName, toolArgs)
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }] },
      })
      return
    }
    writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  } catch (error) {
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [
          {
            type: 'text',
            text: error instanceof Error ? error.message : String(error),
          },
        ],
      },
    })
  }
}

let buffer = Buffer.alloc(0)

function drainBuffer(): void {
  while (buffer.length > 0) {
    // Support both Content-Length framing and newline-delimited JSON-RPC.
    const head = buffer.subarray(0, Math.min(buffer.length, 32)).toString('utf8')
    if (head.startsWith('Content-Length:')) {
      framedMode = true
      const sep = buffer.indexOf('\r\n\r\n')
      if (sep === -1) return
      const header = buffer.subarray(0, sep).toString('utf8')
      const match = header.match(/Content-Length:\s*(\d+)/i)
      if (!match) {
        buffer = buffer.subarray(sep + 4)
        continue
      }
      const len = Number(match[1])
      if (buffer.length < sep + 4 + len) return
      const payload = buffer.subarray(sep + 4, sep + 4 + len).toString('utf8')
      buffer = buffer.subarray(sep + 4 + len)
      try {
        handleRequest(JSON.parse(payload) as JsonRpcRequest)
      } catch {
        // Ignore malformed frame.
      }
      continue
    }

    const nl = buffer.indexOf('\n')
    if (nl === -1) return
    const line = buffer.subarray(0, nl).toString('utf8').trim()
    buffer = buffer.subarray(nl + 1)
    if (!line) continue
    try {
      handleRequest(JSON.parse(line) as JsonRpcRequest)
    } catch {
      // Ignore malformed line.
    }
  }
}

process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk])
  drainBuffer()
})
process.stdin.resume()
