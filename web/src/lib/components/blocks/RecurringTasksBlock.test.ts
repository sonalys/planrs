import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'

let forceWasmUnloaded = false
let deferredWasmInit: Promise<void> | null = null

vi.mock('@/lib/api/wasm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/wasm')>()
  return {
    ...actual,
    isWasmLoaded: () => (!forceWasmUnloaded ? actual.isWasmLoaded() : false),
    initWasm: async () => {
      if (deferredWasmInit) {
        await deferredWasmInit
      }
      return actual.initWasm()
    },
  }
})

import { initWasm } from '@/lib/api/wasm'
import {
  nextRecurringOccurrence,
  previewRecurringSchedule,
} from '@/lib/app/page/blockRecurring.svelte'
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
  beforeAll(() => initWasm())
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
      schedule: { every_minutes: 3 * 1440 },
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

    const editBowlBtn = screen.getByRole('button', {
      name: 'Edit Clean cat bowl',
    })
    expect(editBowlBtn.getAttribute('aria-expanded')).toBe('false')
    expect(editBowlBtn.getAttribute('aria-controls')).toBeNull()
    await fireEvent.click(editBowlBtn)
    expect(editBowlBtn.getAttribute('aria-expanded')).toBe('true')
    const editPanelId = editBowlBtn.getAttribute('aria-controls')
    expect(editPanelId).toBeTruthy()
    expect(
      screen.queryByRole('region', {
        name: 'Completion history for Clean cat bowl',
      }),
    ).toBeNull()
    expect(screen.getByText('1 without write access')).toBeTruthy()
    const editForm = screen.getByRole('form', { name: 'Edit recurring task' })
    expect(within(editForm).getByText('No write access')).toBeTruthy()
    const editRow = (bowlRow as HTMLElement).nextElementSibling
    expect(editRow?.classList.contains('recurring-edit-row')).toBe(true)
    expect(editRow?.contains(editForm)).toBe(true)
    expect(
      editRow?.querySelector(`#${CSS.escape(editPanelId as string)}`),
    ).not.toBeNull()
    expect(
      [...container.querySelectorAll('tr.recurring-row')].map(
        (row) => row.querySelector('.recurring-task-name')?.textContent,
      ),
    ).toEqual([
      'Clean litterbox',
      'Clean cat bowl',
      'Clean cat water fountain',
    ])

    await fireEvent.click(
      screen.getByRole('button', { name: 'Delete Clean litterbox' }),
    )
    expect(onRemoveTask).not.toHaveBeenCalled()
    const confirmDialog = screen.getByRole('dialog', {
      name: 'Delete recurring task?',
    })
    await fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }))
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

  it('targets aria-invalid and focus to the offending field, deduplicates excluded warning, and shows warning in view mode', async () => {
    const excludedTask = makeTask({
      title: 'Check backups',
      rotationMode: 'rotate',
      poolMode: 'exclude',
      assignees: [ALICE_ID, BOB_ID],
    })
    render(RecurringTasksBlock, {
      tasks: [excludedTask],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID],
      onAddTask: vi.fn(),
      onUpdateTask: vi.fn(),
    })

    expect(screen.getByText('All editors excluded')).toBeTruthy()

    await fireEvent.click(screen.getByRole('button', { name: 'Edit Check backups' }))
    const editForm = screen.getByRole('form', { name: 'Edit recurring task' })
    expect(
      within(editForm).getAllByText('All editors with write access are excluded.'),
    ).toHaveLength(1)

    const titleInput = within(editForm).getByLabelText('Task name')
    const rotateAfterInput = within(editForm).getByLabelText('Rotate after')
    await fireEvent.input(rotateAfterInput, { target: { value: '0' } })
    await fireEvent.click(within(editForm).getByRole('button', { name: 'Save task' }))
    expect(titleInput).toHaveAttribute('aria-invalid', 'false')
    expect(rotateAfterInput).toHaveAttribute('aria-invalid', 'true')
    expect(document.activeElement).toBe(rotateAfterInput)
  })

  it('debounces previewSchedule, cancels stale async responses, and surfaces rejected callbacks', async () => {
    vi.useFakeTimers()
    try {
      const resolvers: Array<(val: { next: string[] }) => void> = []
      const previewSchedule = vi.fn(
        () =>
          new Promise<{ next: string[] }>((resolve) => {
            resolvers.push(resolve)
          }),
      )
      const onAddTask = vi.fn(async () => {
        throw new Error('Save failed on server')
      })
      render(RecurringTasksBlock, {
        tasks: [],
        canWrite: true,
        currentUserId: ALICE_ID,
        users: USERS,
        writableUserIds: [ALICE_ID, BOB_ID],
        previewSchedule,
        onAddTask,
      })

      await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
      const form = screen.getByRole('form', { name: 'Add recurring task' })
      await fireEvent.change(within(form).getByRole('combobox', { name: 'Repeats' }), {
        target: { value: 'cron' },
      })
      expect(previewSchedule).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(300)
      expect(previewSchedule).toHaveBeenCalledTimes(1)

      const cronInput = within(form).getByLabelText('Pattern')
      await fireEvent.input(cronInput, { target: { value: '*/15 * * * *' } })
      await vi.advanceTimersByTimeAsync(300)
      expect(previewSchedule).toHaveBeenCalledTimes(2)

      resolvers[0]?.({ next: ['2026-12-01T09:00:00.000Z'] })
      await vi.advanceTimersByTimeAsync(0)
      expect(form.querySelector('.recurring-preview-times')).toBeNull()

      resolvers[1]?.({ next: ['2026-12-01T09:15:00.000Z'] })
      await vi.advanceTimersByTimeAsync(0)
      expect(form.querySelector('.recurring-preview-times')).not.toBeNull()

      await fireEvent.input(within(form).getByLabelText('Task name'), {
        target: { value: 'Failing task' },
      })
      await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(screen.getByRole('alert')).toHaveTextContent('Save failed on server')
      expect(screen.getByRole('form', { name: 'Add recurring task' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('validates cleared time, awaits uncached previewSchedule on fast cron submit, clears preset/unit errors, prevents double-submit, and avoids duplicate error announcements', async () => {
    vi.useFakeTimers()
    try {
      const previewSchedule = vi.fn(async (trigger: { cron?: string }) =>
        trigger.cron === '99 99 * * *'
          ? { error: 'minute out of range' }
          : { next: ['2026-12-01T09:00:00.000Z'] },
      )
      let resolveAdd!: () => void
      const onAddTask = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveAdd = resolve
          }),
      )
      const { container } = render(RecurringTasksBlock, {
        tasks: [],
        canWrite: true,
        currentUserId: ALICE_ID,
        users: USERS,
        writableUserIds: [ALICE_ID, BOB_ID],
        previewSchedule,
        onAddTask,
      })

      await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
      const form = screen.getByRole('form', { name: 'Add recurring task' })
      await fireEvent.input(within(form).getByLabelText('Task name'), {
        target: { value: 'Check logs' },
      })

      const timeInput = within(form).getByLabelText('At')
      await fireEvent.input(timeInput, { target: { value: '' } })
      await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
      expect(within(form).getByRole('alert')).toHaveTextContent('Enter a valid time.')
      expect(timeInput).toHaveAttribute('aria-invalid', 'true')
      expect(document.activeElement).toBe(timeInput)
      await fireEvent.input(timeInput, { target: { value: '09:00' } })
      expect(within(form).queryByRole('alert')).toBeNull()

      await fireEvent.click(within(form).getByRole('button', { name: 'Mon' }))
      await fireEvent.click(within(form).getByRole('button', { name: 'Thu' }))
      await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
      expect(within(form).getByRole('alert')).toHaveTextContent(
        'Choose at least one day of the week.',
      )
      await fireEvent.click(within(form).getByRole('button', { name: 'Weekdays' }))
      expect(within(form).queryByRole('alert')).toBeNull()

      await fireEvent.change(within(form).getByRole('combobox', { name: 'Repeats' }), {
        target: { value: 'interval' },
      })
      await fireEvent.input(within(form).getByLabelText('Interval count'), {
        target: { value: '0' },
      })
      await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
      expect(within(form).getByRole('alert')).toHaveTextContent('Enter a valid interval')
      await fireEvent.change(
        within(form).getByRole('combobox', { name: 'Interval unit' }),
        { target: { value: 'hours' } },
      )
      expect(within(form).queryByRole('alert')).toBeNull()

      await fireEvent.change(within(form).getByRole('combobox', { name: 'Repeats' }), {
        target: { value: 'cron' },
      })
      const cronInput = within(form).getByLabelText('Pattern')
      await fireEvent.input(cronInput, { target: { value: '99 99 * * *' } })
      await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(onAddTask).not.toHaveBeenCalled()
      expect(within(form).getByRole('alert')).toHaveTextContent(
        'Invalid schedule: minute out of range',
      )
      expect(document.activeElement).toBe(cronInput)

      await fireEvent.input(cronInput, { target: { value: '0 9 * * 1' } })
      const submitBtn = within(form).getByRole('button', { name: 'Add task' })
      await fireEvent.click(submitBtn)
      await vi.advanceTimersByTimeAsync(0)
      expect(onAddTask).toHaveBeenCalledTimes(1)
      expect(submitBtn).toBeDisabled()
      await fireEvent.click(submitBtn)
      expect(onAddTask).toHaveBeenCalledTimes(1)
      resolveAdd()
      await vi.advanceTimersByTimeAsync(0)

      const failingBlock = render(RecurringTasksBlock, {
        tasks: [],
        canWrite: true,
        currentUserId: ALICE_ID,
        users: USERS,
        writableUserIds: [ALICE_ID, BOB_ID],
        onAddTask: vi.fn(async () => {
          throw new Error('Disk full')
        }),
      })
      await fireEvent.click(
        within(failingBlock.container).getByRole('button', { name: 'Add task' }),
      )
      const failForm = within(failingBlock.container).getByRole('form', {
        name: 'Add recurring task',
      })
      await fireEvent.input(within(failForm).getByLabelText('Task name'), {
        target: { value: 'Err task' },
      })
      await fireEvent.click(
        within(failForm).getByRole('button', { name: 'Add task' }),
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(
        within(failingBlock.container).getByRole('alert'),
      ).toHaveTextContent('Disk full')
      const liveRegion = failingBlock.container.querySelector('[aria-live="polite"]')
      expect(liveRegion?.textContent).not.toContain('Disk full')
      await fireEvent.click(
        within(failForm).getByRole('button', { name: 'Cancel' }),
      )
      expect(within(failingBlock.container).queryByRole('alert')).toBeNull()
      void container
    } finally {
      vi.useRealTimers()
    }
  })

  it('expires cached RecurringTaskForm schedule previews across TTL and minute buckets', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-20T12:00:05.000Z'))
      const previewSchedule = vi.fn(() => ({
        next: [new Date(Date.now() + 60_000).toISOString()],
      }))
      render(RecurringTasksBlock, {
        tasks: [],
        canWrite: true,
        currentUserId: ALICE_ID,
        users: USERS,
        writableUserIds: [ALICE_ID],
        previewSchedule,
        onAddTask: vi.fn(),
      })

      await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
      const form = screen.getByRole('form', { name: 'Add recurring task' })
      await fireEvent.change(
        within(form).getByRole('combobox', { name: 'Repeats' }),
        { target: { value: 'cron' } },
      )
      const cronInput = within(form).getByLabelText('Pattern')
      await fireEvent.input(cronInput, { target: { value: '* * * * *' } })
      await vi.advanceTimersByTimeAsync(300)
      expect(previewSchedule).toHaveBeenCalledTimes(1)

      await fireEvent.input(cronInput, { target: { value: '*/5 * * * *' } })
      await vi.advanceTimersByTimeAsync(300)
      expect(previewSchedule).toHaveBeenCalledTimes(2)

      await fireEvent.input(cronInput, { target: { value: '* * * * *' } })
      await vi.advanceTimersByTimeAsync(300)
      expect(previewSchedule).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(60_000)
      await fireEvent.input(cronInput, { target: { value: '*/5 * * * *' } })
      await vi.advanceTimersByTimeAsync(300)
      expect(previewSchedule).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('recovers from pre-WASM fallback for 0 9 * * 1#2 once WASM loads without caching or blocking save', async () => {
    await initWasm()
    let releaseWasm: () => void = () => {}
    forceWasmUnloaded = true
    deferredWasmInit = new Promise<void>((resolve) => {
      releaseWasm = () => {
        forceWasmUnloaded = false
        deferredWasmInit = null
        resolve()
      }
    })
    const onAddTask = vi.fn(async () => newSectionId())
    const now = Date.now()
    const completedAtMs = now - 60_000
    const existingTask = makeTask({
      title: 'Second Monday audit',
      schedule: { cron: '0 9 * * 1#2', time_zone: 'UTC' },
      completions: [
        {
          id: newSectionId(),
          completedAt: new Date(completedAtMs).toISOString(),
          completedAtMs,
          completedBy: ALICE_ID,
          count: 1,
          conflictCount: 0,
        },
      ],
    })

    vi.useFakeTimers()
    try {
      const { container } = render(RecurringTasksBlock, {
        tasks: [existingTask],
        canWrite: true,
        currentUserId: ALICE_ID,
        users: USERS,
        writableUserIds: [ALICE_ID],
        nextOccurrence: nextRecurringOccurrence,
        previewSchedule: previewRecurringSchedule,
        onAddTask,
      })

      const row = container.querySelector('.recurring-row')
      expect(row?.textContent).not.toMatch(/\bin \d+|Due/i)

      await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
      const form = screen.getByRole('form', { name: 'Add recurring task' })
      await fireEvent.input(within(form).getByLabelText('Task name'), {
        target: { value: 'Board prep' },
      })
      await fireEvent.change(
        within(form).getByRole('combobox', { name: 'Repeats' }),
        { target: { value: 'cron' } },
      )
      await fireEvent.input(within(form).getByLabelText('Pattern'), {
        target: { value: '0 9 * * 1#2' },
      })
      await vi.advanceTimersByTimeAsync(350)
      expect(
        form.querySelector('.recurring-preview-control')?.textContent?.trim(),
      ).toBe('—')

      releaseWasm()
      await vi.advanceTimersByTimeAsync(350)

      expect(
        form.querySelector('.recurring-preview-control')?.textContent?.trim(),
      ).not.toBe('—')
      expect(row?.textContent).toMatch(/\bin \d+|Due/i)

      await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(onAddTask).toHaveBeenCalledTimes(1)
      expect(within(form).queryByRole('alert')).toBeNull()
    } finally {
      forceWasmUnloaded = false
      deferredWasmInit = null
      vi.useRealTimers()
    }
  })

  it('completes submit clicked while WASM is still loading once WASM resolves', async () => {
    await initWasm()
    let releaseWasm: () => void = () => {}
    forceWasmUnloaded = true
    deferredWasmInit = new Promise<void>((resolve) => {
      releaseWasm = () => {
        forceWasmUnloaded = false
        deferredWasmInit = null
        resolve()
      }
    })
    const onAddTask = vi.fn(async () => newSectionId())

    vi.useFakeTimers()
    try {
      render(RecurringTasksBlock, {
        tasks: [],
        canWrite: true,
        currentUserId: ALICE_ID,
        users: USERS,
        writableUserIds: [ALICE_ID],
        nextOccurrence: nextRecurringOccurrence,
        previewSchedule: previewRecurringSchedule,
        onAddTask,
      })

      await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
      const form = screen.getByRole('form', { name: 'Add recurring task' })
      await fireEvent.input(within(form).getByLabelText('Task name'), {
        target: { value: 'Pre-WASM submit' },
      })
      await fireEvent.change(
        within(form).getByRole('combobox', { name: 'Repeats' }),
        { target: { value: 'cron' } },
      )
      await fireEvent.input(within(form).getByLabelText('Pattern'), {
        target: { value: '0 9 * * 1#2' },
      })

      await fireEvent.click(within(form).getByRole('button', { name: 'Add task' }))
      expect(onAddTask).not.toHaveBeenCalled()

      releaseWasm()
      await vi.advanceTimersByTimeAsync(0)
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(0)

      expect(onAddTask).toHaveBeenCalledTimes(1)
      expect(within(form).queryByRole('alert')).toBeNull()
    } finally {
      forceWasmUnloaded = false
      deferredWasmInit = null
      vi.useRealTimers()
    }
  })

  it('allows changing and resetting the next due date on create and edit, validates cleared inputs, and creates every N weeks as upcoming', async () => {
    const onAddTask = vi.fn<(input: RecurringTaskInput) => void>()
    const onUpdateTask =
      vi.fn<(taskId: SectionId, input: RecurringTaskInput) => void>()
    const existingTask = makeTask({
      title: 'Wash bedding',
      schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      scheduleMode: 'fixed',
      nextDueAt: '2026-12-29T10:30:00.000Z',
      nextDueAtMs: Date.parse('2026-12-29T10:30:00.000Z'),
      nextDueCount: 1,
    })
    const biweeklyAfterCompletion = makeTask({
      title: 'Replace filter',
      schedule: { every_minutes: 2 * 10_080 },
      scheduleMode: 'after_completion',
      rotationMode: 'unassigned',
      assignees: [],
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
    })

    const { container } = render(RecurringTasksBlock, {
      tasks: [existingTask, biweeklyAfterCompletion],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID],
      onAddTask,
      onUpdateTask,
    })

    const biweeklyRow = container.querySelector(
      `tr[data-task-id="${biweeklyAfterCompletion.id}"]`,
    )
    expect(biweeklyRow?.getAttribute('data-status')).toBe('upcoming')
    expect(biweeklyRow?.textContent).not.toContain('Due now')

    await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    const addForm = screen.getByRole('form', { name: 'Add recurring task' })
    await fireEvent.input(within(addForm).getByLabelText('Task name'), {
      target: { value: 'Descale kettle' },
    })
    await fireEvent.change(
      within(addForm).getByRole('combobox', { name: 'Time zone' }),
      { target: { value: 'UTC' } },
    )
    const addPickerTrigger = within(addForm).getByLabelText('Next due')
    await fireEvent.click(addPickerTrigger)
    const addDialog = screen.getByRole('dialog', {
      name: 'Choose date and time',
    })
    await fireEvent.click(
      within(addDialog).getByRole('button', { name: 'Choose year' }),
    )
    await fireEvent.click(
      within(addDialog).getByRole('button', { name: '2027' }),
    )
    await fireEvent.click(
      within(addDialog).getByRole('button', { name: 'March 2027' }),
    )
    await fireEvent.click(
      within(addDialog).getByRole('button', { name: 'March 15, 2027' }),
    )
    await fireEvent.input(
      within(addDialog).getByRole('textbox', { name: 'Hour' }),
      { target: { value: '14' } },
    )
    await fireEvent.input(
      within(addDialog).getByRole('textbox', { name: 'Minute' }),
      { target: { value: '15' } },
    )
    await fireEvent.click(
      within(addDialog).getByRole('button', { name: 'Done' }),
    )
    expect(
      within(addForm).getByRole('button', {
        name: 'Reset next due date to schedule',
      }),
    ).toBeTruthy()
    await fireEvent.click(
      within(addForm).getByRole('button', { name: 'Add task' }),
    )
    expect(onAddTask).toHaveBeenCalledTimes(1)
    expect(onAddTask.mock.calls[0]?.[0]).toMatchObject({
      title: 'Descale kettle',
      nextDueAt: '2027-03-15T14:15:00.000Z',
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit Wash bedding' }),
    )
    const editForm = screen.getByRole('form', { name: 'Edit recurring task' })
    const editPickerTrigger = within(editForm).getByLabelText('Next due')
    expect(editPickerTrigger.textContent).toContain('2026')
    expect(editPickerTrigger.textContent).toContain('10:30')

    await fireEvent.click(
      within(editForm).getByRole('button', {
        name: 'Reset next due date to schedule',
      }),
    )
    expect(within(editForm).queryByRole('alert')).toBeNull()
    await fireEvent.click(
      within(editForm).getByRole('button', { name: 'Save task' }),
    )
    expect(onUpdateTask).toHaveBeenCalledTimes(1)
    expect(onUpdateTask.mock.calls[0]?.[0]).toBe(existingTask.id)
    expect(onUpdateTask.mock.calls[0]?.[1]).toMatchObject({
      title: 'Wash bedding',
      nextDueAt: null,
    })
  })

  it('allows targeting built-in and custom groups in unassigned, rotate, and exclude modes and displays group badges', async () => {
    const onAddTask = vi.fn<(input: RecurringTaskInput) => void>()
    const onUpdateTask =
      vi.fn<(taskId: SectionId, input: RecurringTaskInput) => void>()
    const groupUsers: UserDirectoryEntry[] = [
      {
        id: ALICE_ID,
        username: 'alice',
        first_name: 'Alice',
        last_name: null,
        groups: ['admin', 'member'],
      },
      {
        id: BOB_ID,
        username: 'bob',
        first_name: 'Bob',
        last_name: null,
        groups: ['member'],
      },
      {
        id: CAROL_ID,
        username: 'carol',
        first_name: 'Carol',
        last_name: null,
        groups: ['ops'],
      },
    ]
    const sharedAdminTask = makeTask({
      title: 'Rotate API keys',
      rotationMode: 'unassigned',
      assignees: [],
      assigneeGroups: ['admin'],
    })
    const emptyGroupTask = makeTask({
      title: 'Deploy cluster',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [],
      assigneeGroups: ['ops'],
    })

    const { container } = render(RecurringTasksBlock, {
      tasks: [sharedAdminTask, emptyGroupTask],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: groupUsers,
      groups: [
        { name: 'admin', builtin: true },
        { name: 'member', builtin: true },
        { name: 'ops', builtin: false },
      ],
      writableUserIds: [ALICE_ID, BOB_ID],
      onAddTask,
      onUpdateTask,
    })

    const sharedRow = container.querySelector(
      `tr[data-task-id="${sharedAdminTask.id}"]`,
    ) as HTMLElement
    expect(sharedRow.textContent).toContain('Admin')
    expect(sharedRow.textContent).toContain('Shared · 1 editor')

    const emptyRow = container.querySelector(
      `tr[data-task-id="${emptyGroupTask.id}"]`,
    ) as HTMLElement
    expect(emptyRow.textContent).toContain('No eligible editor')

    await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    const addForm = screen.getByRole('form', { name: 'Add recurring task' })
    await fireEvent.input(within(addForm).getByLabelText('Task name'), {
      target: { value: 'Audit backups' },
    })
    const groupSelect = within(addForm).getByLabelText(
      'Groups',
    ) as HTMLSelectElement
    expect(within(groupSelect).getByRole('option', { name: 'Admin' })).toBeTruthy()
    expect(within(groupSelect).getByRole('option', { name: 'Member' })).toBeTruthy()
    expect(within(groupSelect).getByRole('option', { name: 'Ops' })).toBeTruthy()

    await fireEvent.change(groupSelect, { target: { value: 'group:admin' } })
    expect(
      within(addForm).getByText('Notifies 1 editor with write access.'),
    ).toBeTruthy()

    await fireEvent.click(within(addForm).getByRole('button', { name: 'Rotate' }))
    expect(
      within(addForm).getByText('Rotates across 1 editor with write access.'),
    ).toBeTruthy()

    const poolSelect = within(addForm).getByRole('combobox', {
      name: 'Add member to rotation',
    }) as HTMLSelectElement
    await fireEvent.change(poolSelect, { target: { value: 'group:member' } })
    expect(
      within(addForm).getByText('Rotates across 2 editors with write access.'),
    ).toBeTruthy()

    await fireEvent.click(within(addForm).getByRole('button', { name: 'Add task' }))
    expect(onAddTask).toHaveBeenCalledTimes(1)
    expect(onAddTask.mock.calls[0]?.[0]).toMatchObject({
      title: 'Audit backups',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [],
      assigneeGroups: ['admin', 'member'],
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit Rotate API keys' }),
    )
    const editForm = screen.getByRole('form', { name: 'Edit recurring task' })
    expect(
      within(editForm).getByRole('button', { name: 'Remove Admin group' }),
    ).toBeTruthy()
    await fireEvent.click(
      within(editForm).getByRole('button', { name: 'Remove Admin group' }),
    )
    await fireEvent.click(
      within(editForm).getByRole('button', { name: 'Save task' }),
    )
    expect(onUpdateTask).toHaveBeenCalledTimes(1)
    expect(onUpdateTask.mock.calls[0]?.[1].assigneeGroups).toBeUndefined()
  })

  it('expands the edit form inline immediately below the edited task row and moves it when switching tasks', async () => {
    const firstTask = makeTask({
      title: 'Water plants',
      schedule: { every_minutes: 3 * 1440 },
    })
    const secondTask = makeTask({
      title: 'Take out trash',
      schedule: { every_minutes: 7 * 1440 },
    })
    const thirdTask = makeTask({
      title: 'Change air filter',
      schedule: { every_minutes: 30 * 1440 },
    })

    const { container } = render(RecurringTasksBlock, {
      tasks: [firstTask, secondTask, thirdTask],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID],
      onUpdateTask: vi.fn(),
    })

    const initialOrder = [...container.querySelectorAll('tr.recurring-row')].map(
      (row) => row.getAttribute('data-task-id'),
    )
    expect(initialOrder).toHaveLength(3)

    const firstRow = container.querySelector(
      `tr.recurring-row[data-task-id="${initialOrder[0]}"]`,
    ) as HTMLElement
    const secondRow = container.querySelector(
      `tr.recurring-row[data-task-id="${initialOrder[1]}"]`,
    ) as HTMLElement

    const firstEditBtn = within(firstRow).getByRole('button', {
      name: /^Edit /,
    })
    const secondEditBtn = within(secondRow).getByRole('button', {
      name: /^Edit /,
    })

    await fireEvent.click(firstEditBtn)
    expect(firstEditBtn.getAttribute('aria-expanded')).toBe('true')
    expect(secondEditBtn.getAttribute('aria-expanded')).toBe('false')
    expect(firstRow.nextElementSibling?.classList.contains('recurring-edit-row')).toBe(
      true,
    )
    expect(firstRow.nextElementSibling?.nextElementSibling).toBe(secondRow)
    expect(
      firstRow.nextElementSibling?.contains(
        screen.getByRole('form', { name: 'Edit recurring task' }),
      ),
    ).toBe(true)

    await fireEvent.click(secondEditBtn)
    expect(firstEditBtn.getAttribute('aria-expanded')).toBe('false')
    expect(secondEditBtn.getAttribute('aria-expanded')).toBe('true')
    expect(firstRow.nextElementSibling).toBe(secondRow)
    expect(
      secondRow.nextElementSibling?.classList.contains('recurring-edit-row'),
    ).toBe(true)
    expect(
      secondRow.nextElementSibling?.contains(
        screen.getByRole('form', { name: 'Edit recurring task' }),
      ),
    ).toBe(true)

    await fireEvent.click(secondEditBtn)
    expect(secondEditBtn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('form', { name: 'Edit recurring task' })).toBeNull()
    expect(container.querySelector('tr.recurring-edit-row')).toBeNull()
  })

  it('shows who completed a done task and displays the upcoming due assignee as Next across rotation, takeover, multi-turn, random, fixed, and unassigned modes', async () => {
    vi.useFakeTimers()
    try {
      const baseNow = Date.parse('2026-12-26T10:00:00.000Z')
      vi.setSystemTime(baseNow)
      const onOpenUser = vi.fn()
      const groupUsers: UserDirectoryEntry[] = [
        {
          id: ALICE_ID,
          username: 'alice',
          first_name: 'Alice',
          last_name: null,
          groups: ['admin', 'member'],
        },
        {
          id: BOB_ID,
          username: 'bob',
          first_name: 'Bob',
          last_name: null,
          groups: ['member'],
        },
        {
          id: CAROL_ID,
          username: 'carol',
          first_name: 'Carol',
          last_name: null,
          groups: ['member'],
        },
      ]

      const rotatingDone = makeTask({
        title: 'Rotate 3-way',
        schedule: { every_minutes: 2 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE_ID, BOB_ID, CAROL_ID],
        rotateAfter: 1,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const takeoverDone = makeTask({
        title: 'Takeover task',
        schedule: { every_minutes: 1440 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE_ID, BOB_ID, CAROL_ID],
        rotateAfter: 1,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: BOB_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const multiTurnSameNext = makeTask({
        title: 'Two-turn first',
        schedule: { every_minutes: 1440 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE_ID, BOB_ID],
        rotateAfter: 2,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const multiTurnRotated = makeTask({
        title: 'Two-turn second',
        schedule: { every_minutes: 1440 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE_ID, BOB_ID],
        rotateAfter: 2,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE_ID,
            completedAt: new Date(baseNow - 2 * 86_400_000).toISOString(),
            completedAtMs: baseNow - 2 * 86_400_000,
            conflictCount: 0,
          },
          {
            id: newSectionId(),
            count: 2,
            completedBy: ALICE_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const fixedTakeoverDone = makeTask({
        title: 'Fixed task',
        schedule: { every_minutes: 1440 },
        scheduleMode: 'after_completion',
        rotationMode: 'rotate',
        assignees: [ALICE_ID],
        rotateAfter: 1,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: BOB_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const randomDone = makeTask({
        title: 'Random task',
        schedule: { every_minutes: 2 },
        scheduleMode: 'after_completion',
        rotationMode: 'random',
        assignees: [ALICE_ID, BOB_ID, CAROL_ID],
        rotateAfter: 1,
        rotationSeed: 7,
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: ALICE_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const unassignedDone = makeTask({
        title: 'Unassigned task',
        schedule: { every_minutes: 2 },
        scheduleMode: 'after_completion',
        rotationMode: 'unassigned',
        assignees: [],
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: CAROL_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const groupDone = makeTask({
        title: 'Admin group task',
        schedule: { every_minutes: 1440 },
        scheduleMode: 'after_completion',
        rotationMode: 'unassigned',
        assignees: [],
        assigneeGroups: ['admin'],
        completions: [
          {
            id: newSectionId(),
            count: 1,
            completedBy: BOB_ID,
            completedAt: new Date(baseNow - 60_000).toISOString(),
            completedAtMs: baseNow - 60_000,
            conflictCount: 0,
          },
        ],
      })

      const { container } = render(RecurringTasksBlock, {
        tasks: [
          rotatingDone,
          takeoverDone,
          multiTurnSameNext,
          multiTurnRotated,
          fixedTakeoverDone,
          randomDone,
          unassignedDone,
          groupDone,
        ],
        canWrite: true,
        currentUserId: ALICE_ID,
        users: groupUsers,
        groups: [
          { name: 'admin', builtin: true },
          { name: 'member', builtin: true },
        ],
        writableUserIds: [ALICE_ID, BOB_ID, CAROL_ID],
        onOpenUser,
      })

      const assigneeParts = (taskId: SectionId) => {
        const row = container.querySelector(
          `tr.recurring-row[data-task-id="${taskId}"]`,
        ) as HTMLElement
        return {
          status: row.getAttribute('data-status'),
          primaryRow: row.querySelector('.recurring-assignee-row'),
          primaryButton: row.querySelector(
            '.recurring-assignee-cell .recurring-member-link',
          ) as HTMLButtonElement | null,
          meta: row
            .querySelector('.recurring-assignee-cell .recurring-rotation-meta')
            ?.textContent?.trim(),
        }
      }

      const rot = assigneeParts(rotatingDone.id)
      expect(rot.status).toBe('done')
      expect(rot.primaryButton?.textContent?.trim()).toBe('Alice')
      expect(rot.primaryRow?.getAttribute('title')).toBe('Completed by Alice')
      expect(rot.meta).toBe('Next: Bob')
      await fireEvent.click(rot.primaryButton as HTMLButtonElement)
      expect(onOpenUser).toHaveBeenCalledWith(ALICE_ID)

      const takeover = assigneeParts(takeoverDone.id)
      expect(takeover.primaryButton?.textContent?.trim()).toBe('Bob')
      expect(takeover.meta).toBe('Next: Alice')

      const turn1 = assigneeParts(multiTurnSameNext.id)
      expect(turn1.primaryButton?.textContent?.trim()).toBe('Alice')
      expect(turn1.meta).toBe('Next: Alice · 2/2')

      const turn2 = assigneeParts(multiTurnRotated.id)
      expect(turn2.primaryButton?.textContent?.trim()).toBe('Alice')
      expect(turn2.meta).toBe('Next: Bob · 1/2')

      const fixed = assigneeParts(fixedTakeoverDone.id)
      expect(fixed.primaryButton?.textContent?.trim()).toBe('Bob')
      expect(fixed.meta).toBe('Next: Alice')

      const rand = assigneeParts(randomDone.id)
      expect(rand.primaryButton?.textContent?.trim()).toBe('Alice')
      expect(rand.meta).toMatch(/^Next: (Alice|Bob|Carol) · Random$/)
      const expectedRandomNext = rand.meta?.match(
        /^Next: (Alice|Bob|Carol) · Random$/,
      )?.[1]

      const unassigned = assigneeParts(unassignedDone.id)
      expect(unassigned.primaryButton?.textContent?.trim()).toBe('Carol')
      expect(unassigned.meta).toBe('Next: Unassigned')

      const group = assigneeParts(groupDone.id)
      expect(group.primaryButton?.textContent?.trim()).toBe('Bob')
      expect(group.meta).toBe('Next: Admin')

      await fireEvent.click(
        screen.getByRole('button', { name: 'Sort by Assignee' }),
      )
      const sortedNames = [
        ...container.querySelectorAll(
          'tr.recurring-row .recurring-assignee-cell .recurring-member-link',
        ),
      ].map((el) => el.textContent?.trim())
      expect(sortedNames).toEqual([
        'Alice',
        'Alice',
        'Alice',
        'Alice',
        'Bob',
        'Bob',
        'Bob',
        'Carol',
      ])

      await vi.advanceTimersByTimeAsync(60_000)

      const rotDue = assigneeParts(rotatingDone.id)
      expect(rotDue.status).toBe('due')
      expect(rotDue.primaryButton?.textContent?.trim()).toBe('Bob')
      expect(rotDue.primaryRow?.getAttribute('title')).toBeNull()
      expect(rotDue.meta).toBe('Next: Carol')

      const randDue = assigneeParts(randomDone.id)
      expect(randDue.status).toBe('due')
      expect(randDue.primaryButton?.textContent?.trim()).toBe(expectedRandomNext)

      const unassignedDue = assigneeParts(unassignedDone.id)
      expect(unassignedDue.status).toBe('due')
      expect(unassignedDue.primaryButton).toBeNull()
      expect(
        container
          .querySelector(
            `tr.recurring-row[data-task-id="${unassignedDone.id}"] .recurring-assignee-cell`,
          )
          ?.textContent?.trim(),
      ).toBe('Unassigned')
    } finally {
      vi.useRealTimers()
    }
  })

  it('allows selecting, preserving, and resetting the next assignee on create and edit forms', async () => {
    const now = Date.now()
    const onAddTask = vi.fn<(input: RecurringTaskInput) => void>()
    const onUpdateTask =
      vi.fn<(taskId: SectionId, input: RecurringTaskInput) => void>()
    const doneRotating = makeTask({
      title: 'Clean cat bowl',
      schedule: { every_minutes: 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [ALICE_ID, BOB_ID, CAROL_ID],
      rotateAfter: 1,
      completions: [
        {
          id: newSectionId(),
          count: 1,
          completedBy: ALICE_ID,
          completedAt: new Date(now - 60_000).toISOString(),
          completedAtMs: now - 60_000,
          conflictCount: 0,
        },
      ],
    })
    const overriddenDone = makeTask({
      title: 'Water plants',
      schedule: { every_minutes: 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [ALICE_ID, BOB_ID, CAROL_ID],
      rotateAfter: 1,
      nextAssignee: CAROL_ID,
      nextAssigneeCount: 2,
      completions: [
        {
          id: newSectionId(),
          count: 1,
          completedBy: ALICE_ID,
          completedAt: new Date(now - 60_000).toISOString(),
          completedAtMs: now - 60_000,
          conflictCount: 0,
        },
      ],
    })

    render(RecurringTasksBlock, {
      tasks: [doneRotating, overriddenDone],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      writableUserIds: [ALICE_ID, BOB_ID, CAROL_ID],
      onAddTask,
      onUpdateTask,
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    const addForm = screen.getByRole('form', { name: 'Add recurring task' })
    await fireEvent.input(within(addForm).getByLabelText('Task name'), {
      target: { value: 'Take out trash' },
    })
    expect(within(addForm).queryByLabelText('Next assignee')).toBeNull()

    await fireEvent.click(within(addForm).getByRole('button', { name: 'Random' }))
    const randomNextSelect = within(addForm).getByLabelText(
      'Next assignee',
    ) as HTMLSelectElement
    expect(randomNextSelect.value).toBe('')
    await fireEvent.change(randomNextSelect, { target: { value: CAROL_ID } })
    expect(
      within(addForm).getByRole('button', {
        name: 'Reset next assignee to rotation',
      }),
    ).toBeTruthy()
    await fireEvent.click(within(addForm).getByRole('button', { name: 'Add task' }))
    expect(onAddTask).toHaveBeenCalledTimes(1)
    expect(onAddTask.mock.calls[0]?.[0]).toMatchObject({
      title: 'Take out trash',
      rotationMode: 'random',
      nextAssignee: CAROL_ID,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit Clean cat bowl' }),
    )
    const editDoneForm = screen.getByRole('form', { name: 'Edit recurring task' })
    const editDoneSelect = within(editDoneForm).getByLabelText(
      'Next assignee',
    ) as HTMLSelectElement
    expect(editDoneSelect.value).toBe(BOB_ID)
    expect(
      within(editDoneForm).queryByRole('button', {
        name: 'Reset next assignee to rotation',
      }),
    ).toBeNull()

    await fireEvent.change(editDoneSelect, { target: { value: CAROL_ID } })
    expect(
      within(editDoneForm).getByRole('button', {
        name: 'Reset next assignee to rotation',
      }),
    ).toBeTruthy()
    await fireEvent.click(
      within(editDoneForm).getByRole('button', { name: 'Save task' }),
    )
    expect(onUpdateTask).toHaveBeenCalledTimes(1)
    expect(onUpdateTask.mock.calls[0]?.[0]).toBe(doneRotating.id)
    expect(onUpdateTask.mock.calls[0]?.[1]).toMatchObject({
      title: 'Clean cat bowl',
      nextAssignee: CAROL_ID,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit Water plants' }),
    )
    const editOverriddenForm = screen.getByRole('form', {
      name: 'Edit recurring task',
    })
    const overriddenSelect = within(editOverriddenForm).getByLabelText(
      'Next assignee',
    ) as HTMLSelectElement
    expect(overriddenSelect.value).toBe(CAROL_ID)
    await fireEvent.click(
      within(editOverriddenForm).getByRole('button', {
        name: 'Reset next assignee to rotation',
      }),
    )
    expect(overriddenSelect.value).toBe(BOB_ID)
    await fireEvent.click(
      within(editOverriddenForm).getByRole('button', { name: 'Save task' }),
    )
    expect(onUpdateTask).toHaveBeenCalledTimes(2)
    expect(onUpdateTask.mock.calls[1]?.[0]).toBe(overriddenDone.id)
    expect(onUpdateTask.mock.calls[1]?.[1]).toMatchObject({
      title: 'Water plants',
      nextAssignee: null,
    })
  })
})
