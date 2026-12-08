import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyCanvasBlock = createLazyComponent(
  () => import('./CanvasBlock.svelte'),
)

export const lazyCanvasEmbed = createLazyComponent(
  () => import('@/lib/components/canvas/embeds/CanvasEmbed.svelte'),
)

export const lazyCanvasLinkPanel = createLazyComponent(
  () => import('./CanvasLinkPanel.svelte'),
)
