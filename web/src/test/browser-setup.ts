import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/svelte'
import { afterEach, beforeAll } from 'vitest'
import '@/app.css'
import { initWasm } from '@/lib/api/wasm'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'
refuseFormatMisfitsForTests(true)

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  cleanup()
})
