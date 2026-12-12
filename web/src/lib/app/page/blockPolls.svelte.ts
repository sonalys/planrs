import {
  type BlockFieldsUpdate,
  readBlock,
  readBlocksInside,
  setBlockFields,
  setBlocksFields,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  type DocumentId,
  newSectionId,
  type SectionId,
  type UserId,
} from '@/lib/models/ids'
import {
  isPollClosed,
  isPollOptionBlock,
  POLL_OPTION_BLOCK_TYPE,
  type PollBlockConfig,
  type PollDeadlineReference,
  type PollOptionState,
  parsePollConfig,
  pollOptionsFromBlocks,
  pollVoteFieldKey,
} from '@/lib/models/page/poll'
import {
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'
import type { CoreBlock } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import {
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import { pagePropertiesState, propertyPathLabel } from './pageProperties.svelte'
import { referencesState } from './references.svelte'

/*
 * DR-0099: every poll block stores its configuration under `poll` on its
 * `map:blocks` record and stores each choice as a child `poll_option` block
 * whose `label` and `vote:<userId>` fields live in `map:fields` so concurrent
 * votes and option edits merge cleanly across replicas (FR-POLL-005).
 */

/**
 * Reactive list of normalized `poll_option` choices inside `sectionId` in
 * display order.
 */
export function blockPollOptions(sectionId: string): PollOptionState[] {
  return pollOptionsFromBlocks(
    pageDocumentState.snapshot.inside?.[sectionId] ?? [],
  )
}

function currentVoterId(): UserId | null {
  return authState.currentUserSummary?.id ?? authState.session?.user_id ?? null
}

function sameOpenPage(pageId: DocumentId | null): boolean {
  return pageId !== null && routingState.selectedId === pageId
}

function beforeIfShown(
  document: WasmCrdtDocument,
  pollId: string,
  beforeId: string | null,
): string | null {
  if (!beforeId) return null
  const block = readBlock(document, beforeId)
  return block && block.parent === pollId ? beforeId : null
}

function nextOptionSibling(
  blocks: readonly CoreBlock[],
  optionId: string,
): string | null {
  const options = blocks.filter(isPollOptionBlock)
  const index = options.findIndex((option) => option.id === optionId)
  return index >= 0 ? (options[index + 1]?.id ?? null) : null
}

function extractOptionFields(block: CoreBlock): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(block)) {
    if (key === 'id' || key === 'type' || key === 'parent') continue
    if (value !== undefined) fields[key] = structuredClone(value)
  }
  return fields
}

function restorePollOption(
  document: WasmCrdtDocument,
  pollId: SectionId,
  optionId: SectionId,
  fields: Readonly<Record<string, unknown>>,
  beforeId: string | null,
  made: (update: Uint8Array) => void,
): void {
  const pollBlock = readBlock(document, pollId)
  if (pollBlock?.type !== 'poll') return
  const before = beforeIfShown(document, pollId, beforeId)
  made(
    document.addBlocks(
      JSON.stringify([
        {
          block: { ...fields, id: optionId, type: POLL_OPTION_BLOCK_TYPE },
          parent: pollId,
          before,
        },
      ]),
    ),
  )
}

/**
 * FR-POLL-011, FR-POLL-012, FR-POLL-013, FR-POLL-014: update the poll
 * configuration (`question`, `multiple`, `deadline`, `closed`) on `sectionId`.
 */
