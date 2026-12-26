import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { accessState } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { clearNotices } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type DocumentId,
  newDocumentId,
  newSectionId,
  type SectionId,
  userId,
} from '@/lib/models/ids'
import { evaluateRecurringTask } from '@/lib/api/wasmRecurring'
import {
  addRecurringTask,
  blockRecurringTasks,
  completeRecurringTask,
  nextRecurringOccurrence,
  previewRecurringSchedule,
  removeRecurringTask,
  undoRecurringCompletion,
  updateRecurringTask,
} from './blockRecurring.svelte'
import { pageDocumentState, refreshSnapshot } from './pageDocument.svelte'
import { clearPageHistory, stepPageHistory } from './pageHistory'

const ALICE = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB = userId('0190a000-0000-7000-8000-0000000000b2')

interface Replica {
  document: WasmCrdtDocument
  sent: Uint8Array[]
  socket: DocumentSocket
}

let pageId: DocumentId
let sectionId: SectionId

function replicaOf(document: WasmCrdtDocument): Replica {
  const sent: Uint8Array[] = []
  return {
    document,
    sent,
    socket: {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket,
  }
}

function openReplica(replica: Replica): void {
  routingState.selectedId = pageId
  pageDocumentState.crdt = replica.document
  pageDocumentState.socket = replica.socket
  refreshSnapshot()
}

function cloneReplica(source: Replica): Replica {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(source.document.encodeState())
  return replicaOf(document)
}

function syncReplicas(first: Replica, second: Replica): void {
  const fromFirst = first.sent.splice(0)
  const fromSecond = second.sent.splice(0)
  for (const update of fromSecond) first.document.applyUpdate(update)
  for (const update of fromFirst) second.document.applyUpdate(update)
}

function makeRecurringPage(): Replica {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(
    0,
    JSON.stringify({ id: sectionId, type: 'recurring', recurring: {} }),
  )
  const replica = replicaOf(document)
  openReplica(replica)
  return replica
}

beforeAll(() => initWasm())

beforeEach(() => {
  pageId = newDocumentId()
  sectionId = newSectionId()
  accessState.pageCanWrite = true
  accessState.pageSchemaBlocked = false
  accessState.accessControl = null
  documentsState.documents = []
  documentsState.pageWriters = [ALICE, BOB]
  authState.session = {
    user_id: ALICE,
    username: 'alice',
    groups: ['member'],
  }
  authState.currentUserSummary = {
    id: ALICE,
    username: 'alice',
    first_name: null,
    last_name: null,
    avatar_url: null,
  }
  clearPageHistory()
  clearNotices()
})

describe('blockRecurring', () => {
  it('computes cron occurrences and previews through WASM for Mon/Thu and monthly schedules', () => {
    const sunday = Date.parse('2026-12-06T12:00:00.000Z')
    const nextMon = nextRecurringOccurrence(
      { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      sunday,
      sunday,
    )
    expect(nextMon).toBe(Date.parse('2026-12-07T09:00:00.000Z'))
    const nextThu = nextRecurringOccurrence(
      { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      sunday,
      nextMon as number,
    )
    expect(nextThu).toBe(Date.parse('2026-12-10T09:00:00.000Z'))

    const preview = previewRecurringSchedule({
      kind: 'schedule',
      cron: '0 9 1 * *',
      time_zone: 'UTC',
    })
    expect('next' in preview && preview.next.length).toBe(3)
  })

  it('adds, updates, completes, undoes, and removes recurring tasks with page history undo/redo', async () => {
    makeRecurringPage()
    expect(blockRecurringTasks(sectionId)).toEqual([])

    const taskId = await addRecurringTask(sectionId, {
      title: 'Clean cat bowl',
      schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB],
      rotateAfter: 1,
    })
    expect(taskId).not.toBeNull()
    expect(blockRecurringTasks(sectionId)).toHaveLength(1)

    const updated = await updateRecurringTask(sectionId, taskId as SectionId, {
      title: 'Clean cat bowl & mat',
      schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB],
      rotateAfter: 2,
    })
    expect(updated).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]).toMatchObject({
      title: 'Clean cat bowl & mat',
      rotateAfter: 2,
    })

    const completionId = await completeRecurringTask(
      sectionId,
      taskId as SectionId,
      { nowMs: Date.parse('2026-12-07T09:15:00.000Z') },
    )
    expect(completionId).not.toBeNull()
    expect(blockRecurringTasks(sectionId)[0]?.completions).toHaveLength(1)
    expect(blockRecurringTasks(sectionId)[0]?.completions[0]).toMatchObject({
      id: completionId,
      count: 1,
      completedBy: ALICE,
    })

    expect(
      await undoRecurringCompletion(
        sectionId,
        taskId as SectionId,
        completionId as SectionId,
      ),
    ).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]?.completions).toHaveLength(0)

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)[0]?.completions).toHaveLength(1)

    expect(await removeRecurringTask(sectionId, taskId as SectionId)).toBe(true)
    expect(blockRecurringTasks(sectionId)).toHaveLength(0)

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)).toHaveLength(1)
    expect(blockRecurringTasks(sectionId)[0]?.completions).toHaveLength(1)

    await stepPageHistory('redo')
    expect(blockRecurringTasks(sectionId)).toHaveLength(0)
  })

  it('merges offline concurrent completions on the same count using earliest timestamp (FWW) and cleanly undoes/restores conflicts', async () => {
    const aliceReplica = makeRecurringPage()
    const taskId = (await addRecurringTask(sectionId, {
      title: 'Clean litterbox',
      schedule: { every_minutes: 3 * 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB],
      rotateAfter: 1,
    })) as SectionId
    aliceReplica.sent.splice(0)

    const bobReplica = cloneReplica(aliceReplica)

    const aliceLateMs = Date.parse('2026-12-07T09:05:00.000Z')
    const bobEarlyMs = Date.parse('2026-12-07T09:01:00.000Z')

    openReplica(aliceReplica)
    authState.session = { user_id: ALICE, username: 'alice', groups: ['member'] }
    authState.currentUserSummary = {
      id: ALICE,
      username: 'alice',
      first_name: null,
      last_name: null,
      avatar_url: null,
    }
    await completeRecurringTask(sectionId, taskId, { nowMs: aliceLateMs })

    openReplica(bobReplica)
    authState.session = { user_id: BOB, username: 'bob', groups: ['member'] }
    authState.currentUserSummary = {
      id: BOB,
      username: 'bob',
      first_name: null,
      last_name: null,
      avatar_url: null,
    }
    await completeRecurringTask(sectionId, taskId, { nowMs: bobEarlyMs })

    syncReplicas(aliceReplica, bobReplica)

    openReplica(aliceReplica)
    const aliceTask = blockRecurringTasks(sectionId)[0]
    openReplica(bobReplica)
    const bobTask = blockRecurringTasks(sectionId)[0]

    expect(aliceTask).toBeDefined()
    expect(bobTask).toBeDefined()
    expect(aliceTask?.completions).toHaveLength(1)
    expect(bobTask?.completions).toHaveLength(1)
    expect(aliceTask?.completions[0]).toMatchObject({
      count: 1,
      completedBy: BOB,
      completedAtMs: bobEarlyMs,
      conflictCount: 1,
    })
    expect(bobTask?.completions[0]).toEqual(aliceTask?.completions[0])

    if (!aliceTask) return
    const ev = evaluateRecurringTask(
      aliceTask,
      Date.parse('2026-12-07T10:00:00.000Z'),
      [ALICE, BOB],
    )
    expect(ev.completedCount).toBe(1)
    expect(ev.nextCount).toBe(2)
    expect(ev.currentAssignee).toBe(ALICE)
    expect(ev.nextAssignee).toBe(BOB)
    expect(ev.dueAtMs).toBe(bobEarlyMs + 3 * 86_400_000)

    const winningId = bobTask?.completions[0]?.id
    expect(winningId).toBeDefined()
    if (!winningId) return
    expect(await undoRecurringCompletion(sectionId, taskId, winningId)).toBe(
      true,
    )
    expect(blockRecurringTasks(sectionId)[0]?.completions).toHaveLength(0)

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)[0]?.completions).toHaveLength(1)
    expect(blockRecurringTasks(sectionId)[0]?.completions[0]).toMatchObject({
      id: winningId,
      count: 1,
      completedBy: BOB,
      completedAtMs: bobEarlyMs,
      conflictCount: 1,
    })
  })

  it('persists custom nextDueAt on create/edit, resets to schedule, and supports undo/redo and completion expiry', async () => {
    makeRecurringPage()
    const customFirst = '2026-12-28T10:00:00.000Z'
    const taskId = (await addRecurringTask(sectionId, {
      title: 'Change water filter',
      schedule: { every_minutes: 2 * 10_080 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB],
      rotateAfter: 1,
      nextDueAt: customFirst,
    })) as SectionId
    expect(taskId).not.toBeNull()

    const created = blockRecurringTasks(sectionId)[0]
    expect(created?.nextDueAt).toBe(customFirst)
    expect(created?.nextDueCount).toBe(1)

    const evalCreated = evaluateRecurringTask(
      created!,
      Date.parse('2026-12-21T10:00:00.000Z'),
      [ALICE, BOB],
    )
    expect(evalCreated.status).toBe('upcoming')
    expect(evalCreated.dueAtMs).toBe(Date.parse(customFirst))

    const completionId = (await completeRecurringTask(sectionId, taskId, {
      nowMs: Date.parse('2026-12-28T10:15:00.000Z'),
    })) as SectionId
    const afterComplete = blockRecurringTasks(sectionId)[0]!
    const evalAfterComplete = evaluateRecurringTask(
      afterComplete,
      Date.parse('2026-12-29T10:00:00.000Z'),
      [ALICE, BOB],
    )
    expect(evalAfterComplete.status).toBe('done')
    expect(evalAfterComplete.dueAtMs).toBe(
      Date.parse('2026-12-28T10:15:00.000Z') + 14 * 86_400_000,
    )

    const customSecond = '2027-01-05T15:30:00.000Z'
    expect(
      await updateRecurringTask(sectionId, taskId, {
        title: 'Change water filter',
        schedule: { every_minutes: 2 * 10_080 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE, BOB],
        rotateAfter: 1,
        nextDueAt: customSecond,
      }),
    ).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]).toMatchObject({
      nextDueAt: customSecond,
      nextDueCount: 2,
    })

    expect(
      await updateRecurringTask(sectionId, taskId, {
        title: 'Change water filter',
        schedule: { every_minutes: 2 * 10_080 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE, BOB],
        rotateAfter: 1,
        nextDueAt: null,
      }),
    ).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]?.nextDueAt).toBeUndefined()
    expect(blockRecurringTasks(sectionId)[0]?.nextDueCount).toBeNull()

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)[0]).toMatchObject({
      nextDueAt: customSecond,
      nextDueCount: 2,
    })

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)[0]).toMatchObject({
      nextDueAt: customFirst,
      nextDueCount: 1,
    })

    expect(await undoRecurringCompletion(sectionId, taskId, completionId)).toBe(
      true,
    )
    const afterUndoCompletion = blockRecurringTasks(sectionId)[0]!
    expect(
      evaluateRecurringTask(
        afterUndoCompletion,
        Date.parse('2026-12-21T10:00:00.000Z'),
        [ALICE, BOB],
      ).dueAtMs,
    ).toBe(Date.parse(customFirst))
  })

  it('persists, updates, clears, and undoes assigneeGroups on recurring tasks', async () => {
    makeRecurringPage()
    const taskId = await addRecurringTask(sectionId, {
      title: 'Review permissions',
      schedule: { every_minutes: 10_080 },
      scheduleMode: 'fixed',
      rotationMode: 'unassigned',
      assignees: [],
      assigneeGroups: ['admin'],
      rotateAfter: 1,
    })
    expect(taskId).not.toBeNull()
    expect(blockRecurringTasks(sectionId)[0]?.assigneeGroups).toEqual(['admin'])

    expect(
      await updateRecurringTask(sectionId, taskId!, {
        title: 'Review permissions',
        schedule: { every_minutes: 10_080 },
        scheduleMode: 'fixed',
        rotationMode: 'rotate',
        poolMode: 'include',
        assignees: [],
        assigneeGroups: ['admin', 'member'],
        rotateAfter: 1,
      }),
    ).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]?.assigneeGroups).toEqual([
      'admin',
      'member',
    ])

    expect(
      await updateRecurringTask(sectionId, taskId!, {
        title: 'Review permissions',
        schedule: { every_minutes: 10_080 },
        scheduleMode: 'fixed',
        rotationMode: 'unassigned',
        assignees: [],
        assigneeGroups: [],
        rotateAfter: 1,
      }),
    ).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]?.assigneeGroups).toEqual([])

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)[0]?.assigneeGroups).toEqual([
      'admin',
      'member',
    ])
  })

  it('persists custom nextAssignee on create/edit, resets to rotation, clears on unassigned, and supports undo/redo and completion expiry', async () => {
    makeRecurringPage()
    const CAROL = userId('0190a000-0000-7000-8000-0000000000c3')
    const taskId = (await addRecurringTask(sectionId, {
      title: 'Clean cat bowl',
      schedule: { every_minutes: 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [ALICE, BOB, CAROL],
      rotateAfter: 1,
      nextAssignee: CAROL,
    })) as SectionId
    expect(taskId).not.toBeNull()

    const created = blockRecurringTasks(sectionId)[0]!
    expect(created.nextAssignee).toBe(CAROL)
    expect(created.nextAssigneeCount).toBe(1)
    expect(
      evaluateRecurringTask(created, Date.now(), [ALICE, BOB, CAROL])
        .currentAssignee,
    ).toBe(CAROL)

    const completionId = (await completeRecurringTask(sectionId, taskId, {
      nowMs: Date.parse('2026-12-26T09:00:00.000Z'),
    })) as SectionId
    const afterComplete = blockRecurringTasks(sectionId)[0]!
    expect(
      evaluateRecurringTask(
        afterComplete,
        Date.parse('2026-12-26T09:05:00.000Z'),
        [ALICE, BOB, CAROL],
      ).currentAssignee,
    ).toBe(BOB)

    expect(
      await updateRecurringTask(sectionId, taskId, {
        title: 'Clean cat bowl',
        schedule: { every_minutes: 1440 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE, BOB, CAROL],
        rotateAfter: 1,
        nextAssignee: CAROL,
      }),
    ).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]).toMatchObject({
      nextAssignee: CAROL,
      nextAssigneeCount: 2,
    })
    expect(
      evaluateRecurringTask(
        blockRecurringTasks(sectionId)[0]!,
        Date.parse('2026-12-26T09:05:00.000Z'),
        [ALICE, BOB, CAROL],
      ).currentAssignee,
    ).toBe(CAROL)

    expect(
      await updateRecurringTask(sectionId, taskId, {
        title: 'Clean cat bowl',
        schedule: { every_minutes: 1440 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE, BOB, CAROL],
        rotateAfter: 1,
        nextAssignee: null,
      }),
    ).toBe(true)
    expect(blockRecurringTasks(sectionId)[0]?.nextAssignee).toBeUndefined()
    expect(blockRecurringTasks(sectionId)[0]?.nextAssigneeCount).toBeNull()

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)[0]).toMatchObject({
      nextAssignee: CAROL,
      nextAssigneeCount: 2,
    })

    await stepPageHistory('undo')
    expect(blockRecurringTasks(sectionId)[0]).toMatchObject({
      nextAssignee: CAROL,
      nextAssigneeCount: 1,
    })

    expect(await undoRecurringCompletion(sectionId, taskId, completionId)).toBe(
      true,
    )
    expect(
      evaluateRecurringTask(
        blockRecurringTasks(sectionId)[0]!,
        Date.parse('2026-12-26T09:05:00.000Z'),
        [ALICE, BOB, CAROL],
      ).currentAssignee,
    ).toBe(CAROL)
  })
})
