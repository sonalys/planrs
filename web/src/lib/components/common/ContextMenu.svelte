<script lang="ts">
  import type { Snippet } from 'svelte'
  import FloatingMenu from './FloatingMenu.svelte'

  interface Props {
    x: number
    y: number
    right?: number
    anchor?: HTMLElement | null
    anchorFallbackRect?: Pick<
      DOMRect,
      'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'
    > | null
    enter?: boolean
    title?: string
    keepFocus?: readonly (HTMLElement | string | null | undefined)[]
    onclose: () => void
    children: Snippet
  }

  let {
    x,
    y,
    right,
    anchor = null,
    anchorFallbackRect = null,
    enter = false,
    title = '',
    keepFocus = [],
    onclose,
    children,
  }: Props = $props()
</script>

<FloatingMenu
  {anchor}
  {anchorFallbackRect}
  point={anchor ? null : { x, y, ...(right !== undefined ? { right } : {}) }}
  placement={right !== undefined ? 'bottom-end' : 'bottom-start'}
  mode="menu"
  initialFocus={enter ? 'first' : 'container'}
  restoreFocus="escape"
  {keepFocus}
  {title}
  ariaLabel={title || 'Item actions'}
  blockContextMenu
  onclose={() => onclose()}
>
  {@render children()}
</FloatingMenu>
