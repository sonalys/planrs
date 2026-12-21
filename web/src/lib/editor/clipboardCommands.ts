export const COPY_FAILED_WARNING = 'Could not copy to the clipboard.'

let warningHandler: ((message: string) => void) | null = null

export function setClipboardWarningHandler(
  next: ((message: string) => void) | null,
): void {
  warningHandler = next
}

export interface ClipboardData {
  readonly types: readonly string[]
  getData(type: string): string
  setData(type: string, value: string): void
  clearData(type?: string): void
}

const MARKER = 'data-planrs-clipboard'

const CUSTOM_PREFIX = 'application/x-planrs-'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function packClipboardHtml(
  html: string,
  custom: Record<string, string>,
): string {
  const entries = Object.entries(custom).filter(
    ([type, value]) => type.startsWith(CUSTOM_PREFIX) && value !== '',
  )
  if (entries.length === 0) return html
  const payload = encodeURIComponent(
    JSON.stringify(Object.fromEntries(entries)),
  )
  return `<span ${MARKER}="${payload}"></span>${html}`
}

export function unpackClipboardHtml(html: string): {
  html: string
  custom: Record<string, string>
} {
  if (!html.includes(MARKER)) return { html, custom: {} }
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
    } catch {}
    carrier.remove()
  }
  return { html: parsed.body.innerHTML, custom }
}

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

  setImage(read: () => Promise<Blob>): void {
    this.#image = read
  }

  get image(): (() => Promise<Blob>) | null {
    return this.#image
  }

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

  static fromDataTransfer(data: DataTransfer | null): ClipboardContent {
    if (!data) return new ClipboardContent()
    const content = ClipboardContent.fromWire(
      data.getData('text/plain'),
      data.getData('text/html'),
    )
    for (const type of data.types) {
      if (type.startsWith(CUSTOM_PREFIX) && content.getData(type) === '') {
        const value = data.getData(type)
        if (value !== '') content.setData(type, value)
      }
    }
    return content
  }

  writeTo(data: DataTransfer): void {
    const { plain, html } = this.wire()
    data.clearData()
    if (plain !== '' || html === '') data.setData('text/plain', plain)
    if (html !== '') data.setData('text/html', html)
  }
}

export interface CopyRequest {
  target: Element

  cut: boolean
  data: ClipboardContent
}

export interface PasteRequest {
  target: Element
  data: ClipboardContent

  plain: boolean

  event?: ClipboardEvent
}

export interface ClipboardOwner {
  order: 'outer' | 'target'

  copy?(request: CopyRequest): boolean

  paste?(request: PasteRequest): boolean
}

export interface ClipboardAccess {
  canWrite(): boolean
  write(content: ClipboardContent): Promise<void>
}

export const PASTE_CATCHER_ATTRIBUTE = 'data-planrs-paste-catcher'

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

function canWritePng(): boolean {
  return (
    typeof ClipboardItem.supports !== 'function' ||
    ClipboardItem.supports('image/png')
  )
}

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
    } catch {}
  }
  await navigator.clipboard.write([new ClipboardItem(text)])
}

let writeDenied = false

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
    .catch(() => {})
}

let buttonCopy: ClipboardContent | null = null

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
    return document.execCommand('copy') && filled
  } catch {
    return false
  } finally {
    window.removeEventListener('copy', fill, { capture: true })
    buttonCopy = null
  }
}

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

export function setClipboardAccess(next: ClipboardAccess | null): void {
  access = next ?? systemClipboard
}

export function onClipboardCommand(
  listener: (command: 'copy' | 'cut' | 'paste') => void,
): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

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

function ownersFor(target: Element): ClipboardOwner[] {
  const outer: ClipboardOwner[] = []
  const targets: ClipboardOwner[] = []
  for (
    let element: Element | null = target;
    element;
    element = element.parentElement
  ) {
    const owner = owners.get(element)
    if (!owner) continue
    if (owner.order === 'outer') outer.unshift(owner)
    else targets.push(owner)
  }
  return [...outer, ...targets]
}

function elementOf(node: EventTarget | Node | null): Element | null {
  if (node instanceof Element) return node
  return node instanceof Node ? node.parentElement : null
}

