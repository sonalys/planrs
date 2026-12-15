import { describe, expect, it } from 'vitest'
import { newSectionId, type SectionId, userId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import {
  evaluateRecurringTask,
  fallbackNextOccurrence,
  intervalMinutesFromParts,
  intervalPartsFromMinutes,
  normalizeRecurringTask,
  normalizeRecurringTaskInput,
  RECURRING_COMPLETION_BLOCK_TYPE,
  RECURRING_TASK_BLOCK_TYPE,
  type RecurringTaskState,
  recurringScheduleSummary,
  resolveEligibleAssignees,
  resolveRecurringCompletions,
  resolveTaskAssignee,
  sortEvaluatedRecurringTasks,
} from './recurring'

const ALICE = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB = userId('0190a000-0000-7000-8000-0000000000b2')
const CAROL = userId('0190a000-0000-7000-8000-0000000000c3')
const DAVE = userId('0190a000-0000-7000-8000-0000000000d4')

const T0 = Date.parse('2026-12-01T09:00:00.000Z')
const DAY_MS = 86_400_000

function makeTask(
  overrides: Partial<RecurringTaskState> = {},
): RecurringTaskState {
  return {
    id: newSectionId(),
    title: 'Clean cat bowl',
    schedule: { every_minutes: 3 * 1440 },
    scheduleMode: 'fixed',
    rotationMode: 'rotate',
    poolMode: 'include',
    assignees: [ALICE, BOB],
    rotateAfter: 1,
    rotationSeed: 12345,
    createdAt: new Date(T0).toISOString(),
    createdAtMs: T0,
    completions: [],
    ...overrides,
  }
}

describe('recurring task model', () => {
  it('resolves duplicate completion counts with FWW (earliest timestamp, then lowest id) rather than LWW', () => {
    const earlierId = '0190a000-0000-7000-8000-000000000010' as SectionId
    const laterId = '0190a000-0000-7000-8000-000000000020' as SectionId
    const tieLowId = '0190a000-0000-7000-8000-000000000030' as SectionId
    const tieHighId = '0190a000-0000-7000-8000-000000000040' as SectionId

    const rawBlocks: CoreBlock[] = [
      {
        id: laterId,
        type: RECURRING_COMPLETION_BLOCK_TYPE,
        count: 1,
        completedBy: BOB,
        completedAt: '2026-12-02T09:05:00.000Z',
      },
      {
        id: earlierId,
        type: RECURRING_COMPLETION_BLOCK_TYPE,
        count: 1,
        completedBy: ALICE,
        completedAt: '2026-12-02T09:00:00.000Z',
      },
      {
        id: tieHighId,
        type: RECURRING_COMPLETION_BLOCK_TYPE,
        count: 2,
        completedBy: BOB,
        completedAt: '2026-12-05T09:00:00.000Z',
      },
      {
        id: tieLowId,
        type: RECURRING_COMPLETION_BLOCK_TYPE,
        count: 2,
        completedBy: ALICE,
        completedAt: '2026-12-05T09:00:00.000Z',
      },
    ]

    const resolved = resolveRecurringCompletions(rawBlocks)
    expect(resolved).toHaveLength(2)
    expect(resolved[0]).toMatchObject({
      id: earlierId,
      count: 1,
      completedBy: ALICE,
      conflictCount: 1,
    })
    expect(resolved[1]).toMatchObject({
      id: tieLowId,
      count: 2,
      completedBy: ALICE,
      conflictCount: 1,
    })
  })

  it('rotates assignees after 1 or X completions and supports deterministic random and unassigned modes', () => {
    const rotateOne = makeTask({
      rotationMode: 'rotate',
      assignees: [ALICE, BOB, CAROL],
      rotateAfter: 1,
    })
    expect(resolveTaskAssignee(rotateOne, 0)).toMatchObject({
      currentAssignee: ALICE,
      nextAssignee: BOB,
      turnIndex: 1,
      turnTotal: 1,
    })
    expect(resolveTaskAssignee(rotateOne, 1)).toMatchObject({
      currentAssignee: BOB,
      nextAssignee: CAROL,
    })
    expect(resolveTaskAssignee(rotateOne, 2)).toMatchObject({
      currentAssignee: CAROL,
      nextAssignee: ALICE,
    })

    const rotateTwo = makeTask({
      title: 'Clean cat water fountain',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB],
      rotateAfter: 2,
    })
    expect(resolveTaskAssignee(rotateTwo, 0)).toMatchObject({
      currentAssignee: ALICE,
      nextAssignee: ALICE,
      turnIndex: 1,
      turnTotal: 2,
    })
    expect(resolveTaskAssignee(rotateTwo, 1)).toMatchObject({
      currentAssignee: ALICE,
      nextAssignee: BOB,
      turnIndex: 2,
      turnTotal: 2,
    })
    expect(resolveTaskAssignee(rotateTwo, 2)).toMatchObject({
      currentAssignee: BOB,
      nextAssignee: BOB,
      turnIndex: 1,
      turnTotal: 2,
    })
    expect(resolveTaskAssignee(rotateTwo, 3)).toMatchObject({
      currentAssignee: BOB,
      nextAssignee: ALICE,
      turnIndex: 2,
      turnTotal: 2,
    })

    const randomTask = makeTask({
      rotationMode: 'random',
      assignees: [ALICE, BOB, CAROL],
      rotateAfter: 2,
      rotationSeed: 777,
    })
    const firstRun = resolveTaskAssignee(randomTask, 0)
    const secondRun = resolveTaskAssignee(randomTask, 0)
    expect(firstRun).toEqual(secondRun)
    expect(firstRun.currentAssignee).toBe(
      resolveTaskAssignee(randomTask, 1).currentAssignee,
    )
    expect([ALICE, BOB, CAROL]).toContain(firstRun.currentAssignee)

    const unassignedTask = makeTask({
      title: 'Clean litterbox',
      rotationMode: 'unassigned',
      assignees: [ALICE, BOB],
    })
    expect(resolveTaskAssignee(unassignedTask, 0)).toMatchObject({
      currentAssignee: null,
      nextAssignee: null,
      eligibleAssignees: [],
      ineligibleAssignees: [],
    })
  })

  it('accounts for write access in user rotation by skipping non-writers and rotating all editors when unassigned explicitly', () => {
    const explicitTask = makeTask({
      rotationMode: 'rotate',
      assignees: [BOB, CAROL, ALICE],
      rotateAfter: 1,
    })

    const withWriters = resolveTaskAssignee(explicitTask, 0, [ALICE, BOB])
    expect(withWriters).toMatchObject({
      currentAssignee: BOB,
      nextAssignee: ALICE,
      eligibleAssignees: [BOB, ALICE],
      ineligibleAssignees: [CAROL],
    })
    expect(
      resolveTaskAssignee(explicitTask, 1, [ALICE, BOB]).currentAssignee,
    ).toBe(ALICE)
    expect(
      resolveTaskAssignee(explicitTask, 2, [ALICE, BOB]).currentAssignee,
    ).toBe(BOB)

    const allLostWrite = resolveTaskAssignee(explicitTask, 0, [DAVE])
    expect(allLostWrite).toMatchObject({
      currentAssignee: null,
      nextAssignee: null,
      eligibleAssignees: [],
      ineligibleAssignees: [BOB, CAROL, ALICE],
    })

    const allEditorsTask = makeTask({
      rotationMode: 'rotate',
      assignees: [],
      rotateAfter: 1,
    })
    expect(
      resolveEligibleAssignees(allEditorsTask, [CAROL, ALICE, BOB]),
    ).toEqual({
      eligible: [ALICE, BOB, CAROL],
      ineligible: [],
    })
    expect(
      resolveTaskAssignee(allEditorsTask, 0, [BOB, ALICE]).currentAssignee,
    ).toBe(ALICE)
    expect(
      resolveTaskAssignee(allEditorsTask, 1, [BOB, ALICE]).currentAssignee,
    ).toBe(BOB)
    expect(
      resolveTaskAssignee(allEditorsTask, 0, [BOB]).currentAssignee,
    ).toBe(BOB)
    expect(
      resolveTaskAssignee(allEditorsTask, 0, []).currentAssignee,
    ).toBeNull()

    const blacklistTask = makeTask({
      rotationMode: 'rotate',
      poolMode: 'exclude',
      assignees: [BOB],
      rotateAfter: 1,
    })
    expect(
      resolveEligibleAssignees(blacklistTask, [CAROL, BOB, ALICE]),
    ).toEqual({
      eligible: [ALICE, CAROL],
      ineligible: [],
    })
    expect(
      resolveTaskAssignee(blacklistTask, 0, [CAROL, BOB, ALICE]).currentAssignee,
    ).toBe(ALICE)
    expect(
      resolveTaskAssignee(blacklistTask, 1, [CAROL, BOB, ALICE]).currentAssignee,
    ).toBe(CAROL)
    expect(
      resolveTaskAssignee(blacklistTask, 0, [BOB]).currentAssignee,
    ).toBeNull()
  })

  it('moves a non-scheduled pool completer to the back of the rotation queue so they are not next again', () => {
    const taskId = newSectionId()
    const base = {
      id: taskId,
      rotationMode: 'rotate' as const,
      assignees: [ALICE, BOB, CAROL],
      rotateAfter: 1,
      rotationSeed: 7,
    }

    const afterBobStepsIn = resolveTaskAssignee(
      { ...base, completions: [{ completedBy: BOB }] },
      1,
      [ALICE, BOB, CAROL],
    )
    expect(afterBobStepsIn).toMatchObject({
      currentAssignee: ALICE,
      nextAssignee: CAROL,
      eligibleAssignees: [ALICE, CAROL, BOB],
      turnIndex: 1,
      turnTotal: 1,
    })

    const afterAliceCompletes = resolveTaskAssignee(
      {
        ...base,
        completions: [{ completedBy: BOB }, { completedBy: ALICE }],
      },
      2,
      [ALICE, BOB, CAROL],
    )
    expect(afterAliceCompletes).toMatchObject({
      currentAssignee: CAROL,
      nextAssignee: BOB,
      eligibleAssignees: [CAROL, BOB, ALICE],
    })

    const twoPerson = {
      ...base,
      assignees: [ALICE, BOB],
      completions: [{ completedBy: BOB }],
    }
    expect(resolveTaskAssignee(twoPerson, 1, [ALICE, BOB])).toMatchObject({
      currentAssignee: ALICE,
      nextAssignee: BOB,
      eligibleAssignees: [ALICE, BOB],
    })

    const rotateTwo = {
      ...base,
      rotateAfter: 2,
      completions: [{ completedBy: ALICE }, { completedBy: BOB }],
    }
    expect(
      resolveTaskAssignee(rotateTwo, 2, [ALICE, BOB, CAROL]),
    ).toMatchObject({
      currentAssignee: ALICE,
      nextAssignee: CAROL,
      eligibleAssignees: [ALICE, CAROL, BOB],
      turnIndex: 2,
      turnTotal: 2,
    })
  })

  it('sorts your tasks and unassigned tasks before other people tasks, ordered by due time', () => {
    const now = T0 + 10 * DAY_MS
    const othersSoon = makeTask({
      title: 'Bob soon',
      assignees: [BOB],
      schedule: { every_minutes: 1440 },
      createdAtMs: now - 20 * 3_600_000,
    })
    const mineLater = makeTask({
      title: 'Alice later',
      assignees: [ALICE],
      schedule: { every_minutes: 3 * 1440 },
      createdAtMs: now - 12 * 3_600_000,
    })
    const unassignedDueNow = makeTask({
      title: 'Unassigned now',
      scheduleMode: 'after_completion',
      rotationMode: 'unassigned',
      assignees: [],
    })
    const mineOverdue = makeTask({
      title: 'Alice overdue',
      assignees: [ALICE],
      schedule: { every_minutes: 1440 },
      createdAtMs: now - 3 * DAY_MS,
    })
    const othersLater = makeTask({
      title: 'Bob later',
      assignees: [BOB],
      schedule: { every_minutes: 5 * 1440 },
      createdAtMs: now - 3_600_000,
    })

    const rows = [
      othersSoon,
      mineLater,
      unassignedDueNow,
      mineOverdue,
      othersLater,
    ].map((task) => ({
      task,
      evaluation: evaluateRecurringTask(
        task,
        now,
        fallbackNextOccurrence,
        [ALICE, BOB],
      ),
    }))

    const sorted = sortEvaluatedRecurringTasks(rows, ALICE, now)
    expect(sorted.map((entry) => entry.task.title)).toEqual([
      'Alice overdue',
      'Unassigned now',
      'Alice later',
      'Bob soon',
      'Bob later',
    ])
  })

  it('handles after_completion mode so leaving a task incomplete does not schedule the next occurrence', () => {
    const task = makeTask({
      title: 'Clean litterbox',
      schedule: { every_minutes: 3 * 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'unassigned',
      assignees: [],
    })

    const initial = evaluateRecurringTask(
      task,
      T0 + 10 * DAY_MS,
      fallbackNextOccurrence,
    )
    expect(initial.status).toBe('due')
    expect(initial.dueAtMs).toBeNull()
    expect(initial.nextCount).toBe(1)

    const completedAt = T0 + 10 * DAY_MS
    const afterOne = evaluateRecurringTask(
      {
        ...task,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE,
            completedAt: new Date(completedAt).toISOString(),
            completedAtMs: completedAt,
            conflictCount: 0,
          },
        ],
      },
      completedAt + DAY_MS,
      fallbackNextOccurrence,
    )
    expect(afterOne.status).toBe('done')
    expect(afterOne.dueAtMs).toBe(completedAt + 3 * DAY_MS)
    expect(afterOne.nextCount).toBe(2)

    const laterOverdue = evaluateRecurringTask(
      {
        ...task,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE,
            completedAt: new Date(completedAt).toISOString(),
            completedAtMs: completedAt,
            conflictCount: 0,
          },
        ],
      },
      completedAt + 14 * DAY_MS,
      fallbackNextOccurrence,
    )
    expect(laterOverdue.status).toBe('overdue')
    expect(laterOverdue.dueAtMs).toBe(completedAt + 3 * DAY_MS)
  })

  it('handles fixed schedule mode for upcoming, overdue, early, and late completions', () => {
    const task = makeTask({
      title: 'Clean cat water fountain',
      schedule: { every_minutes: 7 * 1440 },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB],
      rotateAfter: 2,
    })

    const beforeFirstDue = evaluateRecurringTask(
      task,
      T0 + 2 * DAY_MS,
      fallbackNextOccurrence,
    )
    expect(beforeFirstDue.status).toBe('upcoming')
    expect(beforeFirstDue.dueAtMs).toBe(T0 + 7 * DAY_MS)

    const earlyCompleteMs = T0 + 6 * DAY_MS
    const afterEarly = evaluateRecurringTask(
      {
        ...task,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE,
            completedAt: new Date(earlyCompleteMs).toISOString(),
            completedAtMs: earlyCompleteMs,
            scheduledFor: new Date(T0 + 7 * DAY_MS).toISOString(),
            scheduledForMs: T0 + 7 * DAY_MS,
            conflictCount: 0,
          },
        ],
      },
      earlyCompleteMs + 1_000,
      fallbackNextOccurrence,
    )
    expect(afterEarly.status).toBe('done')
    expect(afterEarly.dueAtMs).toBe(T0 + 14 * DAY_MS)

    const lateCompleteMs = T0 + 19 * DAY_MS
    const afterLate = evaluateRecurringTask(
      {
        ...task,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE,
            completedAt: new Date(lateCompleteMs).toISOString(),
            completedAtMs: lateCompleteMs,
            scheduledFor: new Date(T0 + 7 * DAY_MS).toISOString(),
            scheduledForMs: T0 + 7 * DAY_MS,
            conflictCount: 0,
          },
        ],
      },
      lateCompleteMs + 1_000,
      fallbackNextOccurrence,
    )
    expect(afterLate.status).toBe('done')
    expect(afterLate.dueAtMs).toBe(T0 + 21 * DAY_MS)
  })

  it('normalizes task inputs, intervals, and human summaries', () => {
    expect(intervalPartsFromMinutes(10_080)).toEqual({
      every: '1',
      unit: 'weeks',
    })
    expect(intervalMinutesFromParts('3', 'days')).toBe(4320)
    expect(recurringScheduleSummary({ every_minutes: 10_080 })).toBe(
      'Every week',
    )
    expect(recurringScheduleSummary({ every_minutes: 3 * 1440 })).toBe(
      'Every 3 days',
    )
    expect(
      recurringScheduleSummary({ cron: '0 9 * * 1,4', time_zone: 'UTC' }),
    ).toContain('Mon')
    expect(
      recurringScheduleSummary({ cron: '0 9 * * 1,4', time_zone: 'UTC' }),
    ).toContain('Thu')

    const normalized = normalizeRecurringTaskInput({
      title: '  Clean cat bowl  ',
      schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      assignees: [ALICE, ALICE, BOB],
      rotateAfter: 1,
    })
    expect(normalized).toMatchObject({
      title: 'Clean cat bowl',
      assignees: [ALICE, BOB],
      rotateAfter: 1,
    })

    const taskBlock: CoreBlock = {
      id: newSectionId(),
      type: RECURRING_TASK_BLOCK_TYPE,
      title: 'Clean cat bowl',
      schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB],
      rotateAfter: 1,
      rotationSeed: 99,
      createdAt: new Date(T0).toISOString(),
    }
    const parsed = normalizeRecurringTask(taskBlock, [])
    expect(parsed?.title).toBe('Clean cat bowl')
    expect(parsed?.assignees).toEqual([ALICE, BOB])
  })
})
