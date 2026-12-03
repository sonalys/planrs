import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { analyzeAutomation, initWasm } from '@/lib/api/wasm'
import type { PageAutomation } from '@/lib/app/automations.svelte'
import {
  type Automation,
  type AutomationDraft,
  type AutomationReport,
  automationFromDraft,
  draftFromAutomation,
  draftReport,
} from '@/lib/models/automations'
import AutomationsDialog from './AutomationsDialog.svelte'

/*
 * Requirements (DR-0062): the page's automations are listed with where they
 * run and what they watch and write (FR-AUTO-030); the visual editor builds
 * WHEN-IF-THEN from blocks (FR-AUTO-031), names the problems that keep one
 * from running after a save is tried and keeps it unsaved (FR-AUTO-032), and
 * a reader sees automations without changing them (FR-AUTO-033).
 */

beforeAll(async () => {
  await initWasm()
})

function reportOf(automation: Automation): AutomationReport {
  return JSON.parse(analyzeAutomation(JSON.stringify(automation))) as AutomationReport
}

const analyze = (draft: AutomationDraft) =>
  draftReport(draft, reportOf(automationFromDraft(draft)))

const markDone: Automation = {
  name: 'Mark done',
  enabled: true,
  context: {
    progress: { kind: 'property', name: 'Progress' },
    status: { kind: 'property', name: 'Status' },
  },
  when: [{ kind: 'changed', handle: 'progress' }],
  if: ['progress >= 100'],
  // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
  then: [{ kind: 'set', handle: 'status', value: '"Done"' }],
}

const hourly: Automation = {
  name: 'Hourly log',
  enabled: false,
  context: { log: { kind: 'property', name: 'Log' } },
  when: [{ kind: 'schedule', every_minutes: 60 }],
  if: [],
  // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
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
    onclose: vi.fn(),
    onnew: vi.fn(),
    onedit: vi.fn(),
    ontoggle: vi.fn(),
    onremove: vi.fn(),
    onsave: vi.fn((_draft: AutomationDraft) => true),
    oncancel: vi.fn(),
    ondirty: vi.fn(),
  }
  const view = render(AutomationsDialog, {
    pageTitle: 'Launch plan',
    automations: entries(),
    draft: null,
    creating: false,
    canEdit: true,
    propertyNames: ['Progress', 'Status', 'Log'],
    serverStatus: {
      a2: {
        automation: 'a2',
        every_minutes: 60,
        next_run_at: '2026-12-03T13:00:00Z',
        last_run_at: '2026-12-03T12:00:00Z',
        last_result: { automation: 'a2', name: 'Hourly log', result: 'failed', message: 'no access' },
      },
    },
    analyze,
    ...handlers,
    ...overrides,
  })
  return { ...handlers, ...view }
}

