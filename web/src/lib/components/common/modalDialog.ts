import { tick } from 'svelte'

function isOutside(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

export function modalDialog(
  node: HTMLDialogElement,
  onclose: () => void,
): { update: (next: () => void) => void; destroy: () => void } {
  let requestClose = onclose
  const opener = document.activeElement
  const listeners = new AbortController()
  const { signal } = listeners

  node.setAttribute('closedby', 'any')
  node.showModal()

  node.addEventListener(
    'cancel',
    (event) => {
      if (event.target !== node) return
      event.preventDefault()
      requestClose()
    },
    { signal },
  )
  node.addEventListener(
    'close',
    () => {
      requestClose()
      void tick().then(() => {
        if (node.isConnected && !node.open) node.showModal()
      })
    },
    { signal },
  )

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false
    node.addEventListener(
      'pointerdown',
      (event) => {
        pressedOutside = event.target === node && isOutside(event, node)
      },
      { signal },
    )
    node.addEventListener(
      'pointerup',
      (event) => {
        if (pressedOutside && event.target === node && isOutside(event, node)) {
          requestClose()
        }
        pressedOutside = false
      },
      { signal },
    )
  }

  return {
    update(next) {
      requestClose = next
    },
    destroy() {
      listeners.abort()
      const active = document.activeElement
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        (active === null || active === document.body)
      ) {
        opener.focus()
      }
    },
  }
}
