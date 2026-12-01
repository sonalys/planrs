/**
 * Copy, cut, and paste for a browser that does not deliver clipboard events
 * (FR-SECTION-064, DR-0024).
 *
 * Every editor here takes its clipboard behavior from `copy`, `cut`, and
 * `paste` events. A browser can be set to withhold them: Firefox does with
 * `dom.event.clipboardevents.enabled` off. The shortcuts then run the
 * browser's own editing, which knows nothing of blocks, checklists, or
 * references.
 *
 * This module notices that the event did not come, dispatches the same event
 * itself, and moves the data through the asynchronous Clipboard API. Handlers
 * therefore run unchanged. Formats the Clipboard API cannot carry travel in an
 * attribute of the HTML.
 */

type ClipboardEventType = 'copy' | 'cut' | 'paste'

/** Where the fallback reads and writes: the system clipboard, or a test's. */
export interface ClipboardAccess {
  write(data: DataTransfer): Promise<void>
  /** Null when the clipboard cannot be read or the reader was dismissed. */
  read(): Promise<DataTransfer | null>
}

const MARKER = 'data-planrs-clipboard'
/** Only the app's own formats are packed into, or taken out of, the HTML. */
const CUSTOM_PREFIX = 'application/x-planrs-'
/** The editors and the page they share; fields elsewhere keep native editing. */
const SCOPE = '.ProseMirror, .page-selection-bridge'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** Put the app's own clipboard formats in front of the HTML that is copied. */
export function packClipboardHtml(
  html: string,
  custom: Record<string, string>,
): string {
  const entries = Object.entries(custom).filter(
    ([type, value]) => type.startsWith(CUSTOM_PREFIX) && value !== '',
  )
  if (entries.length === 0) return html
  const payload = encodeURIComponent(JSON.stringify(Object.fromEntries(entries)))
  return `<span ${MARKER}="${payload}"></span>${html}`
}

/** Take the app's own clipboard formats back out of pasted HTML. */
export function unpackClipboardHtml(html: string): {
  html: string
  custom: Record<string, string>
} {
  if (!html.includes(MARKER)) return { html, custom: {} }
  // Parsed in an inert document: nothing in the clipboard loads or runs.
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const custom: Record<string, string> = {}
  for (const carrier of parsed.querySelectorAll(`[${MARKER}]`)) {
    try {
      const value: unknown = JSON.parse(
        decodeURIComponent(carrier.getAttribute(MARKER) ?? ''),
      )
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [type, content] of Object.entries(value)) {
          if (type.startsWith(CUSTOM_PREFIX) && typeof content === 'string') {
            custom[type] ??= content
          }
        }
      }
    } catch {
      // Not ours, or damaged on the way: the HTML still pastes as HTML.
    }
    carrier.remove()
  }
  return { html: parsed.body.innerHTML, custom }
}

/** The system clipboard through the asynchronous Clipboard API. */
const systemClipboard: ClipboardAccess = {
  async write(data) {
    const plain = data.getData('text/plain')
    const custom: Record<string, string> = {}
    for (const type of data.types) {
      if (type.startsWith(CUSTOM_PREFIX)) custom[type] = data.getData(type)
    }
    const copied = data.getData('text/html')
    const html = packClipboardHtml(
      copied !== '' || Object.keys(custom).length === 0
        ? copied
        : escapeHtml(plain).replaceAll('\n', '<br>'),
      custom,
    )
    if (html === '' || typeof ClipboardItem === 'undefined') {
      await navigator.clipboard.writeText(plain)
      return
    }
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/plain': new Blob([plain], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      }),
    ])
  },
  async read() {
    const data = new DataTransfer()
    try {
      if (typeof navigator.clipboard.read !== 'function') {
        data.setData('text/plain', await navigator.clipboard.readText())
        return data
      }
      for (const item of await navigator.clipboard.read()) {
        for (const type of item.types) {
          const blob = await item.getType(type)
          if (type === 'text/plain') {
            data.setData(type, await blob.text())
          } else if (type === 'text/html') {
            const { html, custom } = unpackClipboardHtml(await blob.text())
            data.setData(type, html)
            for (const [name, value] of Object.entries(custom)) {
              data.setData(name, value)
            }
          } else if (type.startsWith('image/')) {
            data.items.add(new File([blob], 'pasted', { type }))
          }
        }
      }
      return data
    } catch {
      return null
    }
  },
}