function selectionTarget(): Element | null {
  const active = elementOf(document.activeElement)
  const activeCanvas = active?.closest('[data-canvas]') ?? null
  const selection = window.getSelection()
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const anchor = elementOf(selection.getRangeAt(0).startContainer)
    if (!activeCanvas || (anchor && activeCanvas.contains(anchor))) {
      return anchor
    }
  }
  if (
    active &&
    active !== document.body &&
    active !== document.documentElement
  ) {
    return active
  }
  return elementOf(
    selection && selection.rangeCount > 0
      ? selection.getRangeAt(0).startContainer
      : document.activeElement,
  )
}

function clipboardEventTarget(raw: EventTarget | null): Element | null {
  const direct = elementOf(raw)
  const active = elementOf(document.activeElement)
  if (
    active &&
    active !== document.body &&
    active !== document.documentElement &&
    (!direct ||
      direct === document.body ||
      direct === document.documentElement ||
      (!active.contains(direct) &&
        active.closest('[data-canvas-paste], [data-map-paste]') !== null))
  ) {
    return active
  }
  return direct ?? active
}

function isField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  )
}

function isTextField(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true
  return (
    target instanceof HTMLInputElement &&
    ![
      'button',
      'checkbox',
      'color',
      'file',
      'hidden',
      'image',
      'radio',
      'range',
      'reset',
      'submit',
    ].includes(target.type)
  )
}

function insideCellEditor(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.table-cell-editor') !== null
}

function install(): () => void {
  checkWritePermission()
  let pasteDelivered = false
  let shiftHeld = false

  function announce(command: 'copy' | 'cut' | 'paste'): void {
    for (const listener of listeners) listener(command)
  }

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
      warningHandler?.(COPY_FAILED_WARNING)
      checkWritePermission()
    })
  }
  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || isField(event.target)) return
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
      return
    }
    const key = event.key.toLowerCase()
    if (key !== 'c' && key !== 'x') return
    if (insideCellEditor(event.target) || insideCellEditor(document.activeElement)) {
      if (key === 'x') event.preventDefault()
      return
    }
    const target = selectionTarget()
    if (!target) return
    if (!access.canWrite()) {
      if (target.closest('[data-canvas], [data-map]') === null) return
      const content = copy(target, key === 'x')
      if (!content) return
      event.preventDefault()
      copyThroughBrowser(content)
      return
    }
    const content = copy(target, key === 'x')
    if (!content) return
    event.preventDefault()
    write(content)
  }

  function trackShift(event: KeyboardEvent): void {
    shiftHeld = event.shiftKey
  }
  function handleCopyOrCut(event: ClipboardEvent): void {
    if (buttonCopy) return
    if (
      insideCellEditor(event.target) ||
      insideCellEditor(document.activeElement)
    ) {
      if (isTextField(event.target)) return
      if (event.type === 'cut') {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }
    if (isField(event.target)) return
    const target = clipboardEventTarget(event.target)
    const content = target ? copy(target, event.type === 'cut') : null
    if (!content) return
    event.preventDefault()
    event.stopPropagation()
    if (event.clipboardData) content.writeTo(event.clipboardData)
    else write(content)
  }

  function handlePaste(event: ClipboardEvent): void {
    pasteDelivered = true
    if (isTextField(event.target)) return
    const direct = elementOf(event.target)
    const target = clipboardEventTarget(event.target)
    if (!target) return
    const data = ClipboardContent.fromDataTransfer(event.clipboardData)
    if (paste(target, data, shiftHeld, event)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const embedded = target.closest('[data-canvas-paste], [data-map-paste]')
    if (embedded && (!direct || !embedded.contains(direct))) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  function handleBeforeInput(event: InputEvent): void {
    if (event.inputType === 'deleteByCut') {
      if (
        insideCellEditor(event.target) ||
        insideCellEditor(document.activeElement)
      ) {
        if (isTextField(event.target)) return
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (isField(event.target)) return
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
    event.stopImmediatePropagation()
    catchPaste(origin, shiftHeld)
  }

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
    for (const type of focusEvents)
      window.addEventListener(type, quiet, options)

    let done = false
    const finish = (pasted: boolean): void => {
      if (done) return
      done = true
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
