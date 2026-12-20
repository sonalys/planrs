import {
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/app/plugins/pluginCatalog.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@/lib/app/plugins/pluginCatalog.svelte')
    >()
  return { ...actual, refreshPluginCatalog: vi.fn(async () => {}) }
})

import {
  analyzeAutomation,
  automationColumnName,
  checkExpression,
  completeExpression,
  initWasm,
} from '@/lib/api/wasm'
import type { PageAutomation } from '@/lib/app/automations/automations.svelte'
import { refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'
import {
  type Automation,
  type AutomationDraft,
  type AutomationHandle,
  type AutomationReport,
  automationFromDraft,
  type Checked,
  type Completion,
  type DslType,
  draftFromAutomation,
  draftReport,
  formatRunTime,
  newAutomationDraft,
  type PageVariable,
  variableDescription,
  variableKey,
} from '@/lib/models/automations/automations'
import {
  expressionFieldText,
  loadedExpressionField,
  writeExpression,
} from '@/test/expressionField'
import AutomationsPage from './AutomationsPage.svelte'

beforeAll(async () => {
  await initWasm()
})

function reportOf(automation: Automation): AutomationReport {
  return JSON.parse(
    analyzeAutomation(JSON.stringify(automation), '', '{}', '{}'),
  ) as AutomationReport
}

const analyze = (draft: AutomationDraft) =>
  draftReport(draft, reportOf(automationFromDraft(draft)))

const check = (
  expression: string,
  env: Record<string, DslType>,
  expected: DslType | null,
) =>
  JSON.parse(
    checkExpression(expression, JSON.stringify(env), JSON.stringify(expected)),
  ) as Checked

const complete = (
  expression: string,
  cursor: number,
  env: Record<string, DslType>,
  expected: DslType | null,
) =>
  JSON.parse(
    completeExpression(
      expression,
      cursor,
      JSON.stringify(env),
      JSON.stringify(expected),
    ),
  ) as Completion[]

const status: AutomationHandle = {
  kind: 'property',
  name: 'Status',
  type: 'string',
  source: { kind: 'property', label: 'Status' },
}
const log: AutomationHandle = {
  kind: 'property',
  name: 'Log',
  type: 'list',
  item_type: 'date',
  source: { kind: 'property', label: 'Log' },
}
const task: AutomationHandle = {
  kind: 'object',
  fields: {
    checked: { name: 'done', document: 'e1', type: 'boolean' },
    label: { name: 'title', document: 'e1', type: 'string' },
  },
  source: {
    kind: 'entry',
    label: 'Launch › Write spec',
    block: 'b1',
    fields: { checked: 'checked', label: 'label' },
  },
}

const variables: PageVariable[] = [status, log, task].map((handle) => ({
  key: variableKey(handle),
  label: handle.source?.label ?? '',
  description: variableDescription(handle),
  path: handle.kind === 'object' ? ['Checklist: Launch'] : ['Properties'],
  name: handle.source?.label.split(' › ').at(-1) ?? '',
  handle,
}))

const markDone: Automation = {
  name: 'Mark done',
  enabled: true,
  context: { status, write_spec: task },
  when: [{ kind: 'changed', handle: 'write_spec.checked' }],
  if: ['write_spec.checked'],
  then: [{ kind: 'set', handle: 'status', value: '"Done"' }],
}

const hourly: Automation = {
  name: 'Hourly log',
  enabled: false,
  context: { log },
  when: [{ kind: 'schedule', every_minutes: 60 }],
  if: [],
  then: [{ kind: 'append', handle: 'log', value: 'today' }],
}

function entries(): PageAutomation[] {
  return [
    { id: 'a1', automation: markDone, report: reportOf(markDone) },
    { id: 'a2', automation: hourly, report: reportOf(hourly) },
  ]
}

function setup(overrides: Record<string, unknown> = {}) {
  const handlers = {
    onnew: vi.fn(),
    onedit: vi.fn(),
    ontoggle: vi.fn((_id: string, _enabled: boolean) => true),
    onremove: vi.fn(),
    onsave: vi.fn((_draft: AutomationDraft) => true),
    oncancel: vi.fn(),
    ondirty: vi.fn(),
    onchange: vi.fn(),
  }
  const view = render(AutomationsPage, {
    pageTitle: 'Launch plan',
    automations: entries(),
    draft: null,
    creating: false,
    canEdit: true,
    variables,
    check,
    complete,
    serverStatus: {
      a2: {
        automation: 'a2',
        every_minutes: 60,
        next_run_at: '2026-12-03T13:00:00Z',
        last_run_at: '2026-12-03T12:00:00Z',
        last_result: {
          automation: 'a2',
          name: 'Hourly log',
          result: 'failed',
          message: 'no access',
        },
      },
    },
    analyze,
    ...handlers,
    ...overrides,
  })
  return { ...handlers, ...view }
}

async function pick(group: string, name: string): Promise<void> {
  await fireEvent.click(screen.getByRole('button', { name: 'Add a value…' }))
  const dialog = screen.getByRole('dialog', { name: 'Pick a value' })
  const listbox = within(dialog).getByRole('listbox', {
    name: 'Values of this page',
  })
  if (group.startsWith('Table: ')) {
    const tableName = group.slice('Table: '.length)
    await fireEvent.click(
      within(listbox).getByRole('option', {
        name: new RegExp(`\\b${tableName}\\b`, 'i'),
      }),
    )
    const grid = within(dialog).getByRole('grid', { name: tableName })
    await fireEvent.click(
      within(grid).getByRole('button', { name: new RegExp(name, 'i') }),
    )
  } else {
    await fireEvent.click(
      within(listbox).getByRole('option', {
        name: new RegExp(`\\b${name}\\b`, 'i'),
      }),
    )
  }
  expect(screen.queryByRole('dialog')).toBeNull()
}

describe('AutomationsPage', () => {
  it('reads the plugins catalog again when the page and an editor open', async () => {
    const refresh = vi.mocked(refreshPluginCatalog)
    refresh.mockClear()
    const { rerender } = setup()
    expect(refresh).toHaveBeenCalledTimes(1)
    await rerender({ draft: draftFromAutomation('a1', markDone) })
    expect(refresh).toHaveBeenCalledTimes(2)
  })
  it('lists an automation it does not read as newer or damaged, to delete only', async () => {
    const stored = (condition: string): Automation =>
      ({
        name: condition === 'today' ? 'Damaged one' : 'Newer one',
        enabled: true,
        rules: [
          {
            on: '<expression v="1">every(time.hour)</expression>',
            if: [condition],
            then: [],
          },
        ],
      }) as unknown as Automation
    const newer = stored('<expression v="2">x</expression>')
    const damaged = stored('today')
    const { onremove } = setup({
      automations: [
        { id: 'n1', automation: newer, report: reportOf(newer) },
        { id: 'd1', automation: damaged, report: reportOf(damaged) },
      ],
    })
    const list = screen.getByRole('list', { name: 'Automations' })
    const [first, second] = within(list).getAllByRole('listitem')
    expect(first).toHaveTextContent(
      'Written by a newer version of the app: it is kept as it is stored and never runs.',
    )
    expect(second).toHaveTextContent(
      'Damaged: it is kept as it is stored and never runs.',
    )
    expect(
      within(first).queryByRole('button', { name: /^(Edit|View)$/ }),
    ).toBeNull()
    const remove = within(first).getByRole('button', {
      name: 'Delete “Newer one”',
    })
    expect(remove).toHaveAccessibleDescription(
      'Written by a newer version of the app: it is kept as it is stored and never runs.',
    )
    await fireEvent.click(remove)
    expect(onremove).toHaveBeenCalledWith('n1')
    expect(
      within(first).getByRole('checkbox', { name: 'Enabled' }),
    ).toBeDisabled()
  })
  it('lists each automation with where it runs and what it touches', async () => {
    const { ontoggle, onedit, onremove, onnew } = setup()
    expect(
      screen.getByRole('region', { name: 'Automations' }),
    ).toHaveTextContent('Of “Launch plan”.')
    const items = within(
      screen.getByRole('list', { name: 'Automations' }),
    ).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('Mark done')
    expect(items[0]).toHaveTextContent(
      'Runs offline · watches Launch › Write spec › checked',
    )
    expect(items[0]).toHaveTextContent('writes Status')
    expect(items[1]).toHaveTextContent('Needs the server · every hour')
    expect(items[1]).toHaveTextContent('failed: no access')
    expect(
      within(items[1]).getByRole('checkbox', { name: 'Enabled' }),
    ).not.toBeChecked()

    await fireEvent.click(
      within(items[1]).getByRole('checkbox', { name: 'Enabled' }),
    )
    expect(ontoggle).toHaveBeenCalledWith('a2', true)
    expect(
      within(items[1]).getByRole('checkbox', { name: 'Enabled' }),
    ).toBeChecked()
    ontoggle.mockReturnValueOnce(false)
    await fireEvent.click(
      within(items[1]).getByRole('checkbox', { name: 'Enabled' }),
    )
    expect(ontoggle).toHaveBeenLastCalledWith('a2', false)
    expect(
      within(items[1]).getByRole('checkbox', { name: 'Enabled' }),
    ).toBeChecked()
    await fireEvent.click(
      within(items[0]).getByRole('button', { name: 'Edit' }),
    )
    expect(onedit).toHaveBeenCalledWith('a1')
    await fireEvent.click(
      within(items[0]).getByRole('button', { name: 'Delete “Mark done”' }),
    )
    expect(onremove).toHaveBeenCalledWith('a1')
    await fireEvent.click(
      screen.getByRole('button', { name: 'New automation' }),
    )
    expect(onnew).toHaveBeenCalledOnce()
  })
  it('uses Unnamed automation in Delete button aria-label when name is blank', () => {
    const unnamed: Automation = { ...markDone, name: '   ' }
    setup({
      automations: [{ id: 'u1', automation: unnamed, report: reportOf(unnamed) }],
    })
    expect(
      screen.getByRole('button', { name: 'Delete “Unnamed automation”' }),
    ).toBeInTheDocument()
  })
  it("builds an automation from the page's values and saves it", async () => {
    const { onsave } = setup({
      draft: newAutomationDraft('new'),
      creating: true,
    })
    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Mark done' },
    })
    await pick('Properties', 'Status')
    await pick('Checklist: Launch', 'Write spec')
    expect(screen.getByRole('textbox', { name: 'Value 2: name' })).toHaveValue(
      'write_spec',
    )
    expect(
      screen.getByText('Checklist entry · { checked: boolean, label: text }'),
    ).toBeInTheDocument()

    await fireEvent.click(screen.getByRole('button', { name: 'Add a trigger' }))
    await fireEvent.change(
      screen.getByRole('combobox', { name: 'When 1: value' }),
      {
        target: { value: 'write_spec.checked' },
      },
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add a condition' }),
    )
    await writeExpression(
      await loadedExpressionField('If 1'),
      'write_spec.checked',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }))
    expect(
      screen.getByRole('combobox', { name: 'Then 1: value written' }),
    ).toHaveValue('status')
    expect(screen.queryByRole('combobox', { name: 'Then 1: how' })).toBeNull()
    await writeExpression(
      await loadedExpressionField('Then 1: expression'),
      '"Done"',
    )
    expect(
      screen.getByText(
        /Runs on the device that makes the change, offline too, right after/,
      ),
    ).toBeInTheDocument()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    expect(automationFromDraft(onsave.mock.calls[0][0])).toEqual(markDone)
  })
  it('names what keeps an automation from running and does not save it', async () => {
    const draft = draftFromAutomation('a1', { ...markDone, if: ['status - 1'] })
    const { onsave } = setup({ draft })
    expect(document.querySelector('.automation-summary')).toBeNull()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    const summary = document.querySelector('.automation-summary')
    expect(summary).toHaveTextContent('keeps this automation from running')
    expect(summary).toHaveTextContent('If 1:')
    expect(document.activeElement).toBe(summary)
    expect(screen.getByRole('textbox', { name: 'If 1' })).toHaveAttribute(
      'aria-invalid',
      'true',
    )
  })
  it('saves a condition that is any value', async () => {
    const draft = draftFromAutomation('a1', { ...markDone, if: ['status'] })
    const { onsave } = setup({ draft })
    await loadedExpressionField('If 1')
    expect(screen.getByRole('textbox', { name: 'If 1' })).not.toHaveAttribute(
      'aria-invalid',
      'true',
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledTimes(1)
    expect(automationFromDraft(onsave.mock.calls[0][0]).if).toEqual(['status'])
  })
  it('renames a value everywhere the automation names it', async () => {
    const { onsave } = setup({ draft: draftFromAutomation('a1', markDone) })
    const name = screen.getByRole('textbox', { name: 'Value 2: name' })
    await fireEvent.change(name, { target: { value: 'task' } })
    const watched = screen.getByRole('combobox', { name: 'When 1: value' })
    expect(watched).toHaveValue('task.checked')
    expect(
      within(watched).getByRole('option', { name: 'task.checked' }),
    ).toBeInTheDocument()
    expect(expressionFieldText('If 1')).toBe('task.checked')
    await fireEvent.change(name, { target: { value: 'status' } })
    expect(name).toHaveValue('task')
    expect(screen.getByText(/already names another value/)).toBeInTheDocument()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    const saved = automationFromDraft(onsave.mock.calls[0][0])
    expect(Object.keys(saved.context).sort()).toEqual(['status', 'task'])
    expect(saved.if).toEqual(['task.checked'])
  })
  it('shows the next condition in the field of a removed one', async () => {
    const draft = draftFromAutomation('a1', {
      ...markDone,
      if: ['write_spec.checked', 'status == "Done"'],
    })
    const { onsave } = setup({ draft })
    await loadedExpressionField('If 1')
    await loadedExpressionField('If 2')
    await fireEvent.click(screen.getByRole('button', { name: 'Remove if 1' }))
    expect(expressionFieldText('If 1')).toBe('status == "Done"')
    expect(screen.queryByRole('textbox', { name: 'If 2' })).toBeNull()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(automationFromDraft(onsave.mock.calls[0][0]).if).toEqual([
      'status == "Done"',
    ])
  })
  it('changes which value a name stands for', async () => {
    const { onsave } = setup({ draft: draftFromAutomation('a1', hourly) })
    await fireEvent.click(
      screen.getByRole('button', { name: /^Value 1: Log.*Change$/ }),
    )
    const dialog = screen.getByRole('dialog', { name: 'Change the value' })
    const listbox = within(dialog).getByRole('listbox', {
      name: 'Values of this page',
    })
    const logOption = within(listbox).getByRole('option', { name: /\bLog\b/ })
    expect(logOption).toHaveClass('active')
    expect(logOption).toHaveClass('current')
    const search = within(dialog).getByRole('combobox', {
      name: "Search the page's values",
    })
    await fireEvent.keyDown(search, { key: 'ArrowUp' })
    const statusOption = within(listbox).getByRole('option', {
      name: /\bStatus\b/,
    })
    expect(statusOption).toHaveClass('active')
    await fireEvent.keyDown(search, { key: 'Enter' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Value 1: name' })).toHaveValue(
      'log',
    )
    expect(screen.getByText('Page property · text')).toBeInTheDocument()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
  })
  it('tells what the editor holds that is not saved', async () => {
    const { ondirty, onchange } = setup({
      draft: draftFromAutomation('a1', markDone),
    })
    expect(ondirty).toHaveBeenLastCalledWith(false)
    expect(onchange).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(
      screen.getByRole('textbox', { name: 'Name' }),
    )
    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Renamed' },
    })
    expect(ondirty).toHaveBeenLastCalledWith(true)
    expect(onchange).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'a1', name: 'Renamed' }),
    )
    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: markDone.name },
    })
    expect(onchange).toHaveBeenLastCalledWith(null)
  })
  it('starts from the changes that were left unsaved', async () => {
    const draft = draftFromAutomation('a1', markDone)
    const editor = setup({
      draft,
      restored: { ...draft, name: 'Left unsaved' },
    })
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue(
      'Left unsaved',
    )
    expect(editor.ondirty).toHaveBeenLastCalledWith(true)
    expect(screen.getByText(/changes you had not saved/)).toBeInTheDocument()
    editor.unmount()

    setup({ unsaved: (id: string) => id === 'a1' || id === 'new' })
    expect(screen.getAllByText('Has changes you did not save')).toHaveLength(1)
    expect(
      screen.getByRole('button', { name: 'Continue the new automation' }),
    ).toBeInTheDocument()
  })
  it('says at once what would make one automation run another', () => {
    const live = (draft: AutomationDraft): AutomationReport => {
      const report = analyze(draft)
      return {
        ...report,
        problems: [
          ...report.problems,
          {
            part: 'trigger',
            index: 0,
            message: "watches 'task.checked', which “Other” writes",
            live: true,
          },
          { part: 'action', index: 0, message: 'not yet said' },
        ],
      }
    }
    setup({ draft: draftFromAutomation('a1', markDone), analyze: live })
    expect(screen.getByText(/which “Other” writes/)).toBeInTheDocument()
    expect(screen.queryByText('not yet said')).toBeNull()
  })
  it('schedules by days of the week in a time zone and shows when it runs', async () => {
    const preview = vi.fn((_trigger: unknown) => ({
      next: ['2026-12-07T08:00:00.000Z', '2026-12-09T08:00:00.000Z'],
    }))
    const { onsave } = setup({
      draft: draftFromAutomation('a2', hourly),
      preview,
    })
    await fireEvent.change(
      screen.getByRole('combobox', { name: 'When 1: repeats' }),
      {
        target: { value: 'weekly' },
      },
    )
    await fireEvent.click(screen.getByRole('button', { name: 'When 1: Wed' }))
    expect(screen.getByRole('button', { name: 'When 1: Wed' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await fireEvent.input(screen.getByLabelText('When 1: at, time'), {
      target: { value: '09:00' },
    })
    await fireEvent.change(
      screen.getByRole('combobox', { name: 'When 1: time zone' }),
      {
        target: { value: 'Europe/Berlin' },
      },
    )
    await vi.waitFor(() =>
      expect(preview).toHaveBeenLastCalledWith({
        kind: 'schedule',
        cron: '0 9 * * 1,3',
        time_zone: 'Europe/Berlin',
      }),
    )
    const runs = screen.getByRole('list', { name: /Next runs/ })
    expect(within(runs).getAllByRole('listitem')).toHaveLength(2)
    expect(within(runs).getAllByRole('listitem')[0]).toHaveTextContent('09:00')
    expect(
      screen.getByText(/Mon, Wed at 09:00 \(Europe\/Berlin\)/),
    ).toBeInTheDocument()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    expect(automationFromDraft(onsave.mock.calls[0][0]).when).toEqual([
      { kind: 'schedule', cron: '0 9 * * 1,3', time_zone: 'Europe/Berlin' },
    ])
  })
  it('says why a schedule cannot run, and shows a schedule in words', async () => {
    const preview = vi.fn((_trigger: unknown) => ({
      error: "'Mars/Olympus' is not a time zone",
    }))
    const draft = draftFromAutomation('a2', {
      ...hourly,
      when: [{ kind: 'schedule', cron: '0 */2 * * *', time_zone: 'UTC' }],
    })
    const editor = setup({ draft, preview })
    await vi.waitFor(() =>
      expect(
        screen.getByText(/It cannot run: 'Mars\/Olympus' is not a time zone/),
      ).toBeInTheDocument(),
    )
    editor.unmount()

    const weekdays: Automation = {
      ...hourly,
      when: [{ kind: 'schedule', cron: '0 8 * * 1-5', time_zone: 'UTC' }],
    }
    setup({
      automations: [
        { id: 'a2', automation: weekdays, report: reportOf(weekdays) },
      ],
    })
    expect(screen.getByRole('listitem')).toHaveTextContent(
      'Needs the server · weekdays at 08:00 (UTC)',
    )
  })
  it('keeps the next run current as time passes', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-04T09:59:00Z'))
      const nextRunAfter = vi.fn(
        (
          _automation: unknown,
          _anchor: string | null,
          due: string | null,
          _now: number,
        ) =>
          due === '2026-12-04T10:00:00Z' ? '2026-12-04T11:00:00.000Z' : null,
      )
      const onrefresh = vi.fn()
      setup({
        automations: [
          {
            id: 'a2',
            automation: { ...hourly, enabled: true },
            report: reportOf(hourly),
          },
        ],
        serverStatus: {
          a2: {
            automation: 'a2',
            every_minutes: 60,
            next_run_at: '2026-12-04T10:00:00Z',
            anchor_at: '2026-12-04T09:00:00Z',
            last_run_at: null,
            last_result: null,
          },
        },
        nextRunAfter,
        onrefresh,
      })
      const item = screen.getByRole('listitem')
      const shown = (iso: string) =>
        formatRunTime(iso, null, new Date('2026-12-04T10:00:00Z').getTime())
      expect(item).toHaveTextContent(
        `Next run ${shown('2026-12-04T10:00:00Z')}`,
      )
      expect(onrefresh).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(62_000)
      expect(onrefresh).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(onrefresh).toHaveBeenCalledTimes(2)
      expect(nextRunAfter).toHaveBeenCalledWith(
        expect.anything(),
        '2026-12-04T09:00:00Z',
        '2026-12-04T10:00:00Z',
        expect.any(Number),
      )
      expect(item).toHaveTextContent(
        `Next run ${shown('2026-12-04T11:00:00.000Z')}`,
      )
    } finally {
      vi.useRealTimers()
    }
  })
  it('is a page whose heading takes the focus, with a way back', async () => {
    setup()
    const heading = screen.getByRole('heading', {
      name: 'Automations',
      level: 1,
    })
    expect(document.activeElement).toBe(heading)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(
      screen.getByRole('region', { name: 'Automations' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
  })
  it('shows automations read-only to a reader', async () => {
    const list = setup({ canEdit: false })
    expect(screen.queryByRole('button', { name: 'New automation' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
    for (const checkbox of screen.getAllByRole('checkbox', {
      name: 'Enabled',
    })) {
      expect(checkbox).toBeDisabled()
    }
    expect(screen.getAllByRole('button', { name: 'View' })).toHaveLength(2)
    list.unmount()

    const { oncancel } = setup({
      canEdit: false,
      draft: draftFromAutomation('a1', markDone),
    })
    expect(screen.queryByRole('button', { name: 'Save automation' })).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'If 1' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Back to the list' }),
    )
    expect(oncancel).toHaveBeenCalledOnce()
  })
  it('mounts AutomationFlowEditor in full-bleed layout for shape-2 rules drafts', async () => {
    const rulesDraft = {
      id: 'r-flow',
      name: 'Visual flow rule',
      enabled: true,
      rules: [{ on: '', if: [], actions: [] }],
    }
    const { container, oncancel } = setup({
      rules: rulesDraft,
      page: '11111111-1111-4111-8111-111111111111',
      analyzeRules: () => ({ analysis: null, problems: [], listing: '' }),
      rulesContext: () => ({ env: {}, labels: {} }),
      onsaverules: vi.fn(() => true),
      onchangerules: vi.fn(),
    })

    expect(
      container.querySelector(
        '.automations-page[data-view-layout="full-bleed"]',
      ),
    ).not.toBeNull()
    expect(
      screen.getByRole('grid', { name: 'Automation flow canvas' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue(
      'Visual flow rule',
    )
    expect(
      screen.queryByRole('button', { name: 'Back to the automations' }),
    ).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(oncancel).toHaveBeenCalledOnce()
  })
  it('lists an own-page table rule using table and column display names', () => {
    const pageId = '0190a000-0000-7000-8000-00000000d0c1'
    const tableId = '0190a000-0000-7000-8000-00000000b001'
    const colAmount = '0190a000-0000-7000-8000-00000000c001'
    const totalId = '0190a000-0000-7000-8000-00000000a001'
    const tableVar = `v_${pageId.replaceAll('-', '_')}_blk_${tableId.replaceAll('-', '_')}`
    const totalVar = `v_${pageId.replaceAll('-', '_')}_prop_${totalId.replaceAll('-', '_')}`
    const amountKey = automationColumnName(colAmount)

    const values: Record<string, AutomationHandle> = {
      [tableVar]: {
        kind: 'list',
        block: tableId,
        in_page: true,
        fields: {
          [amountKey]: { name: colAmount, type: 'integer', typed: true },
        },
        source: {
          kind: 'table',
          label: 'Table: Budget',
          block: tableId,
          fields: { [amountKey]: 'Amount' },
          columns: { [amountKey]: colAmount },
        },
      },
      [totalVar]: {
        kind: 'property',
        name: 'Total',
        type: 'integer',
        source: { kind: 'property', label: 'Total' },
      },
    }
    const labels = {
      [tableVar]: 'Table: Budget',
      [amountKey]: 'Amount',
      [totalVar]: 'Total',
    }
    const tableRule = {
      name: 'Sum budget',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.changed</expression>`,
          if: [],
          then: [
            {
              kind: 'set',
              target: { value: { doc: pageId, property: totalId } },
              value: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.sum()</expression>`,
            },
          ],
        },
      ],
    } as unknown as Automation

    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(tableRule),
        pageId,
        JSON.stringify(values),
        JSON.stringify(labels),
        '[]',
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])
    setup({
      automations: [{ id: 't1', automation: tableRule, report, values }],
    })
    const item = screen.getByRole('listitem')
    expect(item).toHaveTextContent('Sum budget')
    expect(item).toHaveTextContent(
      'Runs offline · watches Table: Budget › Amount · writes Total',
    )
    expect(item.textContent).not.toContain(colAmount)
    expect(item.textContent).not.toContain('v_col_')
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(
      screen.queryByText(/New automations use the visual flow editor/i),
    ).toBeNull()
  })
  it('never marks an untouched flow automation as having unsaved changes when returning to the list (FR-AUTO-035)', async () => {
    const onchangerules = vi.fn()
    const rulesDraft = {
      id: 'r-clean',
      name: 'Clean flow',
      enabled: true,
      rules: [{ on: '', if: [], actions: [] }],
    }
    const { oncancel } = setup({
      rules: rulesDraft,
      page: '11111111-1111-4111-8111-111111111111',
      analyzeRules: () => ({ analysis: null, problems: [], listing: '' }),
      rulesContext: () => ({ env: {}, labels: {} }),
      onsaverules: vi.fn(() => true),
      onchangerules,
    })

    expect(onchangerules).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(oncancel).toHaveBeenCalledOnce()
    expect(onchangerules).not.toHaveBeenCalled()
  })
  it('projects CRDT last-run time, origin, duration, and Failed chip in the list and collapsible run history in the legacy editor', async () => {
    const now = Date.now()
    const okTrace = {
      v: 1 as const,
      run_id: '01950000-0000-7000-8000-000000000010',
      automation_id: 'a1',
      origin: 'client' as const,
      trigger_kind: 'change' as const,
      status: 'ran' as const,
      started_at: now - 30_000,
      duration_us: 1_850,
      steps: [
        {
          index: 0,
          kind: 'set' as const,
          label: 'Set Status',
          status: 'ok' as const,
          started_offset_us: 0,
          duration_us: 1_850,
          input: { checked: true },
          output: 'Done',
        },
      ],
    }
    const failedTrace = {
      v: 1 as const,
      run_id: '01950000-0000-7000-8000-000000000011',
      automation_id: 'a2',
      origin: 'server' as const,
      trigger_kind: 'schedule' as const,
      status: 'failed' as const,
      started_at: now - 15_000,
      duration_us: 6_400,
      error: 'division by zero',
      steps: [],
    }

    const withTraces: PageAutomation[] = [
      {
        id: 'a1',
        automation: markDone,
        report: reportOf(markDone),
        traces: [okTrace],
        lastRunAt: okTrace.started_at,
        lastRunErrored: false,
        lastStatus: 'ran',
        lastError: null,
      },
      {
        id: 'a2',
        automation: hourly,
        report: reportOf(hourly),
        traces: [failedTrace],
        lastRunAt: failedTrace.started_at,
        lastRunErrored: true,
        lastStatus: 'failed',
        lastError: 'division by zero',
      },
    ]

    const { container, rerender } = setup({
      automations: withTraces,
      serverStatus: {
        a2: {
          automation: 'a2',
          every_minutes: 60,
          next_run_at: new Date(now + 3_600_000).toISOString(),
          last_run_at: new Date(failedTrace.started_at).toISOString(),
          last_result: null,
        },
      },
    })

    const items = within(
      screen.getByRole('list', { name: 'Automations' }),
    ).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('Last run')
    expect(items[0]).toHaveTextContent('Client')
    expect(items[0]).toHaveTextContent('1.9 ms')
    expect(within(items[0]).queryByText('Failed')).toBeNull()
    expect(within(items[1]).getByText('Failed')).toBeInTheDocument()
    expect(items[1]).toHaveTextContent('Server')
    expect(items[1]).toHaveTextContent('6.4 ms')
    expect(items[1]).toHaveTextContent('division by zero')
    await rerender({
      automations: withTraces,
      draft: draftFromAutomation('a1', markDone),
    })
    const legacyHeader = container.querySelector<HTMLElement>(
      '.view-layout-header',
    )
    if (!legacyHeader) throw new Error('expected view-layout-header')
    expect(within(legacyHeader).getByText('Ran')).toBeInTheDocument()
    expect(within(legacyHeader).getByText(/Last run/)).toBeInTheDocument()
    const historySummary = screen.getByText('Recent runs (1)')
    expect(historySummary).toBeInTheDocument()
    const historyDetails = historySummary.closest('details')
    if (!historyDetails) throw new Error('expected history details')
    await fireEvent.click(historySummary)
    expect(within(historyDetails).getByText('Set Status')).toBeInTheDocument()
    expect(within(historyDetails).getByText(/"Done"/)).toBeInTheDocument()
    const badTimestamp: PageAutomation[] = [
      {
        ...withTraces[0],
        lastRunAt: 9e18,
        traces: [{ ...okTrace, started_at: 9e18 }],
      },
    ]
    await rerender({
      automations: badTimestamp,
      draft: null,
    })
    expect(
      screen.getByRole('list', { name: 'Automations' }),
    ).toBeInTheDocument()
  })
  it('labels poll-deadline-only server automations as "on poll deadline"', () => {
    const pageId = '0190a000-0000-7000-8000-00000000d0c9'
    const pollId = '0190a000-0000-7000-8000-00000000b399'
    const pollVar = `v_${pageId.replaceAll('-', '_')}_blk_${pollId.replaceAll('-', '_')}`
    const closedVar = `v_${pageId.replaceAll('-', '_')}_blk_${pollId.replaceAll('-', '_')}_f_closed`
    const values: Record<string, AutomationHandle> = {
      [pollVar]: {
        kind: 'object',
        fields: {
          question: { name: 'question', block: pollId, type: 'string' },
          multiple: { name: 'multiple', block: pollId, type: 'boolean' },
          deadline: { name: 'deadline', block: pollId, type: 'string' },
          closed: { name: 'closed', block: pollId, type: 'boolean' },
          total_votes: { name: 'total_votes', block: pollId, type: 'integer' },
          voter_count: { name: 'voter_count', block: pollId, type: 'integer' },
          voters: {
            name: 'voters',
            block: pollId,
            type: 'list',
            item_type: 'user',
          },
          options: {
            name: 'options',
            block: pollId,
            type: 'list',
            item_type: 'dict',
          },
        },
        source: { kind: 'poll', label: 'Poll: Ship Friday?', block: pollId },
      },
      [closedVar]: {
        kind: 'property',
        name: 'closed',
        block: pollId,
        type: 'boolean',
        source: {
          kind: 'poll_field',
          label: 'Poll: Ship Friday? › Closed',
          block: pollId,
        },
      },
    }
    const labels = {
      [pollVar]: 'Poll: Ship Friday?',
      [closedVar]: 'Poll: Ship Friday? › Closed',
    }
    const deadlineRule = {
      name: 'Auto-close poll at deadline',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${pollId}"/>.deadline</expression>`,
          if: [],
          then: [
            {
              kind: 'set',
              target: {
                value: { doc: pageId, block: pollId, field: 'closed' },
              },
              value: '<expression v="1">true</expression>',
            },
          ],
        },
      ],
    } as unknown as Automation
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(deadlineRule),
        pageId,
        JSON.stringify(values),
        JSON.stringify(labels),
        '[]',
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])
    expect(report.analysis?.needs_server).toBe(true)
    expect(report.analysis?.trigger_subscriptions).toEqual([
      {
        target_owner_kind: 'block',
        target_owner_id: pollId,
        trigger_kind: 'poll.deadline',
        match_scope: 'exact',
        inputs_json: '{}',
      },
    ])

    setup({
      automations: [{ id: 'dl1', automation: deadlineRule, report, values }],
    })
    const item = screen.getByRole('listitem')
    expect(item).toHaveTextContent('Needs the server · on poll deadline')
    expect(item.textContent).not.toContain('on a schedule')
  })

  it('shows an overflow warning banner only when more than 64 automations exist', () => {
    const makeEntry = (index: number) => {
      const id = `auto-${String(index).padStart(3, '0')}`
      const automation: Automation = {
        name: `Automation ${index}`,
        enabled: true,
        context: {},
        when: [],
        if: [],
        then: [],
      }
      return {
        id,
        automation,
        report: { problems: [], analysis: null },
        values: {},
      }
    }

    const atLimit = Array.from({ length: 64 }, (_, i) => makeEntry(i + 1))
    const firstRender = setup({ automations: atLimit })
    expect(screen.queryByRole('alert')).toBeNull()
    firstRender.unmount()

    const overLimit = Array.from({ length: 65 }, (_, i) => makeEntry(i + 1))
    setup({ automations: overLimit })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('65 automations')
    expect(alert).toHaveTextContent('limit of 64')
    expect(alert).toHaveTextContent('first 64 (by ID order)')
  })

  it('keeps script-like automation names uncorrupted in Delete button aria-label', () => {
    const xssAutomation: Automation = {
      name: '<script>alert(1)</script>',
      enabled: true,
      context: {},
      when: [],
      if: [],
      then: [],
    }
    setup({
      automations: [
        { id: 'xss1', automation: xssAutomation, report: reportOf(xssAutomation) },
      ],
    })
    const delBtn = screen.getByRole('button', {
      name: 'Delete “<script>alert(1)</script>”',
    })
    expect(delBtn.getAttribute('aria-label')).toBe(
      'Delete “<script>alert(1)</script>”',
    )
  })

  it('disables New automation at 64 and marks rows ranked >= 64 by ID order as Over limit · inactive', () => {
    const makeEntry = (index: number) => {
      const id = `auto-${String(index).padStart(3, '0')}`
      const automation: Automation = {
        name: `Automation ${index}`,
        enabled: true,
        context: {},
        when: [],
        if: [],
        then: [],
      }
      return {
        id,
        automation,
        report: { problems: [], analysis: null },
        values: {},
      }
    }

    const atLimit = Array.from({ length: 64 }, (_, i) => makeEntry(i + 1))
    const first = setup({ automations: atLimit })
    const newAtLimit = screen.getByRole('button', { name: /New automation/i })
    expect(newAtLimit).toBeDisabled()
    expect(newAtLimit.getAttribute('title')).toContain('64')
    expect(screen.queryByText('Over limit · inactive')).toBeNull()
    first.unmount()

    const resuming = setup({
      automations: atLimit,
      unsaved: (id: string) => id === 'new',
    })
    const continueBtn = screen.getByRole('button', {
      name: /Continue the new automation/i,
    })
    expect(continueBtn).not.toBeDisabled()
    resuming.unmount()

    const overLimit = Array.from({ length: 72 }, (_, i) =>
      makeEntry(72 - i),
    )
    setup({ automations: overLimit })
    const newOverLimit = screen.getByRole('button', { name: /New automation/i })
    expect(newOverLimit).toBeDisabled()
    const badges = screen.getAllByText('Over limit · inactive')
    expect(badges).toHaveLength(8)

    const items = screen.getAllByRole('listitem')
    const markedNames = items
      .filter((item) => item.textContent?.includes('Over limit · inactive'))
      .map((item) => item.querySelector('strong')?.textContent?.trim())
    expect(markedNames.sort()).toEqual([
      'Automation 65',
      'Automation 66',
      'Automation 67',
      'Automation 68',
      'Automation 69',
      'Automation 70',
      'Automation 71',
      'Automation 72',
    ])
  })
})
