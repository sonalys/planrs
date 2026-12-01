/**
 * Copy, cut, and paste as commands (FR-SECTION-064, DR-0025).
 *
 * Parts of the page that own a selection register as clipboard owners. A
 * command asks them, outermost first, to fill or take a `ClipboardContent`;
 * the first that answers `true` has handled it. Owners never see a browser
 * event, so the same code serves every way a command can start:
 *
 * - the copy and cut shortcuts, written to the clipboard through the
 *   asynchronous Clipboard API;
 * - the browser's `copy`, `cut`, and `paste` events (its menus, and paste by
 *   shortcut), where the browser delivers them;
 * - `beforeinput`, with which a browser that withholds those events (Firefox
 *   with `dom.event.clipboardevents.enabled` off) still announces its own cut
 *   and paste of editable text.
 *
 * On the clipboard there is one format: plain text, and HTML that carries the
 * app's own formats in an attribute. It is the only carrier that survives the
 * event clipboard and the asynchronous one in every browser.
 */

/** What an owner reads and writes; `DataTransfer` satisfies it too. */
export interface ClipboardData {
  readonly types: readonly string[]
  getData(type: string): string
  setData(type: string, value: string): void
  clearData(type?: string): void
}

const MARKER = 'data-planrs-clipboard'
/** Only the app's own formats are packed into, or taken out of, the HTML. */
const CUSTOM_PREFIX = 'application/x-planrs-'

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

/** The content of one copy, cut, or paste, by format. */
export class ClipboardContent implements ClipboardData {
  #values = new Map<string, string>()