export async function updatePollConfig(
  sectionId: SectionId,
  next: PollBlockConfig,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const normalized = parsePollConfig(next)
  if (!normalized) return false

  const pageId = routingState.selectedId
  let previous: PollBlockConfig = { question: '' }
  let unchanged = false

  const write = writePageBlocksOutcome((document, made) => {
    const current = readBlock(document, sectionId)
    if (current?.type !== 'poll') return
    previous = parsePollConfig(current.poll) ?? { question: '' }
    if (sameValue(previous, normalized)) {
      unchanged = true
      return
    }
    made(document.patchBlock(sectionId, JSON.stringify({ poll: normalized })))
  })

  if (unchanged) return true
  if (write.sent && pageId) {
    const applyConfig = (config: PollBlockConfig) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const current = readBlock(document, sectionId)
        if (current?.type !== 'poll') return
        made(document.patchBlock(sectionId, JSON.stringify({ poll: config })))
      })
    }
    pushPageHistory({
      undo: () => applyConfig(previous),
      redo: () => applyConfig(normalized),
    })
  }
  return write.sent
}

function resolveLivePollDeadline(
  ref: PollDeadlineReference,
): string | undefined {
  // Check live current-page properties first so votes cast right after a local
  // property edit never read a stale cached reference value (FR-POLL-017).
  if (ref.$ref === routingState.selectedId) {
    const live = propertyPathLabel(
      pagePropertiesState.pageProperties,
      ref.property,
    )
    return live || undefined
  }
  const key = referenceValueKey(ref.$ref, null, ref.property)
  if (Object.hasOwn(referencesState.referenceValues, key)) {
    const value = referencesState.referenceValues[key]
    if (value === REDACTED_REFERENCE || value === OFFLINE_REFERENCE) {
      return undefined
    }
    return value
  }
  return undefined
}

/**
 * FR-POLL-003, FR-POLL-004, FR-POLL-005, FR-POLL-012, FR-POLL-013,
 * FR-POLL-014, FR-POLL-017: toggle the signed-in member's vote on `optionId`
 * inside poll `sectionId`.
 *
 * Single-choice polls atomically set `vote:<userId> = true` on `optionId` (or
 * `null` when withdrawing an existing vote) and clear `vote:<userId>` on every
 * other option of that poll in a single `setBlocksFields` update. Multi-choice
 * polls toggle only `optionId`.
 */
export async function togglePollVote(
  sectionId: SectionId,
  optionId: SectionId,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const userId = currentVoterId()
  if (!userId) return false

  const write = writePageBlocksOutcome((document, made) => {
    const pollBlock = readBlock(document, sectionId)
    if (pollBlock?.type !== 'poll') return
    const poll = parsePollConfig(pollBlock.poll) ?? { question: '' }
    const resolvedDeadline = poll.deadlineRef
      ? resolveLivePollDeadline(poll.deadlineRef)
      : undefined
    if (isPollClosed(poll, Date.now(), resolvedDeadline)) return

    const options = pollOptionsFromBlocks(readBlocksInside(document, sectionId))
    const target = options.find((option) => option.id === optionId)
    if (!target) return

    const voteKey = pollVoteFieldKey(userId)
    const alreadyVoted = target.voters.includes(userId)

    if (poll.multiple) {
      made(
        setBlocksFields(document, [
          {
            id: optionId,
            fields: { [voteKey]: alreadyVoted ? null : true },
          },
        ]),
      )
      return
    }

    const updates: BlockFieldsUpdate[] = options.map((option) => ({
      id: option.id,
      fields: {
        [voteKey]: option.id === optionId && !alreadyVoted ? true : null,
      },
    }))
    made(setBlocksFields(document, updates))
  })

  return write.sent
}

/**
 * FR-POLL-008, FR-POLL-014: append a new `poll_option` child block with
 * `label` inside `sectionId`, storing its label in `map:fields`.
 */
