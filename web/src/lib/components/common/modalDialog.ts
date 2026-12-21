import { tick } from 'svelte'
import {
  createTouchReleaseGuard,
  readActiveTouchPointerIds,
} from '@/lib/utils/activeTouchPointers'
import {
  popOverlayHistory,
  pushOverlayHistory,
} from '@/lib/navigation/overlayHistory'
import { closeAllFloatingMenus } from '@/lib/utils/floatingMenus'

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
  closeAllFloatingMenus()
  const overlayToken = pushOverlayHistory(() => requestClose())
  const rawOpener = document.activeElement
  const opener =
    rawOpener instanceof HTMLElement &&
    rawOpener !== document.body &&
    rawOpener.getAttribute('aria-haspopup') !== 'menu' &&
    rawOpener.closest('[data-floating-menu-root]') === null
      ? rawOpener
      : null
  const listeners = new AbortController()
  const { signal } = listeners

  const openingTouchIds = readActiveTouchPointerIds()
  const openedDuringTouch = openingTouchIds.size > 0
  node.setAttribute('closedby', openedDuringTouch ? 'closerequest' : 'any')
  node.showModal()

  const touchReleaseGuard = createTouchReleaseGuard(openingTouchIds, {
    onAllReleased: () => {
      if (node.isConnected) {
        node.setAttribute('closedby', 'any')
      }
    },
  })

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
      popOverlayHistory(overlayToken)
      touchReleaseGuard.clear(false)
      listeners.abort()
      const active = document.activeElement
      if (
        node.dataset.skipRestoreFocus !== 'true' &&
        opener instanceof HTMLElement &&
        opener.isConnected &&
        opener !== node &&
        !node.contains(opener) &&
        !opener.closest('[inert]') &&
        (active === null || active === document.body)
      ) {
        opener.focus({ preventScroll: true })
      }
    },
  }
}
