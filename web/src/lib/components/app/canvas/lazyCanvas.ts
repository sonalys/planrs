import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyCanvasBlock = createLazyComponent(
  () => import('@/lib/components/canvas/CanvasBlock.svelte'),
)

export const lazyCanvasEmbed = createLazyComponent(
  () => import('./CanvasEmbed.svelte'),
)

export const lazyCanvasLinkPanel = createLazyComponent(
  () => import('@/lib/components/canvas/CanvasLinkPanel.svelte'),
)
