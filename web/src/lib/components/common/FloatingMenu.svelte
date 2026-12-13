<script lang="ts" module>
  export type FloatingCloseReason =
    | 'escape'
    | 'outside'
    | 'blur'
    | 'tab'
    | 'programmatic'

  // Stack of currently open FloatingMenu instances (topmost last) so Escape
  // always unwinds strictly one floating layer at a time (DR-0106).
  const openMenuStack: symbol[] = []

  // Guard against native `popover="auto"` light-dismiss + trigger `onclick`
  // immediately reopening a button-toggled menu when clicking its own trigger.
  const suppressedAnchorClicks = new WeakMap<HTMLElement, number>()

  export function suppressNextTriggerClick(anchor: HTMLElement): void {
    const expiresAt = Date.now() + 350
    suppressedAnchorClicks.set(anchor, expiresAt)
    const blockClick = (event: MouseEvent) => {
      const deadline = suppressedAnchorClicks.get(anchor)
      window.removeEventListener('click', blockClick, true)
      if (!deadline || Date.now() > deadline) {
        suppressedAnchorClicks.delete(anchor)
        return
      }
      if (event.target instanceof Node && anchor.contains(event.target)) {
        suppressedAnchorClicks.delete(anchor)
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener('click', blockClick, true)
    setTimeout(() => {
      window.removeEventListener('click', blockClick, true)
      if (suppressedAnchorClicks.get(anchor) === expiresAt) {
        suppressedAnchorClicks.delete(anchor)
      }
    }, 400)
  }

  function supportsPopover(): boolean {
    return (
      typeof HTMLElement !== 'undefined' &&
      typeof HTMLElement.prototype.showPopover === 'function'
    )
  }

  function supportsAnchor(): boolean {
    return (
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('position-area: block-end')
    )
  }

  const SUPPORTS_FOCUSGROUP =
    typeof HTMLElement !== 'undefined' &&
    'focusGroup' in HTMLElement.prototype

  // FR-ASSISTIVE-024: Track in-flight secondary pointer presses (right click or
  // macOS Ctrl+click). On Linux/macOS, `contextmenu` fires between `pointerdown`
  // and `pointerup`; calling `showPopover()` on a `popover="auto"` menu before
  // `pointerup` causes the browser's light-dismiss handler to close the menu on
  // button release (modern-web-guidance `context-menu` guide).
  let secondaryTrackingInstalled = false
  let activeSecondaryPointerId: number | null = null
  const secondaryReleaseCallbacks = new Set<() => void>()

  function flushSecondaryRelease(): void {
    activeSecondaryPointerId = null
    if (secondaryReleaseCallbacks.size === 0) return
    const callbacks = [...secondaryReleaseCallbacks]
    secondaryReleaseCallbacks.clear()
    // Defer one macrotask so the browser's `pointerup` default light-dismiss
    // handler finishes before `showPopover()` promotes the popover.
    setTimeout(() => {
      for (const callback of callbacks) callback()
    }, 0)
  }

  function ensureSecondaryPointerTracking(): void {
    if (secondaryTrackingInstalled || typeof window === 'undefined') return
    secondaryTrackingInstalled = true
    window.addEventListener(
      'pointerdown',
      (event: PointerEvent) => {
        if (event.button === 2 || (event.button === 0 && event.ctrlKey)) {
          activeSecondaryPointerId = event.pointerId
        } else if (
          activeSecondaryPointerId !== null &&
          (event.buttons & 2) === 0 &&
          !event.ctrlKey
        ) {
          activeSecondaryPointerId = null
        }
      },
      true,
    )
    const onRelease = (event: PointerEvent) => {
      if (
        activeSecondaryPointerId !== null &&
        (event.pointerId === activeSecondaryPointerId || event.button === 2)
      ) {
        flushSecondaryRelease()
      }
    }
    window.addEventListener('pointerup', onRelease, true)
    window.addEventListener('pointercancel', onRelease, true)
    window.addEventListener(
      'pointermove',
      (event: PointerEvent) => {
        if (
          activeSecondaryPointerId !== null &&
          (event.buttons & 2) === 0 &&
          !((event.buttons & 1) !== 0 && event.ctrlKey)
        ) {
          flushSecondaryRelease()
        }
      },
      true,
    )
    // Native browser context menu swallows `pointerup`; clear state when no
    // app listener prevented the default menu so future keyboard opens stay instant.
    window.addEventListener('contextmenu', (event: MouseEvent) => {
      if (!event.defaultPrevented && activeSecondaryPointerId !== null) {
        flushSecondaryRelease()
      }
    })
    window.addEventListener(
      'keydown',
      (event: KeyboardEvent) => {
        if (
          activeSecondaryPointerId !== null &&
          event.key !== 'Control' &&
          secondaryReleaseCallbacks.size === 0
        ) {
          activeSecondaryPointerId = null
        }
      },
      true,
    )
    window.addEventListener('blur', () => {
      if (activeSecondaryPointerId !== null) flushSecondaryRelease()
    })
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden && activeSecondaryPointerId !== null) {
          flushSecondaryRelease()
        }
      })
    }
  }

  ensureSecondaryPointerTracking()
