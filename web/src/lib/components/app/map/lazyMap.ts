import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyMapLinkPanel = createLazyComponent(
  () => import('@/lib/components/map/MapLinkPanel.svelte'),
)
