import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
export default function buildWasmIfStale(): void {
  const result = spawnSync(
    'bun',
    ['run', '--silent', 'build:wasm', '--if-stale'],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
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
}
