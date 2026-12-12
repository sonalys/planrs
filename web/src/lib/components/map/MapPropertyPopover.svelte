<script lang="ts" module>
  export interface MapContextMenuState {
    x: number
    y: number
  }
</script>

<script lang="ts">
  import type { Component } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'
  import type { DocumentId, MapObjectId } from '@/lib/models/ids'
  import {
    builtinMapPinIconName,
    formatCoordinates,
    formatDecimalCoordinates,
    isCanvasInk,
    MAP_COLORS,
    MAP_PIN_ICONS,
    MAP_PROPERTY_LABELS,
    MAX_MAP_LABEL_LENGTH,
    type MapChange,
    type MapColor,
    type MapInk,
    type MapLinkArrow,
    type MapLinkObject,
    type MapLinkStrokeStyle,
    type MapLinkableProperty,
    type MapObject,
    type MapPinObject,
    type MapPropertyLink,
    type MapStyle,
    mapColorCss,
    osmExternalUrl,
    parseLocationInput,
  } from '@/lib/models/map/map'
  import type { MapTool } from './MapToolbar.svelte'

  /**
   * FR-MAP-028–FR-MAP-031: floating inspector, next-object style panel, and
   * right-click context menu for map pins and pin-to-pin links, matching
   * `CanvasPropertyPopover` tokens and ergonomics.
   */

  interface Props {
    uid: string
    canWrite: boolean
    tool: MapTool
    selected: readonly MapObject[]
    allPins: readonly MapPinObject[]
    contextMenu: MapContextMenuState | null
    propertiesOpen: boolean
    nextPanelCollapsed: boolean
    pinAnchorActive?: boolean
    pinPointsVersion?: ReadonlyMap<
      MapObjectId,
      { readonly x: number; readonly y: number }
    > | null
    style: MapStyle
    linkLabel: (link: MapPropertyLink) => string
    getCard: () => HTMLElement | null
    onCloseContextMenu: (restoreFocus?: boolean) => void
    onOpenProperties: () => void
    onCloseProperties: () => void
    onCollapseNextPanel: () => void
    onApplyStyle: (patch: Partial<MapStyle>) => void
    onChange: (changes: MapChange[], options?: { fit?: boolean }) => void
    onStartLinkFromPin: (pinId: MapObjectId) => void
    onDuplicateSelected: () => void
    onRemoveSelected: () => void
    onCopyCoordinates: (pin: MapPinObject) => void
    onOpenLinkedSource?: (docId: DocumentId, property: string) => void
    onLinkProperty?: (
      objectId: MapObjectId,
      property: MapLinkableProperty,
      anchor: string,
    ) => void
    onUnlinkProperty?: (
      objectId: MapObjectId,
      property: MapLinkableProperty,
    ) => void
    linkAnchor: (property: MapLinkableProperty) => string
  }

  let {
    uid,
    canWrite,
    tool,
    selected,
    allPins,
    contextMenu,
    propertiesOpen,
    nextPanelCollapsed,
    pinAnchorActive = false,
    pinPointsVersion = null,
    style,
    linkLabel,
    getCard,
    onCloseContextMenu,
    onOpenProperties,
    onCloseProperties,
    onCollapseNextPanel,
    onApplyStyle,
    onChange,
    onStartLinkFromPin,
    onDuplicateSelected,
    onRemoveSelected,
    onCopyCoordinates,
    onOpenLinkedSource,
    onLinkProperty,
    onUnlinkProperty,
    linkAnchor,
  }: Props = $props()

  const ANCHOR_POS =
    typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end')
  const toolAnchorName = $derived(
    `--map-tool-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}-${tool}`,
  )
  const pinAnchorName = $derived(
    `--map-pin-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
  )
  const useCssPinAnchor = $derived(ANCHOR_POS && pinAnchorActive)
  const nameInputId = $derived(`${uid}-name`)
  const locationInputId = $derived(`${uid}-location`)
  const locationErrorId = $derived(`${uid}-location-error`)

  const single = $derived(selected.length === 1 ? (selected[0] ?? null) : null)
  const singlePin = $derived(single?.kind === 'pin' ? single : null)
  const singleLink = $derived(single?.kind === 'link' ? single : null)
  const selectedPins = $derived(
    selected.filter((object): object is MapPinObject => object.kind === 'pin'),
  )
  const selectedLinks = $derived(
    selected.filter(
      (object): object is MapLinkObject => object.kind === 'link',
    ),
  )
  const onlyPins = $derived(
    selected.length > 0 && selectedPins.length === selected.length,
  )
  const onlyLinks = $derived(
    selected.length > 0 && selectedLinks.length === selected.length,
  )

  const showSelectionPanel = $derived(propertiesOpen && selected.length > 0)
  const showNextStylePanel = $derived(
    canWrite &&
      !showSelectionPanel &&
      (tool === 'pin' || tool === 'link') &&
      !nextPanelCollapsed,
  )

  let nameDraft = $state('')
  let locationDraft = $state('')
  let locationError = $state('')
  let syncedObjectId = $state<MapObjectId | null>(null)
  let syncedName = $state('')
  let syncedCoords = $state('')
  let syncedPanelOpen = $state(false)

  // Lazy EmojiPicker for custom emoji pin icons (FR-MAP-028).
  type EmojiPickerProps = {
    x: number
    y: number
    showRemove?: boolean
    ariaLabel?: string
    onpick: (emoji: string) => void
    onclose: () => void
  }
  let EmojiPickerComponent = $state<Component<EmojiPickerProps> | null>(null)
  let emojiAnchor = $state<{
    x: number
    y: number
    target: 'selection' | 'next'
  } | null>(null)
  let emojiTriggerEl: HTMLElement | null = null
  let emojiOpenToken = 0

  let menuEl = $state<HTMLDivElement | null>(null)
  let panelEl = $state<HTMLDivElement | null>(null)
  let menuLeft = $state<number | null>(null)
  let menuTop = $state<number | null>(null)
  let fallbackLeft = $state<number | null>(null)
  let fallbackTop = $state<number | null>(null)
  let fallbackVisible = $state(true)
  let selectionLeft = $state<number | null>(null)
  let selectionTop = $state<number | null>(null)
  let selectionVisible = $state(true)
  let pinPreferredSide = $state<'start' | 'end'>('end')
  let pinPreferredBlock = $state<'start' | 'end'>('end')

  export function isEmojiPickerOpen(): boolean {
    return emojiAnchor !== null
  }

  const supportsNativeFocusgroup =
    typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype

  function enabledMenuItems(): HTMLElement[] {
    if (!menuEl) return []
    return [
      ...menuEl.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
      ),
    ]
  }

  export function focusMenu(): void {
    const first = enabledMenuItems()[0]
    if (first) {
      first.focus({ preventScroll: true })
    } else {
      menuEl?.focus({ preventScroll: true })
    }
  }

  export function focusPanel(): void {
    panelEl?.focus({ preventScroll: true })
  }

  function handleMenuKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCloseContextMenu(true)
      return
    }
    if (event.key === 'Tab') {
      onCloseContextMenu(false)
      return
    }
    if (supportsNativeFocusgroup) return
    const items = enabledMenuItems()
    if (items.length === 0) return
    const currentIndex = items.findIndex(
      (item) => item === document.activeElement,
    )
    let nextIndex = -1
    if (event.key === 'ArrowDown') {
      nextIndex = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0
    } else if (event.key === 'ArrowUp') {
      nextIndex =
        currentIndex >= 0
          ? (currentIndex - 1 + items.length) % items.length
          : items.length - 1
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = items.length - 1
    }
    if (nextIndex < 0) return
    event.preventDefault()
    event.stopPropagation()
    items[nextIndex]?.focus({ preventScroll: true })
  }

  // FR-MAP-036: anchor the Next-pin / Next-link preset popup below its active
  // toolbar button when CSS Anchor Positioning (`position-area: block-end`) is absent.
  $effect(() => {
    if (!showNextStylePanel || !panelEl || ANCHOR_POS) {
      fallbackLeft = null
      fallbackTop = null
      fallbackVisible = true
      return
    }
    const node = panelEl
    const activeTool = tool
    const place = () => {
      const anchor = getCard()?.querySelector<HTMLElement>(
        `[data-map-tool="${activeTool}"]`,
      )
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      const hasLayout = rect.width > 0 || rect.height > 0
      const anchorInView =
        !hasLayout ||
        (rect.bottom > 0 &&
          rect.top < window.innerHeight &&
          rect.right > 0 &&
          rect.left < window.innerWidth)
      fallbackVisible = anchorInView
      if (!anchorInView) return
      const width = node.offsetWidth || 260
      const height = node.offsetHeight || 280
      const left = Math.max(
        8,
        Math.min(
          rect.left + rect.width / 2 - width / 2,
          window.innerWidth - width - 8,
        ),
      )
      const below = rect.bottom + 10
      const top =
        below + height > window.innerHeight - 8
          ? Math.max(8, rect.top - 10 - height)
          : below
      fallbackLeft = Math.round(left)
      fallbackTop = Math.round(top)
    }
    place()
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null
    observer?.observe(node)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  })

  // FR-MAP-038: choose the smartest initial quadrant for the anchored pin
  // inspector (prefer left when the pin is on the right half or near the right
  // edge; prefer growing upward when near the bottom) and track JS fallback
  // coordinates when CSS Anchor Positioning is unavailable or selection is not
  // a single resolved pin.
  function placeSelectionPanel(): void {
    const node = panelEl
    if (!showSelectionPanel || !node) return
    const card = getCard()
    if (!card) return
    const pinId = singlePin?.id ?? null
    const width = node.offsetWidth || 260
    const height = node.offsetHeight || 280
    const pinEl =
      pinAnchorActive && pinId
        ? card.querySelector<HTMLElement>(`[data-map-pin-id="${pinId}"]`)
        : null
    if (pinEl) {
      const rect = pinEl.getBoundingClientRect()
      const cardRect = card.getBoundingClientRect()
      const rightRoom = window.innerWidth - 8 - (rect.right + 10)
      const leftRoom = rect.left - 10 - 8
      const pinCenterX = (rect.left + rect.right) / 2
      const cardCenterX = (cardRect.left + cardRect.right) / 2
      const preferLeft =
        (rightRoom < width && leftRoom >= rightRoom) ||
        (pinCenterX > cardCenterX && leftRoom >= width)
      const bottomRoom = window.innerHeight - 8 - rect.top
      const topRoom = rect.bottom - 52
      const preferUp = bottomRoom < height && topRoom > bottomRoom

      pinPreferredSide = preferLeft ? 'start' : 'end'
      pinPreferredBlock = preferUp ? 'start' : 'end'

      if (useCssPinAnchor) {
        selectionLeft = null
        selectionTop = null
        selectionVisible = true
        return
      }

      const hasLayout = rect.width > 0 || rect.height > 0
      const inView =
        !hasLayout ||
        (rect.bottom > Math.max(0, cardRect.top) &&
          rect.top < Math.min(window.innerHeight, cardRect.bottom) &&
          rect.right > Math.max(0, cardRect.left) &&
          rect.left < Math.min(window.innerWidth, cardRect.right))
      selectionVisible = inView
      if (!inView) return
      const rightCandidate = rect.right + 10
      const leftCandidate = rect.left - 10 - width
      let left: number
      if (preferLeft && leftCandidate >= 8) {
        left = leftCandidate
      } else if (!preferLeft && rightCandidate + width <= window.innerWidth - 8) {
        left = rightCandidate
      } else if (rightCandidate + width <= window.innerWidth - 8) {
        left = rightCandidate
      } else if (leftCandidate >= 8) {
        left = leftCandidate
      } else {
        left = Math.max(
          8,
          Math.min(
            pinCenterX - width / 2,
            window.innerWidth - width - 8,
          ),
        )
      }
      const rawTop = preferUp ? rect.bottom - height : rect.top
      const top = Math.max(
        52,
        Math.min(rawTop, window.innerHeight - height - 8),
      )
      selectionLeft = Math.round(left)
      selectionTop = Math.round(top)
      return
    }
    if (useCssPinAnchor) {
      selectionLeft = null
      selectionTop = null
      selectionVisible = true
      return
    }
    const cardRect = card.getBoundingClientRect()
    const inView =
      cardRect.bottom > 44 &&
      cardRect.top < window.innerHeight &&
      cardRect.right > 0 &&
      cardRect.left < window.innerWidth
    selectionVisible = inView
    if (!inView) return
    const left = Math.max(
      8,
      Math.min(cardRect.left + 10, window.innerWidth - width - 8),
    )
    const top = Math.max(
      52,
      Math.min(cardRect.top + 56, window.innerHeight - height - 8),
    )
    selectionLeft = Math.round(left)
    selectionTop = Math.round(top)
  }

  let lastPlacedPinPoint: { x: number; y: number } | null = null

  $effect(() => {
    void singlePin?.id
    void pinAnchorActive
    void useCssPinAnchor
    if (!showSelectionPanel || !panelEl) {
      selectionLeft = null
      selectionTop = null
      selectionVisible = true
      lastPlacedPinPoint = null
      return
    }
    const node = panelEl
    placeSelectionPanel()
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(placeSelectionPanel)
        : null
    observer?.observe(node)
    window.addEventListener('resize', placeSelectionPanel)
    window.addEventListener('scroll', placeSelectionPanel, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', placeSelectionPanel)
      window.removeEventListener('scroll', placeSelectionPanel, true)
    }
  })

  // Track projected pin movement for the JS fallback without churning
  // observers/listeners or forcing layout on every MapLibre render frame.
  $effect(() => {
    const pinId = singlePin?.id ?? null
    const pt = pinId ? (pinPointsVersion?.get(pinId) ?? null) : null
    if (!showSelectionPanel || !panelEl || useCssPinAnchor || !pt) {
      lastPlacedPinPoint = null
      return
    }
    if (
      lastPlacedPinPoint &&
      Math.abs(pt.x - lastPlacedPinPoint.x) <= 0.5 &&
      Math.abs(pt.y - lastPlacedPinPoint.y) <= 0.5
    ) {
      return
    }
    lastPlacedPinPoint = { x: pt.x, y: pt.y }
    placeSelectionPanel()
  })

  // Clamp context menu dynamically against its offset parent (including short 160px maps).
  $effect(() => {
    const menu = contextMenu
    const el = menuEl
    if (!menu || !el) {
      menuLeft = null
      menuTop = null
      return
    }
    const parent = el.offsetParent as HTMLElement | null
    const maxW = parent ? parent.clientWidth : 0
    const maxH = parent ? parent.clientHeight : 0
    const width = el.offsetWidth
    const height = el.offsetHeight
    menuLeft =
      maxW > 0
        ? Math.max(6, Math.min(menu.x, Math.max(6, maxW - width - 6)))
        : menu.x
    menuTop =
      maxH > 0
        ? Math.max(6, Math.min(menu.y, Math.max(6, maxH - height - 6)))
        : menu.y
  })

  $effect(() => {
    const currentId = single?.id ?? null
    const nextName = single?.name ?? ''
    const nextCoords =
      singlePin?.coordinates
        ? formatDecimalCoordinates(
            singlePin.coordinates.lat,
            singlePin.coordinates.lng,
          )
        : ''
    const isOpen = showSelectionPanel
    if (
      currentId !== syncedObjectId ||
      nextName !== syncedName ||
      nextCoords !== syncedCoords ||
      (isOpen && !syncedPanelOpen)
    ) {
      syncedObjectId = currentId
      syncedName = nextName
      syncedCoords = nextCoords
      nameDraft = nextName
      locationDraft = nextCoords
      locationError = ''
    }
    syncedPanelOpen = isOpen
  })

  // Close emoji picker and invalidate any in-flight lazy import when panel closes or selection changes.
  $effect(() => {
    void single?.id
    if (!showSelectionPanel && !showNextStylePanel) {
      emojiOpenToken += 1
      emojiAnchor = null
    }
    return () => {
      emojiOpenToken += 1
    }
  })

  const STROKE_STYLES: ReadonlyArray<{
    value: MapLinkStrokeStyle
    label: string
    icon: IconName
  }> = [
    { value: 'solid', label: 'Solid line', icon: 'border-solid' },
    { value: 'dashed', label: 'Dashed line', icon: 'border-dashed' },
    { value: 'dotted', label: 'Dotted line', icon: 'border-dotted' },
  ]

  const ARROW_CHOICES: ReadonlyArray<{
    value: MapLinkArrow
    label: string
    icon: IconName
  }> = [
    { value: 'none', label: 'Line (no arrow)', icon: 'map-link-none' },
    { value: 'end', label: 'One-way arrow', icon: 'map-link-end' },
    { value: 'both', label: 'Two-way arrow', icon: 'map-link-both' },
  ]

  function pinDisplayName(pinId: MapObjectId): string {
    const pin = allPins.find((entry) => entry.id === pinId)
    if (!pin) return 'Pin'
    if (pin.name.trim() !== '') return pin.name
    if (pin.coordinates) {
      return formatCoordinates(pin.coordinates.lat, pin.coordinates.lng)
    }
    return 'Unnamed pin'
  }

  function isLocked(
    object: MapObject | null,
    property: MapLinkableProperty,
  ): boolean {
    if (!canWrite || !object) return true
    return (object.locked as readonly string[]).includes(property)
  }

  function commitName(): void {
    if (!single || isLocked(single, 'name')) return
    const trimmed = nameDraft.trim()
    if (trimmed === single.name) return
    onChange([{ id: single.id, values: { name: trimmed } }])
  }

  function commitLocation(): void {
    if (!singlePin || isLocked(singlePin, 'coordinates')) return
    const parsed = parseLocationInput(locationDraft)
    if (!parsed) {
      locationError =
        'Enter coordinates (lat, lng) or a valid OpenStreetMap, Google Maps, or geo: URL.'
      return
    }
    locationError = ''
    if (
      singlePin.coordinates &&
      Math.abs(singlePin.coordinates.lat - parsed.lat) < 1e-6 &&
      Math.abs(singlePin.coordinates.lng - parsed.lng) < 1e-6
    ) {
      return
    }
    onChange(
      [
        {
          id: singlePin.id,
          values: { coordinates: { lat: parsed.lat, lng: parsed.lng } },
        },
      ],
      { fit: true },
    )
  }

  function handleNameKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      nameDraft = single?.name ?? ''
      onCloseProperties()
      return
    }
    if (event.key !== 'Enter') return
    if (event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    event.stopPropagation()
    commitName()
  }

  function handleLocationKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      locationDraft = singlePin?.coordinates
        ? formatDecimalCoordinates(
            singlePin.coordinates.lat,
            singlePin.coordinates.lng,
          )
        : ''
      locationError = ''
      onCloseProperties()
      return
    }
    if (event.key !== 'Enter') return
    if (event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    event.stopPropagation()
    commitLocation()
  }

  function chooseColor(color: MapInk): void {
    if (showNextStylePanel) {
      if (tool === 'pin') onApplyStyle({ pinColor: color })
      else if (tool === 'link') onApplyStyle({ linkColor: color })
      return
    }
    const changes: MapChange[] = []
    for (const object of selected) {
      if (isLocked(object, 'color')) continue
      changes.push({ id: object.id, values: { color } })
    }
    if (changes.length > 0) onChange(changes)
  }

  function chooseIcon(icon: string): void {
    if (showNextStylePanel) {
      onApplyStyle({ pinIcon: icon })
      return
    }
    const changes: MapChange[] = []
    for (const pin of selectedPins) {
      if (isLocked(pin, 'icon')) continue
      changes.push({ id: pin.id, values: { icon } })
    }
    if (changes.length > 0) onChange(changes)
  }

  function chooseStrokeStyle(stroke_style: MapLinkStrokeStyle): void {
    if (showNextStylePanel) {
      onApplyStyle({ linkStrokeStyle: stroke_style })
      return
    }
    const changes: MapChange[] = selectedLinks.map((link) => ({
      id: link.id,
      values: { stroke_style },
    }))
    if (changes.length > 0) onChange(changes)
  }

  function chooseArrow(arrow: MapLinkArrow): void {
    if (showNextStylePanel) {
      onApplyStyle({ linkArrow: arrow })
      return
    }
    const changes: MapChange[] = selectedLinks.map((link) => ({
      id: link.id,
      values: { arrow },
    }))
    if (changes.length > 0) onChange(changes)
  }

  function reverseSingleLink(): void {
    if (!canWrite || !singleLink) return
    onChange([
      {
        id: singleLink.id,
        values: { start: singleLink.end, end: singleLink.start },
      },
    ])
  }

  function restoreEmojiFocus(): void {
    if (emojiTriggerEl?.isConnected) {
      emojiTriggerEl.focus({ preventScroll: true })
    } else {
      panelEl?.focus({ preventScroll: true })
    }
  }

  async function openEmojiPicker(
    event: MouseEvent,
    target: 'selection' | 'next',
  ): Promise<void> {
    const button = event.currentTarget as HTMLElement
    emojiTriggerEl = button
    const token = ++emojiOpenToken
    const rect = button.getBoundingClientRect()
    const x = Math.max(8, Math.min(rect.left, window.innerWidth - 344))
    const y = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 390))
    if (!EmojiPickerComponent) {
      const mod = await import('@/lib/components/common/EmojiPicker.svelte')
      if (token !== emojiOpenToken) return
      EmojiPickerComponent = mod.default as Component<EmojiPickerProps>
    }
    if (token !== emojiOpenToken) return
    if (target === 'selection' && !showSelectionPanel) return
    if (target === 'next' && !showNextStylePanel) return
    emojiAnchor = { x, y, target }
  }

  function handlePickEmoji(emoji: string): void {
    const target = emojiAnchor?.target ?? 'selection'
    emojiAnchor = null
    const nextIcon = emoji.trim() === '' ? 'pin' : emoji.trim()
    if (target === 'next') {
      onApplyStyle({ pinIcon: nextIcon })
    } else {
      chooseIcon(nextIcon)
    }
    restoreEmojiFocus()
  }

  function linkStatusNote(pin: MapPinObject): string | null {
    if (pin.coordinatesStatus === 'redacted') {
      return 'Linked location is redacted.'
    }
    if (pin.coordinatesStatus === 'offline') {
      return 'Linked location is not available offline.'
    }
    if (pin.coordinatesStatus === 'waiting') {
      return 'Waiting for linked coordinates…'
    }
    if (pin.coordinatesStatus === 'invalid') {
      return pin.links.coordinates
        ? 'Linked property does not hold valid coordinates.'
        : 'Coordinates are missing or invalid.'
    }
    return null
  }

  const currentColor = $derived<MapColor>(
    showNextStylePanel
      ? tool === 'link'
        ? style.linkColor
        : style.pinColor
      : (selected[0]?.color ?? style.pinColor),
  )

  const currentIcon = $derived<string>(
    showNextStylePanel
      ? style.pinIcon
      : (selectedPins[0]?.icon ?? style.pinIcon),
  )

  const currentStrokeStyle = $derived<MapLinkStrokeStyle>(
    showNextStylePanel
      ? style.linkStrokeStyle
      : (selectedLinks[0]?.stroke_style ?? style.linkStrokeStyle),
  )

  const currentArrow = $derived<MapLinkArrow>(
    showNextStylePanel
      ? style.linkArrow
      : (selectedLinks[0]?.arrow ?? style.linkArrow),
  )
</script>

{#snippet inlineLink(
  object: MapObject,
  property: MapLinkableProperty,
  link: MapPropertyLink | undefined,
)}
  {#if canWrite && onLinkProperty}
    {@const formatted = link ? linkLabel(link) : null}
    <span class="map-field-link" class:linked={Boolean(link)}>
      {#if link && formatted}
        {#if onOpenLinkedSource}
          <button
            type="button"
            class="map-inline-link-source"
            title={`Open ${formatted}`}
            onclick={() => onOpenLinkedSource(link.$ref, link.property)}
          >
            {formatted}
          </button>
        {:else}
          <span class="map-inline-link-label" title={formatted}>
            {formatted}
          </span>
        {/if}
      {/if}
      <button
        type="button"
        class="canvas-data-link"
        class:active={Boolean(link)}
        aria-label={`Link ${MAP_PROPERTY_LABELS[property]} to a page property`}
        title={link
          ? `Linked to ${formatted} — click to change`
          : `Link ${MAP_PROPERTY_LABELS[property].toLowerCase()} to a page property`}
        data-map-link={property}
        onclick={() => onLinkProperty(object.id, property, linkAnchor(property))}
      >
        <Icon name="link" size={12} />
      </button>
      {#if link && onUnlinkProperty}
        <button
          type="button"
          class="canvas-data-link"
          aria-label={`Unlink ${MAP_PROPERTY_LABELS[property]}`}
          title="Unlink and keep the value"
          onclick={() => onUnlinkProperty(object.id, property)}
        >
          <Icon name="close" size={12} />
        </button>
      {/if}
    </span>
  {/if}
{/snippet}

{#snippet colorSwatches(disabled: boolean)}
  <div class="canvas-swatches" role="group" aria-label="Color">
    {#each MAP_COLORS as choice (choice.name)}
      <button
        type="button"
        class="canvas-swatch color-swatch"
        aria-pressed={currentColor === choice.name}
        aria-label={`Color ${choice.label.toLowerCase()}`}
        title={choice.label}
        data-map-color={choice.name}
        style:--swatch={`var(--ink-${choice.name}-stroke)`}
        {disabled}
        onclick={() => chooseColor(choice.name)}
      ></button>
    {/each}
    {#if !isCanvasInk(currentColor)}
      <span
        class="canvas-swatch color-swatch map-custom-swatch"
        title={`Linked color ${currentColor}`}
        style:--swatch={currentColor}
        aria-label={`Linked color ${currentColor}`}
      ></span>
    {/if}
  </div>
{/snippet}

{#snippet iconPicker(disabled: boolean, emojiTarget: 'selection' | 'next')}
  <div class="map-icon-grid" role="group" aria-label="Pin icon">
    {#each MAP_PIN_ICONS as entry (entry.id)}
      <button
        type="button"
        class="map-icon-choice"
        class:active={currentIcon === entry.id}
        aria-pressed={currentIcon === entry.id}
        aria-label={`Icon ${entry.label}`}
        title={entry.label}
        data-map-icon={entry.id}
        {disabled}
        onclick={() => chooseIcon(entry.id)}
      >
        <Icon name={entry.icon} size={14} />
      </button>
    {/each}
    <button
      type="button"
      class="map-icon-choice map-icon-emoji-btn"
      class:active={builtinMapPinIconName(currentIcon) === null}
      aria-label="Choose emoji icon"
      title="Choose emoji icon"
      data-map-icon-emoji
      {disabled}
      onclick={(event) => void openEmojiPicker(event, emojiTarget)}
    >
      {#if builtinMapPinIconName(currentIcon) === null}
        <span class="map-icon-emoji-glyph" aria-hidden="true">{currentIcon}</span>
      {:else}
        <Icon name="smile" size={14} />
      {/if}
    </button>
  </div>
{/snippet}

{#if canWrite && contextMenu && selected.length > 0}
  <div
    bind:this={menuEl}
    class="canvas-menu floating map-menu"
    role="menu"
    {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
    tabindex="-1"
    aria-label="Map object actions"
    style:left={`${menuLeft ?? contextMenu.x}px`}
    style:top={`${menuTop ?? contextMenu.y}px`}
    onkeydown={handleMenuKeydown}
  >
    <button
      type="button"
      role="menuitem"
      onclick={() => {
        onCloseContextMenu(false)
        onOpenProperties()
      }}
    >
      <Icon name="palette" size={14} />
      <span>Properties…</span>
    </button>
    {#if singlePin}
      <button
        type="button"
        role="menuitem"
        onclick={() => {
          onCloseContextMenu(true)
          onStartLinkFromPin(singlePin.id)
        }}
      >
        <Icon name="arrow-straight" size={14} />
        <span>Link to pin…</span>
      </button>
      {#if singlePin.coordinates}
        <button
          type="button"
          role="menuitem"
          onclick={() => {
            onCloseContextMenu(true)
            onCopyCoordinates(singlePin)
          }}
        >
          <Icon name="copy" size={14} />
          <span>Copy coordinates</span>
        </button>
        <a
          href={osmExternalUrl(
            singlePin.coordinates.lat,
            singlePin.coordinates.lng,
          )}
          target="_blank"
          rel="noopener noreferrer"
          referrerpolicy="no-referrer"
          role="menuitem"
          class="map-menu-link"
          onclick={() => onCloseContextMenu(true)}
        >
          <Icon name="external-link" size={14} />
          <span>Open in OpenStreetMap</span>
        </a>
      {/if}
    {/if}
    {#if selectedPins.length > 0}
      <button
        type="button"
        role="menuitem"
        onclick={() => {
          onCloseContextMenu(true)
          onDuplicateSelected()
        }}
      >
        <Icon name="copy" size={14} />
        <span>Duplicate</span>
        <kbd>Ctrl D</kbd>
      </button>
    {/if}
    <span class="canvas-menu-divider" role="separator"></span>
    <button
      type="button"
      role="menuitem"
      class="danger"
      onclick={() => {
        onCloseContextMenu(false)
        onRemoveSelected()
      }}
    >
      <Icon name="trash" size={14} />
      <span>Delete</span>
      <kbd>Del</kbd>
    </button>
  </div>
{/if}

{#if showNextStylePanel}
  <div
    bind:this={panelEl}
    class="canvas-panel map-panel tool-preset-panel"
    role="group"
    tabindex="-1"
    aria-label={tool === 'pin' ? 'Style of the next pin' : 'Style of the next link'}
    style:position-anchor={toolAnchorName}
    style:left={fallbackLeft !== null ? `${fallbackLeft}px` : undefined}
    style:top={fallbackTop !== null ? `${fallbackTop}px` : undefined}
    style:visibility={!ANCHOR_POS && (fallbackLeft === null || !fallbackVisible)
      ? 'hidden'
      : undefined}
  >
    <div class="canvas-panel-head">
      <strong>{tool === 'pin' ? 'Next pin' : 'Next link'}</strong>
      <button
        type="button"
        class="canvas-panel-close"
        aria-label="Hide style panel"
        title="Hide style panel"
        onclick={onCollapseNextPanel}
      >
        <Icon name="close" size={12} />
      </button>
    </div>

    {#if tool === 'pin'}
      <div class="canvas-field wide">
        <span class="canvas-field-name">Icon</span>
        {@render iconPicker(false, 'next')}
      </div>
      <div class="canvas-field wide">
        <span class="canvas-field-name">Color</span>
        {@render colorSwatches(false)}
      </div>
    {:else}
      <div class="canvas-field wide">
        <span class="canvas-field-name">Color</span>
        {@render colorSwatches(false)}
      </div>
      <div class="canvas-field wide">
        <span class="canvas-field-name">Line style</span>
        <div class="canvas-swatches">
          {#each STROKE_STYLES as choice (choice.value)}
            <button
              type="button"
              class="canvas-width canvas-choice"
              class:active={currentStrokeStyle === choice.value}
              aria-pressed={currentStrokeStyle === choice.value}
              aria-label={choice.label}
              title={choice.label}
              onclick={() => chooseStrokeStyle(choice.value)}
            >
              <Icon name={choice.icon} />
            </button>
          {/each}
        </div>
      </div>
      <div class="canvas-field wide">
        <span class="canvas-field-name">Arrow</span>
        <div class="canvas-swatches">
          {#each ARROW_CHOICES as choice (choice.value)}
            <button
              type="button"
              class="canvas-width canvas-choice"
              class:active={currentArrow === choice.value}
              aria-pressed={currentArrow === choice.value}
              aria-label={choice.label}
              title={choice.label}
              onclick={() => chooseArrow(choice.value)}
            >
              <Icon name={choice.icon} />
            </button>
          {/each}
        </div>
      </div>
    {/if}
  </div>
{:else if showSelectionPanel}
  <div
    bind:this={panelEl}
    class="canvas-panel map-panel selection-panel"
    class:anchored-pin={useCssPinAnchor}
    data-pin-side={useCssPinAnchor ? pinPreferredSide : undefined}
    data-pin-block={useCssPinAnchor ? pinPreferredBlock : undefined}
    style:position-anchor={useCssPinAnchor ? pinAnchorName : undefined}
    style:left={!useCssPinAnchor && selectionLeft !== null
      ? `${selectionLeft}px`
      : undefined}
    style:top={!useCssPinAnchor && selectionTop !== null
      ? `${selectionTop}px`
      : undefined}
    style:visibility={!useCssPinAnchor && !selectionVisible
      ? 'hidden'
      : undefined}
    role="group"
    tabindex="-1"
    aria-label={singlePin
      ? 'Pin properties'
      : singleLink
        ? 'Link properties'
        : 'Selected objects properties'}
  >
    <div class="canvas-panel-head">
      <strong>
        {#if singlePin}
          Pin
        {:else if singleLink}
          Link
        {:else}
          {selected.length} objects
        {/if}
      </strong>
      <button
        type="button"
        class="canvas-panel-close"
        aria-label="Close properties panel"
        onclick={onCloseProperties}
      >
        <Icon name="close" size={12} />
      </button>
    </div>

    {#if singlePin}
      {#if !canWrite}
        <div class="map-reader-card">
          <div class="map-reader-pin-row">
            <span
              class="map-reader-badge"
              style:--map-pin-bg={mapColorCss(singlePin.color)}
            >
              {#if builtinMapPinIconName(singlePin.icon)}
                <Icon
                  name={builtinMapPinIconName(singlePin.icon) ?? 'pin-dot'}
                  size={13}
                />
              {:else}
                <span>{singlePin.icon}</span>
              {/if}
            </span>
            <span class="map-reader-name">
              {singlePin.name || 'Unnamed pin'}
            </span>
          </div>

          {#if singlePin.links.coordinates}
            {@const coordLink = singlePin.links.coordinates}
            <div class="map-reader-meta">
              {#if singlePin.coordinatesStatus === 'redacted'}
                <span class="muted small">Linked location is redacted.</span>
              {:else if onOpenLinkedSource}
                <button
                  type="button"
                  class="map-card-source-link"
                  onclick={() =>
                    onOpenLinkedSource(coordLink.$ref, coordLink.property)}
                >
                  <Icon name="link" size={12} />
                  <span>{linkLabel(coordLink)}</span>
                </button>
              {:else}
                <span class="muted small">{linkLabel(coordLink)}</span>
              {/if}
            </div>
          {:else if singlePin.coordinates}
            <p class="map-reader-coords">
              {formatCoordinates(
                singlePin.coordinates.lat,
                singlePin.coordinates.lng,
              )}
            </p>
          {/if}

          {#if singlePin.links.name && onOpenLinkedSource}
            {@const nameLink = singlePin.links.name}
            <div class="map-reader-meta">
              <button
                type="button"
                class="map-card-source-link"
                onclick={() =>
                  onOpenLinkedSource(nameLink.$ref, nameLink.property)}
              >
                <Icon name="link" size={12} />
                <span>{linkLabel(nameLink)}</span>
              </button>
            </div>
          {/if}

          {#if singlePin.coordinates}
            <div class="map-panel-actions">
              <button
                type="button"
                class="secondary small"
                onclick={() => onCopyCoordinates(singlePin)}
              >
                <Icon name="copy" size={13} />
                <span>Copy coordinates</span>
              </button>
              <a
                href={osmExternalUrl(
                  singlePin.coordinates.lat,
                  singlePin.coordinates.lng,
                )}
                target="_blank"
                rel="noopener noreferrer"
                referrerpolicy="no-referrer"
                class="map-panel-ext-link"
              >
                <Icon name="external-link" size={13} />
                <span>Open in OSM</span>
              </a>
            </div>
          {/if}
        </div>
      {:else}
        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <label class="canvas-field-name" for={nameInputId}>Name</label>
            {@render inlineLink(singlePin, 'name', singlePin.links.name)}
          </div>
          <input
            id={nameInputId}
            type="text"
            class="map-panel-input"
            bind:value={nameDraft}
            maxlength={MAX_MAP_LABEL_LENGTH}
            placeholder="Pin name"
            disabled={isLocked(singlePin, 'name')}
            onblur={commitName}
            onkeydown={handleNameKeydown}
          />
        </div>

        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <label class="canvas-field-name" for={locationInputId}>
              Location
            </label>
            {@render inlineLink(
              singlePin,
              'coordinates',
              singlePin.links.coordinates,
            )}
          </div>
          <div class="map-location-input-row">
            <input
              id={locationInputId}
              type="text"
              class="map-panel-input"
              bind:value={locationDraft}
              placeholder="52.3702, 4.8952 or map URL"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              disabled={isLocked(singlePin, 'coordinates')}
              aria-invalid={locationError ? 'true' : 'false'}
              aria-describedby={locationError ? locationErrorId : undefined}
              oninput={() => {
                if (locationError) locationError = ''
              }}
              onblur={() => {
                if (locationDraft.trim() !== '') commitLocation()
              }}
              onkeydown={handleLocationKeydown}
            />
            {#if singlePin.coordinates}
              <button
                type="button"
                class="icon-button borderless map-mini-icon-btn"
                aria-label="Copy coordinates"
                title="Copy coordinates"
                onclick={() => onCopyCoordinates(singlePin)}
              >
                <Icon name="copy" size={14} />
              </button>
              <a
                href={osmExternalUrl(
                  singlePin.coordinates.lat,
                  singlePin.coordinates.lng,
                )}
                target="_blank"
                rel="noopener noreferrer"
                referrerpolicy="no-referrer"
                class="icon-button borderless map-mini-icon-btn map-card-external-link"
                aria-label="Open in OpenStreetMap"
                title="Open in OpenStreetMap"
              >
                <Icon name="external-link" size={14} />
              </a>
            {/if}
          </div>
          {#if locationError}
            <p id={locationErrorId} class="map-card-field-error" role="alert">
              {locationError}
            </p>
          {:else if linkStatusNote(singlePin)}
            <p class="map-card-field-hint" role="status">
              {linkStatusNote(singlePin)}
            </p>
          {/if}
        </div>

        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Icon</span>
            {@render inlineLink(singlePin, 'icon', singlePin.links.icon)}
          </div>
          {@render iconPicker(isLocked(singlePin, 'icon'), 'selection')}
        </div>

        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Color</span>
            {@render inlineLink(singlePin, 'color', singlePin.links.color)}
          </div>
          {@render colorSwatches(isLocked(singlePin, 'color'))}
        </div>

        <div class="map-panel-actions">
          <button
            type="button"
            class="secondary small"
            onclick={() => onStartLinkFromPin(singlePin.id)}
          >
            <Icon name="arrow-straight" size={13} />
            <span>Link to pin</span>
          </button>
          <button
            type="button"
            class="secondary small"
            aria-label="Duplicate pin"
            title="Duplicate (Ctrl+D)"
            onclick={onDuplicateSelected}
          >
            <Icon name="copy" size={13} />
          </button>
          <button
            type="button"
            class="secondary small danger"
            aria-label="Delete pin"
            title="Delete (Del)"
            onclick={onRemoveSelected}
          >
            <Icon name="trash" size={13} />
          </button>
        </div>
      {/if}
    {:else if singleLink}
      <p class="map-link-endpoints">
        <span>{pinDisplayName(singleLink.start)}</span>
        <span aria-hidden="true">→</span>
        <span>{pinDisplayName(singleLink.end)}</span>
      </p>

      {#if !canWrite}
        {#if singleLink.name}
          <p class="map-reader-name">{singleLink.name}</p>
        {/if}
      {:else}
        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <label class="canvas-field-name" for={nameInputId}>Label</label>
            {@render inlineLink(singleLink, 'name', singleLink.links.name)}
          </div>
          <input
            id={nameInputId}
            type="text"
            class="map-panel-input"
            bind:value={nameDraft}
            maxlength={MAX_MAP_LABEL_LENGTH}
            placeholder="Optional link label"
            disabled={isLocked(singleLink, 'name')}
            onblur={commitName}
            onkeydown={handleNameKeydown}
          />
        </div>

        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Color</span>
            {@render inlineLink(singleLink, 'color', singleLink.links.color)}
          </div>
          {@render colorSwatches(isLocked(singleLink, 'color'))}
        </div>

        <div class="canvas-field wide">
          <span class="canvas-field-name">Line style</span>
          <div class="canvas-swatches">
            {#each STROKE_STYLES as choice (choice.value)}
              <button
                type="button"
                class="canvas-width canvas-choice"
                class:active={singleLink.stroke_style === choice.value}
                aria-pressed={singleLink.stroke_style === choice.value}
                aria-label={choice.label}
                title={choice.label}
                onclick={() => chooseStrokeStyle(choice.value)}
              >
                <Icon name={choice.icon} />
              </button>
            {/each}
          </div>
        </div>

        <div class="canvas-field wide">
          <span class="canvas-field-name">Arrow</span>
          <div class="canvas-swatches">
            {#each ARROW_CHOICES as choice (choice.value)}
              <button
                type="button"
                class="canvas-width canvas-choice"
                class:active={singleLink.arrow === choice.value}
                aria-pressed={singleLink.arrow === choice.value}
                aria-label={choice.label}
                title={choice.label}
                onclick={() => chooseArrow(choice.value)}
              >
                <Icon name={choice.icon} />
              </button>
            {/each}
          </div>
        </div>

        <div class="map-panel-actions">
          <button
            type="button"
            class="secondary small"
            onclick={reverseSingleLink}
          >
            <Icon name="refresh" size={13} />
            <span>Reverse</span>
          </button>
          <button
            type="button"
            class="secondary small danger"
            aria-label="Delete link"
            title="Delete (Del)"
            onclick={onRemoveSelected}
          >
            <Icon name="trash" size={13} />
          </button>
        </div>
      {/if}
    {:else if canWrite}
      {#if onlyPins}
        <div class="canvas-field wide">
          <span class="canvas-field-name">Icon</span>
          {@render iconPicker(false, 'selection')}
        </div>
      {/if}
      <div class="canvas-field wide">
        <span class="canvas-field-name">Color</span>
        {@render colorSwatches(false)}
      </div>
      {#if onlyLinks}
        <div class="canvas-field wide">
          <span class="canvas-field-name">Line style</span>
          <div class="canvas-swatches">
            {#each STROKE_STYLES as choice (choice.value)}
              <button
                type="button"
                class="canvas-width canvas-choice"
                class:active={currentStrokeStyle === choice.value}
                aria-pressed={currentStrokeStyle === choice.value}
                aria-label={choice.label}
                title={choice.label}
                onclick={() => chooseStrokeStyle(choice.value)}
              >
                <Icon name={choice.icon} />
              </button>
            {/each}
          </div>
        </div>
        <div class="canvas-field wide">
          <span class="canvas-field-name">Arrow</span>
          <div class="canvas-swatches">
            {#each ARROW_CHOICES as choice (choice.value)}
              <button
                type="button"
                class="canvas-width canvas-choice"
                class:active={currentArrow === choice.value}
                aria-pressed={currentArrow === choice.value}
                aria-label={choice.label}
                title={choice.label}
                onclick={() => chooseArrow(choice.value)}
              >
                <Icon name={choice.icon} />
              </button>
            {/each}
          </div>
        </div>
      {/if}
      <div class="map-panel-actions">
        {#if selectedPins.length > 0}
          <button
            type="button"
            class="secondary small"
            onclick={onDuplicateSelected}
          >
            <Icon name="copy" size={13} />
            <span>Duplicate</span>
          </button>
        {/if}
        <button
          type="button"
          class="secondary small danger"
          onclick={onRemoveSelected}
        >
          <Icon name="trash" size={13} />
          <span>Delete</span>
        </button>
      </div>
    {/if}
  </div>
{/if}

{#if emojiAnchor && EmojiPickerComponent}
  <EmojiPickerComponent
    x={emojiAnchor.x}
    y={emojiAnchor.y}
    ariaLabel="Choose pin emoji"
    onpick={handlePickEmoji}
    onclose={() => {
      emojiAnchor = null
      restoreEmojiFocus()
    }}
  />
{/if}
