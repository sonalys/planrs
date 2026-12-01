// Breakpoints for agent probes against the running web client.
//
// Reads state at a source line of the dev-served app through the Chrome
// debugger protocol, so a probe needs no `console.log` in the source and no
// reload. See docs/agents/frontend-browser-testing.md ("Read state at a source
// line") for when to use it and the traps.
//
//   import { launch } from '<repo>/scripts/agent-debugger.mjs'
//
//   const { page, debug, close } = await launch()
//   await page.goto('http://127.0.0.1:<port>/')        // sign in, open the page
//   await debug.breakAt('src/lib/components/page/PageSections.svelte', 833, {
//     read: 'JSON.stringify({ key: event.key, offset: target && target.offset })',
//   })
//   await page.keyboard.press('Shift+ArrowUp')         // drive the gesture
//   console.log(debug.hits)                            // value, function, stack
//   await close()
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

// Playwright and the source-map reader come from the web client's install, so
// the script works from any worktree that ran `bun install` in `web/`.
const web = createRequire(new URL('../web/package.json', import.meta.url))

/**
 * Launch Chromium with one page and a debugger attached to it.
 * `options.viewport` and `options.executablePath` override the defaults.
 */
export async function launch(options = {}) {
  const { chromium } = web('playwright')
  const system = '/usr/bin/chromium-browser'
  const executablePath =
    options.executablePath ??
    process.env.CHROMIUM_PATH ??
    (existsSync(system) ? system : undefined)
  const browser = await chromium.launch({ executablePath })
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1200, height: 900 },
  })
  const page = await context.newPage()
  const debug = await attach(page)
  return { browser, context, page, debug, close: () => browser.close() }
}

/** Attach a debugger to a Chromium page that Playwright already drives. */
export async function attach(page) {
  const { TraceMap, generatedPositionFor, LEAST_UPPER_BOUND } = web(
    '@jridgewell/trace-mapping',
  )
  const cdp = await page.context().newCDPSession(page)
  // The newest script per URL: a reload or a hot update parses it again.
  const scripts = new Map()
  cdp.on('Debugger.scriptParsed', (script) => {
    if (script.url) scripts.set(script.url.split('?')[0], script)
  })
  await cdp.send('Debugger.enable')

  const hits = []
  const reads = new Map()
  cdp.on('Debugger.paused', async ({ callFrames, hitBreakpoints = [] }) => {
    try {
      const frame = callFrames[0]
      const read = hitBreakpoints.map((id) => reads.get(id)).find(Boolean)
      if (frame && read) {
        const { result, exceptionDetails } = await cdp.send(
          'Debugger.evaluateOnCallFrame',
          {
            callFrameId: frame.callFrameId,
            expression: read.expression,
            returnByValue: true,
          },
        )
        hits.push({
          at: read.at,
          function: frame.functionName || '(anonymous)',
          stack: callFrames.map((entry) => entry.functionName || '(anonymous)'),
          ...(exceptionDetails
            ? { error: exceptionDetails.exception?.description?.split('\n')[0] }
            : { value: result.value }),
        })
      }
    } catch (error) {
      hits.push({ error: String(error) })
    } finally {
      // Never leave the page frozen, whatever the read did.
      await cdp.send('Debugger.resume').catch(() => {})
    }
  })

  async function sourceMap(script) {
    const ref = script.sourceMapURL
    if (!ref) throw new Error(`no source map for ${script.url}`)
    const json = ref.startsWith('data:')
      ? Buffer.from(ref.slice(ref.indexOf(',') + 1), 'base64').toString('utf8')
      : await (await fetch(new URL(ref, script.url))).text()
    return new TraceMap(JSON.parse(json))
  }

  /** The place in the served script for a 1-based line of a source file. */
  async function locate(file, line) {
    const key = [...scripts.keys()].find((url) => url.endsWith(file))
    const script = key ? scripts.get(key) : undefined
    if (!script) {
      throw new Error(`${file} is not loaded yet; open the page that uses it`)
    }
    const map = await sourceMap(script)
    const name = file.split('/').pop()
    const source =
      map.sources.find((entry) => entry?.split('/').pop() === name) ??
      map.sources[0]
    const at = generatedPositionFor(map, {
      source,
      line,
      column: 0,
      bias: LEAST_UPPER_BOUND,
    })
    if (at.line == null) throw new Error(`no code at ${file}:${line}`)
    return { url: script.url, lineNumber: at.line - 1, columnNumber: at.column }
  }

  async function set(file, line, condition) {
    const place = await locate(file, line)
    const { breakpointId, locations } = await cdp.send(
      'Debugger.setBreakpointByUrl',
      { ...place, ...(condition ? { condition } : {}) },
    )
    if (locations.length === 0) {
      await cdp.send('Debugger.removeBreakpoint', { breakpointId })
      throw new Error(`breakpoint at ${file}:${line} did not resolve`)
    }
    return breakpointId
  }

  return {
    /** Every pause so far: `{ at, function, stack, value | error }`. */
    hits,

    /**
     * Pause at `file:line`, evaluate `read` in that scope, record it with the
     * call stack in `hits`, and resume. `when` limits the pauses to the calls
     * where that expression is true. Returns the breakpoint id.
     */
    async breakAt(file, line, { read = 'undefined', when } = {}) {
      const id = await set(file, line, when)
      reads.set(id, { expression: read, at: `${file}:${line}` })
      return id
    },

    /**
     * Record `read` at `file:line` without pausing, for code where a pause
     * would change the outcome (drags, focus, timers). Read with `logs()`.
     */
    async logAt(file, line, read) {
      return set(
        file,
        line,
        `((globalThis.__agentLog ??= []).push({ at: ${JSON.stringify(
          `${file}:${line}`,
        )}, value: (() => { try { return ${read} } catch (error) { return 'ERROR ' + error } })() }), false)`,
      )
    },

    /** What the `logAt` points recorded since the page loaded. */
    logs: () => page.evaluate(() => globalThis.__agentLog ?? []),

    async remove(id) {
      reads.delete(id)
      await cdp.send('Debugger.removeBreakpoint', { breakpointId: id })
    },
  }
}
