import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { newSectionId, type SectionId, userId } from '@/lib/models/ids'
import type {
  RecurringTaskInput,
  RecurringTaskState,
} from '@/lib/models/page/recurring'
import type { UserDirectoryEntry } from '@/lib/models/types'
import RecurringTasksBlock from './RecurringTasksBlock.svelte'

const ALICE_ID = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB_ID = userId('0190a000-0000-7000-8000-0000000000b2')
const CAROL_ID = userId('0190a000-0000-7000-8000-0000000000c3')

const USERS: UserDirectoryEntry[] = [
  { id: ALICE_ID, username: 'alice', first_name: 'Alice', last_name: null },
  { id: BOB_ID, username: 'bob', first_name: 'Bob', last_name: null },
  { id: CAROL_ID, username: 'carol', first_name: 'Carol', last_name: null },
]

function makeTask(
  overrides: Partial<RecurringTaskState> = {},
): RecurringTaskState {
  const now = Date.now()
  return {
    id: newSectionId(),
    title: 'Clean cat bowl',
    schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
    scheduleMode: 'fixed',
    rotationMode: 'rotate',
    poolMode: 'include',
    assignees: [ALICE_ID, BOB_ID],
    rotateAfter: 1,
    rotationSeed: 42,
    createdAt: new Date(now - 7 * 86_400_000).toISOString(),
    createdAtMs: now - 7 * 86_400_000,
    completions: [],
    ...overrides,
  }
}