</script>

<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from 'svelte'
  import {
    positionFloatingPanel,
    positionFloatingPoint,
    positionFloatingRect,
    type FloatingPanelHandle,
    type FloatingPlacement,
    type FloatingPoint,
  } from '@/lib/utils/floatingPanel'

  /**
   * Canonical floating menu and anchored popover component (DR-0106,
   * FR-ASSISTIVE-023). Provides:
   * - Top-layer promotion via native `popover="auto"` (with fixed fallback).
   * - CSS Anchor Positioning gated behind `@supports (position-area: block-end)`
   *   plus viewport/topbar-aware `positionFloatingPanel` / `positionFloatingPoint`
   *   JS fallback for unsupported browsers, custom `bounds`, and jsdom.
   * - Unified dismissal on blur (`focusout` + document `focusin`), outside
   *   press, single-layer `Escape` with focus restoration, and `Tab` in menu mode.
   * - Unified `focusgroup="menu nomemory"` + arrow/Home/End keyboard navigation
   *   and mouse hover-focus synchronization in `mode="menu"`.
   * - Uniform `--popover-*` themed surface tokens.
   */
  interface Props {
    /** Anchor element (or getter) to tether to. */
    anchor?: HTMLElement | null | (() => HTMLElement | null)
    /** CSS selector for the anchor element when not held by ref. */
    anchorSelector?: string
    /** Pre-measured anchor rectangle (forces JS viewport/bounds positioning). */
    anchorRect?: Pick<
      DOMRect,
      'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'
    > | null
    /** Viewport coordinates for cursor/point-anchored menus. */
    point?: FloatingPoint | null
    /** Preferred placement relative to anchor/point. Default: 'bottom-start'. */
    placement?: FloatingPlacement
    /**
     * 'menu' (default): menu semantics, ArrowUp/Down/Home/End wrapping, hover
     * focus sync, and Tab-to-close returning focus to the anchor.
     * 'panel' | 'dialog' | 'group' | 'listbox': keeps uniform top-layer,
     * anchoring, blur/outside/Escape dismissal, and surface styling without
     * hijacking arrow keys or Tab inside embedded forms/controls.
     */
    mode?: 'menu' | 'panel' | 'dialog' | 'group' | 'listbox'
    /** Initial focus target on mount. Default: 'container' for menu, 'none' otherwise. */
    initialFocus?: 'first' | 'container' | 'none'
    /** When to restore focus to opener/anchor on close. Default: 'escape'. */
    restoreFocus?: 'escape' | 'always' | 'none'
    /** Explicit element to restore focus to (defaults to resolved anchor). */
    returnFocusTo?: HTMLElement | null | (() => HTMLElement | null)
    /** Close when focus moves outside menu, anchor, and keepFocus. Default: true. */
    closeOnBlur?: boolean
    /** Close when pressing outside menu, anchor, and keepFocus. Default: true. */
    closeOnOutsidePress?: boolean
    /** Close on Escape (single layer, stopPropagation). Default: true. */
    closeOnEscape?: boolean
    /** Extra elements or CSS selectors whose press/focus will not dismiss. */
    keepFocus?: readonly (HTMLElement | string | null | undefined)[]
    /** Width strategy for JS positioning & CSS anchor sizing. Default: 'auto'. */
    width?: 'auto' | 'anchor' | 'panel'
    minWidth?: number
    gap?: number
    margin?: number
    avoidTopbar?: boolean
    /** Optional custom clamp bounds (forces JS positioning inside bounds). */
    bounds?: () => DOMRect | null
    /** Optional header title inside the menu. */
    title?: string
    id?: string
    class?: string
    ariaLabel?: string
    ariaLabelledBy?: string
    ariaDescribedBy?: string
    /** Native popover mode when supported. Default: 'auto'. */
    popoverMode?: 'auto' | 'manual'
    /** Enable top-layer promotion when browser supports Popover API. Default: true. */
    topLayer?: boolean
    /** Prevent browser contextmenu from opening over the menu itself. Default: false. */
    blockContextMenu?: boolean
    /** Optional ref callback exposing the mounted root element. */
    element?: HTMLDivElement | null
    /**
     * Controlled open state for menus that must remain mounted while closed
     * (e.g. native `popovertarget` triggers or popovers holding form inputs).
     * Defaults to `true` for conditionally rendered `{#if open}<FloatingMenu>` usage.
     */
    open?: boolean
    /** Fired when a native `popovertarget` toggle opens a controlled menu. */
    onopen?: () => void
    onclose: (reason: FloatingCloseReason) => void
    children: Snippet
  }

  let {
    anchor = null,
    anchorSelector,
    anchorRect = null,
    point = null,
    placement = 'bottom-start',
    mode = 'menu',
    initialFocus,
    restoreFocus = 'escape',
    returnFocusTo = null,
    closeOnBlur = true,
    closeOnOutsidePress = true,
    closeOnEscape = true,
    keepFocus = [],
    width = 'auto',
    minWidth,
    gap = 4,
    margin = 8,
    avoidTopbar = true,
    bounds,
    title = '',
    id,
    class: className = '',
    ariaLabel,
    ariaLabelledBy,
    ariaDescribedBy,
    popoverMode = 'auto',
    topLayer = true,
    blockContextMenu = false,
    element = $bindable<HTMLDivElement | null>(null),
    open,
    onopen,
    onclose,
    children,
  }: Props = $props()

  const uid = $props.id()
  const stackToken = Symbol('floating-menu')
  const anchorCssName = `--fm-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}`

  let menuEl = $state<HTMLDivElement | null>(null)
  let menuGroupEl = $state<HTMLDivElement | null>(null)
  let pointAnchorEl = $state<HTMLSpanElement | null>(null)
  let isActive = false
  let openedByNativeToggle = false
  let readyForFocusClose = false
  let jsPlacement: FloatingPanelHandle | null = null
  let anchoredElement: HTMLElement | null = null
  let prevAnchorCssName: string | null = null

  const isControlled = $derived(open !== undefined)
  const isOpen = $derived(open ?? true)
  const usePopover = $derived(topLayer && supportsPopover())
  const effectiveInitialFocus = $derived(
    initialFocus ?? (mode === 'menu' ? 'container' : 'none'),
  )

  function resolveAnchorElement(): HTMLElement | null {
    if (typeof anchor === 'function') return anchor()
    if (anchor instanceof HTMLElement) return anchor
    if (anchorSelector && typeof document !== 'undefined') {
      return document.querySelector<HTMLElement>(anchorSelector)
    }
    return null
  }

  function resolveReturnFocus(): HTMLElement | null {
    if (typeof returnFocusTo === 'function') return returnFocusTo()
    if (returnFocusTo instanceof HTMLElement) return returnFocusTo
    return resolveAnchorElement()
  }

  // FR-ASSISTIVE-027: CSS Anchor Positioning evaluates untransformed layout
  // boxes for top-layer `[popover]` overlays, so any transformed anchor or
  // ancestor (e.g. blocks inside a panned/zoomed canvas world or mid-transition
  // chrome) must use visual `getBoundingClientRect()` JS positioning instead.
  function hasTransformAncestor(el: HTMLElement | null): boolean {
    if (!el || typeof getComputedStyle !== 'function') return false
    let node: HTMLElement | null = el
    while (node && node !== document.documentElement) {
      const style = getComputedStyle(node)
      if (
        (style.transform && style.transform !== 'none') ||
        (style.translate && style.translate !== 'none') ||
        (style.scale && style.scale !== 'none') ||
        (style.rotate && style.rotate !== 'none')
      ) {
        return true
      }
      node = node.parentElement
    }
    return false
  }

  function isCssAnchored(): boolean {
    if (!usePopover || !supportsAnchor() || bounds || anchorRect) return false
    const anchorEl = resolveAnchorElement()
    if (anchorEl) return !hasTransformAncestor(anchorEl)
    if (point) return !hasTransformAncestor(pointAnchorEl)
    return false
  }

  function isOwnedNode(target: Node | null): boolean {
    if (!target) return false
    if (menuEl?.contains(target)) return true
    const anchorEl = resolveAnchorElement()
    if (anchorEl?.contains(target)) return true
    for (const entry of keepFocus) {
      if (!entry) continue
      if (typeof entry === 'string') {
        const targetEl = target instanceof Element ? target : target.parentElement
        if (targetEl?.closest(entry)) return true
      } else if (entry instanceof HTMLElement && entry.contains(target)) {
        return true
      }
    }
    return false
  }

  function isTopmost(): boolean {
    return openMenuStack[openMenuStack.length - 1] === stackToken
  }

  function menuItems(): HTMLElement[] {
    if (!menuEl) return []
    const selector =
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], button:not([data-floating-menu-ignore]), a[href]'
    return [...menuEl.querySelectorAll<HTMLElement>(selector)].filter((el) => {
      if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
        return false
      }
      if (el.closest('[data-floating-menu-root]') !== menuEl) return false
      return true
    })
  }

  function releaseAnchorName(): void {
    if (anchoredElement) {
      if (prevAnchorCssName) {
        anchoredElement.style.setProperty('anchor-name', prevAnchorCssName)
      } else {
        anchoredElement.style.removeProperty('anchor-name')
      }
      anchoredElement = null
      prevAnchorCssName = null
    }
  }

  function isNativePopoverOpen(): boolean {
    if (!usePopover || !menuEl) return false
    try {
      return menuEl.matches(':popover-open')
    } catch {
      return menuEl.classList.contains(':popover-open')
    }
  }

  function showNativePopover(): void {
    if (!usePopover || !menuEl || isNativePopoverOpen()) return
    const source = resolveAnchorElement() ?? pointAnchorEl ?? undefined
    try {
      ;(
        menuEl as HTMLDivElement & {
          showPopover(options?: { source?: HTMLElement }): void
        }
      ).showPopover(source ? { source } : undefined)
    } catch {
      // Fallback if already open or detached.
    }
  }

  function hideNativePopover(): void {
    if (!usePopover || !menuEl) return
    if (!isNativePopoverOpen()) return
    try {
      menuEl.hidePopover()
    } catch {
      // Already hidden or disconnected.
    }
  }

  function popFromStack(): void {
    const index = openMenuStack.lastIndexOf(stackToken)
    if (index >= 0) openMenuStack.splice(index, 1)
  }

  function requestClose(reason: FloatingCloseReason): void {
    if (!isActive) return
    isActive = false
    popFromStack()
    const shouldRestore =
      restoreFocus === 'always' ||
      (restoreFocus === 'escape' && reason === 'escape')
    const returnTarget = shouldRestore ? resolveReturnFocus() : null
    hideNativePopover()
    onclose(reason)
    if (returnTarget && returnTarget.isConnected) {
      returnTarget.focus({ preventScroll: true })
    }
  }

  function syncPointAnchorStyle(): void {
    if (!pointAnchorEl || !point) return
    if (point.right !== undefined) {
      pointAnchorEl.style.left = `${Math.max(0, window.innerWidth - point.right)}px`
    } else {
      pointAnchorEl.style.left = `${point.x}px`
    }
    pointAnchorEl.style.top = `${point.y}px`
  }

  function prepareCssAnchor(): boolean {
    jsPlacement?.destroy()
    jsPlacement = null
    releaseAnchorName()
    if (!menuEl) return false

    const anchorEl = resolveAnchorElement()
    if (!isCssAnchored()) {
      menuEl.dataset.floatingAnchored = 'js'
      delete menuEl.dataset.floatingWidth
      menuEl.style.removeProperty('position-anchor')
      return false
    }

    menuEl.dataset.floatingAnchored = 'css'
    const targetAnchor = anchorEl ?? pointAnchorEl
    if (targetAnchor) {
      if (targetAnchor === pointAnchorEl) {
        syncPointAnchorStyle()
      }
      const computedAnchor =
        typeof getComputedStyle === 'function'
          ? getComputedStyle(targetAnchor).getPropertyValue('anchor-name').trim()
          : ''
      const existing =
        targetAnchor.style.getPropertyValue('anchor-name').trim() ||
        (computedAnchor && computedAnchor !== 'none' ? computedAnchor : '')
      if (existing) {
        menuEl.style.setProperty('position-anchor', existing)
      } else {
        anchoredElement = targetAnchor
        prevAnchorCssName = ''
        targetAnchor.style.setProperty('anchor-name', anchorCssName)
        menuEl.style.setProperty('position-anchor', anchorCssName)
      }
    }
    if (width === 'anchor') {
      menuEl.dataset.floatingWidth = 'anchor'
    } else {
      delete menuEl.dataset.floatingWidth
    }
    menuEl.style.left = ''
    menuEl.style.top = ''
    menuEl.style.right = ''
    menuEl.style.bottom = ''
    menuEl.style.width = ''
    menuEl.style.maxHeight = ''
    menuEl.style.maxWidth = ''
    return true
  }

  function setupJsPositioning(): void {
    jsPlacement?.destroy()
    jsPlacement = null
    if (!menuEl) return

    const anchorEl = resolveAnchorElement()
    if (anchorEl) {
      jsPlacement = positionFloatingPanel(menuEl, resolveAnchorElement, {
        width,
        minWidth,
        placement,
        gap,
        margin,
        avoidTopbar,
        bounds,
        sync: true,
      })
    } else if (anchorRect) {
      jsPlacement = positionFloatingRect(menuEl, () => anchorRect, {
        width,
        minWidth,
        placement,
        gap,
        margin,
        avoidTopbar,
        bounds,
        sync: true,
      })
    } else if (point) {
      jsPlacement = positionFloatingPoint(menuEl, () => point, {
        width,
        minWidth,
        placement: point.right !== undefined ? 'bottom-end' : placement,
        gap: 0,
        margin,
        avoidTopbar,
        bounds,
        sync: true,
      })
    }
  }

  $effect(() => {
    element = menuEl
  })

  // Keep point/rect coordinates reactive if the caller re-opens at another position
  // while the component stays mounted (e.g. right-clicking another object).
  $effect(() => {
    if (!menuEl) return
    const _pt = point
    const _rect = anchorRect
    const _pl = placement
    if (_pt) {
      syncPointAnchorStyle()
      jsPlacement?.refresh()
    } else if (_rect) {
      jsPlacement?.refresh()
    }
    if (_pl && menuEl) {
      menuEl.dataset.floatingPlacement =
        _pt?.right !== undefined ? 'bottom-end' : _pl
    }
  })

  // Always observe native popover `toggle` events so `popovertarget` triggers
  // keep controlled `open` state synced in both directions.
  $effect(() => {
    const el = menuEl
    if (!el) return
    const onPopoverToggle = (event: Event) => {
      const next = (event as Event & { newState?: string }).newState
      if (next === 'open' && !isOpen) {
        openedByNativeToggle = true
        onopen?.()
      } else if (next === 'closed' && isActive) {
        requestClose('outside')
      }
    }
    el.addEventListener('toggle', onPopoverToggle)
    return () => {
      el.removeEventListener('toggle', onPopoverToggle)
    }
  })

  // Manage open lifecycle (stack, positioning, top-layer, focus, and global
  // dismiss listeners) whenever `isOpen` is true.
  $effect(() => {
    const el = menuEl
    if (!isOpen || !el) {
      isActive = false
      openedByNativeToggle = false
      readyForFocusClose = false
      popFromStack()
      jsPlacement?.destroy()
      jsPlacement = null
      releaseAnchorName()
      hideNativePopover()
      return
    }

    isActive = true
    readyForFocusClose = false
    if (!openMenuStack.includes(stackToken)) {
      openMenuStack.push(stackToken)
    }

    // Prepare CSS anchoring before top-layer promotion so the browser opens
    // tethered to the anchor; measure JS positioning AFTER `showNativePopover()`
    // so `offsetWidth`/`offsetHeight` are never zero on the opening frame.
    // Untrack positioning prop reads so coordinate updates use the refresh
    // effect instead of tearing down listeners or stealing focus.
    let cancelled = false
    let pendingSecondaryOpen: (() => void) | null = null
    const cssAnchored = untrack(() => prepareCssAnchor())

    const finishOpen = () => {
      if (cancelled || !isActive) return
      if (openedByNativeToggle) {
        openedByNativeToggle = false
      } else {
        showNativePopover()
      }
      if (!cssAnchored) {
        untrack(() => setupJsPositioning())
      }

      const containerFocusTarget =
        mode === 'menu' && menuGroupEl ? menuGroupEl : el
      if (effectiveInitialFocus === 'first') {
        const first = menuItems()[0]
        if (first) first.focus({ preventScroll: true })
        else containerFocusTarget.focus({ preventScroll: true })
      } else if (effectiveInitialFocus === 'container') {
        containerFocusTarget.focus({ preventScroll: true })
      }

      // Allow initial open focus transitions to settle before treating focusin
      // outside as a blur dismissal.
      queueMicrotask(() => {
        if (!cancelled && isActive) readyForFocusClose = true
      })
    }

    if (
      usePopover &&
      popoverMode === 'auto' &&
      !openedByNativeToggle &&
      activeSecondaryPointerId !== null
    ) {
      pendingSecondaryOpen = () => {
        pendingSecondaryOpen = null
        finishOpen()
      }
      secondaryReleaseCallbacks.add(pendingSecondaryOpen)
    } else {
      finishOpen()
    }

    const onPointerDown = (event: PointerEvent) => {
      if (!isActive || !closeOnOutsidePress) return
      const target = event.target as Node | null
      if (!target) return
      if (el.contains(target)) return

      const anchorEl = resolveAnchorElement()
      if (anchorEl?.contains(target)) {
        // Under native popover="auto", pressing a non-invoker trigger button
        // triggers browser light-dismiss right before the button's `onclick`.
        // Suppress that one click so the trigger toggles closed cleanly.
        if (
          usePopover &&
          popoverMode === 'auto' &&
          !anchorEl.hasAttribute('popovertarget') &&
          !anchorEl.hasAttribute('commandfor')
        ) {
          suppressNextTriggerClick(anchorEl)
        }
        return
      }

      if (isOwnedNode(target)) return
      if (!isTopmost()) return
      requestClose('outside')
    }

    const onWindowKeydown = (event: KeyboardEvent) => {
      if (!isActive || !isTopmost() || event.defaultPrevented) return
      if (event.key === 'Escape' && closeOnEscape) {
        // Yield Escape to any native modal dialog or nested non-FloatingMenu
        // popover (e.g. ConfirmDialog, ColorField, PopupForm) above this menu.
        if (document.querySelector('dialog:modal')) return
        const targetEl =
          event.target instanceof Element
            ? event.target
            : event.target instanceof Node
              ? event.target.parentElement
              : null
        if (targetEl?.closest('.popup-form')) return
        const openPopover = targetEl?.closest('[popover]:popover-open')
        if (openPopover && openPopover !== el) return
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        requestClose('escape')
      }
    }

    const onDocumentFocusIn = (event: FocusEvent) => {
      if (!isActive || !closeOnBlur || !readyForFocusClose || !isTopmost()) return
      const target = event.target as Node | null
      if (isOwnedNode(target)) return
      requestClose('blur')
    }

    window.addEventListener('pointerdown', onPointerDown, true)
    el.addEventListener('keydown', handleKeydown)
    window.addEventListener('keydown', onWindowKeydown, true)
    document.addEventListener('focusin', onDocumentFocusIn, true)

    return () => {
      cancelled = true
      if (pendingSecondaryOpen) {
        secondaryReleaseCallbacks.delete(pendingSecondaryOpen)
        pendingSecondaryOpen = null
      }
      isActive = false
      readyForFocusClose = false
      popFromStack()
      window.removeEventListener('pointerdown', onPointerDown, true)
      el.removeEventListener('keydown', handleKeydown)
      window.removeEventListener('keydown', onWindowKeydown, true)
      document.removeEventListener('focusin', onDocumentFocusIn, true)
      jsPlacement?.destroy()
      jsPlacement = null
      releaseAnchorName()
      hideNativePopover()
    }
  })

  onDestroy(() => {
    isActive = false
    popFromStack()
    jsPlacement?.destroy()
    jsPlacement = null
    releaseAnchorName()
    hideNativePopover()
  })

  function handleKeydown(event: KeyboardEvent): void {
    if (!isActive) return
    if (event.key === 'Escape' && closeOnEscape) {
      event.preventDefault()
      event.stopPropagation()
      requestClose('escape')
      return
    }
    if (mode !== 'menu') return

    if (event.key === 'Tab') {
      // Return focus to the anchor so Tab naturally continues from the trigger
      // even when the menu is portaled or promoted into the top layer.
      const anchorEl = resolveAnchorElement()
      if (anchorEl && anchorEl.isConnected) {
        anchorEl.focus({ preventScroll: true })
      }
      requestClose('tab')
      return
    }

    const hasExplicitMenuitemRoles =
      menuEl?.querySelector(
        '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
      ) !== null
    const isNavKey =
      event.key === 'Home' ||
      event.key === 'End' ||
      ((!SUPPORTS_FOCUSGROUP || hasExplicitMenuitemRoles) &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp'))
    if (!isNavKey) return

    const items = menuItems()
    if (items.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const current = items.indexOf(document.activeElement as HTMLElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : current === -1
            ? event.key === 'ArrowUp'
              ? items.length - 1
              : 0
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) %
              items.length
    items[next]?.focus({ preventScroll: true })
  }

  function handleFocusOut(event: FocusEvent): void {
    if (!isActive || !closeOnBlur) return
    const next = event.relatedTarget as Node | null
    if (next !== null) {
      if (isOwnedNode(next)) return
      requestClose('blur')
      return
    }
    // `relatedTarget === null` happens when a focused inner control unmounts or
    // when clicking non-focusable background; verify after microtask.
    void tick().then(() => {
      if (!isActive || !closeOnBlur) return
      const active = document.activeElement
      if (active && active !== document.body && !isOwnedNode(active)) {
        requestClose('blur')
      }
    })
  }

  function handlePointerMove(event: PointerEvent): void {
    if (mode !== 'menu' || event.pointerType !== 'mouse') return
    const item = (event.target as Element | null)?.closest<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], button:not([data-floating-menu-ignore])',
    )
    if (
      item &&
      item.closest('[data-floating-menu-root]') === menuEl &&
      !item.hasAttribute('disabled') &&
      item.getAttribute('aria-disabled') !== 'true' &&
      document.activeElement !== item
    ) {
      item.focus({ preventScroll: true })
    }
  }

  const focusgroupAttrs = $derived<Record<string, string>>(
    mode === 'menu' ? { focusgroup: 'menu nomemory' } : {},
  )

  const containerRole = $derived(
    mode === 'menu'
      ? undefined
      : mode === 'dialog'
        ? 'dialog'
        : mode === 'listbox'
          ? 'listbox'
          : 'group',
  )

  const resolvedAriaLabel = $derived(
    ariaLabelledBy ? undefined : ariaLabel || (mode === 'menu' ? 'Actions' : undefined),
  )

  const effectivePlacement = $derived(
    point?.right !== undefined ? 'bottom-end' : placement,
  )
