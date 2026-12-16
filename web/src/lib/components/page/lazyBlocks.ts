import type { PageSectionEntry } from '@/lib/models/types'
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

const LAZY_BLOCKS_BY_TYPE: Record<string, { preload: () => Promise<void> }> = {
  checklist: lazyChecklistBlock,
  comments: lazyCommentsBlock,
  embed: lazyEmbedBlock,
  math: lazyMathBlock,
  poll: lazyPollBlock,
  recurring: lazyRecurringTasksBlock,
  file: lazyFileBlock,
  image: lazyImageBlock,
  link: lazyLinkBlock,
}

export function preloadPageBlockTypes(
  sections: readonly PageSectionEntry[],
): Promise<void> {
  const tasks: Promise<void>[] = []
  let seen: Set<string> | null = null
  for (const section of sections) {
    const loader = LAZY_BLOCKS_BY_TYPE[section.type]
    if (!loader) continue
    if (!seen) seen = new Set()
    if (seen.has(section.type)) continue
    seen.add(section.type)
    tasks.push(loader.preload())
  }
  return tasks.length === 0
    ? Promise.resolve()
    : Promise.all(tasks).then(() => undefined)
}
