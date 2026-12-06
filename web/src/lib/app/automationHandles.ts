import {
  automationColumnName,
  automationTableValues,
  type ExpressionValueRead,
  resolveAutomation,
} from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationHandle,
  automationLabels,
  hasRules,
} from '@/lib/models/automations'
import { pageExpressionValues } from './automationValues.svelte'
import { pageDocumentState } from './pageDocument.svelte'

/**
 * The core resolves a list's handle by its block and names none of it
 * (DR-0074 package P3): it is named as the page's values name it, so the
 * list of automations and every message say `Checklist: Checklist 1`, not
 * its id.
 */
function named(
  handles: Record<string, AutomationHandle>,
): Record<string, AutomationHandle> {
  const values = pageExpressionValues(null).values
  const named: Record<string, AutomationHandle> = {}
  for (const [name, handle] of Object.entries(handles)) {
    if (handle.kind !== 'list' || handle.source?.label) {
      named[name] = handle
      continue
    }
    const label = values.find(
      (value) =>
        value.node === 'value' &&
        value.attrs.block === handle.block &&
        !value.attrs.field,
    )?.name
    named[name] = label
      ? { ...handle, source: { kind: 'checklist', label } }
      : handle
  }
  return named
}

/** Whether a value `#` lists is the node `ids` names (`of` aside). */
function sameIds(listed: Readonly<Record<string, string>>, ids: Record<string, string>): boolean {
  const held = Object.entries(ids).filter(([name]) => name !== 'of')
  return (
    Object.keys(listed).length === held.length &&
    held.every(([name, id]) => listed[name] === id)
  )
}

/**
 * A row's or a table's handle with its fields keyed by their columns
 * (`v_col_<id>`), as the core reads it; `columns` is the table's, each
 * field's column id.
 */
function keyedByColumn(
  handle: AutomationHandle,
  columns: Readonly<Record<string, string>>,
): AutomationHandle {
  if (handle.kind === 'property') return handle
  const key = (field: string): string => {
    const column = columns[field]
    return column ? automationColumnName(column) : field
  }
  const rekeyed = <T>(map: Readonly<Record<string, T>> | undefined): Record<string, T> | undefined =>
    map && Object.fromEntries(Object.entries(map).map(([field, value]) => [key(field), value]))
  const fields: typeof handle.fields = rekeyed(handle.fields) ?? {}
  // The labels and columns kept beside the fields move with them, so the
  // list of automations names a column, not its key.
  const source = handle.source && {
    ...handle.source,
    ...(handle.source.fields ? { fields: rekeyed(handle.source.fields) } : {}),
    ...(handle.source.columns ? { columns: rekeyed(handle.source.columns) } : {}),
  }
  return { ...handle, fields, ...(source ? { source } : {}) }
}

/**
 * DR-0074 package P2b: the handles of the table values (rows, cells) an
 * automation stored with rules names, by their generated names, as the open
 * page resolves them; what is stored beside its rules (`tables`) until
 * DR-0060 stage 3, since the core cannot read a table. A value the page no
 * longer holds is left out, and the core asks for the automation to be
 * saved again.
 */
export function tablesFor(automation: Automation): Record<string, AutomationHandle> {
  if (!hasRules(automation)) return {}
  let listed: ExpressionValueRead[]
  try {
    listed = JSON.parse(automationTableValues(JSON.stringify(automation))) as ExpressionValueRead[]
  } catch {
    return {}
  }
  if (listed.length === 0) return {}
  const values = pageExpressionValues(null)
  const tables: Record<string, AutomationHandle> = {}
  for (const { value, name } of listed) {
    const found = values.values.find((entry) => entry.node === 'value' && sameIds(entry.attrs, value))
    const variable = found?.key
      ? values.variables.find((entry) => entry.key === found.key)
      : undefined
    if (!variable) continue
    // A block is stored only as a table, whole: the core finds a checklist.
    if (!value.row && !(variable.handle.kind === 'list' && variable.handle.source?.kind === 'table'))
      continue
    // A row's handle names no columns: its table's list does.
    const table = values.variables.find(
      (entry) => entry.handle.kind === 'list' && entry.handle.block === value.block,
    )
    tables[name] = keyedByColumn(variable.handle, table?.handle.source?.columns ?? {})
  }
  return tables
}

/** `automation` with the handles of its table values stored beside its rules (`tablesFor`). */
export function withTables(automation: Automation): Automation {
  const tables = tablesFor(automation)
  return Object.keys(tables).length > 0 ? { ...automation, tables } : automation
}

/**
 * What the core reads an automation stored with rules by on this device
 * (DR-0074 package E4a): its page, the handles the page's document
 * resolves for its values by their generated names, and the names the app
 * knows them by. None for one stored with WHEN, IF, and THEN, or when the
 * page is not loaded. Another page's values are not resolved here yet: a
 * rule reading one is refused as reading a missing value.
 */
export function automationValuesFor(
  automation: Automation,
  page: string,
): {
  handles: Record<string, AutomationHandle>
  labels: Record<string, string>
} {
  const crdt = pageDocumentState.crdt
  if (!hasRules(automation) || !crdt || !page)
    return { handles: {}, labels: {} }
  try {
    const handles = named(
      JSON.parse(
        crdt.automationHandles(JSON.stringify(automation), page, page),
      ) as Record<string, AutomationHandle>,
    )
    return { handles, labels: automationLabels(handles) }
  } catch {
    return { handles: {}, labels: {} }
  }
}

/**
 * An automation as a device's run gathers its values: one stored with
 * rules with its values and WHEN derived (`resolveAutomation`), in the
 * shape of one stored with WHEN, IF, and THEN; any other as it is.
 */
export function resolvedForRun(
  automation: Automation,
  page: string,
  handles: Record<string, AutomationHandle>,
): Automation {
  if (!hasRules(automation)) return automation
  return JSON.parse(
    resolveAutomation(
      JSON.stringify(automation),
      page,
      JSON.stringify(handles),
    ),
  ) as Automation
}

/**
 * Tells the page's document which page it is and the names the app knows
 * the values of `automations` by, so a run inside a write reads its own
 * page's values and names them as the app does (DR-0074 decision 9).
 */
export function tellAutomationValues(
  automations: readonly Automation[],
  page: string,
): void {
  const crdt = pageDocumentState.crdt
  if (!crdt || !page || !automations.some(hasRules)) return
  const labels: Record<string, string> = {}
  for (const automation of automations) {
    Object.assign(labels, automationValuesFor(automation, page).labels)
  }
  crdt.setPageId(page)
  crdt.setAutomationLabels(JSON.stringify(labels))
}
