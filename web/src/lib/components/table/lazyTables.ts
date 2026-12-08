import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyLocalTableView = createLazyComponent(
  () => import('./LocalTableView.svelte'),
)

export const lazyLinkedTableView = createLazyComponent(
  () => import('./LinkedTableView.svelte'),
)
