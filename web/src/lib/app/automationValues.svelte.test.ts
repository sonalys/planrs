import { describe, expect, it } from 'vitest'
import { pickerLevel } from '@/lib/models/automations'
import { type DocumentId, newColumnId, newDocumentId, newSectionId } from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { listMembers, pageVariables } from './automationValues.svelte'
import { seedBlockChecklistEntry } from './blockChecklists.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { tableDataState } from './tableData.svelte'

/** Opens a page holding `blocks`, with `inside` the entry blocks of each. */
function openPage(blocks: PageSectionEntry[], inside: Record<string, CoreBlock[]> = {}): DocumentId {
  const pageId = newDocumentId()
  routingState.selectedId = pageId
  pagePropertiesState.pageProperties = {}
  pageDocumentState.snapshot = { shape: null, sections: {}, properties: {}, blocks, inside }
  pageSectionsState.pageSections = blocks
  return pageId
}

/*
 * FR-AUTO-040, FR-AUTO-076, FR-AUTO-080: the page's values an automation
 * may use, each step that holds more above what it holds: a dictionary's
 * entries at any depth, a row whole and then its cells, and a value inside
 * a cell, read where the cell's path leads.
 */
describe('the page values an automation may use', () => {
  it('offers every value inside a dictionary, at any depth', () => {
    pageSectionsState.pageSections = []
    pagePropertiesState.pageProperties = {
      Meta: {
        type: 'dict',
        value: {
          stage: 'beta',
          owner: { type: 'dict', value: { email: { type: 'string', value: 'a@x' } } },
        },
      },
    }
    const variables = pageVariables()
    const meta = variables.find((variable) => variable.label === 'Meta')
    expect(meta?.handle).toMatchObject({ kind: 'property', name: 'Meta', type: 'dict' })
    const email = variables.find((variable) => variable.label === 'Meta › owner › email')
    expect(email?.path).toEqual(['Properties', 'Meta', 'owner'])
    expect(email?.handle).toEqual({
      kind: 'property',
      name: 'Meta',
      type: 'string',
      path: ['owner', 'email'],
      source: { kind: 'property', label: 'Meta › owner › email' },
    })
    // Meta is picked itself, or opened for its entries.
    expect(pickerLevel(variables, ['Properties']).find((entry) => entry.name === 'Meta')).toMatchObject({
      variable: meta,
      count: 3,
    })
    expect(pickerLevel(variables, ['Properties', 'Meta']).map((entry) => [entry.name, entry.count])).toEqual([
      ['stage', 0],
      ['owner', 1],
    ])
  })

  it('offers a row whole above its cells, and what lies inside a cell', () => {
    const row = newDocumentId()
    const [title, info] = [newColumnId(), newColumnId()]
    pagePropertiesState.pageProperties = {}
    tableDataState.tableDocValues = {
      [row]: {
        title: 'Write spec',
        Info: { type: 'dict', value: { contact: { type: 'dict', value: { city: 'Porto' } } } },
      },
    }
    pageSectionsState.pageSections = [
      {
        id: newSectionId(),
        type: 'table',
        table: {
          columns: [
            { id: title, name: 'Name', type: 'string' },
            { id: info, name: 'Contact', type: 'dict' },
          ],
          rows: [{ $ref: row }],
          cells: {
            [`${row}|${title}`]: { $ref: row, path: '' },
            // A cell may show a value inside a property.
            [`${row}|${info}`]: { $ref: row, path: 'Info.contact' },
          },
        },
      },
    ] as typeof pageSectionsState.pageSections
    const variables = pageVariables()
    const table = pickerLevel(variables, ['Table: Table 1'])
    expect(table).toHaveLength(1)
    expect(table[0]).toMatchObject({ name: 'Row 1', hint: 'Write spec', count: 3 })
    expect(table[0].variable?.handle.kind).toBe('object')
    const cells = pickerLevel(variables, ['Table: Table 1', 'Row 1'])
    expect(cells.map((entry) => [entry.name, entry.count])).toEqual([
      ['Name', 0],
      ['Contact', 1],
    ])
    // The cell's path is its property, then the keys inside it.
    expect(cells[1].variable?.handle).toMatchObject({
      kind: 'property',
      document: row,
      name: 'Info',
      path: ['contact'],
      type: 'dict',
    })
    // FR-AUTO-081: the table whole is a list of its rows, picked or opened.
    const top = pickerLevel(variables, []).find((entry) => entry.name === 'Table: Table 1')
    expect(top?.variable?.handle).toMatchObject({
      kind: 'list',
      fields: { name: { name: 'title', type: 'string' }, contact: { name: 'Info', path: ['contact'] } },
      source: { kind: 'table', label: 'Table 1', fields: { name: 'Name', contact: 'Contact' } },
    })
    expect(top?.variable?.description).toBe('Table · list of { name: text, contact: dictionary }')
    const handle = top?.variable?.handle
    if (handle?.kind !== 'list') throw new Error('the table is no list')
    expect(listMembers(handle)).toEqual([
      {
        name: { name: 'title', document: row, type: 'string' },
        contact: { name: 'Info', document: row, type: 'dict', path: ['contact'] },
      },
    ])
    expect(listMembers({ ...handle, block: 'no-such-block' })).toBeNull()
    // A column added since: the members keep the fields the list was
    // saved with, so every run reads the same fields.
    const section = pageSectionsState.pageSections[0]
    if (section.type !== 'table' || !section.table) throw new Error('no table')
    const added = newColumnId()
    section.table.columns.push({ id: added, name: 'Owner', type: 'string' })
    section.table.cells[`${row}|${added}`] = { $ref: row, path: 'Owner' }
    expect(Object.keys(listMembers(handle)?.[0] ?? {})).toEqual(['name', 'contact'])
    const [city] = pickerLevel(variables, ['Table: Table 1', 'Row 1', 'Contact'])
    expect(city.variable?.handle).toMatchObject({
      name: 'Info',
      path: ['contact', 'city'],
      type: 'string',
      source: { kind: 'cell', label: 'Table 1 › Row 1 › Contact › city' },
    })
  })

  // FR-AUTO-081: two columns may show the same property of different
  // documents (a row's title, and a linked page's); each field keeps its
  // own column's.
  it('keeps each field of a list with its own column', () => {
    const [row, linked] = [newDocumentId(), newDocumentId()]
    const [title, link] = [newColumnId(), newColumnId()]
    pagePropertiesState.pageProperties = {}
    tableDataState.tableDocValues = { [row]: { title: 'Row' }, [linked]: { title: 'Linked' } }
    pageSectionsState.pageSections = [
      {
        id: newSectionId(),
        type: 'table',
        table: {
          columns: [
            { id: title, name: 'Name', type: 'string' },
            { id: link, name: 'Linked', type: 'string' },
          ],
          rows: [{ $ref: row }],
          cells: {
            [`${row}|${title}`]: { $ref: row, path: 'title' },
            [`${row}|${link}`]: { $ref: linked, path: 'title' },
          },
        },
      },
    ] as typeof pageSectionsState.pageSections
    const list = pickerLevel(pageVariables(), []).find((entry) => entry.name === 'Table: Table 1')
    const handle = list?.variable?.handle
    if (handle?.kind !== 'list') throw new Error('the table is no list')
    expect(listMembers(handle)?.[0]).toMatchObject({
      name: { name: 'title', document: row },
      linked: { name: 'title', document: linked },
    })
  })

  // FR-AUTO-040, FR-AUTO-081, DR-0066: an entry of a checklist of the page
  // is the fields of its block; one that points at a page is that page's
  // properties; the checklist whole is a list of the page's blocks.
  it('offers a checklist of the page as fields of its entry blocks', () => {
    const [checklist, own, pointing] = [newSectionId(), newSectionId(), newSectionId()]
    const pointed = newDocumentId()
    openPage([{ id: checklist, type: 'checklist' }], {
      [checklist]: [
        { id: own, type: 'entry', parent: checklist, checked: true, label: '<p>Write <b>spec</b></p>' },
        { id: pointing, type: 'entry', parent: checklist, page: { $ref: pointed, label: 'title', done: 'Shipped' } },
      ],
    })
    seedBlockChecklistEntry(checklist, pointed, { properties: { title: 'Release', Shipped: false } })
    // What arrived for the page an entry points at shows on the next read.
    pageDocumentState.snapshot = { ...pageDocumentState.snapshot }
    const variables = pageVariables()
    const top = pickerLevel(variables, []).find((entry) => entry.name === 'Checklist: Checklist 1')
    expect(top?.variable?.handle).toEqual({
      kind: 'list',
      block: checklist,
      in_page: true,
      fields: { checked: { name: 'checked', type: 'boolean' }, label: { name: 'label', type: 'string' } },
      source: {
        kind: 'checklist',
        label: 'Checklist 1',
        block: checklist,
        fields: { checked: 'checked', label: 'label' },
      },
    })
    expect(top?.variable?.description).toBe('Checklist · list of { checked: true or false, label: text }')
    const entries = pickerLevel(variables, ['Checklist: Checklist 1'])
    expect(entries.map((entry) => [entry.name, entry.hint, entry.count])).toEqual([
      ['Entry 1', 'Write spec', 2],
      ['Entry 2', 'Release', 2],
    ])
    expect(entries[0].variable?.handle).toMatchObject({
      kind: 'object',
      fields: {
        checked: { name: 'checked', block: own, type: 'boolean' },
        label: { name: 'label', block: own, type: 'string' },
      },
      source: { kind: 'entry', label: 'Checklist 1 › Entry 1', block: checklist },
    })
    expect(entries[1].variable?.handle).toMatchObject({
      kind: 'object',
      fields: {
        checked: { name: 'Shipped', document: pointed, type: 'boolean' },
        label: { name: 'title', document: pointed, type: 'string' },
      },
    })
    // An entry's field is a field of its block, never the entry's document.
    const [checkedField] = pickerLevel(variables, ['Checklist: Checklist 1', 'Entry 1'])
    expect(checkedField.variable?.handle).toEqual({
      kind: 'property',
      name: 'checked',
      block: own,
      type: 'boolean',
      source: { kind: 'entry', label: 'Checklist 1 › Entry 1 › checked', block: checklist },
    })
    expect(checkedField.variable?.key).not.toBe(
      pickerLevel(variables, ['Checklist: Checklist 1', 'Entry 2'])[0].variable?.key,
    )
    // The members, as the page holds them, each where its values are.
    const handle = top?.variable?.handle
    if (handle?.kind !== 'list') throw new Error('the checklist is no list')
    expect(listMembers(handle)).toEqual([
      {
        checked: { name: 'checked', block: own, type: 'boolean' },
        label: { name: 'label', block: own, type: 'string' },
      },
      {
        checked: { name: 'Shipped', document: pointed, type: 'boolean' },
        label: { name: 'title', document: pointed, type: 'string' },
      },
    ])
  })

  // DR-0066: a checklist of the page with no entries yet is offered whole,
  // to be watched for the entries it gets.
  it('offers an empty checklist of the page whole', () => {
    const checklist = newSectionId()
    openPage([{ id: checklist, type: 'checklist' }])
    const lists = pageVariables().filter((variable) => variable.handle.kind === 'list')
    expect(lists.map((variable) => variable.handle)).toMatchObject([{ block: checklist, in_page: true }])
  })

  // FR-AUTO-090: a view only points at a block of another page; the page's
  // values offered hold nothing of it.
  it('offers nothing for a view of a checklist', () => {
    const [checklist, entry, view] = [newSectionId(), newSectionId(), newSectionId()]
    openPage(
      [
        { id: checklist, type: 'checklist' },
        { id: view, type: 'view', view: { $ref: newDocumentId(), block: newSectionId() } },
      ],
      { [checklist]: [{ id: entry, type: 'entry', parent: checklist, checked: false, label: 'Draft' }] },
    )
    const variables = pageVariables()
    const blocks = variables.flatMap(({ handle }) => [
      handle.source?.block,
      ...(handle.kind === 'list' ? [handle.block] : []),
    ])
    expect(blocks).toContain(checklist)
    expect(blocks).not.toContain(view)
    expect(variables.map((variable) => variable.path[0] ?? variable.name)).toEqual([
      'Properties',
      'Checklist: Checklist 1',
      'Checklist: Checklist 1',
      'Checklist: Checklist 1',
      'Checklist: Checklist 1',
    ])
  })
})
