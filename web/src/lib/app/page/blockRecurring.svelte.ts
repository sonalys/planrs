import {
  markFallbackSchedulePreview,
  recurringWasmVersion,
  waitForRecurringWasm,
} from '@/lib/api/recurringWasm.svelte'
import {
  isWasmLoaded,
  readBlock,
  readBlocksInside,
  scheduleNextRuns,
  setBlockFields,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  evaluateRecurringTask,
  newRecurringTaskBlock,
  nextRecurringScheduleOccurrence,
  normalizeRecurringTask,
  recurringTasksFromBlocks,
  resolveRecurringCompletions,
} from '@/lib/api/wasmRecurring'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import { routingState } from '@/lib/app/core/routing.svelte'
import type {
  SchedulePreview,
  ScheduleTrigger,
} from '@/lib/models/automations/automations'
import {
  type DocumentId,
  newSectionId,
  type SectionId,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import {
  isRecurringCompletionBlock,
  isRecurringTaskBlock,
  normalizeRecurringTaskInput,
  parseAssigneeGroups,
  RECURRING_COMPLETION_BLOCK_TYPE,
  RECURRING_TASK_BLOCK_TYPE,
  type RecurringSchedule,
  type RecurringTaskInput,
  type RecurringTaskState,
} from '@/lib/models/page/recurring'
import type { CoreBlock } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import {
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'

export function blockRecurringTasks(sectionId: string): RecurringTaskState[] {
  const inside = pageDocumentState.snapshot.inside
  return recurringTasksFromBlocks(inside?.[sectionId] ?? [], inside)
}

export function nextRecurringOccurrence(
  schedule: RecurringSchedule,
  anchorMs: number,
  afterMs: number,
): number | null {
  return nextRecurringScheduleOccurrence(schedule, anchorMs, afterMs)
}

export function previewRecurringSchedule(
  trigger: ScheduleTrigger,
): SchedulePreview {
  void recurringWasmVersion()
  if (!isWasmLoaded()) {
    void waitForRecurringWasm()
    const result: SchedulePreview = { next: [] }
    markFallbackSchedulePreview(result)
    return result
  }
  try {
    const normalized: ScheduleTrigger =
      typeof trigger.cron === 'string'
        ? {
            kind: 'schedule',
            cron: trigger.cron.trim(),
            time_zone: trigger.time_zone?.trim() || 'UTC',
          }
        : trigger
    const answer = JSON.parse(
      scheduleNextRuns(JSON.stringify(normalized), Date.now(), 3),
    ) as { next: number[] } | { error: string }
    return 'error' in answer
      ? answer
      : { next: answer.next.map((ms) => new Date(ms).toISOString()) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function currentActorId(): UserId | null {
  return authState.currentUserSummary?.id ?? authState.session?.user_id ?? null
}

function sameOpenPage(pageId: DocumentId | null): boolean {
  return pageId !== null && routingState.selectedId === pageId
}

function extractFields(block: CoreBlock): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(block)) {
    if (key === 'id' || key === 'type' || key === 'parent') continue
    if (value !== undefined) fields[key] = structuredClone(value)
  }
  return fields
}

function beforeIfShown(
  document: WasmCrdtDocument,
  parentId: string,
  beforeId: string | null,
): string | null {
  if (!beforeId) return null
  const block = readBlock(document, beforeId)
  return block && block.parent === parentId ? beforeId : null
}

function nextTaskSibling(
  blocks: readonly CoreBlock[],
  taskId: string,
): string | null {
  const tasks = blocks.filter(isRecurringTaskBlock)
  const index = tasks.findIndex((task) => task.id === taskId)
  return index >= 0 ? (tasks[index + 1]?.id ?? null) : null
}

interface CapturedTaskTree {
  taskFields: Record<string, unknown>
  completions: Array<{ id: SectionId; fields: Record<string, unknown> }>
}

function captureTaskTree(
  document: WasmCrdtDocument,
  taskBlock: CoreBlock,
): CapturedTaskTree {
  const completions = readBlocksInside(document, taskBlock.id)
    .filter(isRecurringCompletionBlock)
    .map((block) => ({
      id: block.id as SectionId,
      fields: extractFields(block),
    }))
  return {
    taskFields: extractFields(taskBlock),
    completions,
  }
}

function restoreTaskTree(
  document: WasmCrdtDocument,
  sectionId: SectionId,
  taskId: SectionId,
  captured: CapturedTaskTree,
  beforeId: string | null,
  made: (update: Uint8Array) => void,
): void {
  const host = readBlock(document, sectionId)
  if (host?.type !== 'recurring') return
  const before = beforeIfShown(document, sectionId, beforeId)
  const additions = [
    {
      block: {
        ...captured.taskFields,
        id: taskId,
        type: RECURRING_TASK_BLOCK_TYPE,
      },
      parent: sectionId,
      before,
    },
    ...captured.completions.map((completion) => ({
      block: {
        ...completion.fields,
        id: completion.id,
        type: RECURRING_COMPLETION_BLOCK_TYPE,
      },
      parent: taskId,
    })),
  ]
  made(document.addBlocks(JSON.stringify(additions)))
}

export async function addRecurringTask(
  sectionId: SectionId,
  input: RecurringTaskInput,
): Promise<SectionId | null> {
  if (!requirePageWrite()) return null
  const normalized = normalizeRecurringTaskInput(input)
  if (!normalized) return null

  const pageId = routingState.selectedId
  const { id: taskId, block } = newRecurringTaskBlock(normalized)
  let captured: CapturedTaskTree = {
    taskFields: extractFields(block),
    completions: [],
  }
  let undoBeforeId: string | null = null

  const write = writePageBlocksOutcome((document, made) => {
    document.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    const host = readBlock(document, sectionId)
    if (host?.type !== 'recurring') return
    made(
      document.addBlocks(
        JSON.stringify([
          {
            block,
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
          const siblings = readBlocksInside(document, sectionId)
          const current = siblings.find(
            (item) => item.id === taskId && isRecurringTaskBlock(item),
          )
          if (!current) return
          captured = captureTaskTree(document, current)
          undoBeforeId = nextTaskSibling(siblings, taskId)
          made(document.removeBlockTrees(JSON.stringify([taskId])))
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          restoreTaskTree(
            document,
            sectionId,
            taskId,
            captured,
            undoBeforeId,
            made,
          )
        })
      },
    })
  }
  return taskId
}

export async function updateRecurringTask(
  sectionId: SectionId,
  taskId: SectionId,
  input: RecurringTaskInput,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const normalized = normalizeRecurringTaskInput(input)
  if (!normalized) return false

  const pageId = routingState.selectedId
  let previousFields: Record<string, unknown> | null = null
  let nextFields: Record<string, unknown> | null = null
  let unchanged = false

  const write = writePageBlocksOutcome((document, made) => {
    document.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    const host = readBlock(document, sectionId)
    if (host?.type !== 'recurring') return
    const existing = readBlock(document, taskId)
    if (
      !existing ||
      !isRecurringTaskBlock(existing) ||
      existing.parent !== sectionId
    ) {
      return
    }
    const prevSeed =
      typeof existing.rotationSeed === 'number'
        ? existing.rotationSeed
        : undefined
    const prevNextDueAt =
      typeof existing.nextDueAt === 'string' ? existing.nextDueAt : null
    const prevNextDueCount =
      typeof existing.nextDueCount === 'number' &&
      Number.isInteger(existing.nextDueCount) &&
      existing.nextDueCount >= 1
        ? existing.nextDueCount
        : null
    let existingNextCount: number | null = null
    const resolveCurrentNextCount = (): number => {
      if (existingNextCount === null) {
        const existingCompletions = resolveRecurringCompletions(
          readBlocksInside(document, taskId),
        )
        existingNextCount = (existingCompletions.at(-1)?.count ?? 0) + 1
      }
      return existingNextCount
    }
    let nextDueAtValue: string | null = prevNextDueAt
    let nextDueCountValue: number | null = prevNextDueCount
    if (normalized.nextDueAt === null) {
      nextDueAtValue = null
      nextDueCountValue = null
    } else if (typeof normalized.nextDueAt === 'string') {
      nextDueAtValue = normalized.nextDueAt
      nextDueCountValue = resolveCurrentNextCount()
    }
    const includeNextDueFields =
      prevNextDueAt !== null ||
      prevNextDueCount !== null ||
      nextDueAtValue !== null ||
      nextDueCountValue !== null
    const prevNextAssignee = tryUserId(existing.nextAssignee)
    const prevNextAssigneeCount =
      typeof existing.nextAssigneeCount === 'number' &&
      Number.isInteger(existing.nextAssigneeCount) &&
      existing.nextAssigneeCount >= 1
        ? existing.nextAssigneeCount
        : prevNextAssignee !== null
          ? 1
          : null
    let nextAssigneeValue: UserId | null = prevNextAssignee
    let nextAssigneeCountValue: number | null = prevNextAssigneeCount
    if (
      normalized.rotationMode === 'unassigned' ||
      normalized.nextAssignee === null
    ) {
      nextAssigneeValue = null
      nextAssigneeCountValue = null
    } else if (typeof normalized.nextAssignee === 'string') {
      nextAssigneeValue = normalized.nextAssignee
      nextAssigneeCountValue = resolveCurrentNextCount()
    }
    const includeNextAssigneeFields =
      prevNextAssignee !== null ||
      prevNextAssigneeCount !== null ||
      nextAssigneeValue !== null ||
      nextAssigneeCountValue !== null
    const prevAssigneeGroups = parseAssigneeGroups(existing.assigneeGroups)
    const nextAssigneeGroups = parseAssigneeGroups(normalized.assigneeGroups)
    const includeAssigneeGroups =
      prevAssigneeGroups.length > 0 || nextAssigneeGroups.length > 0
    const fields: Record<string, unknown> = {
      title: normalized.title,
      schedule: normalized.schedule,
      scheduleMode: normalized.scheduleMode,
      rotationMode: normalized.rotationMode,
      poolMode: normalized.poolMode ?? 'include',
      assignees: normalized.assignees,
      ...(includeAssigneeGroups ? { assigneeGroups: nextAssigneeGroups } : {}),
      rotateAfter: normalized.rotateAfter,
      ...(normalized.rotationSeed !== undefined
        ? { rotationSeed: normalized.rotationSeed }
        : prevSeed !== undefined
          ? { rotationSeed: prevSeed }
          : {}),
      ...(includeNextDueFields
        ? { nextDueAt: nextDueAtValue, nextDueCount: nextDueCountValue }
        : {}),
      ...(includeNextAssigneeFields
        ? {
            nextAssignee: nextAssigneeValue,
            nextAssigneeCount: nextAssigneeCountValue,
          }
        : {}),
    }
    previousFields = {
      title: existing.title ?? '',
      schedule: existing.schedule ?? null,
      scheduleMode: existing.scheduleMode ?? 'fixed',
      rotationMode: existing.rotationMode ?? 'unassigned',
      poolMode: existing.poolMode === 'exclude' ? 'exclude' : 'include',
      assignees: Array.isArray(existing.assignees)
        ? [...existing.assignees]
        : [],
      ...(includeAssigneeGroups ? { assigneeGroups: prevAssigneeGroups } : {}),
      rotateAfter: existing.rotateAfter ?? 1,
      ...(prevSeed !== undefined ? { rotationSeed: prevSeed } : {}),
      ...(includeNextDueFields
        ? { nextDueAt: prevNextDueAt, nextDueCount: prevNextDueCount }
        : {}),
      ...(includeNextAssigneeFields
        ? {
            nextAssignee: prevNextAssignee,
            nextAssigneeCount: prevNextAssigneeCount,
          }
        : {}),
    }
    if (sameValue(previousFields, fields)) {
      unchanged = true
      return
    }
    nextFields = fields
    made(setBlockFields(document, taskId, fields))
  })

  if (unchanged) return true
  if (write.sent && pageId && previousFields && nextFields) {
    const before = structuredClone(previousFields)
    const after = structuredClone(nextFields)
    const applyFields = (fields: Record<string, unknown>) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const existing = readBlock(document, taskId)
        if (
          !existing ||
          !isRecurringTaskBlock(existing) ||
          existing.parent !== sectionId
        ) {
          return
        }
        made(setBlockFields(document, taskId, fields))
      })
    }
    pushPageHistory({
      undo: () => applyFields(before),
      redo: () => applyFields(after),
    })
  }
  return write.sent
}

export async function removeRecurringTask(
  sectionId: SectionId,
  taskId: SectionId,
): Promise<boolean> {
  if (!requirePageWrite()) return false

  const pageId = routingState.selectedId
  let captured: CapturedTaskTree | null = null
  let beforeId: string | null = null

  const write = writePageBlocksOutcome((document, made) => {
    document.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    const host = readBlock(document, sectionId)
    if (host?.type !== 'recurring') return
    const siblings = readBlocksInside(document, sectionId)
    const existing = siblings.find(
      (item) => item.id === taskId && isRecurringTaskBlock(item),
    )
    if (!existing) return
    captured = captureTaskTree(document, existing)
    beforeId = nextTaskSibling(siblings, taskId)
    made(document.removeBlockTrees(JSON.stringify([taskId])))
  })

  if (write.sent && pageId && captured) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(pageId) || !captured) return
        writePageBlocksOutcome((document, made) => {
          if (!captured) return
          restoreTaskTree(
            document,
            sectionId,
            taskId,
            captured,
            beforeId,
            made,
          )
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const siblings = readBlocksInside(document, sectionId)
          const existing = siblings.find(
            (item) => item.id === taskId && isRecurringTaskBlock(item),
          )
          if (!existing) return
          captured = captureTaskTree(document, existing)
          beforeId = nextTaskSibling(siblings, taskId)
          made(document.removeBlockTrees(JSON.stringify([taskId])))
        })
      },
    })
  }
  return write.sent
}

