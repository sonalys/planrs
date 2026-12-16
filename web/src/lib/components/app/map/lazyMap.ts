import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyMapBlock = createLazyComponent(
  () => import('@/lib/components/map/MapBlock.svelte'),
)

export const lazyMapLinkPanel = createLazyComponent(
  () => import('@/lib/components/map/MapLinkPanel.svelte'),
)
