import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyChecklistBlock = createLazyComponent(
  () => import('@/lib/components/checklist/ChecklistBlock.svelte'),
)

export const lazyCommentsBlock = createLazyComponent(
  () => import('@/lib/components/blocks/CommentsBlock.svelte'),
)

export const lazyEmbedBlock = createLazyComponent(
  () => import('@/lib/components/blocks/EmbedBlock.svelte'),
)

export const lazyMathBlock = createLazyComponent(
  () => import('@/lib/components/blocks/MathBlock.svelte'),
)

export const lazyPollBlock = createLazyComponent(
  () => import('@/lib/components/blocks/PollBlock.svelte'),
)

export const lazyRecurringTasksBlock = createLazyComponent(
  () => import('@/lib/components/blocks/RecurringTasksBlock.svelte'),
)

export const lazyFileBlock = createLazyComponent(
  () => import('@/lib/components/media/FileBlock.svelte'),
)

export const lazyImageBlock = createLazyComponent(
  () => import('@/lib/components/media/ImageBlock.svelte'),
)

export const lazyLinkBlock = createLazyComponent(
  () => import('@/lib/components/media/LinkBlock.svelte'),
)