export async function completeRecurringTask(
  sectionId: SectionId,
  taskId: SectionId,
  options?: { nowMs?: number },
): Promise<SectionId | null> {
  if (!requirePageWrite()) return null
  const actorId = currentActorId()
  if (!actorId) return null

  const pageId = routingState.selectedId
  const nowMs = options?.nowMs ?? Date.now()
  const completionId = newSectionId()
  let completionBlock: CoreBlock | null = null

  const write = writePageBlocksOutcome((document, made) => {
    document.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    const host = readBlock(document, sectionId)
    if (host?.type !== 'recurring') return
    const taskBlock = readBlock(document, taskId)
    if (
      !taskBlock ||
      !isRecurringTaskBlock(taskBlock) ||
      taskBlock.parent !== sectionId
    ) {
      return
    }
    const existingCompletions = readBlocksInside(document, taskId)
    const task = normalizeRecurringTask(taskBlock, existingCompletions)
    if (!task) return
    const evaluation = evaluateRecurringTask(
      task,
      nowMs,
      documentsState.pageWriters,
      coreLifecycle.getUserDirectory(),
    )
    const scheduledFor =
      task.scheduleMode === 'fixed' && evaluation.dueAtMs !== null
        ? new Date(evaluation.dueAtMs).toISOString()
        : undefined
    completionBlock = {
      id: completionId,
      type: RECURRING_COMPLETION_BLOCK_TYPE,
      count: evaluation.nextCount,
      completedBy: actorId,
      completedAt: new Date(nowMs).toISOString(),
      ...(scheduledFor ? { scheduledFor } : {}),
    }
    made(
      document.addBlocks(
        JSON.stringify([
          {
            block: completionBlock,
            parent: taskId,
          },
        ]),
      ),
    )
  })

  if (!write.sent || !completionBlock) return null
  const savedBlock = structuredClone(completionBlock)
  if (pageId) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const existing = readBlock(document, completionId)
          if (!existing || existing.parent !== taskId) return
          made(document.removeBlockTrees(JSON.stringify([completionId])))
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const taskBlock = readBlock(document, taskId)
          if (!taskBlock || taskBlock.parent !== sectionId) return
          made(
            document.addBlocks(
              JSON.stringify([{ block: savedBlock, parent: taskId }]),
            ),
          )
        })
      },
    })
  }
  return completionId
}

