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
 *   and paste of editable text. Such a paste is caught: the browser pastes
 *   into an element kept for that, and the owners get what landed there. The
 *   clipboard is never read, which such a browser answers with a prompt of
 *   its own for anything another program copied.
 *
 * On the clipboard there is one format: plain text, and HTML that carries the
 * app's own formats in an attribute. It is the only carrier that survives the
 * event clipboard and the asynchronous one in every browser.
 */

/** Shown when a copy or cut could not write the clipboard at all. */
export const COPY_FAILED_WARNING = 'Could not copy to the clipboard.'

let warningHandler: ((message: string) => void) | null = null

/** Register how clipboard write warnings are surfaced to the member. */
export function setClipboardWarningHandler(
  next: ((message: string) => void) | null,
): void {
  warningHandler = next
}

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
  #image: (() => Promise<Blob>) | null = null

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
    if (type === undefined) {
      this.#values.clear()
      this.#image = null
    } else {
      this.#values.delete(type)
    }
  }

  /**
   * FR-IMAGE-025: an image that goes on the clipboard as `image/png` next to
   * the text and HTML, where the clipboard can be written directly. `read`
   * gives the image's bytes in any format, from bytes the device already has
   * (never a download: the write must finish while the key press still
   * counts as the member's); it is called only then.
   */
  setImage(read: () => Promise<Blob>): void {
    this.#image = read
  }

  get image(): (() => Promise<Blob>) | null {
    return this.#image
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

  /**
   * Put this content on a clipboard event. No empty text goes with it: a
   * lone image block copies as its HTML only (DR-0046).
   */
  writeTo(data: DataTransfer): void {
    const { plain, html } = this.wire()
    data.clearData()
    if (plain !== '' || html === '') data.setData('text/plain', plain)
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

/** Where commands write: the system clipboard, or a test's. */
export interface ClipboardAccess {
  /** Whether a shortcut may be answered through `write`. */
  canWrite(): boolean
  write(content: ClipboardContent): Promise<void>
}

/** Marks the element a paste the browser makes on its own is caught in. */
export const PASTE_CATCHER_ATTRIBUTE = 'data-planrs-paste-catcher'

/** An image as PNG: a PNG as it is, anything else drawn again as one. */
export async function pngImage(image: Blob): Promise<Blob> {
  if (image.type === 'image/png') return image
  const bitmap = await createImageBitmap(image)
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('No 2D canvas to draw the image on')
    context.drawImage(bitmap, 0, 0)
    return await canvas.convertToBlob({ type: 'image/png' })
  } finally {
    bitmap.close()
  }
}

/** Whether this browser lets a page put a PNG on the clipboard. */
function canWritePng(): boolean {
  return (
    typeof ClipboardItem.supports !== 'function' ||
    ClipboardItem.supports('image/png')
  )
}

/**
 * Write `content` to the system clipboard. The item is made before anything
 * is awaited, inside the key's user activation; an image is a promise in it,
 * read and converted while the clipboard waits (FR-IMAGE-025). When the image
 * cannot be read or converted, the text and HTML are written without it, so
 * the app's own formats still go.
 */
export async function writeSystemClipboard(
  content: ClipboardContent,
): Promise<void> {
  const { plain, html } = content.wire()
  const read = content.image
  if (html === '' && !read) {
    await navigator.clipboard.writeText(plain)
    return
  }
  const text: Record<string, Blob> = {
    'text/html': new Blob([html], { type: 'text/html' }),
  }
  // Text next to an image makes other applications, and this one
  // (FR-IMAGE-002), paste the text instead of the image.
  if (plain !== '' || !read) {
    text['text/plain'] = new Blob([plain], { type: 'text/plain' })
  }
  if (read && canWritePng()) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          ...text,
          'image/png': read().then(pngImage),
        }),
      ])
      return
    } catch {
      // The image could not be read or converted: write the rest.
    }
  }
  await navigator.clipboard.write([new ClipboardItem(text)])
}

/**
 * FR-SECTION-088: the browser has said this page may not write the
 * clipboard (an embedding app, or the member, refused it). Such a browser
 * still copies on its own and lets the page fill its `copy` event, so the
 * shortcuts are left to it.
 */
let writeDenied = false

/** Learn, and keep learning, whether writing the clipboard is refused. */
function checkWritePermission(): void {
  const permissions = globalThis.navigator?.permissions
  if (typeof permissions?.query !== 'function') return
  permissions
    .query({ name: 'clipboard-write' as PermissionName })
    .then((status) => {
      writeDenied = status.state === 'denied'
      status.onchange = () => {
        writeDenied = status.state === 'denied'
      }
    })
    .catch(() => {
      // A browser that does not name this permission lets the write decide.
    })
}

/** Content a button copies through the browser's own copy (`copyContent`). */
let buttonCopy: ClipboardContent | null = null

/**
 * Copy `content` through a copy the browser makes now, inside the click
 * that asked for it, for a browser that refuses the page the clipboard.
 */
