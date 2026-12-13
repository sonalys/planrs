<script lang="ts" module>
  import type { Point } from '@/lib/models/canvas/canvas'
  import type { CanvasObjectId } from '@/lib/models/ids'

  export type CanvasMenuState = Point & {
    view: 'menu' | 'properties'
    yBottom?: number
    dot?: { arrow: CanvasObjectId; index: number; at: Point }
  }

  export type PanelTab = 'card' | 'text' | 'image' | 'link' | 'position'
</script>

<script lang="ts">
  import { untrack } from 'svelte'
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'
  import { topbarMinTop } from '@/lib/utils/floatingPanel'
  import {
    arrowLineStyle,
    CANVAS_ARROW_STYLES,
    CANVAS_FONT_SIZES,
    CANVAS_INKS,
    CANVAS_MIN_SIZE,
    CANVAS_PROPERTY_LABELS,
    CANVAS_STROKE_WIDTHS,
    type CanvasArrowStyle,
    type CanvasChange,
    type CanvasInk,
    type CanvasLayerMove,
    type CanvasLink,
    type CanvasObject,
    type CanvasProperty,
    type CanvasStyle,
    type CanvasValues,
    type Rect,
    type Viewport,
    canvasPaint,
    roundCanvas,
  } from '@/lib/models/canvas/canvas'
  import {
    CANVAS_BLOCK_LABELS,
    CANVAS_BLOCK_MIN_SIZE,
    CANVAS_IMAGE_FITS,
    type CanvasImageFit,
    type CanvasLinkConfig,
    canvasImageFit,
    canvasLinkLayout,
  } from '@/lib/models/canvas/canvasBlock'
  import {
    blockContentBox,
    isBlockObject,
    isLocked,
    type Tool,
  } from './canvasGestures'

  interface Props {
    uid: string
    canWrite: boolean
    tool: Tool
    shapeTool: boolean
    menu: CanvasMenuState | null
    actionsOpen: boolean
    menuOpen: boolean
    editedArrow: CanvasObject | null
    single: CanvasObject | null
    selected: CanvasObject[]
    selectedShapes: CanvasObject[]
    selectionBounds?: Rect | null
    viewport?: Viewport | null
    expanded?: boolean
    style: CanvasStyle
    barHeight: number
    canRenameSingle: boolean
    canGroup: boolean
    canUngroup: boolean
    nextPanelCollapsed: boolean
    panelTab: PanelTab
    linkLabel: (link: CanvasLink) => string
    linkAnchor: (property: CanvasProperty) => string
    getRoot: () => HTMLDivElement | null
    getSurface: () => HTMLDivElement | null
    onAct: (action: () => void) => void
    onRemoveDots: (indexes: number[] | 'all') => void
    onOpenProperties: () => void
    onRenameSelected: () => void
    onGroupSelected: () => void
    onUngroupSelected: () => void
    onDuplicateSelected: () => void
    onLayer: (ids: CanvasObjectId[], move: CanvasLayerMove) => void
    onRemoveSelected: () => void
    onSelectTab: (tab: PanelTab) => void
    onClosePanel: (event?: MouseEvent) => void
    onApplyStyle: (values: Partial<CanvasStyle>) => void
    onChange: (changes: CanvasChange[]) => void
    onImageFit?: (objectId: CanvasObjectId, fit: CanvasImageFit) => void
    onLinkLayout?: (
      objectId: CanvasObjectId,
      link: CanvasLinkConfig,
      layout: 'side' | 'stacked',
    ) => void
    onLink: (
      objectId: CanvasObjectId,
      property: CanvasProperty,
      anchor: string,
      at: Point,
    ) => void
    onUnlink: (objectId: CanvasObjectId, property: CanvasProperty) => void
  }

  let {
    uid,
    canWrite,
    tool,
    shapeTool,
    menu,
    actionsOpen,
    menuOpen,
    editedArrow,
    single,
    selected,
    selectedShapes,
    selectionBounds = null,
    viewport = null,
    expanded = false,
    style,
    barHeight,
    canRenameSingle,
    canGroup,
    canUngroup,
    nextPanelCollapsed,
    panelTab,
    linkLabel,
    linkAnchor,
    getRoot,
    getSurface,
    onAct,
    onRemoveDots,
    onOpenProperties,
    onRenameSelected,
    onGroupSelected,
    onUngroupSelected,
    onDuplicateSelected,
    onLayer,
    onRemoveSelected,
    onSelectTab,
    onClosePanel,
    onApplyStyle,
    onChange,
    onImageFit,
    onLinkLayout,
    onLink,
    onUnlink,
  }: Props = $props()

  const ANCHOR_POS =
    typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end')
  const toolAnchorName = $derived(
    `--canvas-tool-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}-${tool}`,
  )
  const isToolPresetPanel = $derived(
    canWrite && !menuOpen && (shapeTool || tool === 'arrow') && !nextPanelCollapsed,
  )

  let panelEl = $state<HTMLDivElement | null>(null)
  let menuEl = $state<HTMLDivElement | null>(null)
  let fallbackLeft = $state<number | null>(null)
  let fallbackTop = $state<number | null>(null)
  let fallbackVisible = $state(true)
  let floatingLeft = $state<number | null>(null)
  let floatingTop = $state<number | null>(null)
  let floatingMaxHeight = $state<number | null>(null)
  let floatingVisible = $state(true)

  export function focusMenu(): void {
    menuEl?.focus({ preventScroll: true })
  }

  export function focusPanel(): void {
    panelEl?.focus({ preventScroll: true })
  }

  // FR-CANVAS-253: read actual sticky `.topbar` bottom edge (e.g. 57px in
  // Apple Glass floating shell vs 44px docked) when inline; use viewport edge
  // when expanded full screen.
  function viewportMinTop(isExpanded = expanded): number {
    return isExpanded ? 8 : topbarMinTop(0, 8)
  }

  // FR-CANVAS-246: anchor the Next-object preset popup below its active toolbar
  // button when CSS Anchor Positioning (`position-area: block-end`) is absent.
  $effect(() => {
    const isExpanded = expanded
    if (!isToolPresetPanel || !panelEl || ANCHOR_POS) {
      fallbackLeft = null
      fallbackTop = null
      fallbackVisible = true
      return
    }
    const node = panelEl
    const activeTool = tool
    const place = () => {
      const anchor = getRoot()?.querySelector<HTMLElement>(
        `[data-canvas-tool="${activeTool}"]`,
      )
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      const minTop = viewportMinTop(isExpanded)
      const hasLayout = rect.width > 0 || rect.height > 0
      const anchorInView =
        !hasLayout ||
        (rect.bottom > minTop &&
          rect.top < window.innerHeight &&
          rect.right > 0 &&
          rect.left < window.innerWidth)
      fallbackVisible = anchorInView
      if (!anchorInView) return
      const width = node.offsetWidth || 248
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
          ? Math.max(minTop, rect.top - 10 - height)
          : Math.max(minTop, below)
      fallbackLeft = Math.round(left)
      fallbackTop = Math.round(top)
    }
    place()
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        place()
      })
    }
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    observer?.observe(node)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  })

  function placeFloatingPanel(): void {
    const activeMenu = menuOpen ? menu : null
    const node = panelEl
    if (!activeMenu || !node) {
      floatingLeft = null
      floatingTop = null
      floatingMaxHeight = null
      floatingVisible = true
      return
    }
    const surface = getSurface()
    if (!surface) return
    const rect = surface.getBoundingClientRect()
    const minTop = viewportMinTop(expanded)
    const hasLayout = rect.width > 0 || rect.height > 0
    const inView =
      !hasLayout ||
      (rect.bottom > minTop &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth)
    floatingVisible = inView
    if (!inView) return
    const width = node.offsetWidth || 248
    // Measure natural height (including vertical border) even if a previous
    // wide-object clamp shrank `max-height` so switching tabs or moving the
    // object can restore full size without 1–2px clamp oscillation.
    const borderY = Math.max(0, node.offsetHeight - node.clientHeight)
    const naturalHeight =
      floatingMaxHeight !== null
        ? Math.max(node.scrollHeight + borderY, node.offsetHeight)
        : node.offsetHeight
    const height = naturalHeight || 280
    const margin = 8
    const maxLeft = Math.max(margin, window.innerWidth - width - margin)
    const maxTop = Math.max(minTop, window.innerHeight - height - margin)

    if (hasLayout && selectionBounds && viewport) {
      const gap = 12
      const objLeft =
        rect.left + selectionBounds.x * viewport.zoom + viewport.x
      const objRight =
        rect.left +
        (selectionBounds.x + selectionBounds.width) * viewport.zoom +
        viewport.x
      const objTop = rect.top + selectionBounds.y * viewport.zoom + viewport.y
      const objBottom =
        rect.top +
        (selectionBounds.y + selectionBounds.height) * viewport.zoom +
        viewport.y

      const rightX = objRight + gap
      const leftX = objLeft - gap - width
      const fitsRight = rightX + width <= window.innerWidth - margin
      const fitsLeft = leftX >= margin
      const centerOnLeft =
        (objLeft + objRight) / 2 < rect.left + rect.width / 2

      const sideTop = () => {
        const anchorTop = Math.max(minTop, objTop)
        const bottomRoom = window.innerHeight - margin - anchorTop
        const topRoom = objBottom - minTop
        const preferred =
          bottomRoom < height && topRoom > bottomRoom
            ? objBottom - height
            : anchorTop
        return Math.max(minTop, Math.min(preferred, maxTop))
      }

      if (fitsRight && (centerOnLeft || !fitsLeft)) {
        floatingMaxHeight = null
        floatingLeft = Math.round(Math.max(margin, Math.min(rightX, maxLeft)))
        floatingTop = Math.round(sideTop())
        return
      }
      if (fitsLeft) {
        floatingMaxHeight = null
        floatingLeft = Math.round(Math.max(margin, Math.min(leftX, maxLeft)))
        floatingTop = Math.round(sideTop())
        return
      }

      const belowTop = objBottom + gap
      const aboveTop = objTop - gap - height
      const belowRoom = window.innerHeight - margin - belowTop
      const aboveRoom = objTop - gap - minTop
      const alignedLeft = Math.max(margin, Math.min(objLeft, maxLeft))
      if (belowRoom >= height || (belowRoom >= aboveRoom && belowRoom >= 160)) {
        floatingLeft = Math.round(alignedLeft)
        if (belowRoom < height) {
          floatingTop = Math.round(Math.max(minTop, belowTop))
          floatingMaxHeight = Math.floor(belowRoom)
        } else {
          floatingMaxHeight = null
          floatingTop = Math.round(Math.max(minTop, Math.min(belowTop, maxTop)))
        }
        return
      }
      if (aboveRoom >= height || aboveRoom >= 160) {
        floatingLeft = Math.round(alignedLeft)
        if (aboveRoom < height) {
          floatingTop = Math.round(minTop)
          floatingMaxHeight = Math.floor(aboveRoom)
        } else {
          floatingMaxHeight = null
          floatingTop = Math.round(Math.max(minTop, Math.min(aboveTop, maxTop)))
        }
        return
      }

      floatingMaxHeight = null
      const rightRoom = window.innerWidth - margin - objRight
      const leftRoom = objLeft - margin
      floatingLeft = Math.round(rightRoom >= leftRoom ? maxLeft : margin)
      floatingTop = Math.round(sideTop())
      return
    }

    floatingMaxHeight = null
    const rawLeft = rect.left + activeMenu.x
    const anchorTop = rect.top + activeMenu.y
    const anchorBottom = rect.top + (activeMenu.yBottom ?? activeMenu.y)
    const bottomRoom = window.innerHeight - margin - anchorTop
    const topRoom = anchorBottom - minTop
    const preferredTop =
      bottomRoom < height && topRoom > bottomRoom
        ? anchorBottom - height
        : anchorTop
    floatingLeft = Math.round(Math.max(margin, Math.min(rawLeft, maxLeft)))
    floatingTop = Math.round(Math.max(minTop, Math.min(preferredTop, maxTop)))
  }

  // FR-CANVAS-248, FR-CANVAS-253: keep observers/listeners registered once per
  // open session rather than re-subscribing on every drag/pan frame.
  $effect(() => {
    const node = menuOpen ? panelEl : null
    if (!node) return
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        placeFloatingPanel()
      })
    }
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    observer?.observe(node)
    window.addEventListener('resize', placeFloatingPanel)
    window.addEventListener('scroll', placeFloatingPanel, true)
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', placeFloatingPanel)
      window.removeEventListener('scroll', placeFloatingPanel, true)
    }
  })

  // Lightweight reactive placement update when selection bounds, viewport,
  // tab, or expanded state change. Untrack `placeFloatingPanel()` so reads of
  // `floatingMaxHeight` inside it never re-trigger this effect.
  $effect(() => {
    void menuOpen
    void menu
    void selectionBounds
    void viewport
    void expanded
    void panelTab
    void panelEl
    untrack(() => placeFloatingPanel())
  })

  // FR-CANVAS-148: the dot the menu was opened on, while it is still that
  // arrow's dot where it was.
  const menuDot = $derived.by(() => {
    const dot = menu?.dot
    if (!dot || editedArrow?.id !== dot.arrow) return null
    const point = editedArrow.points[dot.index]
    return point && point.x === dot.at.x && point.y === dot.at.y
      ? dot.index
      : null
  })

  const panelTitle = $derived(
    !menuOpen
      ? 'Next object'
      : selected.length > 1
        ? `${selected.length} objects`
        : single?.block
          ? CANVAS_BLOCK_LABELS[single.block.type]
          : (single?.shape ?? '').replace(/^./, (letter) =>
              letter.toUpperCase(),
            ),
  )
  const onlyArrows = $derived(
    menuOpen ? selectedShapes.length === 0 : tool === 'arrow',
  )
  const hasArrows = $derived(
    menuOpen
      ? selected.some((object) => object.shape === 'arrow')
      : tool === 'arrow',
  )
  // FR-CANVAS-209, FR-CANVAS-230: text objects have no card border/fill; only
  // rectangles and block objects have corners.
  const onlyText = $derived(
    menuOpen
      ? selected.length > 0 && selected.every((object) => object.shape === 'text')
      : tool === 'text',
  )
  const hasCorners = $derived(
    menuOpen
      ? selected.some(
          (object) => object.shape === 'rectangle' || object.shape === 'block',
        )
      : tool === 'rectangle',
  )
  // FR-CANVAS-195: block objects have no text of their own to align.
  const onlyBlocks = $derived(
    menuOpen && selected.length > 0 && selected.every(isBlockObject),
  )
  const canLinkSingle = $derived(
    menuOpen && single !== null && single.shape !== 'arrow',
  )
  // FR-CANVAS-195, FR-CANVAS-196: one image object's fit, where it may be changed.
  const panelImage = $derived.by(() => {
    const block = menuOpen && onImageFit && single ? single.block : null
    return block?.type === 'image' && single
      ? { id: single.id, fit: canvasImageFit(block) }
      : null
  })
  // FR-CANVAS-195: one link object's card layout, where it may be changed.
  const panelLink = $derived.by(() => {
    const block = menuOpen && onLinkLayout && single ? single.block : null
    if (block?.type !== 'link' || !block.link || !single) return null
    const box = blockContentBox(single, barHeight)
    return {
      id: single.id,
      link: block.link,
      layout: canvasLinkLayout(block.link, box.width, box.height),
    }
  })
  // FR-CANVAS-201: one block object's scale, which may be set back to 100%.
  const panelScale = $derived(
    menuOpen && single && isBlockObject(single)
      ? {
          scale: single.scale,
          fixed: single.scale === 1 || isLocked(single, 'scale'),
        }
      : null,
  )
  const panelStyle = $derived(
    // A shape first: the border an arrow shows is always a line
    // (FR-CANVAS-165), so it would hide a None the shapes have.
    menuOpen && selected[0]
      ? ((selectedShapes[0] ?? selected[0]) as CanvasStyle)
      : style,
  )
  const arrowStyleValue = $derived<CanvasArrowStyle>(
    menuOpen
      ? (selected.find((object) => object.shape === 'arrow')?.arrow_style ??
          style.arrow_style)
      : style.arrow_style,
  )
  // FR-CANVAS-195, FR-CANVAS-229: the text style shown is a shape's with text,
  // not a block object's or arrow's.
  const textStyle = $derived(
    menuOpen
      ? ((selectedShapes.find((object) => !isBlockObject(object)) ??
          panelStyle) as CanvasStyle)
      : style,
  )
  const showBlockValueLink = $derived(
    canLinkSingle &&
      single !== null &&
      isBlockObject(single) &&
      (Boolean(single.links.text) ||
        single.block?.type === 'list' ||
        single.block?.type === 'dict'),
  )

  /** FR-CANVAS-195, FR-CANVAS-196: the panel's fit choice; the same is none. */
  function chooseImageFit(value: string): void {
    if (!panelImage || value === panelImage.fit) return
    onImageFit?.(panelImage.id, value as CanvasImageFit)
  }

  /** FR-CANVAS-195: the panel's card layout choice; the same is none. */
  function chooseLinkLayout(value: string): void {
    if (!panelLink || value === panelLink.layout) return
    onLinkLayout?.(panelLink.id, panelLink.link, value as 'side' | 'stacked')
  }

  /**
   * FR-CANVAS-201: one block object back at 100%, its box shrunk or grown by
   * as much, with its top left corner where it is: one change, so one step
   * of the history.
   */
  function resetScale(): void {
    if (!single || !panelScale || panelScale.fixed) return
    onChange([
      {
        id: single.id,
        values: {
          width: roundCanvas(single.width / single.scale),
          height: roundCanvas(single.height / single.scale),
          scale: 1,
        },
      },
    ])
  }

  /** FR-CANVAS-230, FR-CANVAS-232: commit an edited numeric position or size. */
  function commitPositionValue(
    property: 'x' | 'y' | 'width' | 'height',
    input: HTMLInputElement,
  ): void {
    if (!single || single.shape === 'arrow') return
    const currentRounded = Math.round(single[property])
    const parsed = Number(input.value)
    if (!Number.isFinite(parsed)) {
      input.value = String(currentRounded)
      return
    }
    let next = roundCanvas(parsed)
    if (property === 'width') {
      const min = isBlockObject(single)
        ? CANVAS_BLOCK_MIN_SIZE.width * single.scale
        : CANVAS_MIN_SIZE
      next = Math.max(min, next)
    } else if (property === 'height') {
      const min = isBlockObject(single)
        ? CANVAS_BLOCK_MIN_SIZE.height * single.scale
        : CANVAS_MIN_SIZE
      next = Math.max(min, next)
    }
    input.value = String(Math.round(next))
    if (next === roundCanvas(single[property])) return
    onChange([{ id: single.id, values: { [property]: next } }])
  }

  const LAYERS: Array<{ move: CanvasLayerMove; label: string; glyph: string }> =
    [
      { move: 'back', label: 'Send to back', glyph: '⤓' },
      { move: 'backward', label: 'Send backward', glyph: '↓' },
      { move: 'forward', label: 'Bring forward', glyph: '↑' },
      { move: 'front', label: 'Bring to front', glyph: '⤒' },
    ]

  const POSITION_PROPERTIES: ReadonlyArray<{
    key: 'x' | 'y' | 'width' | 'height'
    label: string
  }> = [
    { key: 'x', label: 'X' },
    { key: 'y', label: 'Y' },
    { key: 'width', label: 'Width' },
    { key: 'height', label: 'Height' },
  ]

  /** One choice of a style property, and the icon that draws what it does. */
  type Choice = { value: string; label: string; title?: string; icon?: IconName }

  // FR-CANVAS-158, FR-CANVAS-160: no border first, as no background is.
  const STROKE_STYLES: ReadonlyArray<
    Choice & { value: CanvasValues['stroke_style'] }
  > = [
    { value: 'none', label: 'No border', icon: 'border-none' },
    { value: 'solid', label: 'Solid border', icon: 'border-solid' },
    { value: 'dashed', label: 'Dashed border', icon: 'border-dashed' },
    { value: 'dotted', label: 'Dotted border', icon: 'border-dotted' },
  ]
  const ARROW_BENDS: ReadonlyArray<Choice & { value: CanvasArrowStyle }> =
    CANVAS_ARROW_STYLES.map((entry) => ({
      value: entry.value,
      label: entry.label,
      title: `${entry.label} — ${entry.key}`,
      icon: entry.icon,
    }))
  const CORNERS: ReadonlyArray<Choice> = [
    { value: 'round', label: 'Rounded corners', icon: 'corner-round' },
    { value: 'sharp', label: 'Straight corners', icon: 'corner-sharp' },
  ]
  const TEXT_ALIGNS: ReadonlyArray<Choice> = [
    { value: 'left', label: 'Align text left' },
    { value: 'center', label: 'Align text centre' },
    { value: 'right', label: 'Align text right' },
  ]
  const TEXT_VALIGNS: ReadonlyArray<Choice> = [
    { value: 'top', label: 'Align text top' },
    { value: 'middle', label: 'Align text middle' },
    { value: 'bottom', label: 'Align text bottom' },
  ]
  // FR-CANVAS-196: an image object's fit, as its image offers it.
  const IMAGE_FITS: ReadonlyArray<Choice & { value: CanvasImageFit }> =
    CANVAS_IMAGE_FITS.map((choice) => ({
      ...choice,
      icon: `image-${choice.value}` as const,
    }))
  // FR-CANVAS-195: a link object's card layout, as its card offers it
  // (FR-LINK-042).
  const LINK_LAYOUTS: ReadonlyArray<Choice & { value: 'side' | 'stacked' }> = [
    { value: 'side', label: 'Image beside text', icon: 'layout-side' },
    { value: 'stacked', label: 'Image on top', icon: 'layout-stacked' },
  ]
  // FR-CANVAS-146: stroke & text colour offer every ink; background also none.
  const STROKE_CHOICES: ReadonlyArray<{ name: CanvasInk; label: string }> =
    CANVAS_INKS
  const FILL_CHOICES: ReadonlyArray<{
    name: CanvasInk | 'transparent'
    label: string
  }> = [{ name: 'transparent', label: 'None' }, ...CANVAS_INKS]

  /**
   * FR-CANVAS-217: split a `Page · Property` label at its last separator so
   * the page name truncates with an ellipsis while `· Property` stays visible.
   */
  function splitLinkLabel(
    label: string,
  ): { page: string; property: string } | null {
    const index = label.lastIndexOf(' · ')
    if (index <= 0) return null
    return { page: label.slice(0, index), property: label.slice(index + 3) }
  }

  function handleTablistKeydown(
    event: KeyboardEvent,
    tabs: ReadonlyArray<{ id: string }>,
  ): void {
    if (tabs.length < 2) return
    const target = event.currentTarget as HTMLElement
    const buttons = [...target.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (currentIndex < 0) return
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % buttons.length
    else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length
    } else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = buttons.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    event.stopPropagation()
    const nextTab = tabs[nextIndex]
    if (nextTab) onSelectTab(nextTab.id as PanelTab)
    buttons[nextIndex]?.focus({ preventScroll: true })
  }