</script>

{#if point && !anchor && !anchorSelector}
  <span
    bind:this={pointAnchorEl}
    class="floating-menu-point-anchor"
    aria-hidden="true"
  ></span>
{/if}

<div
  bind:this={menuEl}
  {id}
  class={`floating-menu ${mode === 'menu' ? 'context-menu' : 'floating-panel'} ${className}`.trim()}
  data-floating-menu-root=""
  data-floating-mode={mode}
  data-floating-placement={effectivePlacement}
  popover={topLayer && (usePopover || isControlled) ? popoverMode : undefined}
  hidden={!usePopover && !isOpen ? true : undefined}
  style:display={!usePopover && isControlled && isOpen ? 'flex' : undefined}
  role={containerRole}
  aria-label={mode === 'menu' ? undefined : resolvedAriaLabel}
  aria-labelledby={mode === 'menu' ? undefined : ariaLabelledBy}
  aria-describedby={mode === 'menu' ? undefined : ariaDescribedBy}
  tabindex="-1"
  style:--floating-gap={`${point && !anchor && !anchorSelector ? 0 : gap}px`}
  onfocusout={handleFocusOut}
  onpointermove={handlePointerMove}
  oncontextmenu={blockContextMenu
    ? (event) => {
        event.preventDefault()
        event.stopPropagation()
      }
    : undefined}
>
  {#if title}<div class="context-menu-title">{title}</div>{/if}
  {#if mode === 'menu'}
    <!-- Nested inside [popover] per `menu` guide: Chromium otherwise drops focusgroup keyboard behavior. -->
    <div
      bind:this={menuGroupEl}
      class="floating-menu-group"
      role="menu"
      tabindex="-1"
      aria-label={resolvedAriaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      {...focusgroupAttrs}
    >
      {@render children()}
    </div>
  {:else}
    {@render children()}
  {/if}
</div>