  get types(): readonly string[] {
    return [...this.#values.keys()]
  }

  getData(type: string): string {
    return this.#values.get(type) ?? ''
  }

  setData(type: string, value: string): void {
    this.#values.set(type, value)
  }

  clearData(type?: string): void {
    if (type === undefined) this.#values.clear()
    else this.#values.delete(type)
  }

  /** The two formats that go on the clipboard. */
  wire(): { plain: string; html: string } {
    const plain = this.getData('text/plain')
    const custom: Record<string, string> = {}
    for (const [type, value] of this.#values) {
      if (type.startsWith(CUSTOM_PREFIX)) custom[type] = value
    }
    const copied = this.getData('text/html')
    const html = packClipboardHtml(
      copied !== '' || Object.keys(custom).length === 0
        ? copied
        : escapeHtml(plain).replaceAll('\n', '<br>'),
      custom,
    )
    return { plain, html }
  }

  /** Content read from the clipboard as plain text and HTML. */
  static fromWire(plain: string, html: string): ClipboardContent {
    const content = new ClipboardContent()
    if (plain !== '') content.setData('text/plain', plain)
    if (html !== '') {
      const unpacked = unpackClipboardHtml(html)
      if (unpacked.html !== '') content.setData('text/html', unpacked.html)
      for (const [type, value] of Object.entries(unpacked.custom)) {
        content.setData(type, value)
      }
    }
    return content
  }

  /** Content of a clipboard event. */
  static fromDataTransfer(data: DataTransfer | null): ClipboardContent {
    if (!data) return new ClipboardContent()
    const content = ClipboardContent.fromWire(
      data.getData('text/plain'),
      data.getData('text/html'),
    )
    // A copy made before this format existed carries the formats themselves.
    for (const type of data.types) {
      if (type.startsWith(CUSTOM_PREFIX) && content.getData(type) === '') {
        const value = data.getData(type)
        if (value !== '') content.setData(type, value)
      }
    }
    return content
  }

  /** Put this content on a clipboard event. */
  writeTo(data: DataTransfer): void {
    const { plain, html } = this.wire()
    data.clearData()
    data.setData('text/plain', plain)
    if (html !== '') data.setData('text/html', html)
  }
}

export interface CopyRequest {
  /** The element the selection starts in. */
  target: Element
  /** A cut: the owner also removes what it put in `data`. */
  cut: boolean
  data: ClipboardContent
}

export interface PasteRequest {
  /** The element the caret is in. */
  target: Element
  data: ClipboardContent
  /** Paste as plain text. */
  plain: boolean
  /** The browser's own event, when the paste came with one. */
  event?: ClipboardEvent
}

/** A part of the page that owns copy, cut, or paste for selections in it. */
export interface ClipboardOwner {
  /**
   * `outer` owners are asked first, outermost first, and may take a selection
   * before the editor inside sees it. A `target` owner is the editor itself;
   * only the innermost one around the selection is asked.
   */
  order: 'outer' | 'target'
  /** Fill `data` from the selection. True when this owner has handled it. */
  copy?(request: CopyRequest): boolean
  /** Insert `data` at the caret. True when this owner has handled it. */
  paste?(request: PasteRequest): boolean
}

/** Where commands read and write: the system clipboard, or a test's. */
export interface ClipboardAccess {
  /** Whether a shortcut may be answered through `write`. */
  canWrite(): boolean
  write(content: ClipboardContent): Promise<void>
  /** Null when the clipboard cannot be read or the reader was dismissed. */
  read(): Promise<ClipboardContent | null>
}

const systemClipboard: ClipboardAccess = {
  canWrite() {
    return (
      typeof ClipboardItem !== 'undefined' &&
      typeof navigator.clipboard?.write === 'function'
    )
  },
  async write(content) {
    const { plain, html } = content.wire()
    if (html === '') {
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
    try {
      if (typeof navigator.clipboard.read !== 'function') {
        return ClipboardContent.fromWire(
          await navigator.clipboard.readText(),
          '',
        )
      }
      let plain = ''
      let html = ''
      for (const item of await navigator.clipboard.read()) {
        if (item.types.includes('text/plain')) {
          plain ||= await (await item.getType('text/plain')).text()
        }
        if (item.types.includes('text/html')) {
          html ||= await (await item.getType('text/html')).text()
        }
      }
      return ClipboardContent.fromWire(plain, html)
    } catch {
      return null
    }
  },
}

const owners = new Map<Element, ClipboardOwner>()
const listeners = new Set<(command: 'copy' | 'cut' | 'paste') => void>()
let access: ClipboardAccess = systemClipboard
let uninstall: (() => void) | null = null

/** Read and write somewhere else than the system clipboard (tests). */
export function setClipboardAccess(next: ClipboardAccess | null): void {
  access = next ?? systemClipboard
}

/** Be told when a command starts, before any owner is asked. */
export function onClipboardCommand(
  listener: (command: 'copy' | 'cut' | 'paste') => void,
): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Make `element` an owner of the selections inside it. */
export function registerClipboardOwner(
  element: Element,
  owner: ClipboardOwner,
): () => void {
  owners.set(element, owner)
  uninstall ??= install()
  return () => {
    if (owners.get(element) === owner) owners.delete(element)
    if (owners.size === 0) {
      uninstall?.()
      uninstall = null
    }
  }
}

/** The owners to ask about `target`, in the order they are asked. */
function ownersFor(target: Element): ClipboardOwner[] {
  const outer: ClipboardOwner[] = []
  let innermost: ClipboardOwner | null = null
  for (
    let element: Element | null = target;
    element;
    element = element.parentElement
  ) {
    const owner = owners.get(element)
    if (!owner) continue
    if (owner.order === 'outer') outer.unshift(owner)
    else innermost ??= owner
  }
  return innermost ? [...outer, innermost] : outer
}

function elementOf(node: EventTarget | Node | null): Element | null {
  if (node instanceof Element) return node
  return node instanceof Node ? node.parentElement : null
}

/** The element a clipboard command for the current selection applies to. */
function selectionTarget(): Element | null {
  const selection = window.getSelection()
  return elementOf(
    selection && selection.rangeCount > 0
      ? selection.getRangeAt(0).startContainer
      : document.activeElement,
  )
}

function isField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
  )
}

