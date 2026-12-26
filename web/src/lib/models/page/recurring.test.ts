import { describe, expect, it } from 'vitest'
import {
  evaluateRecurringTask,
  newRecurringTaskBlock,
  normalizeRecurringTask,
  recurringScheduleSummary,
  recurringTaskTargetsUser,
  resolveEligibleAssignees,
  resolveRecurringCompletions,
  resolveTaskAssignee,
} from '@/lib/api/wasmRecurring'
import { newSectionId, type SectionId, userId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import {
  dueDateTimePartsInZone,
  intervalMinutesFromParts,
  intervalPartsFromMinutes,
  normalizeRecurringTaskInput,
  RECURRING_COMPLETION_BLOCK_TYPE,
  RECURRING_TASK_BLOCK_TYPE,
  type RecurringTaskState,
  resolveDueDateTimeInZone,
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
      currentAssignee: BOB,
      nextAssignee: CAROL,
      eligibleAssignees: [BOB, CAROL, ALICE],
      turnIndex: 2,
      turnTotal: 2,
    })

    const outsiderDoesNotAdvance = {
      ...base,
      rotateAfter: 2,
      completions: [{ completedBy: ALICE }, { completedBy: DAVE }],
    }
    expect(
      resolveTaskAssignee(outsiderDoesNotAdvance, 2, [ALICE, BOB, CAROL]),
    ).toMatchObject({
      currentAssignee: ALICE,
      nextAssignee: BOB,
      eligibleAssignees: [ALICE, BOB, CAROL],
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
      createdAtMs: now - 3 * DAY_MS,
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
      evaluation: evaluateRecurringTask(task, now, [ALICE, BOB]),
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

  it('handles after_completion mode so new tasks start upcoming and leaving a task incomplete does not schedule the next occurrence', () => {
    const task = makeTask({
      title: 'Clean litterbox',
      schedule: { every_minutes: 14 * 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'unassigned',
      assignees: [],
    })

    const onCreate = evaluateRecurringTask(task, T0)
    expect(onCreate.status).toBe('upcoming')
    expect(onCreate.dueAtMs).toBe(T0 + 14 * DAY_MS)
    expect(onCreate.nextCount).toBe(1)

    const initialOverdue = evaluateRecurringTask(task, T0 + 20 * DAY_MS)
    expect(initialOverdue.status).toBe('overdue')
    expect(initialOverdue.dueAtMs).toBe(T0 + 14 * DAY_MS)
    expect(initialOverdue.nextCount).toBe(1)

    const completedAt = T0 + 20 * DAY_MS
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
    )
    expect(afterOne.status).toBe('done')
    expect(afterOne.dueAtMs).toBe(completedAt + 14 * DAY_MS)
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
      completedAt + 28 * DAY_MS,
    )
    expect(laterOverdue.status).toBe('overdue')
    expect(laterOverdue.dueAtMs).toBe(completedAt + 14 * DAY_MS)
  })

  it('applies custom nextDueAt on creation and edit, expires on completion, restores on undo, and re-anchors fixed intervals', () => {
    const customFirstMs = Date.parse('2026-12-05T14:00:00.000Z')
    const created = newRecurringTaskBlock(
      {
        title: 'Wash sheets',
        schedule: { every_minutes: 14 * 1440 },
        scheduleMode: 'fixed',
        rotationMode: 'unassigned',
        assignees: [],
        rotateAfter: 1,
        nextDueAt: new Date(customFirstMs).toISOString(),
      },
      T0,
    )
    const parsed = normalizeRecurringTask(created.block, [])
    expect(parsed?.nextDueAtMs).toBe(customFirstMs)
    expect(parsed?.nextDueCount).toBe(1)

    const beforeFirst = evaluateRecurringTask(
      parsed as RecurringTaskState,
      T0 + DAY_MS,
    )
    expect(beforeFirst.status).toBe('upcoming')
    expect(beforeFirst.dueAtMs).toBe(customFirstMs)

    const completedAtMs = customFirstMs + 600_000
    const afterFirst = evaluateRecurringTask(
      {
        ...(parsed as RecurringTaskState),
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE,
            completedAt: new Date(completedAtMs).toISOString(),
            completedAtMs,
            scheduledFor: new Date(customFirstMs).toISOString(),
            scheduledForMs: customFirstMs,
            conflictCount: 0,
          },
        ],
      },
      completedAtMs + 60_000,
    )
    expect(afterFirst.status).toBe('done')
    expect(afterFirst.dueAtMs).toBe(customFirstMs + 14 * DAY_MS)

    const editedSecondMs = Date.parse('2026-12-10T10:00:00.000Z')
    const afterEdit = evaluateRecurringTask(
      {
        ...(parsed as RecurringTaskState),
        scheduleMode: 'after_completion',
        nextDueAt: new Date(editedSecondMs).toISOString(),
        nextDueAtMs: editedSecondMs,
        nextDueCount: 2,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE,
            completedAt: new Date(completedAtMs).toISOString(),
            completedAtMs,
            conflictCount: 0,
          },
        ],
      },
      completedAtMs + 60_000,
    )
    expect(afterEdit.status).toBe('done')
    expect(afterEdit.dueAtMs).toBe(editedSecondMs)
  })

  it('converts due date and time cleanly across IANA time zones and DST transitions', () => {
    const berlinWinter = resolveDueDateTimeInZone(
      '2026-12-24',
      '09:30',
      'Europe/Berlin',
    )
    expect(berlinWinter).toEqual({
      iso: '2026-12-24T08:30:00.000Z',
      ms: Date.parse('2026-12-24T08:30:00.000Z'),
      dstShifted: false,
    })
    expect(dueDateTimePartsInZone(berlinWinter!.ms, 'Europe/Berlin')).toEqual({
      date: '2026-12-24',
      time: '09:30',
    })

    const springGap = resolveDueDateTimeInZone(
      '2026-03-08',
      '02:30',
      'America/New_York',
    )
    expect(springGap?.iso).toBe('2026-03-08T07:30:00.000Z')
    expect(springGap?.dstShifted).toBe(true)

    const fallOverlap = resolveDueDateTimeInZone(
      '2026-11-01',
      '01:30',
      'America/New_York',
    )
    expect(fallOverlap?.iso).toBe('2026-11-01T05:30:00.000Z')
    expect(fallOverlap?.dstShifted).toBe(true)

    expect(
      resolveDueDateTimeInZone('2026-02-30', '09:00', 'UTC'),
    ).toBeNull()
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

    const beforeFirstDue = evaluateRecurringTask(task, T0 + 2 * DAY_MS)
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

  it('targets groups across unassigned, rotate, exclude, and sorts group-targeted tasks by membership', () => {
    const users = [
      { id: ALICE, username: 'alice', groups: ['admin', 'member'] },
      { id: BOB, username: 'bob', groups: ['member'] },
      { id: CAROL, username: 'carol', groups: ['ops'] },
      {
        id: DAVE,
        username: 'dave',
        groups: ['admin'],
        deleted_at: '2026-12-01T00:00:00.000Z',
      },
    ]

    const normalizedInput = normalizeRecurringTaskInput({
      title: 'Audit keys',
      schedule: { every_minutes: 1440 },
      scheduleMode: 'fixed',
      rotationMode: 'unassigned',
      assignees: [ALICE],
      assigneeGroups: [' Admin ', 'admin', ''],
      rotateAfter: 1,
    })
    expect(normalizedInput).toMatchObject({
      assignees: [],
      assigneeGroups: ['admin'],
    })

    const created = newRecurringTaskBlock(normalizedInput!, T0)
    expect(created.block.assigneeGroups).toEqual(['admin'])
    const parsedShared = normalizeRecurringTask(created.block, [])!
    const sharedEval = evaluateRecurringTask(
      parsedShared,
      T0 + 86_400_000,
      [ALICE, BOB, DAVE],
      users,
    )
    expect(sharedEval.currentAssignee).toBeNull()
    expect(sharedEval.eligibleAssignees).toEqual([ALICE])
    expect(recurringTaskTargetsUser(parsedShared, sharedEval, ALICE)).toBe(true)
    expect(recurringTaskTargetsUser(parsedShared, sharedEval, BOB)).toBe(false)
    expect(recurringTaskTargetsUser(parsedShared, sharedEval, DAVE)).toBe(false)

    const memberRotate = makeTask({
      title: 'Member rotation',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [],
      assigneeGroups: ['member'],
    })
    const memberEval = resolveTaskAssignee(
      memberRotate,
      0,
      [ALICE, BOB, CAROL],
      users,
    )
    expect(memberEval.eligibleAssignees).toEqual([ALICE, BOB, CAROL])
    expect(memberEval.currentAssignee).toBe(ALICE)
    expect(memberEval.nextAssignee).toBe(BOB)

    const excludeAdmin = makeTask({
      title: 'Exclude admins',
      rotationMode: 'rotate',
      poolMode: 'exclude',
      assignees: [],
      assigneeGroups: ['admin'],
    })
    expect(
      resolveTaskAssignee(excludeAdmin, 0, [ALICE, BOB], users).eligibleAssignees,
    ).toEqual([BOB])

    const emptyGroupRotate = makeTask({
      title: 'Empty ops group',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [],
      assigneeGroups: ['ops'],
    })
    expect(
      resolveTaskAssignee(emptyGroupRotate, 0, [ALICE, BOB], users),
    ).toMatchObject({
      currentAssignee: null,
      eligibleAssignees: [],
      ineligibleAssignees: [CAROL],
    })

    const bobTask = makeTask({
      title: 'Bobs own task',
      rotationMode: 'rotate',
      assignees: [BOB],
      createdAtMs: T0 + 3_600_000,
    })
    const rows = [
      { task: parsedShared, evaluation: sharedEval },
      {
        task: bobTask,
        evaluation: evaluateRecurringTask(
          bobTask,
          T0 + 86_400_000,
          [ALICE, BOB],
          users,
        ),
      },
    ]
    expect(
      sortEvaluatedRecurringTasks(rows, BOB, T0 + 86_400_000).map(
        (r) => r.task.title,
      ),
    ).toEqual(['Bobs own task', 'Audit keys'])
    expect(
      sortEvaluatedRecurringTasks(rows, ALICE, T0 + 86_400_000).map(
        (r) => r.task.title,
      ),
    ).toEqual(['Audit keys', 'Bobs own task'])
  })

  it('normalizes, applies, expires, and falls back for custom nextAssignee overrides', () => {
    const normalized = normalizeRecurringTaskInput({
      title: 'Clean cat bowl',
      schedule: { every_minutes: 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB, CAROL],
      rotateAfter: 1,
      nextAssignee: CAROL,
    })
    expect(normalized?.nextAssignee).toBe(CAROL)

    const unassignedNormalized = normalizeRecurringTaskInput({
      title: 'Shared task',
      schedule: { every_minutes: 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'unassigned',
      assignees: [],
      rotateAfter: 1,
      nextAssignee: CAROL,
    })
    expect(unassignedNormalized?.nextAssignee).toBeNull()

    const { block } = newRecurringTaskBlock(normalized!, T0)
    const parsed = normalizeRecurringTask(block, [])
    expect(parsed?.nextAssignee).toBe(CAROL)
    expect(parsed?.nextAssigneeCount).toBe(1)

    const evalFirst = evaluateRecurringTask(parsed!, T0 + 60_000, [
      ALICE,
      BOB,
      CAROL,
    ])
    expect(evalFirst.currentAssignee).toBe(CAROL)
    expect(evalFirst.nextAssignee).toBe(ALICE)

    const evalIneligible = evaluateRecurringTask(parsed!, T0 + 60_000, [
      ALICE,
      BOB,
    ])
    expect(evalIneligible.currentAssignee).toBe(ALICE)

    const afterComplete = evaluateRecurringTask(
      {
        ...parsed!,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: CAROL,
            completedAt: new Date(T0 + 120_000).toISOString(),
            completedAtMs: T0 + 120_000,
            conflictCount: 0,
          },
        ],
      },
      T0 + 180_000,
      [ALICE, BOB, CAROL],
    )
    expect(afterComplete.currentAssignee).toBe(ALICE)
    expect(afterComplete.nextAssignee).toBe(BOB)
  })
})
