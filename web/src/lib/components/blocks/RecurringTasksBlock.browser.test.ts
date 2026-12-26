import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { initWasm } from '@/lib/api/wasm'
import {
  nextRecurringOccurrence,
  previewRecurringSchedule,
} from '@/lib/app/page/blockRecurring.svelte'
import { newSectionId, userId } from '@/lib/models/ids'
import type { RecurringTaskState } from '@/lib/models/page/recurring'
import type { UserDirectoryEntry } from '@/lib/models/types'
import '@/styles/editor.css'
import '@/styles/blocks.css'
import '@/styles/table.css'
import RecurringTasksBlock from './RecurringTasksBlock.svelte'

const ALICE_ID = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB_ID = userId('0190a000-0000-7000-8000-0000000000b2')
const CAROL_ID = userId('0190a000-0000-7000-8000-0000000000c3')

const USERS: UserDirectoryEntry[] = [
  { id: ALICE_ID, username: 'alice', first_name: 'Alice', last_name: null },
  { id: BOB_ID, username: 'bob', first_name: 'Bob', last_name: null },
  { id: CAROL_ID, username: 'carol', first_name: 'Carol', last_name: null },
]

function sampleTasks(): RecurringTaskState[] {
  const now = Date.now()
  return [
    {
      id: newSectionId(),
      title: 'Clean cat bowl',
      schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [ALICE_ID, BOB_ID, CAROL_ID],
      rotateAfter: 1,
      rotationSeed: 11,
      createdAt: new Date(now - 10 * 86_400_000).toISOString(),
      createdAtMs: now - 10 * 86_400_000,
      completions: [
        {
          id: newSectionId(),
          count: 1,
          completedBy: ALICE_ID,
          completedAt: new Date(now - 3 * 86_400_000).toISOString(),
          completedAtMs: now - 3 * 86_400_000,
          conflictCount: 0,
        },
      ],
    },
    {
      id: newSectionId(),
      title: 'Clean cat water fountain',
      schedule: { every_minutes: 10_080 },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [],
      rotateAfter: 2,
      rotationSeed: 22,
      createdAt: new Date(now - 10 * 86_400_000).toISOString(),
      createdAtMs: now - 10 * 86_400_000,
      nextDueAt: new Date(now).toISOString(),
      nextDueAtMs: now,
      nextDueCount: 1,
      completions: [],
    },
    {
      id: newSectionId(),
      title: 'Clean litterbox',
      schedule: { cron: '0 9 1 * *', time_zone: 'UTC' },
      scheduleMode: 'after_completion',
      rotationMode: 'unassigned',
      poolMode: 'include',
      assignees: [],
      rotateAfter: 1,
      rotationSeed: 33,
      createdAt: new Date(now - 10 * 86_400_000).toISOString(),
      createdAtMs: now - 10 * 86_400_000,
      nextDueAt: new Date(now).toISOString(),
      nextDueAtMs: now,
      nextDueCount: 1,
      completions: [],
    },
  ]
}