export async function addPollOption(
  sectionId: SectionId,
  label: string,
): Promise<SectionId | null> {
  if (!requirePageWrite()) return null
  const trimmed = label.trim()
  if (trimmed === '') return null

  const pageId = routingState.selectedId
  const optionId = newSectionId()
  let capturedFields: Record<string, unknown> = { label: trimmed }
  let undoBeforeId: string | null = null

  const write = writePageBlocksOutcome((document, made) => {
    const pollBlock = readBlock(document, sectionId)
    if (pollBlock?.type !== 'poll') return
    made(
      document.addBlocks(
        JSON.stringify([
          {
            block: {
              id: optionId,
              type: POLL_OPTION_BLOCK_TYPE,
              label: trimmed,
            },
            parent: sectionId,
          },
        ]),
      ),
    )
  })

  if (!write.sent) return null
  if (pageId) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const blocks = readBlocksInside(document, sectionId)
          const current = blocks.find(
            (block) => block.id === optionId && isPollOptionBlock(block),
          )
          if (!current) return
          capturedFields = extractOptionFields(current)
          undoBeforeId = nextOptionSibling(blocks, optionId)
          made(document.removeBlockTrees(JSON.stringify([optionId])))
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          restorePollOption(
            document,
            sectionId,
            optionId,
            capturedFields,
            undoBeforeId,
            made,
          )
        })
      },
    })
  }
  return optionId
}

/**
 * FR-POLL-009, FR-POLL-014: update the `label` field of `optionId` in
 * `map:fields` without touching any existing votes on that option.
 */
export async function renamePollOption(
  sectionId: SectionId,
  optionId: SectionId,
  label: string,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const trimmed = label.trim()
  if (trimmed === '') return false

  const pageId = routingState.selectedId
  let previousLabel = ''
  let unchanged = false

  const write = writePageBlocksOutcome((document, made) => {
    const pollBlock = readBlock(document, sectionId)
    if (pollBlock?.type !== 'poll') return
    const option = readBlock(document, optionId)
    if (!option || !isPollOptionBlock(option) || option.parent !== sectionId) {
      return
    }
    previousLabel = typeof option.label === 'string' ? option.label : ''
    if (previousLabel === trimmed) {
      unchanged = true
      return
    }
    made(setBlockFields(document, optionId, { label: trimmed }))
  })

  if (unchanged) return true
  if (write.sent && pageId) {
    const applyLabel = (nextLabel: string) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const option = readBlock(document, optionId)
        if (
          !option ||
          !isPollOptionBlock(option) ||
          option.parent !== sectionId
        ) {
          return
        }
        made(setBlockFields(document, optionId, { label: nextLabel }))
      })
    }
    pushPageHistory({
      undo: () => applyLabel(previousLabel),
      redo: () => applyLabel(trimmed),
    })
  }
  return write.sent
}

/**
 * FR-POLL-010, FR-POLL-014: remove `optionId` and its vote fields from poll
 * `sectionId` in one atomic CRDT update.
 */
export async function removePollOption(
  sectionId: SectionId,
  optionId: SectionId,
): Promise<boolean> {
  if (!requirePageWrite()) return false

  const pageId = routingState.selectedId
  let capturedFields: Record<string, unknown> | null = null
  let beforeId: string | null = null

  const write = writePageBlocksOutcome((document, made) => {
    const pollBlock = readBlock(document, sectionId)
    if (pollBlock?.type !== 'poll') return
    const blocks = readBlocksInside(document, sectionId)
    const option = blocks.find(
      (block) => block.id === optionId && isPollOptionBlock(block),
    )
    if (!option) return
    capturedFields = extractOptionFields(option)
    beforeId = nextOptionSibling(blocks, optionId)
    made(document.removeBlockTrees(JSON.stringify([optionId])))
  })

  if (write.sent && pageId && capturedFields) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(pageId) || !capturedFields) return
        writePageBlocksOutcome((document, made) => {
          if (!capturedFields) return
          restorePollOption(
            document,
            sectionId,
            optionId,
            capturedFields,
            beforeId,
            made,
          )
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const blocks = readBlocksInside(document, sectionId)
          const option = blocks.find(
            (block) => block.id === optionId && isPollOptionBlock(block),
          )
          if (!option) return
          capturedFields = extractOptionFields(option)
          beforeId = nextOptionSibling(blocks, optionId)
          made(document.removeBlockTrees(JSON.stringify([optionId])))
        })
      },
    })
  }
  return write.sent
}
