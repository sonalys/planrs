import { describe, expect, it } from 'vitest'
import type { PageVariable } from '@/lib/models/automations/automations'
import { type DocumentId, newColumnId, newDocumentId, newRowId, newSectionId } from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { type ValueNode, valueTree } from '@/lib/models/automations/valueTree'
import {
  listMembers,
  pageBlock,
  pageExpressionValues,
  pageVariables,
} from './automationValues'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

/** Opens a page holding `blocks`, with `inside` the entry blocks of each. */
function openPage(blocks: PageSectionEntry[], inside: Record<string, CoreBlock[]> = {}): DocumentId {
  const pageId = newDocumentId()
  routingState.selectedId = pageId
  pagePropertiesState.pageProperties = {}
  pageDocumentState.snapshot = { shape: null, sections: {}, properties: {}, blocks, inside }
  pageSectionsState.pageSections = blocks
  return pageId
}

/** The nodes the picker's tree shows at `trail` under This page (FR-AUTO-051). */
function nodesAt(variables: readonly PageVariable[], trail: readonly string[]): ValueNode[] {
  let nodes = valueTree(variables).children
  for (const step of trail) nodes = nodes.find((node) => node.label === step)?.children ?? []
  return nodes
}

/*
 * FR-AUTO-040, FR-AUTO-076, FR-AUTO-080, FR-AUTO-093: the page's values an
 * automation may use, each step that holds more above what it holds in the
 * picker's tree: a dictionary's entries at any depth, a row whole and then
 * its cells, and a value inside a cell, read where the cell's path leads;
 * each single value with what it holds now.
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
    // Meta is picked itself, or expanded for its entries.
    const metaNode = nodesAt(variables, ['Properties']).find((node) => node.label === 'Meta')
    expect(metaNode?.variable).toBe(meta)
    expect(metaNode?.value).toBeUndefined()
    expect(nodesAt(variables, ['Properties', 'Meta']).map((node) => [node.label, node.children.length, node.value])).toEqual([
      ['stage', 0, 'beta'],
      ['owner', 1, undefined],
    ])
    expect(nodesAt(variables, ['Properties', 'Meta', 'owner'])[0]).toMatchObject({ label: 'email', value: 'a@x' })
    // FR-AUTO-099: a property draws its value as stored; a value inside a
    // dictionary draws the dictionary holding it, its key marked.
    const stored = pagePropertiesState.pageProperties.Meta as { value: Record<string, unknown> }
    expect(meta?.drawn).toEqual({ value: stored })
    expect(variables.find((variable) => variable.label === 'Meta › stage')?.drawn).toEqual({
      value: { type: 'dict', value: stored.value },
      key: 'stage',
    })
    expect(email?.drawn).toEqual({
      value: { type: 'dict', value: { email: { type: 'string', value: 'a@x' } } },
      key: 'email',
    })
    expect(variables.find((variable) => variable.label === 'Title')?.place).toBeUndefined()
  })

  // FR-AUTO-099: a dictionary stored untyped is drawn as a dictionary, as
  // the values inside it are, never as text.
  it('draws an untyped dictionary as a dictionary', () => {
    pageSectionsState.pageSections = []
    pagePropertiesState.pageProperties = { Info: { city: 'Porto', zip: '4000' } }
    const variables = pageVariables()
    const info = variables.find((variable) => variable.label === 'Info')
    expect(info?.handle).toMatchObject({ type: 'dict' })
    expect(info?.drawn).toEqual({ value: { type: 'dict', value: { city: 'Porto', zip: '4000' } } })
    expect(variables.find((variable) => variable.label === 'Info › city')?.drawn).toEqual({
      value: { type: 'dict', value: { city: 'Porto', zip: '4000' } },
      key: 'city',
    })
  })

  // FR-AUTO-040, FR-AUTO-076, FR-AUTO-080, FR-AUTO-081, FR-AUTO-098, FR-AUTO-223:
  // table columns and rows live inside `snapshot.inside[tableId]` as blocks of
  // the page; foreign children are ignored, rows carry a first-column hint, and
  // dict cells expand with typed block slots.
  it('offers a row whole above its cells, and what lies inside a cell', () => {
    const tableId = newSectionId()
    const row = newRowId()
    const [titleCol, contactCol, tagsCol] = [newColumnId(), newColumnId(), newColumnId()]
    const foreignId = newSectionId()
    openPage([{ id: tableId, type: 'table' }], {
      [tableId]: [
        { id: titleCol, type: 'column', parent: tableId, name: 'Name', columnType: 'string' },
        { id: contactCol, type: 'column', parent: tableId, name: 'Contact', columnType: 'dict' },
        { id: tagsCol, type: 'column', parent: tableId, name: 'Tags', columnType: 'list' },
        { id: foreignId, type: 'poll', parent: tableId },
        {
          id: row,
          type: 'row',
          parent: tableId,
          [titleCol]: { type: 'string', value: 'Write spec' },
          [contactCol]: { type: 'dict', value: { city: 'Porto' } },
          [tagsCol]: { type: 'list', item_type: 'string', value: ['ops'] },
        },
      ],
    })
    const variables = pageVariables()
    const table = nodesAt(variables, ['Table: Table 1'])
    expect(table).toHaveLength(1)
    expect(table[0]).toMatchObject({ label: 'Row 1', hint: 'Write spec' })
    expect(table[0].variable?.handle.kind).toBe('object')
    const cells = nodesAt(variables, ['Table: Table 1', 'Row 1'])
    expect(cells.map((node) => [node.label, node.children.length, node.value])).toEqual([
      ['Name', 0, 'Write spec'],
      ['Contact', 1, undefined],
      ['Tags', 0, '["ops"]'],
    ])
    // Cells live on the row block itself (`block: row`, `name: colId`, `typed: true`).
    expect(cells[1].variable?.handle).toEqual({
      kind: 'property',
      block: row,
      name: contactCol,
      type: 'dict',
      typed: true,
      source: { kind: 'cell', label: 'Table 1 › Row 1 › Contact', block: tableId },
    })
    // FR-AUTO-081, FR-AUTO-223: the table whole is an `in_page` list of its row blocks.
    const top = nodesAt(variables, []).find((node) => node.label === 'Table: Table 1')
    expect(top?.variable?.handle).toEqual({
      kind: 'list',
      block: tableId,
      in_page: true,
      fields: {
        name: { name: titleCol, type: 'string', typed: true },
        contact: { name: contactCol, type: 'dict', typed: true },
        tags: { name: tagsCol, type: 'list', item_type: 'string', typed: true },
      },
      source: {
        kind: 'table',
        label: 'Table 1',
        block: tableId,
        fields: { name: 'Name', contact: 'Contact', tags: 'Tags' },
        columns: { name: titleCol, contact: contactCol, tags: tagsCol },
      },
    })
    expect(top?.variable?.description).toBe(
      'Table · []{ name: text, contact: dictionary, tags: []text }',
    )
    const handle = top?.variable?.handle
    if (handle?.kind !== 'list') throw new Error('the table is no list')
    expect(listMembers(handle)).toEqual([
      {
        name: { name: titleCol, block: row, type: 'string', typed: true },
        contact: { name: contactCol, block: row, type: 'dict', typed: true },
        tags: { name: tagsCol, block: row, type: 'list', item_type: 'string', typed: true },
      },
    ])
    expect(listMembers({ ...handle, block: 'no-such-block' })).toBeNull()
    // A column added since: members keep the fields the list was saved with,
    // and column/foreign blocks are never counted as members.
    const added = newColumnId()
    pageDocumentState.snapshot.inside?.[tableId]?.push({
      id: added,
      type: 'column',
      parent: tableId,
      name: 'Owner',
      columnType: 'string',
    })
    expect(Object.keys(listMembers(handle)?.[0] ?? {})).toEqual(['name', 'contact', 'tags'])

    const [city] = nodesAt(variables, ['Table: Table 1', 'Row 1', 'Contact'])
    expect(city.value).toBe('Porto')
    // FR-AUTO-098: where each lies in its table, for the picker to mark.
    expect(top?.variable?.place).toEqual({ block: tableId })
    expect(table[0].variable?.place).toEqual({ block: tableId, row })
    expect(cells[1].variable?.place).toEqual({ block: tableId, row, column: contactCol })
    expect(pageBlock(tableId)).toEqual({
      pageId: routingState.selectedId,
      block: { id: tableId, type: 'table' },
      inside: pageDocumentState.snapshot.inside?.[tableId],
    })
    // FR-AUTO-099: a cell draws its stored value; nested dict keys carry block + path + typed.
    expect(cells[0].variable?.drawn).toEqual({ value: { type: 'string', value: 'Write spec' } })
    expect(cells[1].variable?.drawn).toEqual({ value: { type: 'dict', value: { city: 'Porto' } } })
    expect(city.variable?.drawn).toEqual({
      value: { type: 'dict', value: { city: 'Porto' } },
      key: 'city',
    })
    expect(city.variable?.place).toEqual({ block: tableId, row, column: contactCol })
    expect(city.variable?.handle).toEqual({
      kind: 'property',
      block: row,
      name: contactCol,
      path: ['city'],
      type: 'string',
      typed: true,
      source: { kind: 'cell', label: 'Table 1 › Row 1 › Contact › city', block: tableId },
    })
  })

  // FR-AUTO-223, FR-AUTO-225, FR-AUTO-228: a 0-row table with ≥1 column is
  // offered whole in the picker and exposes all its columns to `#` /
  // ExpressionValues.columns, naming unnamed columns 'Column' (never UUIDs).
  it('offers a 0-row table with columns whole and exposes its columns to ExpressionValues', () => {
    const tableId = newSectionId()
    const [amountCol, unnamedCol] = [newColumnId(), newColumnId()]
    openPage(
      [
        { id: newSectionId(), type: 'heading', level: 2, value: '<p>Budget</p>' },
        { id: tableId, type: 'table' },
      ],
      {
        [tableId]: [
          { id: amountCol, type: 'column', parent: tableId, name: 'Amount', columnType: 'integer' },
          { id: unnamedCol, type: 'column', parent: tableId, name: '', columnType: 'string' },
        ],
      },
    )
    const variables = pageVariables()
    const top = nodesAt(variables, []).find((node) => node.label === 'Table: Budget')
    expect(top?.variable?.handle).toEqual({
      kind: 'list',
      block: tableId,
      in_page: true,
      fields: {
        amount: { name: amountCol, type: 'integer', typed: true },
        column: { name: unnamedCol, type: 'string', typed: true },
      },
      source: {
        kind: 'table',
        label: 'Budget',
        block: tableId,
        fields: { amount: 'Amount', column: 'Column' },
        columns: { amount: amountCol, column: unnamedCol },
      },
    })
    const expr = pageExpressionValues(null)
    expect(expr.values.find((entry) => entry.attrs.block === tableId)).toMatchObject({
      node: 'value',
      name: 'Table: Budget',
      type: 'table',
    })
    expect(expr.columns).toEqual([
      {
        node: 'column',
        attrs: { id: amountCol },
        name: 'Amount',
        path: ['Table: Budget'],
        type: 'integer',
        table: tableId,
      },
      {
        node: 'column',
        attrs: { id: unnamedCol },
        name: 'Column',
        path: ['Table: Budget'],
        type: 'string',
        table: tableId,
      },
    ])
  })

  // FR-AUTO-223, FR-TABLE-106: legacy `block.table` without column blocks in
  // `inside` is unread.
  it('ignores legacy block.table when inside holds no column blocks', () => {
    const tableId = newSectionId()
    openPage([
      {
        id: tableId,
        type: 'table',
        table: { columns: [{ id: newColumnId(), name: 'Legacy', type: 'string' }], rows: [] },
      } as unknown as PageSectionEntry,
    ])
    expect(pageVariables().filter((variable) => variable.handle.kind === 'list')).toEqual([])
  })

  // FR-AUTO-040, FR-AUTO-081, FR-CHECK-092, DR-0066: an entry of a
  // checklist of the page is the fields of its block, one stored pointing
  // at a page too; the checklist whole is a list of the page's blocks.
  it('offers a checklist of the page as fields of its entry blocks', () => {
    const [checklist, own, pointing] = [newSectionId(), newSectionId(), newSectionId()]
    const pointed = newDocumentId()
    openPage([{ id: checklist, type: 'checklist' }], {
      [checklist]: [
        { id: own, type: 'entry', parent: checklist, checked: true, label: '<p>Write <b>spec</b></p>' },
        {
          id: pointing,
          type: 'entry',
          parent: checklist,
          label: 'Own',
          page: { $ref: pointed, label: 'title', done: 'Shipped' },
        },
      ],
    })
    const variables = pageVariables()
    const top = nodesAt(variables, []).find((node) => node.label === 'Checklist: Checklist 1')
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
    expect(top?.variable?.description).toBe('Checklist · []{ checked: boolean, label: text }')
    const entries = nodesAt(variables, ['Checklist: Checklist 1'])
    expect(entries.map((node) => [node.label, node.hint, node.children.length])).toEqual([
      ['Entry 1', 'Write spec', 2],
      ['Entry 2', 'Own', 2],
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
        checked: { name: 'checked', block: pointing, type: 'boolean' },
        label: { name: 'label', block: pointing, type: 'string' },
      },
    })
    // An entry's field is a field of its block, never the entry's document.
    const [checkedField, labelField] = nodesAt(variables, ['Checklist: Checklist 1', 'Entry 1'])
    // FR-AUTO-093: each field with what it holds now, the label as text.
    expect([checkedField.value, labelField.value]).toEqual(['true', 'Write spec'])
    expect(nodesAt(variables, ['Checklist: Checklist 1', 'Entry 2']).map((node) => node.value)).toEqual([
      'false',
      'Own',
    ])
    expect(checkedField.variable?.handle).toEqual({
      kind: 'property',
      name: 'checked',
      block: own,
      type: 'boolean',
      source: { kind: 'entry', label: 'Checklist 1 › Entry 1 › checked', block: checklist },
    })
    // FR-AUTO-098: where each lies in its checklist, its entry by its block.
    expect(top?.variable?.place).toEqual({ block: checklist })
    expect(entries[0].variable?.place).toEqual({ block: checklist, entry: own })
    expect(entries[1].variable?.place).toEqual({ block: checklist, entry: pointing })
    expect([checkedField.variable?.place, labelField.variable?.place]).toEqual([
      { block: checklist, entry: own, field: 'checked' },
      { block: checklist, entry: own, field: 'label' },
    ])
    expect(pageBlock(checklist)).toMatchObject({
      block: { id: checklist, type: 'checklist' },
      inside: pageDocumentState.snapshot.inside?.[checklist],
    })
    expect(pageBlock('no-such-block')).toBeNull()
    expect(checkedField.variable?.key).not.toBe(
      nodesAt(variables, ['Checklist: Checklist 1', 'Entry 2'])[0].variable?.key,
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
        checked: { name: 'checked', block: pointing, type: 'boolean' },
        label: { name: 'label', block: pointing, type: 'string' },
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

  // FR-AUTO-300, FR-AUTO-303: comments and poll blocks on the page are offered
  // with their exact handles, field sub-variables, and `<value>` attributes.
  it('offers comments blocks and poll blocks with field sub-variables', () => {
    const commentsId = newSectionId()
    const commentId = newSectionId()
    const deletedCommentId = newSectionId()
    const pollId = newSectionId()
    const optA = newSectionId()
    const optB = newSectionId()
    const voterA = '11111111-1111-4111-8111-111111111111'
    openPage(
      [
        {
          id: commentsId,
          type: 'comments',
          comments: { title: 'Design Discussion' },
        },
        {
          id: pollId,
          type: 'poll',
          poll: {
            question: 'Lunch spot?',
            multiple: false,
            closed: false,
            deadline: '2026-12-20',
          },
        },
      ],
      {
        [commentsId]: [
          { id: commentId, type: 'comment', parent: commentsId, body: 'Looks good' },
          {
            id: deletedCommentId,
            type: 'comment',
            parent: commentsId,
            body: 'Removed',
            deleted: true,
          },
        ],
        [pollId]: [
          {
            id: optA,
            type: 'poll_option',
            parent: pollId,
            label: 'Ramen',
            [`vote:${voterA}`]: true,
          },
          { id: optB, type: 'poll_option', parent: pollId, label: 'Tacos' },
        ],
      },
    )

    const variables = pageVariables()
    const commentsNode = nodesAt(variables, []).find(
      (node) => node.label === 'Comments: Design Discussion',
    )
    expect(commentsNode?.variable?.handle).toMatchObject({
      kind: 'list',
      block: commentsId,
      in_page: true,
      source: { kind: 'comments', label: 'Design Discussion', block: commentsId },
    })
    expect(commentsNode?.variable?.place).toEqual({ block: commentsId })
    if (commentsNode?.variable?.handle.kind !== 'list') {
      throw new Error('expected comments list handle')
    }
    expect(Object.keys(commentsNode.variable.handle.fields)).toEqual(
      expect.arrayContaining([
        'id',
        'author',
        'body',
        'resolved',
        'reply_to',
        'likes',
        'dislikes',
        'like_count',
        'dislike_count',
        'reactions',
        'reaction_count',
      ]),
    )
    // Soft-deleted comments are excluded from listMembers.
    expect(listMembers(commentsNode.variable.handle)).toHaveLength(1)

    const pollNode = nodesAt(variables, []).find(
      (node) => node.label === 'Poll: Lunch spot?',
    )
    expect(pollNode?.variable?.handle).toMatchObject({
      kind: 'object',
      source: { kind: 'poll', label: 'Lunch spot?', block: pollId },
    })
    expect(pollNode?.variable?.place).toEqual({ block: pollId })

    const pollChildren = nodesAt(variables, ['Poll: Lunch spot?'])
    expect(pollChildren.map((node) => node.label)).toEqual([
      'Closed',
      'Question',
      'Deadline',
      'Total votes',
      'Voter count',
      'Voters',
      'Options',
      'Multiple choice',
    ])
    const closedChild = pollChildren[0]?.variable
    expect(closedChild?.place).toEqual({ block: pollId, field: 'closed' })
    expect(closedChild?.handle).toMatchObject({
      kind: 'property',
      name: 'closed',
      block: pollId,
      type: 'boolean',
      source: { kind: 'poll_field', label: 'Lunch spot? › Closed', block: pollId },
    })

    const expr = pageExpressionValues()
    expect(
      expr.values.find((v) => v.attrs.block === commentsId && !v.attrs.field),
    ).toMatchObject({
      node: 'value',
      type: 'comments',
      attrs: { block: commentsId },
    })
    expect(
      expr.values.find((v) => v.attrs.block === pollId && v.attrs.field === 'closed'),
    ).toMatchObject({
      node: 'value',
      type: 'boolean',
      attrs: { block: pollId, field: 'closed' },
    })
  })
})
