import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const web = createRequire(new URL('../web/package.json', import.meta.url))

export async function launch(options = {}) {
    const { chromium } = web('playwright')
    const system = '/usr/bin/chromium-browser'
    const executablePath =
        options.executablePath ??
        process.env.CHROMIUM_PATH ??
        (existsSync(system) ? system : undefined)
    const xdgDir = join(
        tmpdir(),
        `planrs-chromium-${process.getuid?.() ?? 'user'}`,
    )
    const env = {
        ...process.env,
        XDG_CONFIG_HOME: join(xdgDir, 'config'),
        XDG_DATA_HOME: join(xdgDir, 'data'),
        XDG_CACHE_HOME: join(xdgDir, 'cache'),
    }
    const browser = await chromium.launch({ executablePath, env })
    const context = await browser.newContext({
        viewport: options.viewport ?? { width: 1200, height: 900 },
    })
    const page = await context.newPage()
    const debug = await attach(page)
    return { browser, context, page, debug, close: () => browser.close() }
}


export async function attach(page) {
    const { TraceMap, generatedPositionFor, LEAST_UPPER_BOUND } = web(
        '@jridgewell/trace-mapping',
    )
    const cdp = await page.context().newCDPSession(page)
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
            await cdp.send('Debugger.resume').catch(() => { })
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

        hits,

        async breakAt(file, line, { read = 'undefined', when } = {}) {
            const id = await set(file, line, when)
            reads.set(id, { expression: read, at: `${file}:${line}` })
            return id
        },

        async logAt(file, line, read) {
            return set(
                file,
                line,
                `((globalThis.__agentLog ??= []).push({ at: ${JSON.stringify(
                    `${file}:${line}`,
                )}, value: (() => { try { return ${read} } catch (error) { return 'ERROR ' + error } })() }), false)`,
            )
        },


        logs: () => page.evaluate(() => globalThis.__agentLog ?? []),

        async remove(id) {
            reads.delete(id)
            await cdp.send('Debugger.removeBreakpoint', { breakpointId: id })
        },
    }
}
