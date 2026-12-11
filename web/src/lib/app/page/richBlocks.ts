import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import type { SectionId } from '@/lib/models/ids'
import {
  type EmbedBlockConfig,
  parseEmbedConfig,
} from '@/lib/models/page/embed'
import type { ImageBlockEditorSource } from '@/lib/models/page/image'
import { type MapBlockConfig, parseMapConfig } from '@/lib/models/page/map'
import { type MathBlockConfig, parseMathConfig } from '@/lib/models/page/math'
import type { PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { pushPageHistory } from './pageHistory'
import { findPageSection, savePageSection } from './pageSections.svelte'

/**
 * Undoable CRDT writes for single-record rich opaque page blocks (`map`,
 * `math`, `embed`; DR-0099), mirroring `imageBlocks.ts`.
 */

async function writeRichBlock<T>(
  id: SectionId,
  type: 'map' | 'math' | 'embed',
  previous: T | undefined,
  next: T,
  build: (config: T | undefined) => PageSectionEntry,
  editor: ImageBlockEditorSource,
): Promise<boolean> {
  const nextBlock = build(next)
  const current = editor()
  if (current) {
    const written = current.writePageBlock(id, nextBlock)
    if (written) touchSelectedDocument()
    return written
  }
  if (!(await savePageSection(nextBlock))) return false
  const rewrite = async (config: T | undefined): Promise<void> => {
    if (findPageSection(id)?.type === type) {
      await savePageSection(build(config))
    }
  }
  pushPageHistory({
    undo: () => rewrite(previous),
    redo: () => rewrite(next),
  })
  touchSelectedDocument()
  return true
}

/**
 * FR-MAP-006, FR-MAP-007, FR-MAP-008: persist a normalized `MapBlockConfig` on
 * map block `id` as one undoable step.
 */
export async function setMapBlockConfig(
  id: SectionId,
  next: MapBlockConfig,
  editor: ImageBlockEditorSource,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const block = findPageSection(id)
  if (block?.type !== 'map') return false
  const normalized = parseMapConfig(next)
  if (!normalized) return false
  if (sameValue(block.map, normalized)) return false
  return writeRichBlock(
    id,
    'map',
    block.map,
    normalized,
    (map) => (map ? { id, type: 'map', map } : { id, type: 'map' }),
    editor,
  )
}

/**
 * FR-MATH-006: persist a normalized `MathBlockConfig` on math block `id` as
 * one undoable step.
 */
export async function setMathBlockConfig(
  id: SectionId,
  next: MathBlockConfig,
  editor: ImageBlockEditorSource,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const block = findPageSection(id)
  if (block?.type !== 'math') return false
  const normalized = parseMathConfig(next)
  if (!normalized) return false
  if (sameValue(block.math, normalized)) return false
  return writeRichBlock(
    id,
    'math',
    block.math,
    normalized,
    (math) => (math ? { id, type: 'math', math } : { id, type: 'math' }),
    editor,
  )
}

/**
 * FR-EMBED-005, FR-EMBED-009: persist a normalized `EmbedBlockConfig` on embed
 * block `id` as one undoable step.
 */
export async function setEmbedBlockConfig(
  id: SectionId,
  next: EmbedBlockConfig,
  editor: ImageBlockEditorSource,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const block = findPageSection(id)
  if (block?.type !== 'embed') return false
  const normalized = parseEmbedConfig(next)
  if (!normalized) return false
  if (sameValue(block.embed, normalized)) return false
  return writeRichBlock(
    id,
    'embed',
    block.embed,
    normalized,
    (embed) => (embed ? { id, type: 'embed', embed } : { id, type: 'embed' }),
    editor,
  )
}
