import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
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

      const firstCheckbox = host.querySelector(
        '.recurring-check-btn',
      ) as HTMLButtonElement
      firstCheckbox.focus()
      await waitFor(() => {
        expect(Number(getComputedStyle(firstEditAction).opacity)).toBe(1)
      })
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
})