function install(): () => void {
  // Whether this browser has delivered a paste event. One that has would
  // have delivered it before it announces its own paste.
  let pasteDelivered = false
  let shiftHeld = false

  function announce(command: 'copy' | 'cut' | 'paste'): void {
    for (const listener of listeners) listener(command)
  }

  /** Ask the owners to copy or cut; the content when one of them did. */
  function copy(target: Element, cut: boolean): ClipboardContent | null {
    const chain = ownersFor(target)
    if (chain.length === 0) return null
    announce(cut ? 'cut' : 'copy')
    const data = new ClipboardContent()
    return chain.some((owner) => owner.copy?.({ target, cut, data }) === true)
      ? data
      : null
  }

  function paste(
    target: Element,
    data: ClipboardContent,
    plain: boolean,
    event?: ClipboardEvent,
  ): boolean {
    const chain = ownersFor(target)
    if (chain.length === 0) return false
    announce('paste')
    return chain.some(
      (owner) => owner.paste?.({ target, data, plain, event }) === true,
    )
  }

  function write(content: ClipboardContent): void {
    void access.write(content).catch((error: unknown) => {
      console.warn('Could not write to the clipboard', error)
    })
  }

  // The copy and cut shortcuts. This runs where the browser's own handling
  // would: after every other key handler, and only if none of them took the
  // key. With no way to write the clipboard, the browser's event does the job.
  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || isField(event.target)) return
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
      return
    }
    const key = event.key.toLowerCase()
    if ((key !== 'c' && key !== 'x') || !access.canWrite()) return
    const target = selectionTarget()
    const content = target ? copy(target, key === 'x') : null
    // Nothing here owns the selection: the browser copies it.
    if (!content) return
    event.preventDefault()
    write(content)
  }

  function trackShift(event: KeyboardEvent): void {
    shiftHeld = event.shiftKey
  }

  // Copy and cut from the browser's menus, and the shortcuts where the
  // clipboard cannot be written directly.
  function handleCopyOrCut(event: ClipboardEvent): void {
    const target = elementOf(event.target)
    const content = target ? copy(target, event.type === 'cut') : null
    if (!content) return
    event.preventDefault()
    event.stopPropagation()
    if (event.clipboardData) content.writeTo(event.clipboardData)
    else write(content)
  }

  function handlePaste(event: ClipboardEvent): void {
    pasteDelivered = true
    const target = elementOf(event.target)
    if (!target) return
    const data = ClipboardContent.fromDataTransfer(event.clipboardData)
    if (paste(target, data, shiftHeld, event)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  // A browser that withholds clipboard events still announces its own cut
  // and paste of editable text, and lets the page call them off.
  function handleBeforeInput(event: InputEvent): void {
    if (event.inputType === 'deleteByCut') {
      const target = selectionTarget()
      const content = target ? copy(target, true) : null
      if (!content) return
      event.preventDefault()
      event.stopImmediatePropagation()
      write(content)
      return
    }
    if (event.inputType !== 'insertFromPaste' || pasteDelivered) return
    const origin = elementOf(event.target)
    if (
      !origin ||
      isField(origin) ||
      !ownersFor(origin).some((owner) => owner.paste)
    ) {
      return
    }
    // The owner pastes once the clipboard is read; the browser's own
    // insertion would bypass it.
    event.preventDefault()
    event.stopImmediatePropagation()
    const plain = shiftHeld
    void access.read().then((data) => {
      if (!data || data.types.length === 0) return
      const target = selectionTarget() ?? origin
      if (target.isConnected) paste(target, data, plain)
    })
  }

  const capture = { capture: true }
  window.addEventListener('keydown', handleKeydown)
  window.addEventListener('keydown', trackShift, capture)
  window.addEventListener('keyup', trackShift, capture)
  window.addEventListener('copy', handleCopyOrCut, capture)
  window.addEventListener('cut', handleCopyOrCut, capture)
  window.addEventListener('paste', handlePaste, capture)
  window.addEventListener('beforeinput', handleBeforeInput, capture)
  return () => {
    window.removeEventListener('keydown', handleKeydown)
    window.removeEventListener('keydown', trackShift, capture)
    window.removeEventListener('keyup', trackShift, capture)
    window.removeEventListener('copy', handleCopyOrCut, capture)
    window.removeEventListener('cut', handleCopyOrCut, capture)
    window.removeEventListener('paste', handlePaste, capture)
    window.removeEventListener('beforeinput', handleBeforeInput, capture)
  }
}
