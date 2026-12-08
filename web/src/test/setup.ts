/// <reference types="node" />
import 'fake-indexeddb/auto'
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/svelte'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach } from 'vitest'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'

// DR-0068 (c): every editor transaction a test makes is checked against the
// rich-text format; one that does not hold to it fails the test.
refuseFormatMisfitsForTests(true)

// The wasm-bindgen loader fetches its module by URL. jsdom resolves that URL
// against the page origin, so serve the real binary from disk instead of the
// dev server's index.html fallback.
const wasmPath = resolve('src/wasm/planrs_bg.wasm')
if (!existsSync(wasmPath)) {
  // The global setup builds it; this run started without it.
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

// ProseMirror measures DOM ranges. jsdom does not implement layout, so provide
// empty rects instead of throwing during editor focus and key handling.
if (!Element.prototype.getClientRects) {
  Element.prototype.getClientRects = () => [] as unknown as DOMRectList
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () => new DOMRect()
}
// ProseMirror extends a backwards DOM selection with Selection.modify, which
// jsdom does not implement.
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

// jsdom has no top layer, so modal dialogs only toggle their open state.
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
