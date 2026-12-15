import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export default async function buildWasmIfStale(): Promise<void> {
  const webRoot = fileURLToPath(new URL('../..', import.meta.url))
  const result = spawnSync(
    'bun',
    ['run', '--silent', 'build:wasm', '--if-stale'],
    {
      cwd: webRoot,
      stdio: 'inherit',
    },
  )
  if (result.error || result.status !== 0) {
    const reason =
      result.error?.message ??
      (result.signal
        ? `signal ${result.signal}`
        : `exit status ${result.status}`)
    throw new Error(
      `Building web/src/wasm failed (${reason}); see the output above. ` +
        'Fix the build, then run `bun run build:wasm` in web/ or rerun the tests.',
    )
  }
  const wasmJsUrl = new URL('../wasm/planrs.js', import.meta.url)
  const wasmBinPath = fileURLToPath(
    new URL('../wasm/planrs_bg.wasm', import.meta.url),
  )
  const wasmMod = (await import(wasmJsUrl.href)) as {
    initSync: (args: { module: Uint8Array }) => void
    triggerCatalog: () => string
  }
  wasmMod.initSync({ module: readFileSync(wasmBinPath) })
  process.env.PLANRS_TEST_TRIGGER_CATALOG = wasmMod.triggerCatalog()
}
