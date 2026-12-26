import {
  deterministicRecurringHash,
  evaluateRecurringTask as evaluateRecurringTaskWasm,
  formatRecurringDueBody as formatRecurringDueBodyWasm,
  formatRecurringScheduleSummary as formatRecurringScheduleSummaryWasm,
  recurringTaskTargetsUser as recurringTaskTargetsUserWasm,
  resolveRecurringCompletions as resolveRecurringCompletionsWasm,
  resolveRecurringEligibleAssignees as resolveRecurringEligibleAssigneesWasm,
  resolveRecurringTaskAssignee as resolveRecurringTaskAssigneeWasm,
} from '@/wasm/planrs.js'
import {
  newSectionId,
  type SectionId,
  trySectionId,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import {
  isRecurringTaskBlock,
  parseAssigneeGroups,
  parseAssignees,
  parseNextDueCount,
  parsePoolMode,
  parseRecurringSchedule,
  parseRotateAfter,
  parseRotationMode,
  parseScheduleMode,
  parseTimestampMs,
  RECURRING_TASK_BLOCK_TYPE,
  type RecurringAssigneeResult,
  type RecurringCompletionState,
  type RecurringPoolMode,
  type RecurringSchedule,
  type RecurringTaskEvaluation,
  type RecurringTaskInput,
  type RecurringTaskState,
} from '@/lib/models/page/recurring'
import type { CoreBlock, UserDirectoryEntry } from '@/lib/models/types'
import {
  markFallbackOccurrence,
  recurringWasmVersion,
  waitForRecurringWasm,
} from './recurringWasm.svelte'
import { isWasmLoaded, scheduleNextOccurrence } from './wasm'

type GroupMembershipUser = Pick<
  UserDirectoryEntry,
  'id' | 'groups' | 'deleted_at'
>

function requireWasmLoaded(op: string): void {
  if (!isWasmLoaded()) {
    throw new Error(`WASM is not initialized for ${op}`)
  }
}

export function formatRecurringDueNotificationBody(taskTitle: string): string {
  if (!isWasmLoaded()) {
    const trimmed = taskTitle.trim()
    return trimmed === '' ? 'Recurring task is due' : `${trimmed} task is due`
  }
  return formatRecurringDueBodyWasm(taskTitle)
}

export function recurringScheduleSummary(schedule: RecurringSchedule): string {
  if (!isWasmLoaded()) {
    if (typeof schedule.cron === 'string' && schedule.cron.trim() !== '') {
      return schedule.cron.trim()
    }
    return 'Scheduled'
  }
  return formatRecurringScheduleSummaryWasm(JSON.stringify(schedule))
}

export function nextRecurringScheduleOccurrence(
  schedule: RecurringSchedule,
  anchorMs: number,
  afterMs: number,
): number | null {
  void recurringWasmVersion()
  if (!isWasmLoaded()) {
    markFallbackOccurrence()
    void waitForRecurringWasm()
    return null
  }
  try {
    const normalized: RecurringSchedule =
      typeof schedule.cron === 'string'
        ? {
            cron: schedule.cron.trim(),
            time_zone: schedule.time_zone?.trim() || 'UTC',
          }
        : schedule
    const parsed = JSON.parse(
      scheduleNextOccurrence(JSON.stringify(normalized), anchorMs, afterMs),
    ) as { next?: number | null; error?: string }
    if ('error' in parsed && parsed.error) return null
    return typeof parsed.next === 'number' && Number.isFinite(parsed.next)
      ? parsed.next
      : null
  } catch {
    markFallbackOccurrence()
    return null
  }
}

export function resolveRecurringCompletions(
  blocks: readonly CoreBlock[],
): RecurringCompletionState[] {
  requireWasmLoaded('resolveRecurringCompletions')
  return JSON.parse(
    resolveRecurringCompletionsWasm(JSON.stringify(blocks)),
  ) as RecurringCompletionState[]
}

export function normalizeRecurringTask(
  block: CoreBlock,
  completionBlocks: readonly CoreBlock[],
): RecurringTaskState | null {
  if (!isRecurringTaskBlock(block)) return null
  const id = trySectionId(block.id)
  if (!id) return null
  const title = typeof block.title === 'string' ? block.title.trim() : ''
  const schedule = parseRecurringSchedule(block.schedule) ?? {
    cron: '0 9 * * 1,4',
    time_zone: 'UTC',
  }
  const scheduleMode = parseScheduleMode(block.scheduleMode)
  const rotationMode = parseRotationMode(block.rotationMode)
  const poolMode =
    rotationMode === 'unassigned' ? 'include' : parsePoolMode(block.poolMode)
  const assignees = parseAssignees(block.assignees)
  const assigneeGroups = parseAssigneeGroups(block.assigneeGroups)
  const rotateAfter = parseRotateAfter(block.rotateAfter)
  const rotationSeed =
    typeof block.rotationSeed === 'number' &&
    Number.isInteger(block.rotationSeed) &&
    block.rotationSeed >= 0
      ? block.rotationSeed
      : isWasmLoaded()
        ? deterministicRecurringHash(id)
        : 0
  const created = parseTimestampMs(block.createdAt) ?? {
    iso: new Date(0).toISOString(),
    ms: 0,
  }
  const nextDue = parseTimestampMs(block.nextDueAt)
  const nextDueCount = nextDue
    ? (parseNextDueCount(block.nextDueCount) ?? 1)
    : null
  const nextAssignee = tryUserId(block.nextAssignee)
  const nextAssigneeCount = nextAssignee
    ? (parseNextDueCount(block.nextAssigneeCount) ?? 1)
    : null
  const completions = resolveRecurringCompletions(completionBlocks)
  return {
    id,
    title,
    schedule,
    scheduleMode,
    rotationMode,
    poolMode,
    assignees,
    assigneeGroups,
    rotateAfter,
    rotationSeed,
    createdAt: created.iso,
    createdAtMs: created.ms,
    ...(nextDue ? { nextDueAt: nextDue.iso } : {}),
    nextDueAtMs: nextDue ? nextDue.ms : null,
    nextDueCount,
    ...(nextAssignee ? { nextAssignee } : {}),
    nextAssigneeCount,
    completions,
  }
}

export function recurringTasksFromBlocks(
  taskBlocks: readonly CoreBlock[],
  inside?: Readonly<Record<string, readonly CoreBlock[]>>,
): RecurringTaskState[] {
  const tasks: RecurringTaskState[] = []
  for (const block of taskBlocks) {
    if (!isRecurringTaskBlock(block)) continue
    const task = normalizeRecurringTask(block, inside?.[block.id] ?? [])
    if (task) tasks.push(task)
  }
  return tasks
}

export function newRecurringTaskBlock(
  input: RecurringTaskInput,
  nowMs: number = Date.now(),
): { id: SectionId; block: CoreBlock } {
  const id = newSectionId()
  const rotationSeed =
    input.rotationSeed ??
    (isWasmLoaded()
      ? deterministicRecurringHash(
          `${id}:${Math.floor(Math.random() * 1_000_000_000)}`,
        )
      : Math.floor(Math.random() * 0xffffffff))
  const poolMode =
    input.rotationMode === 'unassigned'
      ? 'include'
      : parsePoolMode(input.poolMode)
  const assigneeGroups = parseAssigneeGroups(input.assigneeGroups)
  return {
    id,
    block: {
      id,
      type: RECURRING_TASK_BLOCK_TYPE,
      title: input.title,
      schedule: input.schedule,
      scheduleMode: input.scheduleMode,
      rotationMode: input.rotationMode,
      ...(poolMode === 'exclude' ? { poolMode } : {}),
      assignees: input.assignees,
      ...(assigneeGroups.length > 0 ? { assigneeGroups } : {}),
      rotateAfter: input.rotateAfter,
      rotationSeed,
      createdAt: new Date(nowMs).toISOString(),
      ...(typeof input.nextDueAt === 'string'
        ? { nextDueAt: input.nextDueAt, nextDueCount: 1 }
        : {}),
      ...(typeof input.nextAssignee === 'string'
        ? { nextAssignee: input.nextAssignee, nextAssigneeCount: 1 }
        : {}),
    },
  }
}

export function resolveEligibleAssignees(
  task: Pick<RecurringTaskState, 'rotationMode' | 'assignees'> & {
    poolMode?: RecurringPoolMode
    assigneeGroups?: readonly string[]
  },
  writableUserIds?: readonly UserId[] | null,
  users?: readonly GroupMembershipUser[] | null,
): { eligible: UserId[]; ineligible: UserId[] } {
  requireWasmLoaded('resolveEligibleAssignees')
  return JSON.parse(
    resolveRecurringEligibleAssigneesWasm(
      JSON.stringify({
        rotationMode: task.rotationMode,
        poolMode: task.poolMode,
        assignees: task.assignees,
        assigneeGroups: task.assigneeGroups ?? [],
        ...(writableUserIds != null ? { writableUserIds } : {}),
        ...(users != null ? { users } : {}),
      }),
    ),
  ) as { eligible: UserId[]; ineligible: UserId[] }
}

export function resolveTaskAssignee(
  task: Pick<
    RecurringTaskState,
    'id' | 'rotationMode' | 'assignees' | 'rotateAfter' | 'rotationSeed'
  > & {
    poolMode?: RecurringPoolMode
    assigneeGroups?: readonly string[]
    nextAssignee?: UserId | null
    nextAssigneeCount?: number | null
    completions?: readonly Pick<RecurringCompletionState, 'completedBy'>[]
  },
  completedCount: number,
  writableUserIds?: readonly UserId[] | null,
  users?: readonly GroupMembershipUser[] | null,
): RecurringAssigneeResult {
  requireWasmLoaded('resolveTaskAssignee')
  return JSON.parse(
    resolveRecurringTaskAssigneeWasm(
      JSON.stringify({
        id: task.id,
        rotationMode: task.rotationMode,
        poolMode: task.poolMode,
        assignees: task.assignees,
        assigneeGroups: task.assigneeGroups ?? [],
        rotateAfter: task.rotateAfter,
        rotationSeed: task.rotationSeed,
        completedCount: Math.max(0, Math.floor(completedCount)),
        completions: task.completions ?? [],
        ...(task.nextAssignee != null
          ? {
              nextAssignee: task.nextAssignee,
              nextAssigneeCount: task.nextAssigneeCount ?? 1,
            }
          : {}),
        ...(writableUserIds != null ? { writableUserIds } : {}),
        ...(users != null ? { users } : {}),
      }),
    ),
  ) as RecurringAssigneeResult
}

export function evaluateRecurringTask(
  task: RecurringTaskState,
  nowMs: number = Date.now(),
  writableUserIds?: readonly UserId[] | null,
  users?: readonly GroupMembershipUser[] | null,
): RecurringTaskEvaluation {
  if (!isWasmLoaded()) {
    markFallbackOccurrence()
    void waitForRecurringWasm()
    const lastCompletion = task.completions.at(-1) ?? null
    const completedCount = lastCompletion ? lastCompletion.count : 0
    return {
      currentAssignee: null,
      nextAssignee: null,
      turnIndex: 0,
      turnTotal: 0,
      eligibleAssignees: [],
      ineligibleAssignees: [],
      completedCount,
      nextCount: completedCount + 1,
      lastCompletion,
      dueAtMs: null,
      status: lastCompletion ? 'done' : 'upcoming',
    }
  }
  return JSON.parse(
    evaluateRecurringTaskWasm(
      JSON.stringify({
        task: {
          ...task,
          assigneeGroups: task.assigneeGroups ?? [],
        },
        nowMs,
        ...(writableUserIds != null ? { writableUserIds } : {}),
        ...(users != null ? { users } : {}),
      }),
    ),
  ) as RecurringTaskEvaluation
}

export function recurringTaskTargetsUser(
  task: Pick<RecurringTaskState, 'rotationMode' | 'assigneeGroups'>,
  evaluation: Pick<
    RecurringTaskEvaluation,
    'currentAssignee' | 'eligibleAssignees'
  >,
  userId: UserId | null,
): boolean {
  if (userId === null) return false
  requireWasmLoaded('recurringTaskTargetsUser')
  return recurringTaskTargetsUserWasm(
    JSON.stringify({
      rotationMode: task.rotationMode,
      assigneeGroups: task.assigneeGroups ?? [],
      currentAssignee: evaluation.currentAssignee,
      eligibleAssignees: evaluation.eligibleAssignees,
      userId,
    }),
  )
}