/** The element a clipboard event for the current selection is sent to. */
function selectionTarget(): Element | null {
  const selection = window.getSelection()
  const node =
    selection && selection.rangeCount > 0
      ? selection.getRangeAt(0).startContainer
      : document.activeElement
  const element = node instanceof Element ? node : (node?.parentElement ?? null)
  return element?.closest(SCOPE) ? element : null
}

/**
 * Take over copy, cut, and paste whenever the browser runs one without
 * sending its event. Returns the function that removes the listeners.
 */
export function installClipboardFallback(
  clipboard: ClipboardAccess = systemClipboard,
): () => void {
  if (typeof DataTransfer === 'undefined' || typeof ClipboardEvent === 'undefined') {
    return () => {}
  }
  // Events the browser (or anything but this module) delivered in the task
  // that is running, and when each kind was last delivered.
  const deliveredNow = new Set<string>()
  const deliveredAt: Record<string, number> = {}
  let dispatching = false
  let awaitedShortcut: { type: 'copy' | 'cut'; at: number } | null = null

  function noteDelivered(event: Event): void {
    if (dispatching) return
    deliveredAt[event.type] = performance.now()
    if (deliveredNow.has(event.type)) return
    deliveredNow.add(event.type)
    setTimeout(() => deliveredNow.delete(event.type), 0)
  }

  /** Send the event the browser withheld; true when a handler took it. */
  function dispatch(
    type: ClipboardEventType,
    data: DataTransfer,
    target: Element,
  ): boolean {
    const event = new ClipboardEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
    })
    Object.defineProperty(event, 'clipboardData', { value: data })
    dispatching = true
    try {
      return !target.dispatchEvent(event)
    } finally {
      dispatching = false
    }
  }

  function copyOrCut(type: 'copy' | 'cut'): boolean {
    const target = selectionTarget()
    if (!target) return false
    const data = new DataTransfer()
    // Nothing claimed it: what the browser did on its own stands.
    if (!dispatch(type, data, target)) return false
    void clipboard.write(data).catch(() => {})
    return true
  }

  async function paste(origin: Element): Promise<void> {
    const data = await clipboard.read()
    if (!data || data.types.length === 0) return
    const target = selectionTarget() ?? (origin.isConnected ? origin : null)
    if (target) dispatch('paste', data, target)
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
      return
    }
    if (event.repeat) return
    const key = event.key.toLowerCase()
    const type = key === 'c' ? 'copy' : key === 'x' ? 'cut' : null
    if (!type || !selectionTarget()) return
    // The browser sends the event while it handles the key, before any timer
    // runs. If the timer finds none, the browser is withholding them.
    const at = performance.now()
    awaitedShortcut = { type, at }
    setTimeout(() => {
      if (awaitedShortcut?.at !== at) return
      awaitedShortcut = null
      if ((deliveredAt[type] ?? -1) >= at) return
      // A cut the browser already made on its own left nothing selected.
      if (type === 'cut' && window.getSelection()?.isCollapsed !== false) return
      copyOrCut(type)
    }, 0)
  }

  function handleBeforeInput(event: InputEvent): void {
    if (event.inputType === 'deleteByCut') {
      // The browser is about to cut editable text by itself.
      if (deliveredNow.has('cut')) return
      awaitedShortcut = null
      if (copyOrCut('cut')) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      return
    }
    if (event.inputType !== 'insertFromPaste' || deliveredNow.has('paste')) {
      return
    }
    const target = event.target
    if (!(target instanceof Element) || !target.closest('.ProseMirror')) return
    // The editor pastes; the browser's own insertion would bypass it.
    event.preventDefault()
    event.stopImmediatePropagation()
    void paste(target)
  }

  const options = { capture: true }
  window.addEventListener('copy', noteDelivered, options)
  window.addEventListener('cut', noteDelivered, options)
  window.addEventListener('paste', noteDelivered, options)
  window.addEventListener('keydown', handleKeydown, options)
  window.addEventListener('beforeinput', handleBeforeInput, options)
  return () => {
    window.removeEventListener('copy', noteDelivered, options)
    window.removeEventListener('cut', noteDelivered, options)
    window.removeEventListener('paste', noteDelivered, options)
    window.removeEventListener('keydown', handleKeydown, options)
    window.removeEventListener('beforeinput', handleBeforeInput, options)
  }
}
