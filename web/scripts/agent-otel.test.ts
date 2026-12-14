import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { startOtlpServer } from './agent-otel'
import {
  currentMark,
  diffBaseline,
  formatAspect,
  formatDigest,
  formatFooter,
  formatSpan,
  formatTrace,
  runReadOnlySql,
  saveBaseline,
} from './agent-otel/query'
import {
  classifyAspect,
  fingerprintMessage,
  normalizeOtlpId,
  openTelemetryDb,
  TelemetryStore,
} from './agent-otel/store'

describe('ephemeral OTLP store and token-efficient query engine (DR-0088)', () => {
  let dir = ''
  let dbPath = ''

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'planrs-otel-test-'))
    dbPath = join(dir, 'preview.otel.db')
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('normalizes hex and base64 OTLP IDs, classifies aspects, and fingerprints logs', () => {
    assert.equal(
      normalizeOtlpId('4BF92F3577B34DA6A3CE929D0E0E4736', 16),
      '4bf92f3577b34da6a3ce929d0e0e4736',
    )
    const b64 = Buffer.from('4bf92f3577b34da6a3ce929d0e0e4736', 'hex').toString(
      'base64',
    )
    assert.equal(normalizeOtlpId(b64, 16), '4bf92f3577b34da6a3ce929d0e0e4736')
    assert.equal(normalizeOtlpId('0000000000000000', 8), '')

    assert.equal(classifyAspect('db.query', 'planrs', {}), 'sql')
    assert.equal(classifyAspect('rebac.check', 'planrs', {}), 'auth')
    assert.equal(classifyAspect('crdt.apply_update', 'planrs', {}), 'crdt')
    assert.equal(classifyAspect('ws.message', 'planrs', {}), 'ws')
    assert.equal(classifyAspect('document_cache.flush', 'planrs', {}), 'cache')
    assert.equal(classifyAspect('automations.tick', 'planrs', {}), 'automation')
    assert.equal(classifyAspect('browser.loaf', 'planrs-web', {}), 'frontend')

    const fp1 = fingerprintMessage(
      'planrs::err',
      'failed on 0190a000-0000-7000-8000-000000000001 after 42.5ms',
    )
    const fp2 = fingerprintMessage(
      'planrs::err',
      'failed on 0190b111-1111-7111-8111-111111111111 after 99.1ms',
    )
    assert.equal(fp1, fp2)
  })

  it('ingests OTLP traces/logs/metrics, hides idle ticks, folds N+1 waterfalls, and supports baselines', () => {
    const db = openTelemetryDb(dbPath, { readOnly: false })
    const mode = statSync(dbPath).mode & 0o777
    assert.equal(mode, 0o600)
    const store = new TelemetryStore(db)
    const baseNs = 1_700_000_000_000_000_000
    const ms = (v: number) => String(baseNs + v * 1_000_000)
    store.ingestTraces({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'planrs' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '1111111111111111',
                  name: 'document_cache.flush',
                  startTimeUnixNano: ms(0),
                  endTimeUnixNano: ms(1),
                  attributes: [
                    { key: 'written', value: { intValue: '0' } },
                    { key: 'failed', value: { intValue: '0' } },
                  ],
                },
                {
                  traceId: '22222222222222222222222222222222',
                  spanId: '2222222222222222',
                  name: 'automations.tick',
                  startTimeUnixNano: ms(2),
                  endTimeUnixNano: ms(4),
                  attributes: [
                    { key: 'claimed', value: { intValue: '0' } },
                    { key: 'stored', value: { intValue: '0' } },
                    { key: 'failed', value: { intValue: '0' } },
                  ],
                },
                {
                  traceId: '22222222222222222222222222222222',
                  spanId: '2222222222222223',
                  parentSpanId: '2222222222222222',
                  name: 'db.query',
                  startTimeUnixNano: ms(2),
                  endTimeUnixNano: ms(3),
                  attributes: [
                    {
                      key: 'db.query.summary',
                      value: { stringValue: 'SELECT due_automations' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })

    const markBeforeAction = currentMark(db)
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const sqlSpans = Array.from({ length: 5 }, (_, idx) => ({
      traceId,
      spanId: `a00000000000000${idx + 1}`,
      parentSpanId: 'bbbbbbbbbbbbbbbb',
      name: 'db.query',
      kind: 3,
      startTimeUnixNano: ms(10 + idx * 4),
      endTimeUnixNano: ms(13 + idx * 4),
      attributes: [
        { key: 'db.system.name', value: { stringValue: 'postgresql' } },
        {
          key: 'db.query.summary',
          value: { stringValue: 'SELECT documents BY id' },
        },
        {
          key: 'db.statement',
          value: { stringValue: 'SELECT * FROM documents WHERE id = $1' },
        },
        { key: 'db.response.returned_rows', value: { intValue: '1' } },
      ],
    }))

    store.ingestTraces({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'planrs' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId,
                  spanId: 'aaaaaaaaaaaaaaaa',
                  name: 'http.server.request',
                  kind: 2,
                  startTimeUnixNano: ms(0),
                  endTimeUnixNano: ms(45),
                  attributes: [
                    {
                      key: 'http.request.method',
                      value: { stringValue: 'POST' },
                    },
                    {
                      key: 'http.route',
                      value: { stringValue: '/api/graphql' },
                    },
                    {
                      key: 'http.response.status_code',
                      value: { intValue: '200' },
                    },
                  ],
                },
                {
                  traceId,
                  spanId: 'bbbbbbbbbbbbbbbb',
                  parentSpanId: 'aaaaaaaaaaaaaaaa',
                  name: 'graphql.request',
                  startTimeUnixNano: ms(1),
                  endTimeUnixNano: ms(44),
                  attributes: [
                    {
                      key: 'graphql.operation.name',
                      value: { stringValue: 'LoadWorkspace' },
                    },
                    { key: 'graphql.errors.count', value: { intValue: '0' } },
                  ],
                },
                {
                  traceId,
                  spanId: 'cccccccccccccccc',
                  parentSpanId: 'bbbbbbbbbbbbbbbb',
                  name: 'rebac.document_access',
                  startTimeUnixNano: ms(2),
                  endTimeUnixNano: ms(5),
                  attributes: [
                    { key: 'allowed', value: { boolValue: false } },
                    { key: 'document', value: { stringValue: 'doc-secret' } },
                  ],
                },
                {
                  traceId,
                  spanId: 'dddddddddddddddd',
                  parentSpanId: 'bbbbbbbbbbbbbbbb',
                  name: 'crdt.apply_update',
                  startTimeUnixNano: ms(32),
                  endTimeUnixNano: ms(42),
                  attributes: [{ key: 'bytes', value: { intValue: '2048' } }],
                },
                ...sqlSpans,
              ],
            },
          ],
        },
      ],
    })
    store.ingestLogs({
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'planrs' } },
            ],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: ms(25),
                  severityNumber: 13,
                  severityText: 'WARN',
                  body: {
                    stringValue:
                      'Slow lock wait on 0190a000-0000-7000-8000-000000000001',
                  },
                  traceId,
                  spanId: 'bbbbbbbbbbbbbbbb',
                  attributes: [
                    {
                      key: 'target',
                      value: { stringValue: 'planrs::postgres' },
                    },
                  ],
                },
                {
                  timeUnixNano: ms(26),
                  severityNumber: 13,
                  severityText: 'WARN',
                  body: {
                    stringValue:
                      'Slow lock wait on 0190b111-1111-7111-8111-111111111111',
                  },
                  traceId,
                  spanId: 'bbbbbbbbbbbbbbbb',
                  attributes: [
                    {
                      key: 'target',
                      value: { stringValue: 'planrs::postgres' },
                    },
                  ],
                },
                {
                  timeUnixNano: ms(27),
                  severityNumber: 9,
                  severityText: 'INFO',
                  body: { stringValue: 'Document updated' },
                  traceId,
                  spanId: 'bbbbbbbbbbbbbbbb',
                  attributes: [
                    { key: 'target', value: { stringValue: 'audit' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })

    store.ingestMetrics({
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'planrs' } },
            ],
          },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: 'document_cache.entries',
                  unit: '1',
                  gauge: {
                    dataPoints: [{ timeUnixNano: ms(30), asInt: '12' }],
                  },
                },
              ],
            },
          ],
        },
      ],
    })

    db.close()
    const ro = openTelemetryDb(dbPath, { readOnly: true })
    try {
      const defaultTraces = formatAspect(ro, 'traces', {})
      assert.ok(!defaultTraces.includes('document_cache.flush'))
      assert.ok(defaultTraces.includes('LoadWorkspace'))
      const withIdle = formatAspect(ro, 'traces', { includeIdle: true })
      assert.ok(withIdle.includes('document_cache.flush'))
      const digest = formatDigest(ro, { since: String(markBeforeAction) })
      assert.ok(digest.includes('1 N+1 sql'), digest)
      assert.ok(digest.includes('1 auth denied'), digest)
      assert.ok(digest.includes('2× [WARN backend/planrs::postgres]'), digest)
      const footer = formatFooter(ro, { since: String(markBeforeAction) })
      assert.equal(footer.split('\n').length, 1)
      assert.ok(footer.startsWith('telemetry: '))
      const sqlOut = formatAspect(ro, 'sql', {
        since: String(markBeforeAction),
      })
      assert.ok(sqlOut.includes('!5×'), sqlOut)
      assert.ok(sqlOut.includes('SELECT documents BY id'), sqlOut)

      const authOut = formatAspect(ro, 'auth', {
        since: String(markBeforeAction),
      })
      assert.ok(authOut.includes('denials (allowed=false)'), authOut)
      assert.ok(authOut.includes('doc-secret'), authOut)

      const crdtOut = formatAspect(ro, 'crdt', {
        since: String(markBeforeAction),
      })
      assert.ok(crdtOut.includes('crdt.apply_update'), crdtOut)
      assert.ok(crdtOut.includes('2.0KiB'), crdtOut)

      const auditOut = formatAspect(ro, 'audit', {
        since: String(markBeforeAction),
      })
      assert.ok(auditOut.includes('Document updated'), auditOut)

      const ftsLogs = formatAspect(ro, 'logs', { grep: 'Slow lock' })
      assert.ok(ftsLogs.includes('Slow lock wait'), ftsLogs)

      const metricsOut = formatAspect(ro, 'metrics', {})
      assert.ok(metricsOut.includes('document_cache.entries'), metricsOut)
      const waterfall = formatTrace(ro, '4bf92f35')
      assert.ok(
        waterfall.includes('×5 db.query [SELECT documents BY id]'),
        waterfall,
      )
      assert.ok(waterfall.includes('[!N+1]'), waterfall)
      assert.ok(waterfall.includes('(self '), waterfall)
      assert.ok(
        waterfall.includes('[WARN +25.0ms planrs::postgres]'),
        waterfall,
      )
      const ambiguous = formatSpan(ro, 'a0000000')
      assert.ok(ambiguous.includes('ambiguous'), ambiguous)
      const rawSpan = formatSpan(ro, 'a000000000000001')
      assert.ok(
        rawSpan.includes('SELECT * FROM documents WHERE id = $1'),
        rawSpan,
      )
      const sqlRes = runReadOnlySql(ro, 'SELECT COUNT(*) AS n FROM spans')
      assert.ok(sqlRes.includes('n\n12'), sqlRes)
      assert.throws(() => runReadOnlySql(ro, 'DELETE FROM spans'))
    } finally {
      ro.close()
    }
    const saved = saveBaseline(dbPath, 'before', {
      since: String(markBeforeAction),
    })
    assert.ok(saved.includes("saved baseline 'before'"), saved)

    const ro2 = openTelemetryDb(dbPath, { readOnly: true })
    try {
      const diff = diffBaseline(ro2, 'before', {
        since: String(markBeforeAction),
      })
      assert.ok(diff.includes("diff vs 'before'"), diff)
      assert.ok(diff.includes('LoadWorkspace'), diff)
      assert.ok(diff.includes('(0%)'), diff)
    } finally {
      ro2.close()
    }
  })

  it('accepts OTLP/HTTP JSON over loopback HTTP and returns clean 1-line digest when healthy', async () => {
    const httpDb = join(dir, 'http.otel.db')
    let srv: { close: () => Promise<void>; port: number } | undefined
    try {
      srv = await startOtlpServer({
        dbPath: httpDb,
        host: '127.0.0.1',
        port: 0,
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') return
      throw error
    }
    try {
      const health = await fetch(`http://127.0.0.1:${srv.port}/healthz`)
      assert.equal(health.status, 200)

      const nowNs = Date.now() * 1_000_000
      const resp = await fetch(`http://127.0.0.1:${srv.port}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: 'planrs' } },
                ],
              },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: '99999999999999999999999999999999',
                      spanId: '9999999999999999',
                      name: 'http.server.request',
                      startTimeUnixNano: String(nowNs),
                      endTimeUnixNano: String(nowNs + 8_000_000),
                      attributes: [
                        {
                          key: 'http.request.method',
                          value: { stringValue: 'GET' },
                        },
                        {
                          key: 'http.route',
                          value: { stringValue: '/api/setup' },
                        },
                        {
                          key: 'http.response.status_code',
                          value: { intValue: '200' },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      })
      assert.equal(resp.status, 200)

      const ro = openTelemetryDb(httpDb, { readOnly: true })
      try {
        const digest = formatDigest(ro, {})
        assert.equal(digest.split('\n').length, 1)
        assert.ok(digest.startsWith('ok ('), digest)
        assert.ok(digest.includes('1 traces'), digest)
      } finally {
        ro.close()
      }
    } finally {
      await srv.close()
    }
  })
})
