import 'fake-indexeddb/auto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, afterEach, expect, vi } from 'vitest'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'
import {
  setTriggerCatalog,
  type TriggerCatalog,
} from '@/lib/models/automations/triggerCatalog'

const SETUP_STATE = Symbol.for('planrs.test.setupState')
const SVELTE_TL_PATTERN = /@testing-library\/svelte/
const JEST_DOM_PATTERN =
  /@testing-library\/(?:svelte|jest-dom)|\bto(?:BeInTheDocument|BeVisible|BeDisabled|BeEnabled|BeEmptyDOMElement|BeInvalid|BeRequired|BeValid|ContainElement|ContainHTML|HaveAccessible|HaveAttribute|HaveClass|HaveDisplayValue|HaveFocus|HaveFormValues|HaveRole|HaveStyle|HaveTextContent|HaveValue|BeChecked|BePartiallyChecked)\b/

interface WorkerSetupState {
  initialTriggerCatalog: TriggerCatalog | null
  originalClipboard: PropertyDescriptor | undefined
  pendingRafs: Map<number, ReturnType<typeof setTimeout>>
  wasmBytes: Buffer | null
}

const globals = globalThis as typeof globalThis & {
  [SETUP_STATE]?: WorkerSetupState
}

const wasmPath = resolve(import.meta.dirname, '../wasm/planrs_bg.wasm')

function ensureWorkerSetup(): WorkerSetupState {
  if (globals[SETUP_STATE]) return globals[SETUP_STATE]

  const state: WorkerSetupState = {
    initialTriggerCatalog: process.env.PLANRS_TEST_TRIGGER_CATALOG
      ? (JSON.parse(process.env.PLANRS_TEST_TRIGGER_CATALOG) as TriggerCatalog)
      : null,
    originalClipboard: Object.getOwnPropertyDescriptor(
      window.navigator,
      'clipboard',
    ),
    pendingRafs: new Map(),
    wasmBytes: null,
  }
  globals[SETUP_STATE] = state

  refuseFormatMisfitsForTests(true)
  if (state.initialTriggerCatalog) {
    setTriggerCatalog(state.initialTriggerCatalog)
  }

  const readWasmBytes = (): Buffer => {
    if (state.wasmBytes) return state.wasmBytes
    if (!existsSync(wasmPath)) {
      throw new Error(
        `${wasmPath} is missing. Run \`bun run build:wasm\` in web/, or run the ` +
          'tests with vitest.config.ts, whose global setup builds it.',
      )
    }
    state.wasmBytes = readFileSync(wasmPath)
    return state.wasmBytes
  }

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
        new Response(new Uint8Array(readWasmBytes()), {
          headers: { 'Content-Type': 'application/wasm' },
        }),
      )
    }
    return fetchFromNetwork(input, init)
  }

  let nextRafId = 1
  const raf = (callback: FrameRequestCallback): number => {
    const id = nextRafId++
    const timer = setTimeout(() => {
      state.pendingRafs.delete(id)
      if (typeof document !== 'undefined') {
        callback(performance.now())
      }
    }, 0)
    state.pendingRafs.set(id, timer)
    return id
  }
  const cancelRaf = (id: number): void => {
    const timer = state.pendingRafs.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      state.pendingRafs.delete(id)
    }
  }
  window.requestAnimationFrame = raf
  window.cancelAnimationFrame = cancelRaf
  globalThis.requestAnimationFrame = raf
  globalThis.cancelAnimationFrame = cancelRaf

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

  return state
}

const state = ensureWorkerSetup()

const testPath = expect.getState().testPath
const testSource =
  testPath && existsSync(testPath) ? readFileSync(testPath, 'utf8') : null

if (testSource === null || JEST_DOM_PATTERN.test(testSource)) {
  await import('@testing-library/jest-dom/vitest')
}
if (testSource === null || SVELTE_TL_PATTERN.test(testSource)) {
  const { cleanup } = await import('@testing-library/svelte')
  afterEach(() => {
    cleanup()
  })
}

afterAll(() => {
  vi.useRealTimers()
  for (const timer of state.pendingRafs.values()) {
    clearTimeout(timer)
  }
  state.pendingRafs.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  refuseFormatMisfitsForTests(true)
  if (state.initialTriggerCatalog) {
    setTriggerCatalog(state.initialTriggerCatalog)
  }
  if (state.originalClipboard) {
    Object.defineProperty(
      window.navigator,
      'clipboard',
      state.originalClipboard,
    )
  } else {
    Reflect.deleteProperty(window.navigator, 'clipboard')
  }
  window.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
  localStorage.clear()
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
})