describe('RecurringTasksBlock (browser)', () => {
  afterEach(() => {
    cleanup()
  })

  it('fits a 664px desktop page column without horizontal scroll in view and edit modes, and remains a scrollable table on narrow widths', async () => {
    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: sampleTasks(),
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          onAddTask: vi.fn(),
        },
      })

      const thead = host.querySelector('.recurring-table thead') as HTMLElement
      const wrap = host.querySelector('.recurring-table-wrap') as HTMLElement
      await waitFor(() => {
        expect(getComputedStyle(thead).display).toBe('table-header-group')
      })
      expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth + 2)

      const firstRow = host.querySelector(
        '.recurring-row[data-status="due"]',
      ) as HTMLElement | null
      expect(firstRow).not.toBeNull()
      expect(getComputedStyle(firstRow as HTMLElement).backgroundColor).not.toBe(
        'rgba(0, 0, 0, 0)',
      )

      const firstEditAction = host.querySelector(
        '.recurring-row-action',
      ) as HTMLButtonElement
      const expectedIdleOpacity = window.matchMedia(
        '(hover: none), (pointer: coarse)',
      ).matches
        ? 0.7
        : 0
      expect(Number(getComputedStyle(firstEditAction).opacity)).toBeCloseTo(
        expectedIdleOpacity,
        2,
      )

      const rows = [
        ...host.querySelectorAll<HTMLElement>('.recurring-row'),
      ]
      expect(rows.length).toBeGreaterThanOrEqual(2)
      const secondEditAction = rows[1]?.querySelector(
        '.recurring-row-action',
      ) as HTMLButtonElement
      const firstCheckbox = host.querySelector(
        '.recurring-check-btn',
      ) as HTMLButtonElement
      firstCheckbox.focus()
      await waitFor(() => {
        expect(Number(getComputedStyle(firstEditAction).opacity)).toBe(1)
      })
      expect(Number(getComputedStyle(secondEditAction).opacity)).toBeCloseTo(
        expectedIdleOpacity,
        2,
      )
      expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth + 2)

      host.style.width = '420px'
      await waitFor(() => {
        expect(getComputedStyle(thead).display).toBe('table-header-group')
      })

      const card = host.querySelector('.recurring-card') as HTMLElement
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 2)
      expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth)
    } finally {
      host.remove()
    }
  })

  it('joins checkbox and task in one column, keeps table layout on narrow widths, right-aligns actions, and vertically aligns checkbox, name, and chevron', async () => {
    const now = Date.now()
    const longNameUsers: UserDirectoryEntry[] = [
      {
        id: ALICE_ID,
        username: 'alysson',
        first_name: 'Alysson',
        last_name: 'Ribeiro',
      },
    ]
    const overdueTask: RecurringTaskState = {
      id: newSectionId(),
      title: 'Cleaning',
      schedule: { every_minutes: 1 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [ALICE_ID],
      rotateAfter: 1,
      rotationSeed: 1,
      createdAt: new Date(now - 10 * 60_000).toISOString(),
      createdAtMs: now - 10 * 60_000,
      completions: [],
    }

    const host = document.createElement('div')
    host.style.width = '360px'
    document.body.append(host)

    try {
      render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: [overdueTask],
          canWrite: true,
          currentUserId: ALICE_ID,
          users: longNameUsers,
          writableUserIds: [ALICE_ID],
          onUpdateTask: vi.fn(),
          onRemoveTask: vi.fn(),
        },
      })

      const row = host.querySelector('tr.recurring-row') as HTMLElement
      const taskCell = row.querySelector(
        'th.recurring-task-cell',
      ) as HTMLElement
      const checkBtn = taskCell.querySelector(
        '.recurring-check-btn',
      ) as HTMLElement
      const nameEl = taskCell.querySelector(
        '.recurring-task-name',
      ) as HTMLElement
      const chevronEl = taskCell.querySelector(
        '.recurring-expand-chevron',
      ) as HTMLElement
      const actionsCell = row.querySelector(
        'td.recurring-tools-cell',
      ) as HTMLElement
      const actionsEl = row.querySelector(
        '.recurring-row-actions',
      ) as HTMLElement
      const deleteBtn = row.querySelector(
        '.recurring-delete-btn',
      ) as HTMLElement

      await waitFor(() => {
        expect(getComputedStyle(row).display).toBe('table-row')
      })
      expect(host.querySelector('.recurring-col-check')).toBeNull()
      expect(host.querySelector('.recurring-check-cell')).toBeNull()
      expect(host.querySelector('.recurring-card')?.scrollWidth).toBeLessThanOrEqual(
        (host.querySelector('.recurring-card') as HTMLElement).clientWidth + 2,
      )

      const cellRect = actionsCell.getBoundingClientRect()
      const cellPaddingRight = Number.parseFloat(
        getComputedStyle(actionsCell).paddingRight,
      )
      const actionsRect = actionsEl.getBoundingClientRect()
      const deleteRect = deleteBtn.getBoundingClientRect()
      expect(
        Math.abs(cellRect.right - cellPaddingRight - actionsRect.right),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.abs(cellRect.right - cellPaddingRight - deleteRect.right),
      ).toBeLessThanOrEqual(1.5)

      const checkRect = checkBtn.getBoundingClientRect()
      const nameRect = nameEl.getBoundingClientRect()
      const chevronRect = chevronEl.getBoundingClientRect()
      const checkCenterY = (checkRect.top + checkRect.bottom) / 2
      const nameCenterY = (nameRect.top + nameRect.bottom) / 2
      const chevronCenterY = (chevronRect.top + chevronRect.bottom) / 2
      expect(Math.abs(checkCenterY - nameCenterY)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(checkCenterY - chevronCenterY)).toBeLessThanOrEqual(1.5)
    } finally {
      host.remove()
    }
  })

  it('supports expanding rows inline, arrow-key navigation across rows/columns and section edges, completing tasks, and Escape-closing the form', async () => {
    const onAddTask = vi.fn()
    const onCompleteTask = vi.fn()
    const onNavigate = vi.fn()
    const tasks = sampleTasks()
    const host = document.createElement('div')
    host.className = 'rich-text-content'
    host.style.width = '664px'
    document.body.append(host)
    try {
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks,
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          onAddTask,
          onCompleteTask,
          onNavigate,
        },
      })

      const rowCheckboxes = [
        ...container.querySelectorAll<HTMLButtonElement>('.recurring-check-btn'),
      ]
      expect(rowCheckboxes).toHaveLength(3)
      rowCheckboxes[0]?.focus()
      await userEvent.keyboard('{ArrowUp}')
      expect(onNavigate).toHaveBeenLastCalledWith(-1, 'line')

      await userEvent.keyboard('{ArrowLeft}')
      expect(onNavigate).toHaveBeenLastCalledWith(-1, 'character')

      await userEvent.keyboard('{ArrowDown}')
      expect(document.activeElement).toBe(rowCheckboxes[1])

      await userEvent.keyboard('{ArrowRight}')
      expect(
        (document.activeElement as HTMLElement | null)?.classList.contains(
          'recurring-expand-trigger',
        ),
      ).toBe(true)

      await userEvent.keyboard('{ArrowLeft}')
      expect(document.activeElement).toBe(rowCheckboxes[1])

      await userEvent.keyboard('{ArrowDown}')
      expect(document.activeElement).toBe(rowCheckboxes[2])

      await userEvent.keyboard('{F2}')
      await waitFor(() => {
        const editTitle = container.querySelector(
          'input[name="taskTitle"]',
        ) as HTMLInputElement | null
        expect(editTitle).not.toBeNull()
        expect(document.activeElement).toBe(editTitle)
      })
      await userEvent.keyboard('{Escape}')
      await waitFor(() => {
        expect(container.querySelector('.recurring-form')).toBeNull()
      })
      expect(document.activeElement).toBe(rowCheckboxes[2])

      await userEvent.keyboard('{ArrowDown}')
      const addButton = container.querySelector(
        '.recurring-ghost-add',
      ) as HTMLButtonElement
      expect(document.activeElement).toBe(addButton)

      await userEvent.keyboard('{ArrowDown}')
      expect(onNavigate).toHaveBeenLastCalledWith(1, 'line')

      const expandBowl = container.querySelector(
        `tr[data-task-id="${tasks[0]?.id}"] .recurring-expand-trigger`,
      ) as HTMLButtonElement
      await userEvent.click(expandBowl)
      await waitFor(() => {
        expect(
          container.querySelector('.recurring-expand-panel'),
        ).not.toBeNull()
      })
      const ledger = container.querySelector(
        '.recurring-ledger',
      ) as HTMLTableElement
      expect(ledger).not.toBeNull()
      expect(ledger.querySelectorAll(':scope > tbody > tr')).toHaveLength(1)
      expect(
        getComputedStyle(
          container.querySelector('.recurring-expand-cell') as HTMLElement,
        ).paddingLeft,
      ).toBe('0px')

      const completeLitter = container.querySelector(
        'button[aria-label="Complete Clean litterbox (#1)"]',
      ) as HTMLButtonElement
      await userEvent.click(completeLitter)
      expect(onCompleteTask).toHaveBeenCalledWith(tasks[2]?.id)

      addButton.focus()
      await userEvent.keyboard('{Enter}')
      await waitFor(() => {
        const titleInput = container.querySelector(
          'input[name="taskTitle"]',
        ) as HTMLInputElement | null
        expect(titleInput).not.toBeNull()
        expect(document.activeElement).toBe(titleInput)
      })
      await userEvent.keyboard('{Escape}')
      await waitFor(() => {
        expect(container.querySelector('.recurring-form')).toBeNull()
      })
      expect(document.activeElement).toBe(
        container.querySelector('.recurring-ghost-add'),
      )
    } finally {
      host.remove()
    }
  })

  it('retains the table header and renders an empty state with a footer add button when empty', async () => {
    const onAddTask = vi.fn()
    const onNavigate = vi.fn()
    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: [],
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          onAddTask,
          onNavigate,
        },
      })

      const headers = [
        ...container.querySelectorAll('.recurring-table > thead th'),
      ].map((th) => th.textContent?.trim())
      expect(headers).toEqual([
        'Task',
        'Schedule',
        'Assignee',
        'Next due',
      ])

      const emptyRow = container.querySelector(
        '.recurring-table > tbody > tr.recurring-empty-row',
      )
      expect(emptyRow?.textContent?.trim()).toBe('No recurring tasks yet')

      const addButton = container.querySelector(
        '.recurring-footer-actions .recurring-ghost-add',
      ) as HTMLButtonElement | null
      expect(addButton).not.toBeNull()
      expect(addButton?.textContent?.trim()).toBe('Add task')

      addButton?.focus()
      await userEvent.keyboard('{ArrowUp}')
      expect(onNavigate).toHaveBeenLastCalledWith(-1, 'line')
      await userEvent.keyboard('{ArrowDown}')
      expect(onNavigate).toHaveBeenLastCalledWith(1, 'line')

      await userEvent.click(addButton as HTMLButtonElement)
      await waitFor(() => {
        expect(container.querySelector('input[name="taskTitle"]')).not.toBeNull()
      })
    } finally {
      host.remove()
    }
  })

  it('softens checked colors, highlights the task cell on focus/edit/flash, and caps the ledger to 10 most recent entries', async () => {
    const now = Date.now()
    const completions = Array.from({ length: 13 }, (_, index) => {
      const count = index + 1
      const completedAtMs = now - (13 - index) * 60_000
      return {
        id: newSectionId(),
        count,
        completedBy: count % 2 === 0 ? BOB_ID : ALICE_ID,
        completedAt: new Date(completedAtMs).toISOString(),
        completedAtMs,
        conflictCount: 0,
      }
    })
    const doneTask: RecurringTaskState = {
      id: newSectionId(),
      title: 'Feed cat',
      schedule: { every_minutes: 10_080 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [ALICE_ID, BOB_ID],
      rotateAfter: 1,
      rotationSeed: 7,
      createdAt: new Date(now - 30 * 86_400_000).toISOString(),
      createdAtMs: now - 30 * 86_400_000,
      completions,
    }

    const host = document.createElement('div')
    host.style.width = '390px'
    document.body.append(host)

    try {
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: [doneTask],
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          onUndoCompletion: vi.fn(),
        },
      })

      const row = container.querySelector('tr.recurring-row') as HTMLElement
      const taskCell = row.querySelector(
        'th.recurring-task-cell',
      ) as HTMLElement
      const checkBtn = row.querySelector(
        '.recurring-check-btn.is-done',
      ) as HTMLButtonElement
      const expandBtn = row.querySelector(
        '.recurring-expand-trigger',
      ) as HTMLButtonElement

      expect(checkBtn).not.toBeNull()
      const rootStyles = getComputedStyle(document.documentElement)
      const rawGood = rootStyles.getPropertyValue('--good').trim()
      const rawGoodBg = rootStyles.getPropertyValue('--good-bg').trim()
      const probe = document.createElement('div')
      probe.style.color = rawGood
      probe.style.backgroundColor = rawGoodBg
      document.body.append(probe)
      const resolvedRawGood = getComputedStyle(probe).color
      const resolvedRawGoodBg = getComputedStyle(probe).backgroundColor
      probe.remove()
      const checkStyles = getComputedStyle(checkBtn)
      expect(checkStyles.borderTopColor).not.toBe(resolvedRawGood)
      expect(checkStyles.backgroundColor).not.toBe(resolvedRawGoodBg)
      expect(checkStyles.color).not.toBe(resolvedRawGood)
      document.documentElement.style.setProperty('--radius-sm', '10px')
      try {
        expect(getComputedStyle(checkBtn).borderTopLeftRadius).toBe('4px')
      } finally {
        document.documentElement.style.removeProperty('--radius-sm')
      }
      expect(getComputedStyle(row).display).toBe('table-row')

      row.classList.add('section-target-flash')
      try {
        const statusCell = row.querySelector(
          'td.recurring-status-cell',
        ) as HTMLElement
        expect(getComputedStyle(row).animationName).toBe('none')
        expect(getComputedStyle(taskCell).animationName).toBe(
          'section-target-flash',
        )
        expect(getComputedStyle(statusCell).animationName).toBe(
          'section-target-flash',
        )
      } finally {
        row.classList.remove('section-target-flash')
      }

      await userEvent.click(expandBtn)
      await waitFor(() => {
        expect(
          container.querySelectorAll('.recurring-ledger > tbody > tr'),
        ).toHaveLength(10)
      })
      expect(getComputedStyle(taskCell).boxShadow).toBe('none')

      const editBtn = row.querySelector(
        'button[aria-label="Edit Feed cat"]',
      ) as HTMLButtonElement
      await userEvent.click(editBtn)
      await waitFor(() => {
        expect(row.classList.contains('is-editing-task')).toBe(true)
      })
      expect(getComputedStyle(taskCell).boxShadow).not.toBe('none')
    } finally {
      host.remove()
    }
  })

  it('fits the add and edit recurring task forms cleanly inside 390x844 mobile without right-edge clipping', async () => {
    await page.viewport(390, 844)
    const host = document.createElement('div')
    host.style.width = '358px'
    document.body.append(host)

    try {
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: sampleTasks(),
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          onAddTask: vi.fn(),
          onUpdateTask: vi.fn(),
        },
      })

      const card = container.querySelector('.recurring-card') as HTMLElement
      const addBtn = container.querySelector(
        '.recurring-ghost-add',
      ) as HTMLButtonElement
      await userEvent.click(addBtn)

      const form = await waitFor(() => {
        const el = container.querySelector('.recurring-form') as HTMLElement | null
        if (!el) throw new Error('expected recurring form')
        return el
      })
      expect(form.closest('.recurring-table-wrap')).toBeNull()

      const cardRect = card.getBoundingClientRect()
      const formRect = form.getBoundingClientRect()
      expect(formRect.right).toBeLessThanOrEqual(cardRect.right + 1.5)
      expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth + 1.5)

      for (const selector of [
        'input[name="taskTitle"]',
        'button[aria-label="Cancel task form"]',
        'select[aria-label="Repeats"]',
        'button[id$="-next-due"]',
        'select[id$="-target-group"]',
        'button[type="submit"]',
      ]) {
        const el = form.querySelector(selector) as HTMLElement
        expect(el).not.toBeNull()
        expect(el.getBoundingClientRect().right).toBeLessThanOrEqual(
          cardRect.right + 1.5,
        )
      }

      const nextDueTrigger = form.querySelector(
        'button[id$="-next-due"]',
      ) as HTMLButtonElement
      await userEvent.click(nextDueTrigger)
      const pickerDialog = await waitFor(() => {
        const el = document.querySelector(
          '.dtp-popover',
        ) as HTMLElement | null
        if (!el) throw new Error('expected date-time picker dialog')
        return el
      })
      const pickerRect = pickerDialog.getBoundingClientRect()
      expect(pickerRect.left).toBeGreaterThanOrEqual(-1)
      expect(pickerRect.right).toBeLessThanOrEqual(window.innerWidth + 1.5)
      expect(pickerDialog.scrollWidth).toBeLessThanOrEqual(
        pickerDialog.clientWidth + 1.5,
      )
      await userEvent.keyboard('{Escape}')
      await waitFor(() => {
        expect(document.querySelector('.dtp-popover')).toBeNull()
      })
      expect(container.querySelector('.recurring-form')).not.toBeNull()

      const editBtn = container.querySelector(
        'button[aria-label="Edit Clean cat bowl"]',
      ) as HTMLButtonElement
      const editedRow = editBtn.closest('tr.recurring-row') as HTMLElement
      await userEvent.click(editBtn)
      const editForm = await waitFor(() => {
        const el = container.querySelector(
          'form[aria-label="Edit recurring task"]',
        ) as HTMLElement | null
        if (!el) throw new Error('expected edit form')
        return el
      })
      const editRow = editedRow.nextElementSibling as HTMLElement | null
      expect(editRow?.classList.contains('recurring-edit-row')).toBe(true)
      expect(editRow?.contains(editForm)).toBe(true)
      expect(editForm.closest('.recurring-table-wrap')).not.toBeNull()
      expect(editForm.getBoundingClientRect().left).toBeGreaterThanOrEqual(
        cardRect.left - 1,
      )
      expect(editForm.getBoundingClientRect().right).toBeLessThanOrEqual(
        cardRect.right + 1.5,
      )
      expect(editForm.scrollWidth).toBeLessThanOrEqual(editForm.clientWidth + 1.5)

      const tableWrap = container.querySelector(
        '.recurring-table-wrap',
      ) as HTMLElement
      tableWrap.scrollLeft = 120
      tableWrap.dispatchEvent(new Event('scroll'))
      await waitFor(() => {
        const midScrolledRect = editForm.getBoundingClientRect()
        expect(midScrolledRect.left).toBeGreaterThanOrEqual(cardRect.left - 1)
        expect(midScrolledRect.right).toBeLessThanOrEqual(cardRect.right + 1.5)
      })

      tableWrap.scrollLeft = tableWrap.scrollWidth
      tableWrap.dispatchEvent(new Event('scroll'))
      await waitFor(() => {
        const scrolledRect = editForm.getBoundingClientRect()
        expect(scrolledRect.left).toBeGreaterThanOrEqual(cardRect.left - 3)
        expect(scrolledRect.right).toBeLessThanOrEqual(cardRect.right + 1.5)
      })

      for (const selector of [
        'input[name="taskTitle"]',
        'button[aria-label="Cancel task form"]',
        'select[aria-label="Repeats"]',
        'button[id$="-next-due"]',
        'button[type="submit"]',
      ]) {
        const el = editForm.querySelector(selector) as HTMLElement
        expect(el).not.toBeNull()
        const elRect = el.getBoundingClientRect()
        expect(elRect.left).toBeGreaterThanOrEqual(cardRect.left)
        expect(elRect.right).toBeLessThanOrEqual(cardRect.right + 1.5)
      }

      const editNextDueTrigger = editForm.querySelector(
        'button[id$="-next-due"]',
      ) as HTMLButtonElement
      await userEvent.click(editNextDueTrigger)
      const editPickerDialog = await waitFor(() => {
        const el = document.querySelector(
          '.dtp-popover',
        ) as HTMLElement | null
        if (!el) throw new Error('expected edit date-time picker dialog')
        return el
      })
      const editPickerRect = editPickerDialog.getBoundingClientRect()
      expect(editPickerRect.left).toBeGreaterThanOrEqual(-1)
      expect(editPickerRect.right).toBeLessThanOrEqual(window.innerWidth + 1.5)
      await userEvent.keyboard('{Escape}')
      await waitFor(() => {
        expect(document.querySelector('.dtp-popover')).toBeNull()
      })
      expect(container.querySelector('form[aria-label="Edit recurring task"]')).not.toBeNull()
    } finally {
      host.remove()
    }
  })

  it('keeps unchecked * * * * * checkbox visually unchecked on hover after undo and matches aria-checked', async () => {
    await initWasm()
    const now = Date.now()
    const taskId = newSectionId()
    const completionId = newSectionId()
    const completedTask: RecurringTaskState = {
      id: taskId,
      title: 'Minute heartbeat',
      schedule: { cron: '* * * * *', time_zone: 'UTC' },
      scheduleMode: 'fixed',
      rotationMode: 'unassigned',
      poolMode: 'include',
      assignees: [],
      rotateAfter: 1,
      rotationSeed: 9,
      createdAt: new Date(now - 120_000).toISOString(),
      createdAtMs: now - 120_000,
      completions: [
        {
          id: completionId,
          count: 1,
          completedBy: ALICE_ID,
          completedAt: new Date(now).toISOString(),
          completedAtMs: now,
          conflictCount: 0,
        },
      ],
    }

    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      const { container, rerender } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: [completedTask],
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID],
          nextOccurrence: nextRecurringOccurrence,
          onUndoCompletion: async () => {
            await rerender({
              tasks: [{ ...completedTask, completions: [] }],
              canWrite: true,
              currentUserId: ALICE_ID,
              users: USERS,
              writableUserIds: [ALICE_ID],
              nextOccurrence: nextRecurringOccurrence,
            })
          },
        },
      })

      const checkBtn = container.querySelector(
        '.recurring-check-btn',
      ) as HTMLButtonElement
      expect(checkBtn.getAttribute('aria-checked')).toBe('true')
      expect(checkBtn.querySelector('svg')).not.toBeNull()

      await userEvent.click(checkBtn)
      await waitFor(() => {
        expect(checkBtn.getAttribute('aria-checked')).toBe('false')
      })

      await userEvent.hover(checkBtn)
      expect(checkBtn.classList.contains('is-done')).toBe(false)
      expect(checkBtn.querySelector('svg')).toBeNull()

      const probe = document.createElement('div')
      probe.style.backgroundColor = 'var(--accent-soft)'
      document.body.append(probe)
      const accentSoft = getComputedStyle(probe).backgroundColor
      probe.remove()
      expect(getComputedStyle(checkBtn).backgroundColor).not.toBe(accentSoft)

      const expandBtn = container.querySelector(
        '.recurring-expand-trigger',
      ) as HTMLButtonElement
      await userEvent.click(expandBtn)
      await waitFor(() => {
        expect(container.textContent).toContain('No completions recorded yet')
      })
    } finally {
      host.remove()
    }
  })

  it('submits on a single click after clearing cron validation errors without layout shift and handles 0 0 30 2 * / * * * * * responsively', async () => {
    await initWasm()
    const onAddTask = vi.fn()
    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: [],
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          nextOccurrence: nextRecurringOccurrence,
          previewSchedule: previewRecurringSchedule,
          onAddTask,
        },
      })

      await userEvent.click(
        container.querySelector('.recurring-ghost-add') as HTMLButtonElement,
      )
      const form = container.querySelector('.recurring-form') as HTMLElement
      const titleInput = form.querySelector(
        'input[name="taskTitle"]',
      ) as HTMLInputElement
      const repeatsSelect = form.querySelector(
        'select[aria-label="Repeats"]',
      ) as HTMLSelectElement
      const submitBtn = form.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement

      await userEvent.fill(titleInput, 'Cron check')
      await userEvent.selectOptions(repeatsSelect, 'cron')
      expect(repeatsSelect.value).toBe('cron')

      const cronInput = await waitFor(() => {
        const el = form.querySelector('.recurring-cron-input') as HTMLInputElement | null
        if (!el) throw new Error('expected cron input')
        return el
      })
      expect(repeatsSelect.value).toBe('cron')

      const t0 = performance.now()
      await userEvent.fill(cronInput, '0 0 30 2 *')
      await userEvent.click(submitBtn)
      const elapsed = performance.now() - t0
      expect(elapsed).toBeLessThan(2000)
      expect(onAddTask).not.toHaveBeenCalled()
      await waitFor(() => {
        expect(form.querySelector('[role="alert"]')?.textContent).toContain(
          'never matches a calendar date',
        )
      })
      expect(form.querySelector('.recurring-preview-error')?.textContent).toContain(
        'never matches a calendar date',
      )

      await userEvent.fill(cronInput, '99 99 * * *')
      await userEvent.click(submitBtn)
      await waitFor(() => {
        expect(form.querySelector('[role="alert"]')?.textContent).toContain(
          'Invalid schedule:',
        )
      })
      expect(onAddTask).not.toHaveBeenCalled()

      await userEvent.fill(cronInput, '* * * * *')
      expect(repeatsSelect.value).toBe('cron')
      const topBeforePreview = submitBtn.getBoundingClientRect().top

      const previewList = await waitFor(() => {
        const el = form.querySelector(
          'ol.recurring-preview-times',
        ) as HTMLElement | null
        if (!el) throw new Error('expected preview list')
        return el
      })
      const listStyle = getComputedStyle(previewList)
      expect(listStyle.display).toBe('flex')
      expect(listStyle.listStyleType).toBe('none')
      expect(
        Math.abs(submitBtn.getBoundingClientRect().top - topBeforePreview),
      ).toBeLessThanOrEqual(4)

      await userEvent.click(submitBtn)
      await waitFor(() => {
        expect(onAddTask).toHaveBeenCalledTimes(1)
      })
      expect(onAddTask.mock.calls[0]?.[0]).toMatchObject({
        title: 'Cron check',
        schedule: { cron: '* * * * *' },
      })
    } finally {
      host.remove()
    }
  })

  it('shows inline cron error on Save task for bad cron in both schedule modes and previews monthly, ordinal weekday, and L patterns', async () => {
    await initWasm()
    const onUpdateTask = vi.fn()
    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      const existingTasks = sampleTasks()
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: existingTasks,
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          nextOccurrence: nextRecurringOccurrence,
          previewSchedule: previewRecurringSchedule,
          onUpdateTask,
        },
      })

      const editBtn = container.querySelector(
        'button[aria-label="Edit Clean litterbox"]',
      ) as HTMLButtonElement
      await userEvent.click(editBtn)
      const form = container.querySelector('.recurring-form') as HTMLElement
      const repeatsSelect = form.querySelector(
        'select[aria-label="Repeats"]',
      ) as HTMLSelectElement
      const saveBtn = form.querySelector(
        'button[type="submit"]',
      ) as HTMLButtonElement

      await waitFor(() => {
        expect(form.querySelectorAll('ol.recurring-preview-times li').length).toBe(3)
      })

      await userEvent.selectOptions(repeatsSelect, 'cron')
      const cronInput = await waitFor(() => {
        const el = form.querySelector('.recurring-cron-input') as HTMLInputElement | null
        if (!el) throw new Error('expected cron input')
        return el
      })

      await userEvent.fill(cronInput, '0 9 * * 1#2')
      await waitFor(() => {
        expect(form.querySelectorAll('ol.recurring-preview-times li').length).toBe(3)
      })

      await userEvent.fill(cronInput, '0 14 L * *')
      await waitFor(() => {
        expect(form.querySelectorAll('ol.recurring-preview-times li').length).toBe(3)
      })

      await userEvent.fill(cronInput, 'bad cron')
      await userEvent.click(saveBtn)
      await waitFor(() => {
        expect(cronInput.getAttribute('aria-invalid')).toBe('true')
        expect(form.querySelector('[role="alert"]')?.textContent).toContain(
          '5-field cron',
        )
      })
      expect(onUpdateTask).not.toHaveBeenCalled()

      const fixedBtn = [...form.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === 'On schedule',
      ) as HTMLButtonElement
      await userEvent.click(fixedBtn)
      await userEvent.fill(cronInput, 'bad cron')
      await userEvent.click(saveBtn)
      await waitFor(() => {
        expect(cronInput.getAttribute('aria-invalid')).toBe('true')
        expect(form.querySelector('[role="alert"]')?.textContent).toContain(
          '5-field cron',
        )
      })
      expect(onUpdateTask).not.toHaveBeenCalled()
    } finally {
      host.remove()
    }
  })

  it('reveals edit/delete actions only for the hovered row with standard icon-button hover styling and selects year, month, day, and time in one picker', async () => {
    await page.viewport(1024, 768)
    const onAddTask = vi.fn()
    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: sampleTasks(),
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          onAddTask,
          onUpdateTask: vi.fn(),
          onRemoveTask: vi.fn(),
        },
      })

      const rows = [
        ...container.querySelectorAll<HTMLElement>('tr.recurring-row'),
      ]
      expect(rows.length).toBeGreaterThanOrEqual(2)
      const row0 = rows[0] as HTMLElement
      const row1 = rows[1] as HTMLElement
      const row0Check = row0.querySelector(
        '.recurring-check-btn',
      ) as HTMLButtonElement
      const row0Edit = row0.querySelector(
        'button[aria-label^="Edit "]',
      ) as HTMLButtonElement
      const row0Delete = row0.querySelector(
        '.recurring-delete-btn',
      ) as HTMLButtonElement
      const row1Edit = row1.querySelector(
        'button[aria-label^="Edit "]',
      ) as HTMLButtonElement
      expect(row0Delete.classList.contains('danger')).toBe(true)

      const idleOpacity = window.matchMedia(
        '(hover: none), (pointer: coarse)',
      ).matches
        ? 0.7
        : 0

      row0Check.focus()
      await waitFor(() => {
        expect(Number(getComputedStyle(row0Edit).opacity)).toBe(1)
        expect(Number(getComputedStyle(row0Delete).opacity)).toBe(1)
      })
      expect(Number(getComputedStyle(row1Edit).opacity)).toBeCloseTo(
        idleOpacity,
        2,
      )

      const allRulesText = [...document.styleSheets]
        .flatMap((sheet) => {
          try {
            return [...sheet.cssRules].map((rule) => rule.cssText)
          } catch {
            return []
          }
        })
        .join('\n')
      expect(allRulesText).not.toContain('.recurring-card:hover .recurring-row-action')
      expect(allRulesText).not.toContain('.recurring-card:focus-within .recurring-row-action')
      expect(allRulesText).not.toContain('.recurring-card[data-editing="true"] .recurring-row-action')
      expect(allRulesText).toContain('.recurring-row:hover .recurring-row-action')
      expect(allRulesText).not.toMatch(/\.recurring-delete-btn:hover[^{]*\{[^}]*--bad-bg/)

      await userEvent.click(row0Edit)
      await waitFor(() => {
        expect(row0.classList.contains('is-editing-task')).toBe(true)
        expect(Number(getComputedStyle(row0Edit).opacity)).toBe(1)
      })
      expect(Number(getComputedStyle(row1Edit).opacity)).toBeCloseTo(
        idleOpacity,
        2,
      )
      await userEvent.keyboard('{Escape}')
      await waitFor(() => {
        expect(container.querySelector('.recurring-form')).toBeNull()
      })

      await userEvent.click(
        container.querySelector('.recurring-ghost-add') as HTMLButtonElement,
      )
      const form = container.querySelector('.recurring-form') as HTMLElement
      await userEvent.fill(
        form.querySelector('input[name="taskTitle"]') as HTMLInputElement,
        'Annual inspection',
      )
      await userEvent.selectOptions(
        form.querySelector('select[aria-label="Time zone"]') as HTMLSelectElement,
        'UTC',
      )
      await userEvent.click(
        form.querySelector('button[id$="-next-due"]') as HTMLButtonElement,
      )
      const dialog = await waitFor(() => {
        const el = document.querySelector('.dtp-popover') as HTMLElement | null
        if (!el) throw new Error('expected picker dialog')
        return el
      })
      await userEvent.click(
        dialog.querySelector('button[aria-label="Choose year"]') as HTMLButtonElement,
      )
      await userEvent.click(
        dialog.querySelector('button[data-year="2028"]') as HTMLButtonElement,
      )
      await userEvent.click(
        dialog.querySelector('button[data-month="2"]') as HTMLButtonElement,
      )
      await userEvent.click(
        dialog.querySelector(
          'button[data-date="2028-02-29"]',
        ) as HTMLButtonElement,
      )
      await userEvent.click(
        dialog.querySelector('.dtp-time-toggle') as HTMLButtonElement,
      )
      await userEvent.click(
        dialog.querySelector('button[data-hour="16"]') as HTMLButtonElement,
      )
      await userEvent.click(
        dialog.querySelector('button[data-minute="45"]') as HTMLButtonElement,
      )
      await userEvent.click(
        dialog.querySelector('.dtp-done-btn') as HTMLButtonElement,
      )
      await waitFor(() => {
        expect(document.querySelector('.dtp-popover')).toBeNull()
      })

      await userEvent.click(
        form.querySelector('button[type="submit"]') as HTMLButtonElement,
      )
      await waitFor(() => {
        expect(onAddTask).toHaveBeenCalledTimes(1)
      })
      expect(onAddTask.mock.calls[0]?.[0]).toMatchObject({
        title: 'Annual inspection',
        nextDueAt: '2028-02-29T16:45:00.000Z',
      })
    } finally {
      host.remove()
    }
  })

  it('keeps compact paddings, coherent column widths, single-line dates/headers, and scroll indicators on mobile widths', async () => {
    await initWasm()
    const now = Date.now()
    const mobileUsers: UserDirectoryEntry[] = [
      {
        id: ALICE_ID,
        username: 'alysson',
        first_name: 'Alysson',
        last_name: 'Ribeiro',
      },
    ]
    const routines: RecurringTaskState[] = [
      {
        id: newSectionId(),
        title: 'Limpar Feeder',
        schedule: { cron: '0 9 * * 1,4', time_zone: 'UTC' },
        scheduleMode: 'fixed',
        rotationMode: 'rotate',
        poolMode: 'exclude',
        assignees: [],
        rotateAfter: 1,
        rotationSeed: 1,
        createdAt: new Date(now - 5 * 86_400_000).toISOString(),
        createdAtMs: now - 5 * 86_400_000,
        nextDueAt: new Date(now + 35 * 3_600_000).toISOString(),
        nextDueAtMs: now + 35 * 3_600_000,
        nextDueCount: 1,
        completions: [],
      },
      {
        id: newSectionId(),
        title: 'Limpar Fonte',
        schedule: { cron: '0 9 * * 1', time_zone: 'UTC' },
        scheduleMode: 'fixed',
        rotationMode: 'rotate',
        poolMode: 'exclude',
        assignees: [],
        rotateAfter: 1,
        rotationSeed: 2,
        createdAt: new Date(now - 5 * 86_400_000).toISOString(),
        createdAtMs: now - 5 * 86_400_000,
        nextDueAt: new Date(now + 131 * 3_600_000).toISOString(),
        nextDueAtMs: now + 131 * 3_600_000,
        nextDueCount: 1,
        completions: [],
      },
      {
        id: newSectionId(),
        title: 'Trocar Filtro Fonte de Agua',
        schedule: { cron: '0 9 4 * *', time_zone: 'UTC' },
        scheduleMode: 'fixed',
        rotationMode: 'rotate',
        poolMode: 'exclude',
        assignees: [],
        rotateAfter: 1,
        rotationSeed: 3,
        createdAt: new Date(now - 5 * 86_400_000).toISOString(),
        createdAtMs: now - 5 * 86_400_000,
        nextDueAt: new Date(now + 300 * 3_600_000).toISOString(),
        nextDueAtMs: now + 300 * 3_600_000,
        nextDueCount: 1,
        completions: [],
      },
    ]

    const host = document.createElement('div')
    host.style.width = '505px'
    document.body.append(host)

    try {
      await page.viewport(390, 844)
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: routines,
          canWrite: true,
          currentUserId: ALICE_ID,
          users: mobileUsers,
          writableUserIds: [ALICE_ID],
          nextOccurrence: nextRecurringOccurrence,
          onUpdateTask: vi.fn(),
          onRemoveTask: vi.fn(),
        },
      })

      const shell = container.querySelector('.recurring-table-shell') as HTMLElement
      const wrap = container.querySelector('.recurring-table-wrap') as HTMLElement
      const table = container.querySelector('.recurring-table') as HTMLTableElement

      await waitFor(() => {
        expect(shell.classList.contains('can-scroll-right')).toBe(true)
        expect(wrap.getAttribute('tabindex')).toBe('0')
      })

      for (const widthPx of [505, 366]) {
        host.style.width = `${widthPx}px`
        await waitFor(() => {
          expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth)
          expect(shell.classList.contains('can-scroll-right')).toBe(true)
        })

        expect(table.classList.contains('headers-wrapped')).toBe(false)

        const rows = [...container.querySelectorAll<HTMLElement>('tr.recurring-row')]
        expect(rows).toHaveLength(3)

        for (const row of rows) {
          const taskCell = row.querySelector('th.recurring-task-cell') as HTMLElement
          const scheduleCell = row.querySelector('td.recurring-schedule-cell') as HTMLElement
          const assigneeCell = row.querySelector('td.recurring-assignee-cell') as HTMLElement
          const statusCell = row.querySelector('td.recurring-status-cell') as HTMLElement

          expect(Number.parseFloat(getComputedStyle(scheduleCell).paddingLeft)).toBeLessThanOrEqual(6)
          expect(Number.parseFloat(getComputedStyle(scheduleCell).paddingTop)).toBeLessThanOrEqual(6)

          const taskMain = taskCell.querySelector('.recurring-task-main') as HTMLElement
          const taskTrigger = taskCell.querySelector('.recurring-expand-trigger') as HTMLElement
          expect(taskMain.getBoundingClientRect().right).toBeLessThanOrEqual(
            scheduleCell.getBoundingClientRect().left + 1,
          )
          expect(taskTrigger.getBoundingClientRect().right).toBeLessThanOrEqual(
            scheduleCell.getBoundingClientRect().left + 1,
          )

          const tableWidth = table.getBoundingClientRect().width
          expect(taskCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(132)
          expect(taskCell.getBoundingClientRect().width / tableWidth).toBeLessThan(0.35)
          expect(scheduleCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(105)
          expect(assigneeCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(100)
          expect(statusCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(120)

          expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(68)

          for (const selector of [
            '.recurring-schedule-text',
            '.recurring-mode-tag',
            '.recurring-assignee-row',
            '.recurring-rotation-meta',
            '.recurring-due-primary',
            '.recurring-due-date',
          ]) {
            const el = row.querySelector(selector) as HTMLElement | null
            expect(el).not.toBeNull()
            expect((el as HTMLElement).getBoundingClientRect().height).toBeLessThanOrEqual(24)
          }
        }
      }

      wrap.scrollLeft = wrap.scrollWidth
      wrap.dispatchEvent(new Event('scroll'))
      await waitFor(() => {
        expect(shell.classList.contains('can-scroll-left')).toBe(true)
        expect(shell.classList.contains('can-scroll-right')).toBe(false)
      })
    } finally {
      host.remove()
    }
  })

  it('expands the edit panel immediately below the selected task row and restores row focus on Escape', async () => {
    await page.viewport(1024, 768)
    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      const { container } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: sampleTasks(),
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID],
          onUpdateTask: vi.fn(),
        },
      })

      const rows = [
        ...container.querySelectorAll<HTMLElement>('tr.recurring-row'),
      ]
      expect(rows).toHaveLength(3)
      const [row0, row1, row2] = rows as [HTMLElement, HTMLElement, HTMLElement]
      const initialIds = rows.map((row) => row.dataset.taskId)

      const row0Edit = row0.querySelector(
        'button[aria-label^="Edit "]',
      ) as HTMLButtonElement
      await userEvent.click(row0Edit)

      const editRow0 = await waitFor(() => {
        const el = row0.nextElementSibling as HTMLElement | null
        if (!el?.classList.contains('recurring-edit-row')) {
          throw new Error('expected inline edit row directly below row 0')
        }
        return el
      })
      expect(editRow0.nextElementSibling).toBe(row1)
      expect(
        [...container.querySelectorAll<HTMLElement>('tr.recurring-row')].map(
          (row) => row.dataset.taskId,
        ),
      ).toEqual(initialIds)

      const row0Rect = row0.getBoundingClientRect()
      const editRow0Rect = editRow0.getBoundingClientRect()
      const row1Rect = row1.getBoundingClientRect()
      expect(editRow0Rect.top).toBeGreaterThanOrEqual(row0Rect.bottom - 1.5)
      expect(editRow0Rect.bottom).toBeLessThanOrEqual(row1Rect.top + 1.5)

      const row1Edit = row1.querySelector(
        'button[aria-label^="Edit "]',
      ) as HTMLButtonElement
      await userEvent.click(row1Edit)

      const editRow1 = await waitFor(() => {
        const el = row1.nextElementSibling as HTMLElement | null
        if (!el?.classList.contains('recurring-edit-row')) {
          throw new Error('expected inline edit row directly below row 1')
        }
        return el
      })
      expect(row0.nextElementSibling).toBe(row1)
      expect(editRow1.nextElementSibling).toBe(row2)
      const row1RectAfter = row1.getBoundingClientRect()
      const editRow1Rect = editRow1.getBoundingClientRect()
      const row2RectAfter = row2.getBoundingClientRect()
      expect(editRow1Rect.top).toBeGreaterThanOrEqual(row1RectAfter.bottom - 1.5)
      expect(editRow1Rect.bottom).toBeLessThanOrEqual(row2RectAfter.top + 1.5)

      await userEvent.keyboard('{Escape}')
      await waitFor(() => {
        expect(container.querySelector('tr.recurring-edit-row')).toBeNull()
        expect(row1.contains(document.activeElement)).toBe(true)
      })
    } finally {
      host.remove()
    }
  })

  it('shows the completer and upcoming next assignee on done rows without horizontal overflow and transitions cleanly on undo', async () => {
    await initWasm()
    await page.viewport(1024, 768)
    const now = Date.now()
    const completionId = newSectionId()
    const doneTask: RecurringTaskState = {
      id: newSectionId(),
      title: 'Clean cat bowl',
      schedule: { every_minutes: 7 * 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [ALICE_ID, BOB_ID, CAROL_ID],
      rotateAfter: 1,
      rotationSeed: 12,
      createdAt: new Date(now - 10 * 86_400_000).toISOString(),
      createdAtMs: now - 10 * 86_400_000,
      completions: [
        {
          id: completionId,
          count: 1,
          completedBy: BOB_ID,
          completedAt: new Date(now - 60_000).toISOString(),
          completedAtMs: now - 60_000,
          conflictCount: 0,
        },
      ],
    }

    const host = document.createElement('div')
    host.style.width = '664px'
    document.body.append(host)

    try {
      const { container, rerender } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: [doneTask],
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID, CAROL_ID],
          onUndoCompletion: async () => {
            await rerender({
              tasks: [{ ...doneTask, completions: [] }],
              canWrite: true,
              currentUserId: ALICE_ID,
              users: USERS,
              writableUserIds: [ALICE_ID, BOB_ID, CAROL_ID],
            })
          },
        },
      })

      const wrap = container.querySelector('.recurring-table-wrap') as HTMLElement
      const row = container.querySelector('tr.recurring-row') as HTMLElement
      const assigneeRow = row.querySelector(
        '.recurring-assignee-row',
      ) as HTMLElement
      const assigneeName = row.querySelector(
        '.recurring-assignee-name',
      ) as HTMLElement
      const rotationMeta = row.querySelector(
        '.recurring-rotation-meta',
      ) as HTMLElement

      expect(row.dataset.status).toBe('done')
      expect(assigneeName.textContent?.trim()).toBe('Bob')
      expect(rotationMeta.textContent?.trim()).toBe('Next: Alice')
      expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth + 2)
      expect(assigneeRow.getBoundingClientRect().height).toBeLessThanOrEqual(24)
      expect(rotationMeta.getBoundingClientRect().height).toBeLessThanOrEqual(24)

      const checkBtn = row.querySelector(
        '.recurring-check-btn',
      ) as HTMLButtonElement
      await userEvent.click(checkBtn)
      await waitFor(() => {
        expect(row.dataset.status).toBe('overdue')
        expect(
          row.querySelector('.recurring-assignee-name')?.textContent?.trim(),
        ).toBe('Alice')
        expect(
          row.querySelector('.recurring-rotation-meta')?.textContent?.trim(),
        ).toBe('Next: Bob')
      })
    } finally {
      host.remove()
    }
  })

  it('edits the next assignee inline for a done task and updates the row without clipping on desktop or mobile', async () => {
    await initWasm()
    await page.viewport(390, 844)
    const now = Date.now()
    const initialTask: RecurringTaskState = {
      id: newSectionId(),
      title: 'Clean cat bowl',
      schedule: { every_minutes: 7 * 1440 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      poolMode: 'include',
      assignees: [ALICE_ID, BOB_ID, CAROL_ID],
      rotateAfter: 1,
      rotationSeed: 12,
      createdAt: new Date(now - 10 * 86_400_000).toISOString(),
      createdAtMs: now - 10 * 86_400_000,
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
    }

    const host = document.createElement('div')
    host.style.width = '358px'
    document.body.append(host)

    try {
      const { container, rerender } = render(RecurringTasksBlock, {
        target: host,
        props: {
          tasks: [initialTask],
          canWrite: true,
          currentUserId: ALICE_ID,
          users: USERS,
          writableUserIds: [ALICE_ID, BOB_ID, CAROL_ID],
          onUpdateTask: async (_taskId, input) => {
            await rerender({
              tasks: [
                {
                  ...initialTask,
                  nextAssignee: input.nextAssignee ?? undefined,
                  nextAssigneeCount: input.nextAssignee ? 2 : null,
                },
              ],
              canWrite: true,
              currentUserId: ALICE_ID,
              users: USERS,
              writableUserIds: [ALICE_ID, BOB_ID, CAROL_ID],
            })
          },
        },
      })

      const card = container.querySelector('.recurring-card') as HTMLElement
      const row = container.querySelector('tr.recurring-row') as HTMLElement
      expect(
        row.querySelector('.recurring-assignee-name')?.textContent?.trim(),
      ).toBe('Alice')
      expect(
        row.querySelector('.recurring-rotation-meta')?.textContent?.trim(),
      ).toBe('Next: Bob')

      await userEvent.click(
        row.querySelector(
          'button[aria-label="Edit Clean cat bowl"]',
        ) as HTMLButtonElement,
      )
      const editForm = await waitFor(() => {
        const el = container.querySelector(
          'form[aria-label="Edit recurring task"]',
        ) as HTMLElement | null
        if (!el) throw new Error('expected edit form')
        return el
      })
      const nextAssigneeSelect = editForm.querySelector(
        'select[name="nextAssignee"]',
      ) as HTMLSelectElement
      expect(nextAssigneeSelect).not.toBeNull()
      expect(nextAssigneeSelect.value).toBe(BOB_ID)

      const cardRect = card.getBoundingClientRect()
      expect(nextAssigneeSelect.getBoundingClientRect().right).toBeLessThanOrEqual(
        cardRect.right + 1.5,
      )

      await userEvent.selectOptions(nextAssigneeSelect, CAROL_ID)
      const resetBtn = await waitFor(() => {
        const el = editForm.querySelector(
          'button[aria-label="Reset next assignee to rotation"]',
        ) as HTMLButtonElement | null
        if (!el) throw new Error('expected reset button')
        return el
      })
      expect(resetBtn.getBoundingClientRect().right).toBeLessThanOrEqual(
        cardRect.right + 1.5,
      )

      await userEvent.click(
        editForm.querySelector('button[type="submit"]') as HTMLButtonElement,
      )
      await waitFor(() => {
        expect(container.querySelector('.recurring-form')).toBeNull()
        expect(
          row.querySelector('.recurring-assignee-name')?.textContent?.trim(),
        ).toBe('Alice')
        expect(
          row.querySelector('.recurring-rotation-meta')?.textContent?.trim(),
        ).toBe('Next: Carol')
      })
    } finally {
      host.remove()
    }
  })
})
