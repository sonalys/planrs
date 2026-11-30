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

/**
 * Shows a `<dialog>` as a native modal for as long as it is mounted.
 *
 * The browser keeps focus inside the dialog, makes the rest of the page inert,
 * and reports Escape, the back gesture, and a click outside as one `cancel`
 * event. The owner decides whether that request closes the dialog, so `cancel`
 * is forwarded to `onclose` instead of closing the element here.
 */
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
      // `cancel` also bubbles from controls inside the dialog, such as a
      // dismissed file picker.
      if (event.target !== node) return
      event.preventDefault()
      requestClose()
    },
    { signal },
  )
  node.addEventListener(
    'close',
    () => {
      // A repeated Escape without a user gesture closes the element without a
      // cancelable request. Ask the owner, and reopen if it kept the dialog.
      requestClose()
      void tick().then(() => {
        if (node.isConnected && !node.open) node.showModal()
      })
    },
    { signal },
  )

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    // Browsers without `closedby` do not dismiss on an outside click. Compare
    // the pointer position, not the event target: the dialog is also the target
    // for its own padding. Require the press and the release outside so a text
    // selection that ends on the backdrop does not dismiss.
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
      // The browser only returns focus when the element is closed. Unmounting
      // removes it while open, which leaves focus on the document body.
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
