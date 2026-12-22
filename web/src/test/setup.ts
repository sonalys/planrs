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
const INDEXED_DB_PATTERN =
  /\b(?:indexedDB|IDBDatabase|fake-indexeddb|cacheLocal|cacheDocument|putQueuedBlob|readCached|pendingUpdates|stopDeviceWrites|clearDeviceData|DocumentSocket|WorkspaceCore|SyncProgress|watchSyncProgress|pruneWorkspaceCaches|forgetDocument|pruneOfflineDocuments|workspaceCore|persistBlob|readBlob|deleteBlob|queuedBlob|imageUpload|fileUpload|blobPicker|blobQueue|pushMetaDb|clearPushMetaDb)\b|\/api\/(?:offline|socket|blobQueue|workspaceCore|workspaceSocket|cleanup|blobs)\b/
const WASM_MOCK_TEST_PATTERN =
  /vi\.(?:mock|doMock)\(\s*['"](?:@\/lib\/api\/wasm|\.\/wasm)['"]/
const WASM_UNLOADED_TEST_PATTERN =
  /\b(?:isWasmLoaded|entryLabelPayload|entryLabelHtml|clipboardEntryNewBlocks|pageSectionsFromClipboard)\b/

interface WorkerSetupState {
  initialTriggerCatalog: TriggerCatalog | null
  originalClipboard: PropertyDescriptor | undefined
  pendingRafs: Map<number, ReturnType<typeof setTimeout>>
  wasmBytes: Buffer | null
  indexedDbLoaded: boolean
}

const globals = globalThis as typeof globalThis & {
  [SETUP_STATE]?: WorkerSetupState
}

const DEFAULT_MATCH_MEDIA = (query: string): MediaQueryList =>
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

function installDefaultMatchMedia(): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: DEFAULT_MATCH_MEDIA,
  })
}

const wasmPath = resolve(import.meta.dirname, '../wasm/planrs_bg.wasm')
const hasDom = typeof window !== 'undefined' && typeof document !== 'undefined'

function ensureWorkerSetup(): WorkerSetupState {
  if (globals[SETUP_STATE]) return globals[SETUP_STATE]

  const state: WorkerSetupState = {
    initialTriggerCatalog: process.env.PLANRS_TEST_TRIGGER_CATALOG
      ? (JSON.parse(process.env.PLANRS_TEST_TRIGGER_CATALOG) as TriggerCatalog)
      : null,
    originalClipboard: hasDom
      ? Object.getOwnPropertyDescriptor(window.navigator, 'clipboard')
      : undefined,
    pendingRafs: new Map(),
    wasmBytes: null,
    indexedDbLoaded: false,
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

  if (!hasDom) {
    if (typeof globalThis.location === 'undefined') {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        writable: true,
        value: {
          hash: '',
          href: 'http://localhost:3000/',
          origin: 'http://localhost:3000',
          pathname: '/',
          search: '',
        },
      })
    }
    const createMemoryStorage = (): Storage => {
      const store = new Map<string, string>()
      return {
        get length() {
          return store.size
        },
        clear() {
          store.clear()
        },
        getItem(key: string) {
          return store.get(String(key)) ?? null
        },
        key(index: number) {
          return Array.from(store.keys())[index] ?? null
        },
        removeItem(key: string) {
          store.delete(String(key))
        },
        setItem(key: string, value: string) {
          store.set(String(key), String(value))
        },
      }
    }
    if (typeof globalThis.localStorage === 'undefined') {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: createMemoryStorage(),
      })
    }
    if (typeof globalThis.sessionStorage === 'undefined') {
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        writable: true,
        value: createMemoryStorage(),
      })
    }
    if (
      typeof globalThis.navigator !== 'undefined' &&
      typeof globalThis.navigator.onLine === 'undefined'
    ) {
      Object.defineProperty(globalThis.navigator, 'onLine', {
        configurable: true,
        writable: true,
        value: true,
      })
    }
    if (typeof globalThis.CloseEvent === 'undefined') {
      class NodeCloseEvent extends Event {
        readonly code: number
        readonly reason: string
        readonly wasClean: boolean
        constructor(type: string, init: CloseEventInit = {}) {
          super(type, init)
          this.code = init.code ?? 0
          this.reason = init.reason ?? ''
          this.wasClean = init.wasClean ?? false
        }
      }
      Object.defineProperty(globalThis, 'CloseEvent', {
        configurable: true,
        writable: true,
        value: NodeCloseEvent,
      })
    }
  }
  if (hasDom) {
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
    installDefaultMatchMedia()
    if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
  }

  return state
}