</script>

<!-- FR-CANVAS-231: inline page-property link control alongside a colour picker. -->
{#snippet inlineLink(property: 'stroke' | 'fill' | 'text_color')}
  {#if canLinkSingle && single}
    {@const link = single.links[property]}
    {@const formattedLink = link ? linkLabel(link) : null}
    {@const splitLink = formattedLink ? splitLinkLabel(formattedLink) : null}
    <span class="canvas-field-link" class:linked={Boolean(link)}>
      {#if formattedLink}
        <span
          class="canvas-inline-link-label"
          class:split={Boolean(splitLink)}
          title={formattedLink}
        >
          {#if splitLink}
            <span class="canvas-data-page">{splitLink.page}</span><span
              class="canvas-data-prop">{` · ${splitLink.property}`}</span
            >
          {:else}
            {formattedLink}
          {/if}
        </span>
      {/if}
      <button
        type="button"
        class="canvas-data-link"
        class:active={Boolean(link)}
        aria-label={`Link ${CANVAS_PROPERTY_LABELS[property]} to a page property`}
        title={link
          ? `Linked to ${formattedLink} — click to change`
          : `Link ${CANVAS_PROPERTY_LABELS[property].toLowerCase()} to a page property`}
        data-canvas-link={property}
        onclick={() =>
          onLink(single.id, property, linkAnchor(property), {
            x: single.x,
            y: single.y,
          })}
      >
        <Icon name="link" size={12} />
      </button>
      {#if link}
        <button
          type="button"
          class="canvas-data-link"
          aria-label={`Unlink ${CANVAS_PROPERTY_LABELS[property]}`}
          title="Unlink and keep the value"
          onclick={() => onUnlink(single.id, property)}
        >
          <Icon name="close" size={12} />
        </button>
      {/if}
    </span>
  {/if}
{/snippet}

<!-- FR-CANVAS-146, FR-CANVAS-229: every ink as a swatch, and no background for a fill. -->
{#snippet inks(part: 'stroke' | 'fill' | 'text_color')}
  {@const field =
    part === 'stroke'
      ? 'Stroke'
      : part === 'fill'
        ? 'Background'
        : 'Text colour'}
  {@const paintPart = part === 'fill' ? 'fill' : 'stroke'}
  {@const currentInk = part === 'text_color' ? textStyle.text_color : panelStyle[part]}
  <div class="canvas-swatches" role="group" aria-label={field}>
    {#each part === 'fill' ? FILL_CHOICES : STROKE_CHOICES as choice (choice.name)}
      {@const current = currentInk === choice.name}
      <button
        type="button"
        class="canvas-swatch color-swatch"
        aria-pressed={current}
        aria-label={`${field} ${choice.label.toLowerCase()}`}
        title={choice.label}
        data-ink={choice.name}
        style:--swatch={canvasPaint(choice.name, paintPart)}
        onclick={() =>
          onApplyStyle(
            part === 'stroke'
              ? { stroke: choice.name as CanvasInk }
              : part === 'fill'
                ? { fill: choice.name }
                : { text_color: choice.name as CanvasInk },
          )}
      ></button>
    {/each}
  </div>
{/snippet}

<!-- FR-CANVAS-160, FR-CANVAS-228: each choice shows what it does, as an icon or
     CSS-drawn alignment bars. -->
{#snippet choices(
  property:
    | 'stroke_style'
    | 'arrow_style'
    | 'corner'
    | 'text_align'
    | 'text_valign'
    | 'fit'
    | 'layout',
  options: ReadonlyArray<Choice>,
  current: string,
  choose?: (value: string) => void,
)}
  <div class="canvas-swatches">
    {#each options as choice (choice.value)}
      <button
        type="button"
        class="canvas-width canvas-choice"
        class:active={current === choice.value}
        aria-pressed={current === choice.value}
        aria-label={choice.label}
        title={!menuOpen && choice.title ? choice.title : choice.label}
        data-choice={`${property}:${choice.value}`}
        onclick={() =>
          choose
            ? choose(choice.value)
            : onApplyStyle({ [property]: choice.value })}
      >
        {#if choice.icon}
          <Icon name={choice.icon} />
        {:else}
          <span></span>
        {/if}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet textLinkBlock(target: CanvasObject)}
  {@const link = target.links.text}
  {@const formattedLink = link ? linkLabel(link) : null}
  {@const splitLink = formattedLink ? splitLinkLabel(formattedLink) : null}
  <div class="canvas-field wide canvas-link-section">
    <div class="canvas-field-head">
      <span class="canvas-field-name">Link</span>
      <span class="canvas-field-link" class:linked={Boolean(link)}>
        <button
          type="button"
          class="canvas-data-link"
          class:active={Boolean(link)}
          aria-label="Link Text to a page property"
          title={link
            ? 'Change the linked property'
            : 'Link to a page property'}
          data-canvas-link="text"
          onclick={() =>
            onLink(target.id, 'text', linkAnchor('text'), {
              x: target.x,
              y: target.y,
            })}
        >
          <Icon name="link" size={12} />
        </button>
        {#if link}
          <button
            type="button"
            class="canvas-data-link"
            aria-label="Unlink Text"
            title="Unlink and keep the value"
            onclick={() => onUnlink(target.id, 'text')}
          >
            <Icon name="close" size={12} />
          </button>
        {/if}
      </span>
    </div>
    <div class="canvas-data-row" class:linked={Boolean(link)}>
      <span
        class="canvas-data-value"
        class:split={Boolean(splitLink)}
        title={formattedLink ?? undefined}
      >
        {#if splitLink}
          <span class="canvas-data-page">{splitLink.page}</span><span
            class="canvas-data-prop">{` · ${splitLink.property}`}</span
          >
        {:else}
          {formattedLink ?? 'Not linked'}
        {/if}
      </span>
    </div>
    <p class="canvas-panel-note">
      Stays in sync with the page — edits update the page when writable.
    </p>
  </div>
{/snippet}

{#if actionsOpen && menu}
  {@const surfaceRect = getSurface()?.getBoundingClientRect()}
  <FloatingMenu
    bind:element={menuEl}
    class="canvas-menu floating"
    point={{
      x: (surfaceRect?.left ?? 0) + menu.x,
      y: (surfaceRect?.top ?? 0) + menu.y,
    }}
    placement="bottom-start"
    mode="menu"
    initialFocus="container"
    restoreFocus="escape"
    returnFocusTo={() => getSurface()}
    ariaLabel="Object actions"
    blockContextMenu
    onclose={() => onClosePanel()}
  >
    {#if menuDot !== null}
      <button
        type="button"
        role="menuitem"
        onclick={() => {
          // Read before `onAct` closes the menu.
          const dot = menuDot
          if (dot !== null) onAct(() => onRemoveDots([dot]))
        }}
      >
        <Icon name="close" size={14} />
        <span>Remove dot</span>
      </button>
    {/if}
    {#if editedArrow && editedArrow.points.length > 0}
      <!-- FR-CANVAS-149: straight from end to end again. -->
      <button
        type="button"
        role="menuitem"
        onclick={() => onAct(() => onRemoveDots('all'))}
      >
        <Icon name="arrow" size={14} />
        <span>Remove all dots</span>
      </button>
      <span class="canvas-menu-divider" role="separator"></span>
    {/if}
    <button type="button" role="menuitem" onclick={onOpenProperties}>
      <Icon name="palette" size={14} />
      <span>Properties…</span>
    </button>
    {#if canRenameSingle}
      <!-- FR-CANVAS-191: rename a block object from its top bar. -->
      <button type="button" role="menuitem" onclick={onRenameSelected}>
        <Icon name="pencil" size={14} />
        <span>Rename</span>
      </button>
    {/if}
    {#if canGroup}
      <button
        type="button"
        role="menuitem"
        onclick={() => onAct(onGroupSelected)}
      >
        <Icon name="list" size={14} />
        <span>Group</span>
        <kbd>Ctrl G</kbd>
      </button>
    {/if}
    {#if canUngroup}
      <button
        type="button"
        role="menuitem"
        onclick={() => onAct(onUngroupSelected)}
      >
        <Icon name="list" size={14} />
        <span>Ungroup</span>
        <kbd>Ctrl ⇧ G</kbd>
      </button>
    {/if}
    <button
      type="button"
      role="menuitem"
      onclick={() => onAct(onDuplicateSelected)}
    >
      <Icon name="copy" size={14} />
      <span>Duplicate</span>
      <kbd>Ctrl D</kbd>
    </button>
    <span class="canvas-menu-divider" role="separator"></span>
    {#each LAYERS.toReversed() as layer (layer.move)}
      <button
        type="button"
        role="menuitem"
        onclick={() =>
          onAct(() =>
            onLayer(
              selected.map((object) => object.id),
              layer.move,
            ),
          )}
      >
        <span class="canvas-menu-glyph" aria-hidden="true">
          {layer.glyph}
        </span>
        <span>{layer.label}</span>
      </button>
    {/each}
    <span class="canvas-menu-divider" role="separator"></span>
    <button
      type="button"
      role="menuitem"
      class="danger"
      onclick={() => onAct(onRemoveSelected)}
    >
      <Icon name="trash" size={14} />
      <span>Delete</span>
      <kbd>Del</kbd>
    </button>
  </FloatingMenu>
{/if}

{#if canWrite && (menuOpen || ((shapeTool || tool === 'arrow') && !nextPanelCollapsed))}
  {@const tabs = [
    // FR-CANVAS-230: core tabs renamed to Card, Text, Position.
    { id: 'card', label: 'Card', show: !onlyText },
    // FR-CANVAS-195: block objects alone have no text to align.
    { id: 'text', label: 'Text', show: !onlyArrows && !onlyBlocks },
    { id: 'image', label: 'Image', show: panelImage !== null },
    { id: 'link', label: 'Link', show: panelLink !== null },
    {
      id: 'position',
      label: 'Position',
      show: menuOpen && single !== null && single.shape !== 'arrow',
    },
  ].filter((entry) => entry.show)}
  {@const tab = tabs.some((entry) => entry.id === panelTab)
    ? panelTab
    : ((tabs[0]?.id as PanelTab | undefined) ?? 'card')}
  <div
    bind:this={panelEl}
    class="canvas-panel"
    class:floating={menuOpen}
    class:tool-preset-panel={!menuOpen}
    role="group"
    tabindex="-1"
    aria-label={menuOpen ? 'Object properties' : 'Style of the next object'}
    style:position-anchor={!menuOpen ? toolAnchorName : undefined}
    style:left={menuOpen
      ? floatingLeft !== null
        ? `${floatingLeft}px`
        : menu
          ? `${menu.x}px`
          : undefined
      : fallbackLeft !== null
        ? `${fallbackLeft}px`
        : undefined}
    style:top={menuOpen
      ? floatingTop !== null
        ? `${floatingTop}px`
        : menu
          ? `${menu.y}px`
          : undefined
      : fallbackTop !== null
        ? `${fallbackTop}px`
        : undefined}
    style:max-height={menuOpen && floatingMaxHeight !== null
      ? `${floatingMaxHeight}px`
      : undefined}
    style:visibility={menuOpen
      ? !floatingVisible || floatingLeft === null
        ? 'hidden'
        : undefined
      : !ANCHOR_POS &&
          isToolPresetPanel &&
          (fallbackLeft === null || !fallbackVisible)
        ? 'hidden'
        : undefined}
  >
    <div class="canvas-panel-head">
      <strong>{panelTitle}</strong>
      <button
        type="button"
        class="canvas-panel-close"
        aria-label={menuOpen ? 'Close properties' : 'Hide style panel'}
        title={menuOpen ? 'Close properties (Esc)' : 'Hide style panel'}
        onclick={onClosePanel}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
    {#if tabs.length > 1}
      <!-- svelte-ignore a11y_interactive_supports_focus -->
      <div
        class="canvas-tabs"
        role="tablist"
        aria-label="Properties"
        onkeydown={(event) => handleTablistKeydown(event, tabs)}
      >
        {#each tabs as entry (entry.id)}
          <button
            type="button"
            id={`${uid}-tab-${entry.id}`}
            role="tab"
            aria-selected={tab === entry.id}
            tabindex={tab === entry.id ? 0 : -1}
            class:active={tab === entry.id}
            onclick={() => onSelectTab(entry.id as PanelTab)}
          >
            {entry.label}
          </button>
        {/each}
      </div>
    {/if}

    <div
      class="canvas-tabpanel"
      role="tabpanel"
      aria-labelledby={tabs.length > 1 ? `${uid}-tab-${tab}` : undefined}
    >
      {#if tab === 'card'}
        {#if onlyArrows && hasArrows}
          <!-- FR-CANVAS-228, FR-CANVAS-246: straight, curved, or elbow arrow bend at top of Arrow preset. -->
          <div class="canvas-field">
            <span class="canvas-field-name">Bend</span>
            {@render choices('arrow_style', ARROW_BENDS, arrowStyleValue)}
          </div>
        {/if}
        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Stroke</span>
            {@render inlineLink('stroke')}
          </div>
          {@render inks('stroke')}
        </div>
        {#if !onlyArrows && !onlyText}
          <div class="canvas-field wide">
            <div class="canvas-field-head">
              <span class="canvas-field-name">Background</span>
              {@render inlineLink('fill')}
            </div>
            {@render inks('fill')}
          </div>
        {/if}
        {#if !onlyText}
          <div class="canvas-field">
            <span class="canvas-field-name">Width</span>
            <div class="canvas-swatches">
              {#each CANVAS_STROKE_WIDTHS as width (width)}
                <button
                  type="button"
                  class="canvas-width"
                  class:active={panelStyle.stroke_width === width}
                  aria-pressed={panelStyle.stroke_width === width}
                  aria-label={`Stroke width ${width}`}
                  title={`Stroke width ${width}`}
                  onclick={() => onApplyStyle({ stroke_width: width })}
                >
                  <span style:height={`${width}px`}></span>
                </button>
              {/each}
            </div>
          </div>
          <div class="canvas-field">
            <span class="canvas-field-name">Border</span>
            <!-- FR-CANVAS-159: arrows alone are offered no None. -->
            {@render choices(
              'stroke_style',
              onlyArrows
                ? STROKE_STYLES.filter((choice) => choice.value !== 'none')
                : STROKE_STYLES,
              onlyArrows
                ? arrowLineStyle(panelStyle.stroke_style)
                : panelStyle.stroke_style,
            )}
          </div>
        {/if}
        {#if hasArrows && !onlyArrows}
          <!-- FR-CANVAS-228: straight, curved, or elbow arrow bend for mixed selections. -->
          <div class="canvas-field">
            <span class="canvas-field-name">Bend</span>
            {@render choices('arrow_style', ARROW_BENDS, arrowStyleValue)}
          </div>
        {/if}
        {#if hasCorners}
          <div class="canvas-field">
            <span class="canvas-field-name">Corners</span>
            {@render choices('corner', CORNERS, panelStyle.corner)}
          </div>
        {/if}
        {#if showBlockValueLink && single}
          {@render textLinkBlock(single)}
        {/if}
      {:else if tab === 'text'}
        <!-- FR-CANVAS-229: independent text colour and text sizes. -->
        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Color</span>
            {@render inlineLink('text_color')}
          </div>
          {@render inks('text_color')}
        </div>
        <div class="canvas-field">
          <span class="canvas-field-name">Size</span>
          <div class="canvas-swatches" role="group" aria-label="Text size">
            {#each CANVAS_FONT_SIZES as size (size.value)}
              <button
                type="button"
                class="canvas-width canvas-size-choice"
                class:active={textStyle.font_size === size.value}
                aria-pressed={textStyle.font_size === size.value}
                aria-label={size.label}
                title={size.label}
                data-choice={`font_size:${size.value}`}
                onclick={() => onApplyStyle({ font_size: size.value })}
              >
                {size.short}
              </button>
            {/each}
          </div>
        </div>
        <div class="canvas-field">
          <span class="canvas-field-name">Horizontal</span>
          {@render choices('text_align', TEXT_ALIGNS, textStyle.text_align)}
        </div>
        <div class="canvas-field">
          <span class="canvas-field-name">Vertical</span>
          {@render choices('text_valign', TEXT_VALIGNS, textStyle.text_valign)}
        </div>
        {#if canLinkSingle && single}
          <!-- FR-CANVAS-231: text linking directly in the Text tab. -->
          {@render textLinkBlock(single)}
        {/if}
      {:else if tab === 'image' && panelImage}
        <div class="canvas-field">
          <span class="canvas-field-name">Image</span>
          {@render choices('fit', IMAGE_FITS, panelImage.fit, chooseImageFit)}
        </div>
      {:else if tab === 'link' && panelLink}
        <div class="canvas-field">
          <span class="canvas-field-name">Card</span>
          {@render choices(
            'layout',
            LINK_LAYOUTS,
            panelLink.layout,
            chooseLinkLayout,
          )}
        </div>
      {:else if tab === 'position' && single}
        <!-- FR-CANVAS-230, FR-CANVAS-232: editable position & size without linking. -->
        <div class="canvas-position-grid">
          {#each POSITION_PROPERTIES as field (field.key)}
            <label class="canvas-pos-field">
              <span class="canvas-field-name">{field.label}</span>
              <input
                type="number"
                class="canvas-pos-input"
                aria-label={field.label}
                value={Math.round(single[field.key])}
                disabled={isLocked(single, field.key)}
                onchange={(event) =>
                  commitPositionValue(field.key, event.currentTarget)}
                onkeydown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitPositionValue(field.key, event.currentTarget)
                    event.currentTarget.blur()
                  }
                }}
              />
            </label>
          {/each}
        </div>
        {#if panelScale}
          <!-- FR-CANVAS-201: a corner handle sets the scale (FR-CANVAS-200). -->
          <div class="canvas-field">
            <span class="canvas-field-name">Scale</span>
            <div class="canvas-scale">
              <span class="canvas-scale-value" data-canvas-scale>
                {Math.round(panelScale.scale * 100)}%
              </span>
              <button
                type="button"
                class="canvas-scale-reset"
                disabled={panelScale.fixed}
                onclick={resetScale}
              >
                Reset to 100%
              </button>
            </div>
          </div>
        {/if}
      {/if}
    </div>
  </div>
{/if}