function copyThroughBrowser(content: ClipboardContent): boolean {
  let filled = false
  const fill = (event: ClipboardEvent): void => {
    if (!event.clipboardData) return
    content.writeTo(event.clipboardData)
    event.preventDefault()
    event.stopImmediatePropagation()
    filled = true
  }
  buttonCopy = content
  window.addEventListener('copy', fill, { capture: true })
  try {
    // The one way left to write the clipboard here; it must run within the
    // click, before anything is awaited.
    return document.execCommand('copy') && filled
  } catch {
    return false
  } finally {
    window.removeEventListener('copy', fill, { capture: true })
    buttonCopy = null
  }
}

/**
 * FR-LINK-047, FR-SECTION-088: copy `content` for a button: through the
 * clipboard API where the page may write the clipboard, else through a copy
 * the browser makes for the click. Resolves to whether it was copied.
 */
export async function copyContent(content: ClipboardContent): Promise<boolean> {
  if (!access.canWrite()) return copyThroughBrowser(content)
  try {
    await access.write(content)
    return true
  } catch {
    checkWritePermission()
    return copyThroughBrowser(content)
  }
}

const systemClipboard: ClipboardAccess = {
  canWrite() {
    return (
      !writeDenied &&
      typeof ClipboardItem !== 'undefined' &&
      typeof navigator.clipboard?.write === 'function'
    )
  },
  write: writeSystemClipboard,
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
  checkWritePermission()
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
      // FR-IMAGE-025: nothing was copied, not even without the image; the
      // member is told, not only the console.
      console.warn('Could not write to the clipboard', error)
      warningHandler?.(COPY_FAILED_WARNING)
      // FR-SECTION-088: a refusal may be for good; the next shortcut is
      // left to the browser if it is.
      checkWritePermission()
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
    // A button's copy fills this event itself (`copyContent`).
    if (buttonCopy) return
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
      origin.closest(`[${PASTE_CATCHER_ATTRIBUTE}]`) ||
      !ownersFor(origin).some((owner) => owner.paste)
    ) {
      return
    }
    // The browser pastes next, at the selection. No other handler may call
    // that off or take it for typing: it is on its way to the catcher.
    event.stopImmediatePropagation()
    catchPaste(origin, shiftHeld)
  }

  /**
   * Have the paste the browser is about to make land in an element of our
   * own, then give what landed there to the owners.
   *
   * This browser lets the page neither see a paste event nor read what it
   * pastes; reading the clipboard instead makes it ask the reader first, for
   * anything another program copied. What it pastes is in the document all
   * the same, so it is taken from there. Focus and selection go to the
   * catcher and back within this one task, and nothing else on the page is
   * told: for the editor that holds the caret, the paste never left.
   */
  function catchPaste(origin: Element, plain: boolean): void {
    const selection = window.getSelection()
    const host =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    if (!selection || !host) return
    const ranges = Array.from({ length: selection.rangeCount }, (_, index) =>
      selection.getRangeAt(index).cloneRange(),
    )
    const catcher = document.createElement('div')
    catcher.setAttribute(PASTE_CATCHER_ATTRIBUTE, '')
    catcher.setAttribute('aria-hidden', 'true')
    catcher.contentEditable = 'true'
    catcher.style.cssText =
      'position:fixed;left:-10000px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;white-space:pre-wrap'
    document.body.append(catcher)

    const quiet = (event: Event): void => {
      if (event.target === catcher || event.target === host) {
        event.stopImmediatePropagation()
      }
    }
    const focusEvents = ['blur', 'focus', 'focusin', 'focusout'] as const
    const options = { capture: true }
    for (const type of focusEvents) window.addEventListener(type, quiet, options)

    let done = false
    const finish = (pasted: boolean): void => {
      if (done) return
      done = true
      // Plain text arrives as text and line breaks; anything else is HTML.
      const rich = catcher.querySelector('*:not(br)') !== null
      const html = rich ? catcher.innerHTML : ''
      const text = rich
        ? (catcher.textContent ?? '')
        : Array.from(catcher.childNodes, (node) =>
            node instanceof HTMLBRElement ? '\n' : (node.textContent ?? ''),
          ).join('')
      catcher.remove()
      host.focus({ preventScroll: true })
      selection.removeAllRanges()
      for (const range of ranges) selection.addRange(range)
      for (const type of focusEvents) {
        window.removeEventListener(type, quiet, options)
      }
      if (!pasted) return
      const data = ClipboardContent.fromWire(text, html)
      if (data.types.length === 0) return
      const target = selectionTarget() ?? origin
      if (target.isConnected) paste(target, data, plain)
    }
    catcher.addEventListener('input', () => finish(true), { once: true })
    catcher.focus({ preventScroll: true })
    selection.selectAllChildren(catcher)
    // An empty clipboard pastes nothing, and nothing is announced again.
    setTimeout(() => finish(false), 0)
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