export async function undoRecurringCompletion(
  sectionId: SectionId,
  taskId: SectionId,
  completionId: SectionId,
): Promise<boolean> {
  if (!requirePageWrite()) return false

  const pageId = routingState.selectedId
  const removedEntries: Array<{
    id: SectionId
    fields: Record<string, unknown>
  }> = []

  const write = writePageBlocksOutcome((document, made) => {
    document.setDocumentWriters?.(
      documentsState.pageWriters
        ? JSON.stringify(documentsState.pageWriters)
        : null,
    )
    const host = readBlock(document, sectionId)
    if (host?.type !== 'recurring') return
    const taskBlock = readBlock(document, taskId)
    if (!taskBlock || taskBlock.parent !== sectionId) return
    const existing = readBlock(document, completionId)
    if (
      !existing ||
      !isRecurringCompletionBlock(existing) ||
      existing.parent !== taskId
    ) {
      return
    }
    const targetCount = existing.count
    const siblings = readBlocksInside(document, taskId)
    const toRemove = siblings.filter(
      (block) =>
        isRecurringCompletionBlock(block) &&
        (block.id === completionId ||
          (typeof targetCount === 'number' && block.count === targetCount)),
    )
    const ids: string[] = []
    for (const block of toRemove) {
      const id = block.id as SectionId
      removedEntries.push({ id, fields: extractFields(block) })
      ids.push(id)
    }
    if (ids.length === 0) return
    made(document.removeBlockTrees(JSON.stringify(ids)))
  })

  if (write.sent && pageId && removedEntries.length > 0) {
    const saved = structuredClone(removedEntries)
    const savedIds = saved.map((entry) => entry.id)
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const taskBlock = readBlock(document, taskId)
          if (!taskBlock || taskBlock.parent !== sectionId) return
          made(
            document.addBlocks(
              JSON.stringify(
                saved.map((entry) => ({
                  block: {
                    ...entry.fields,
                    id: entry.id,
                    type: RECURRING_COMPLETION_BLOCK_TYPE,
                  },
                  parent: taskId,
                })),
              ),
            ),
          )
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const existingIds = savedIds.filter((id) => {
            const block = readBlock(document, id)
            return block && block.parent === taskId
          })
          if (existingIds.length === 0) return
          made(document.removeBlockTrees(JSON.stringify(existingIds)))
        })
      },
    })
  }
  return write.sent
}
