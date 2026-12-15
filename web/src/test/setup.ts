import 'fake-indexeddb/auto'
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/svelte'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach } from 'vitest'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'
import {
  type TriggerCatalog,
  setTriggerCatalog,
} from '@/lib/models/automations/triggerCatalog'
refuseFormatMisfitsForTests(true)
if (process.env.PLANRS_TEST_TRIGGER_CATALOG) {
  setTriggerCatalog(
    JSON.parse(process.env.PLANRS_TEST_TRIGGER_CATALOG) as TriggerCatalog,
  )
}
const wasmPath = resolve('src/wasm/planrs_bg.wasm')
if (!existsSync(wasmPath)) {
  throw new Error(
    `${wasmPath} is missing. Run \`bun run build:wasm\` in web/, or run the ` +
      'tests with vitest.config.ts, whose global setup builds it.',
  )
}
const wasmBytes = readFileSync(wasmPath)
const fetchFromNetwork = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url =
    input instanceof Request
      ? input.url
      : input instanceof URL
        ? input.href
        : String(input)
  if (url.endsWith('planrs_bg.wasm')) {
    return Promise.resolve(
      new Response(wasmBytes, {
        headers: { 'Content-Type': 'application/wasm' },
      }),
    )
  }
  return fetchFromNetwork(input, init)
}
if (!Element.prototype.getClientRects) {
  Element.prototype.getClientRects = () => [] as unknown as DOMRectList
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () => new DOMRect()
}
if (typeof Selection.prototype.modify !== 'function') {
  Selection.prototype.modify = () => {}
}
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null
}
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList
}
if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
}

afterEach(() => {
  cleanup()
})