describe('AutomationsDialog', () => {
  // FR-AUTO-030
  it('lists each automation with where it runs and what it touches', async () => {
    const { ontoggle, onedit, onremove, onnew } = setup()
    const dialog = screen.getByRole('dialog', { name: 'Automations of “Launch plan”' })
    expect(dialog).toHaveAttribute('open')
    const items = within(screen.getByRole('list', { name: 'Automations' })).getAllByRole(
      'listitem',
    )
    expect(items[0]).toHaveTextContent('Mark done')
    expect(items[0]).toHaveTextContent('Runs offline · watches Progress')
    expect(items[0]).toHaveTextContent('writes Status')
    expect(items[1]).toHaveTextContent('Needs the server · every hour')
    expect(items[1]).toHaveTextContent('failed: no access')
    expect(within(items[1]).getByRole('checkbox', { name: 'Enabled' })).not.toBeChecked()

    await fireEvent.click(within(items[1]).getByRole('checkbox', { name: 'Enabled' }))
    expect(ontoggle).toHaveBeenCalledWith('a2', true)
    await fireEvent.click(within(items[0]).getByRole('button', { name: 'Edit' }))
    expect(onedit).toHaveBeenCalledWith('a1')
    await fireEvent.click(within(items[0]).getByRole('button', { name: 'Delete “Mark done”' }))
    expect(onremove).toHaveBeenCalledWith('a1')
    await fireEvent.click(screen.getByRole('button', { name: 'New automation' }))
    expect(onnew).toHaveBeenCalledOnce()
  })

  // FR-AUTO-031: the blocks build the automation that is saved.
  it('builds WHEN-IF-THEN from blocks and saves it', async () => {
    const { onsave } = setup({
      draft: { id: 'new', name: '', enabled: true, context: [], when: [], conditions: [], actions: [] },
      creating: true,
    })
    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Mark done' },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add a value' }))
    await fireEvent.input(screen.getByRole('combobox', { name: 'Value 1: property' }), {
      target: { value: 'Progress' },
    })
    expect(screen.getByRole('textbox', { name: 'Value 1: name in expressions' })).toHaveValue(
      'progress',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add a value' }))
    await fireEvent.input(screen.getByRole('combobox', { name: 'Value 2: property' }), {
      target: { value: 'Status' },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add a trigger' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Add a condition' }))
    await fireEvent.change(screen.getByRole('combobox', { name: 'Condition 1: comparison' }), {
      target: { value: '>=' },
    })
    await fireEvent.change(
      screen.getByRole('combobox', { name: 'Condition 1: compared with: kind' }),
      { target: { value: 'number' } },
    )
    await fireEvent.input(screen.getByRole('textbox', { name: 'Condition 1: compared with' }), {
      target: { value: '100' },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add an action' }))
    await fireEvent.change(screen.getByRole('combobox', { name: 'Action 1: value' }), {
      target: { value: 'status' },
    })
    await fireEvent.input(screen.getByRole('textbox', { name: 'Action 1: written value' }), {
      target: { value: 'Done' },
    })
    expect(screen.getByText(/Runs on the device that makes the change/)).toBeInTheDocument()

    await fireEvent.click(screen.getByRole('button', { name: 'Save automation' }))
    expect(onsave).toHaveBeenCalledOnce()
    const saved = automationFromDraft(onsave.mock.calls[0][0])
    expect(saved).toEqual({ ...markDone })
  })

  // FR-AUTO-032: problems show after a save is tried, next to their part,
  // and nothing is saved.
  it('names what keeps an automation from running and does not save it', async () => {
    const draft = draftFromAutomation('a1', { ...markDone, if: ['progress >>> 1'] })
    const { onsave } = setup({ draft })
    expect(document.querySelector('.automation-summary')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Save automation' }))
    expect(onsave).not.toHaveBeenCalled()
    const summary = document.querySelector('.automation-summary')
    expect(summary).toHaveTextContent('1 thing keeps this automation from running')
    expect(summary).toHaveTextContent('Condition 1:')
    expect(document.activeElement).toBe(summary)
    const problem = document.querySelector('.automation-problem')
    expect(problem).not.toBeNull()
    const kind = screen.getByRole('combobox', { name: 'Condition 1: kind' })
    expect(kind).toHaveAttribute('aria-invalid', 'true')
    expect(kind).toHaveAttribute('aria-describedby', problem?.id)

    // The summary keeps what the save found while the member types.
    await fireEvent.input(screen.getByRole('textbox', { name: 'Condition 1 (Rhai)' }), {
      target: { value: 'progress >= 1' },
    })
    expect(document.querySelector('.automation-problem')).toBeNull()
    expect(summary).toHaveTextContent('Condition 1:')
  })

  // dialog: an editor with unsaved changes says so, so closing can ask first.
  it('tells whether the editor holds unsaved changes', async () => {
    const { ondirty } = setup({ draft: draftFromAutomation('a1', markDone) })
    expect(ondirty).toHaveBeenLastCalledWith(false)
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }))
    await fireEvent.input(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Renamed' },
    })
    expect(ondirty).toHaveBeenLastCalledWith(true)
  })

  // FR-AUTO-033
  it('shows automations read-only to a reader', async () => {
    const list = setup({ canEdit: false })
    expect(screen.queryByRole('button', { name: 'New automation' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
    for (const checkbox of screen.getAllByRole('checkbox', { name: 'Enabled' })) {
      expect(checkbox).toBeDisabled()
    }
    expect(screen.getAllByRole('button', { name: 'View' })).toHaveLength(2)
    list.unmount()

    const { oncancel } = setup({ canEdit: false, draft: draftFromAutomation('a1', markDone) })
    expect(screen.queryByRole('button', { name: 'Save automation' })).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeDisabled()
    await fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(oncancel).toHaveBeenCalledOnce()
  })
})
