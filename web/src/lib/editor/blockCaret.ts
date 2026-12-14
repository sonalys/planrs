export const BLOCK_CARET_SELECTOR = '[data-block-end], [data-block-start]'

export function isBlockCaret(node: Node | null | undefined): boolean {
  const element = node instanceof Element ? node : (node?.parentElement ?? null)
  return element?.closest(BLOCK_CARET_SELECTOR) != null
}

const textHeights = new Map<string, number>()

function textHeightPerPixel(style: CSSStyleDeclaration): number {
  const font = `${style.fontStyle} ${style.fontWeight} 100px ${style.fontFamily}`
  const known = textHeights.get(font)
  if (known !== undefined) return known
  const box = document.createElement('div')
  box.setAttribute('aria-hidden', 'true')
  box.style.cssText =
    'position: fixed; inset: 0 auto auto 0; visibility: hidden; white-space: pre;'
  const text = document.createElement('span')
  text.style.font = font
  text.textContent = 'x'
  box.append(text)
  document.body.append(box)
  const height = text.getBoundingClientRect().height / 100
  box.remove()
  const share = height > 0 ? height : 1.15
  textHeights.set(font, share)
  return share
}

function fitBlockCaret(host: HTMLElement): void {
  const height = host.getBoundingClientRect().height
  if (height <= 0) return
  const share = textHeightPerPixel(getComputedStyle(host))
  const fontSize = `${height / share}px`
  const lineHeight = `${height}px`
  if (host.style.fontSize !== fontSize) host.style.fontSize = fontSize
  if (host.style.lineHeight !== lineHeight) host.style.lineHeight = lineHeight
}

const resizeWatches = new WeakMap<HTMLElement, () => void>()

export function showBlockCaret(host: HTMLElement): void {
  fitBlockCaret(host)
  if (typeof ResizeObserver === 'function' && !resizeWatches.has(host)) {
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(() => {
          frame = 0
          if (host.isConnected) fitBlockCaret(host)
        })
      } else {
        fitBlockCaret(host)
      }
    }
    const watch = new ResizeObserver(schedule)
    watch.observe(host)
    resizeWatches.set(host, () => {
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
        frame = 0
      }
      watch.disconnect()
    })
  }
  const selection = window.getSelection()
  if (!selection) return
  if (
    selection.rangeCount > 0 &&
    selection.isCollapsed &&
    host.contains(selection.anchorNode)
  ) {
    return
  }
  selection.collapse(host, 0)
}

export function hideBlockCaret(host: HTMLElement): void {
  resizeWatches.get(host)?.()
  resizeWatches.delete(host)
  const selection = window.getSelection()
  if (
    selection &&
    selection.rangeCount > 0 &&
    host.contains(selection.anchorNode)
  ) {
    selection.removeAllRanges()
  }
}

export function refuseBlockCaretInput(event: InputEvent): void {
  event.preventDefault()
}

export function clearBlockCaret(host: HTMLElement, event: Event): void {
  if ((event as InputEvent).isComposing) return
  if (!host.firstChild) return
  host.replaceChildren()
  if (document.activeElement === host) window.getSelection()?.collapse(host, 0)
}