describe('RecurringTasksBlock', () => {
  it('renders empty state and submits a new task with write-access filtering and Include/Exclude pool modes', async () => {
    const onAddTask = vi.fn<(input: RecurringTaskInput) => void>()
    render(RecurringTasksBlock, {
      tasks: [],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID],
      onAddTask,
    })

    expect(screen.queryByRole('heading')).toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Task' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Schedule' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Assignee' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Next due' })).toBeTruthy()

    await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    const form = screen.getByRole('form', { name: 'Add recurring task' })

    await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
    expect(within(form).getByRole('alert').textContent).toContain(
      'Enter a task name.',
    )

    const titleInput = within(form).getByLabelText('Task name')
    await fireEvent.input(titleInput, { target: { value: 'Clean cat bowl' } })

    await fireEvent.click(within(form).getByRole('button', { name: 'Rotate' }))
    expect(
      within(form).getByText(/Empty uses all 2 editors with write access/i),
    ).toBeTruthy()
    expect(within(form).queryByRole('button', { name: 'Add all' })).toBeNull()

    await fireEvent.click(within(form).getByRole('button', { name: 'Exclude' }))
    const excludeSelect = within(form).getByRole('combobox', {
      name: 'Exclude editor from rotation',
    }) as HTMLSelectElement
    expect(
      within(excludeSelect).getByRole('option', { name: 'Alice' }),
    ).toBeTruthy()
    expect(
      within(excludeSelect).getByRole('option', { name: 'Bob' }),
    ).toBeTruthy()
    expect(
      within(excludeSelect).queryByRole('option', { name: 'Carol' }),
    ).toBeNull()

    await fireEvent.change(excludeSelect, { target: { value: BOB_ID } })
    expect(
      within(form).getByText(/Rotates across 1 remaining editor with write access/i),
    ).toBeTruthy()

    await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
    expect(onAddTask).toHaveBeenCalledTimes(1)
    expect(onAddTask.mock.calls[0]?.[0]).toMatchObject({
      title: 'Clean cat bowl',
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      poolMode: 'exclude',
      assignees: [BOB_ID],
      rotateAfter: 1,
    })
  })

  it('sorts view mode cleanly, expands rows inline for history/undo, and gates warnings and edit actions to edit mode', async () => {
    const onCompleteTask = vi.fn()
    const onUndoCompletion = vi.fn()
    const onRemoveTask = vi.fn()
    const now = Date.now()
    const completion1 = newSectionId()
    const completion2 = newSectionId()

    const bobsTask = makeTask({
      title: 'Clean cat water fountain',
      schedule: { every_minutes: 7 * 1440 },
      rotationMode: 'rotate',
      assignees: [BOB_ID],
      rotateAfter: 1,
      createdAtMs: now - 8 * 86_400_000,
    })

    const bowlTask = makeTask({
      title: 'Clean cat bowl',
      schedule: { every_minutes: 7 * 1440 },
      rotationMode: 'rotate',
      assignees: [ALICE_ID, CAROL_ID, BOB_ID],
      rotateAfter: 1,
      createdAt: new Date(now - 5 * 86_400_000).toISOString(),
      createdAtMs: now - 5 * 86_400_000,
      completions: [
        {
          id: completion1,
          count: 1,
          completedBy: ALICE_ID,
          completedAt: new Date(now - 3 * 86_400_000).toISOString(),
          completedAtMs: now - 3 * 86_400_000,
          conflictCount: 1,
        },
        {
          id: completion2,
          count: 2,
          completedBy: BOB_ID,
          completedAt: new Date(now - 3600_000).toISOString(),
          completedAtMs: now - 3600_000,
          conflictCount: 0,
        },
      ],
    })

    const litterTask = makeTask({
      title: 'Clean litterbox',
      schedule: { every_minutes: 30 * 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'unassigned',
      assignees: [],
      completions: [],
    })

    const { container } = render(RecurringTasksBlock, {
      tasks: [bobsTask, bowlTask, litterTask],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID],
      onCompleteTask,
      onUndoCompletion,
      onRemoveTask,
    })

    const viewRows = [...container.querySelectorAll('tr.recurring-row')]
    expect(viewRows.map((row) => row.querySelector('.recurring-task-name')?.textContent)).toEqual([
      'Clean litterbox',
      'Clean cat bowl',
      'Clean cat water fountain',
    ])

    expect(container.querySelector('.recurring-count-badge')).toBeNull()
    expect(screen.queryByText('1 without write access')).toBeNull()
    expect(screen.queryByText('Done')).toBeNull()

    const litterRow = screen.getByText('Clean litterbox').closest('tr')
    expect(litterRow).not.toBeNull()
    await fireEvent.click(
      within(litterRow as HTMLElement).getByRole('checkbox', {
        name: 'Complete Clean litterbox (#1)',
      }),
    )
    expect(onCompleteTask).toHaveBeenCalledWith(litterTask.id)

    const bowlRow = screen.getByText('Clean cat bowl').closest('tr')
    expect(bowlRow).not.toBeNull()
    await fireEvent.click(
      within(bowlRow as HTMLElement).getByRole('checkbox', {
        name: 'Uncheck Clean cat bowl (undo #2)',
      }),
    )
    expect(onUndoCompletion).toHaveBeenCalledWith(
      bowlTask.id as SectionId,
      completion2,
    )

    await fireEvent.click(
      screen.getByRole('button', { name: 'Clean cat bowl' }),
    )
    const history = screen.getByRole('region', {
      name: 'Completion history for Clean cat bowl',
    })
    expect(within(history).queryByText(/Last completed by/i)).toBeNull()
    expect(within(history).getByText('#2')).toBeTruthy()
    expect(within(history).getByText('First recorded')).toBeTruthy()
    expect(within(history).queryByText(/Log #/i)).toBeNull()
    expect(
      within(history).queryByRole('button', {
        name: 'Undo completion #1 of Clean cat bowl',
      }),
    ).toBeNull()

    await fireEvent.click(
      within(history).getByRole('button', {
        name: 'Undo completion #2 of Clean cat bowl',
      }),
    )
    expect(onUndoCompletion).toHaveBeenCalledTimes(2)

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit Clean cat bowl' }),
    )
    expect(screen.getByText('1 without write access')).toBeTruthy()
    const editForm = screen.getByRole('form', { name: 'Edit recurring task' })
    expect(within(editForm).getByText('No write access')).toBeTruthy()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Delete Clean litterbox' }),
    )
    expect(onRemoveTask).toHaveBeenCalledWith(litterTask.id)
  })

  it('respects read-only mode by disabling completions and hiding edit toggle', () => {
    const task = makeTask({
      title: 'Clean cat water fountain',
      schedule: { every_minutes: 7 * 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [],
      rotateAfter: 2,
    })

    render(RecurringTasksBlock, {
      tasks: [task],
      canWrite: false,
      currentUserId: CAROL_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID],
    })

    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Add task/i })).toBeNull()
    const checkBtn = screen.getByRole('checkbox', {
      name: 'Complete Clean cat water fountain (#1)',
    }) as HTMLButtonElement
    expect(checkBtn.disabled).toBe(true)
    expect(screen.getByText('Alice')).toBeTruthy()
    expect(screen.getByText('1/2')).toBeTruthy()
  })

  it('keeps only the 10 most recent entries in the completion history ledger', async () => {
    const now = Date.now()
    const completions = Array.from({ length: 14 }, (_, index) => {
      const count = index + 1
      const completedAtMs = now - (14 - index) * 3_600_000
      return {
        id: newSectionId(),
        count,
        completedBy: count % 2 === 0 ? BOB_ID : ALICE_ID,
        completedAt: new Date(completedAtMs).toISOString(),
        completedAtMs,
        conflictCount: 0,
      }
    })
    const task = makeTask({
      title: 'Water plants',
      completions,
    })

    const onUndoCompletion = vi.fn()
    render(RecurringTasksBlock, {
      tasks: [task],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID],
      onUndoCompletion,
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Water plants' }))
    const history = screen.getByRole('region', {
      name: 'Completion history for Water plants',
    })
    const rows = [...history.querySelectorAll('.recurring-ledger > tbody > tr')]
    expect(rows).toHaveLength(10)
    expect(
      rows.map((row) => row.querySelector('.recurring-ledger-num')?.textContent),
    ).toEqual([
      '#14',
      '#13',
      '#12',
      '#11',
      '#10',
      '#9',
      '#8',
      '#7',
      '#6',
      '#5',
    ])
    expect(within(history).queryByText('#4')).toBeNull()
    expect(within(history).queryByText('#1')).toBeNull()
    expect(within(history).queryByRole('button', { name: /See more/i })).toBeNull()
    expect(
      within(history).getByRole('button', {
        name: 'Undo completion #14 of Water plants',
      }),
    ).toBeTruthy()
  })
})