const state = ensureWorkerSetup()

const testPath = expect.getState().testPath
const testSource =
  testPath && existsSync(testPath) ? readFileSync(testPath, 'utf8') : null

if (
  !state.indexedDbLoaded &&
  (testSource === null || INDEXED_DB_PATTERN.test(testSource))
) {
  const fdb = await import('fake-indexeddb')
  const prop = (value: unknown): PropertyDescriptor => ({
    value,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  Object.defineProperties(globalThis, {
    indexedDB: prop(fdb.indexedDB),
    IDBCursor: prop(fdb.IDBCursor),
    IDBCursorWithValue: prop(fdb.IDBCursorWithValue),
    IDBDatabase: prop(fdb.IDBDatabase),
    IDBFactory: prop(fdb.IDBFactory),
    IDBIndex: prop(fdb.IDBIndex),
    IDBKeyRange: prop(fdb.IDBKeyRange),
    IDBObjectStore: prop(fdb.IDBObjectStore),
    IDBOpenDBRequest: prop(fdb.IDBOpenDBRequest),
    IDBRecord: prop(fdb.IDBRecord),
    IDBRequest: prop(fdb.IDBRequest),
    IDBTransaction: prop(fdb.IDBTransaction),
    IDBVersionChangeEvent: prop(fdb.IDBVersionChangeEvent),
  })
  state.indexedDbLoaded = true
}

if (testSource === null || !WASM_MOCK_TEST_PATTERN.test(testSource)) {
  const wasmMod = await import('@/lib/api/wasm')
  if (!state.wasmBytes && existsSync(wasmPath)) {
    state.wasmBytes = readFileSync(wasmPath)
  }
  if (state.wasmBytes) {
    if (testSource !== null && WASM_UNLOADED_TEST_PATTERN.test(testSource)) {
      if (typeof wasmMod.initWasmBridgeSync === 'function') {
        wasmMod.initWasmBridgeSync(new Uint8Array(state.wasmBytes))
      }
    } else if (typeof wasmMod.initWasmSync === 'function') {
      wasmMod.initWasmSync(new Uint8Array(state.wasmBytes))
    }
  }
}

if (hasDom && (testSource === null || JEST_DOM_PATTERN.test(testSource))) {
  await import('@testing-library/jest-dom/vitest')
}
if (hasDom && (testSource === null || SVELTE_TL_PATTERN.test(testSource))) {
  const { cleanup } = await import('@testing-library/svelte')
  afterEach(() => {
    cleanup()
  })
}

afterAll(async () => {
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
  if (testSource?.includes('pageDocumentState')) {
    const { pageDocumentState } = await import('@/lib/app/page/pageDocument.svelte')
    pageDocumentState.socket = null
    pageDocumentState.crdt = null
  }
  if (
    testSource &&
    !/\bvi\.(?:mock|doMock)\(/.test(testSource) &&
    /\b(?:routingState|openRouteHash|openMobileNotificationTarget|handleHashChange|applyRoute|openDocumentReference|openUserProfile|leavePublicMode)\b/.test(
      testSource,
    )
  ) {
    const { routingState } = await import('@/lib/app/core/routing.svelte')
    routingState.selectedId = null
    routingState.selectedFolderId = null
    routingState.profileUserId = null
    routingState.pendingRoute = null
    routingState.publicReturnHash = null
    routingState.profileReturnHash = null
    routingState.initialRouteDone = false
    routingState.lastAppliedHash = ''
    routingState.focusedSectionKey = null
  }
  if (!hasDom) {
    if (typeof globalThis.location !== 'undefined') {
      globalThis.location.hash = ''
      globalThis.location.pathname = '/'
      globalThis.location.search = ''
    }
    if (typeof globalThis.navigator !== 'undefined') {
      Object.defineProperty(globalThis.navigator, 'onLine', {
        configurable: true,
        writable: true,
        value: true,
      })
    }
    globalThis.localStorage?.clear()
    globalThis.sessionStorage?.clear()
  }
  if (hasDom) {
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
    installDefaultMatchMedia()
  }
})
