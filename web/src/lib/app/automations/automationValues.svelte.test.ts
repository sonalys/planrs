import { describe, expect, it } from 'vitest'
import type { PageVariable } from '@/lib/models/automations/automations'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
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

function openPage(
  blocks: PageSectionEntry[],
  inside: Record<string, CoreBlock[]> = {},
): DocumentId {
  const pageId = newDocumentId()
  routingState.selectedId = pageId
  pagePropertiesState.pageProperties = {}
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks,
    inside,
  }
  pageSectionsState.pageSections = blocks
  return pageId
}

function nodesAt(
  variables: readonly PageVariable[],
  trail: readonly string[],
): ValueNode[] {
  let nodes = valueTree(variables).children
  for (const step of trail)
    nodes = nodes.find((node) => node.label === step)?.children ?? []
  return nodes
}

describe('the page values an automation may use', () => {
  it('offers every value inside a dictionary, at any depth', () => {
    pageSectionsState.pageSections = []
    pagePropertiesState.pageProperties = {
      Meta: {
        type: 'dict',
        value: {
          stage: 'beta',
          owner: {
            type: 'dict',
            value: { email: { type: 'string', value: 'a@x' } },
          },
        },
      },
    }
    const variables = pageVariables()
    const meta = variables.find((variable) => variable.label === 'Meta')
    expect(meta?.handle).toMatchObject({
      kind: 'property',
      name: 'Meta',
      type: 'dict',
    })
    const email = variables.find(
      (variable) => variable.label === 'Meta › owner › email',
    )
    expect(email?.path).toEqual(['Properties', 'Meta', 'owner'])
    expect(email?.handle).toEqual({
      kind: 'property',
      name: 'Meta',
      type: 'string',
      path: ['owner', 'email'],
      source: { kind: 'property', label: 'Meta › owner › email' },
    })
    const metaNode = nodesAt(variables, ['Properties']).find(
      (node) => node.label === 'Meta',
    )
    expect(metaNode?.variable).toBe(meta)
    expect(metaNode?.value).toBeUndefined()
    expect(
      nodesAt(variables, ['Properties', 'Meta']).map((node) => [
        node.label,
        node.children.length,
        node.value,
      ]),
    ).toEqual([
      ['stage', 0, 'beta'],
      ['owner', 1, undefined],
    ])
    expect(
      nodesAt(variables, ['Properties', 'Meta', 'owner'])[0],
    ).toMatchObject({ label: 'email', value: 'a@x' })
    const stored = pagePropertiesState.pageProperties.Meta as {
      value: Record<string, unknown>
    }
    expect(meta?.drawn).toEqual({ value: stored })
    expect(
      variables.find((variable) => variable.label === 'Meta › stage')?.drawn,
    ).toEqual({
      value: { type: 'dict', value: stored.value },
      key: 'stage',
    })
    expect(email?.drawn).toEqual({
      value: {
        type: 'dict',
        value: { email: { type: 'string', value: 'a@x' } },
      },
      key: 'email',
    })
    expect(
      variables.find((variable) => variable.label === 'Title')?.place,
    ).toBeUndefined()
  })
  it('draws an untyped dictionary as a dictionary', () => {
    pageSectionsState.pageSections = []
    pagePropertiesState.pageProperties = {
      Info: { city: 'Porto', zip: '4000' },
    }
    const variables = pageVariables()
    const info = variables.find((variable) => variable.label === 'Info')
    expect(info?.handle).toMatchObject({ type: 'dict' })
    expect(info?.drawn).toEqual({
      value: { type: 'dict', value: { city: 'Porto', zip: '4000' } },
    })
    expect(
      variables.find((variable) => variable.label === 'Info › city')?.drawn,
    ).toEqual({
      value: { type: 'dict', value: { city: 'Porto', zip: '4000' } },
      key: 'city',
    })
  })
  it('offers a row whole above its cells, and what lies inside a cell', () => {
    const tableId = newSectionId()
    const row = newRowId()
    const [titleCol, contactCol, tagsCol] = [
      newColumnId(),
      newColumnId(),
      newColumnId(),
    ]
    const foreignId = newSectionId()
    openPage([{ id: tableId, type: 'table' }], {
      [tableId]: [
        {
          id: titleCol,
          type: 'column',
          parent: tableId,
          name: 'Name',
          columnType: 'string',
        },
        {
          id: contactCol,
          type: 'column',
          parent: tableId,
          name: 'Contact',
          columnType: 'dict',
        },
        {
          id: tagsCol,
          type: 'column',
          parent: tableId,
          name: 'Tags',
          columnType: 'list',
        },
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
    expect(
      cells.map((node) => [node.label, node.children.length, node.value]),
    ).toEqual([
      ['Name', 0, 'Write spec'],
      ['Contact', 1, undefined],
      ['Tags', 0, '["ops"]'],
    ])
    expect(cells[1].variable?.handle).toEqual({
      kind: 'property',
      block: row,
      name: contactCol,
      type: 'dict',
      typed: true,
      source: {
        kind: 'cell',
        label: 'Table 1 › Row 1 › Contact',
        block: tableId,
      },
    })
    const top = nodesAt(variables, []).find(
      (node) => node.label === 'Table: Table 1',
    )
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
        tags: {
          name: tagsCol,
          block: row,
          type: 'list',
          item_type: 'string',
          typed: true,
        },
      },
    ])
    expect(listMembers({ ...handle, block: 'no-such-block' })).toBeNull()
    const added = newColumnId()
    pageDocumentState.snapshot.inside?.[tableId]?.push({
      id: added,
      type: 'column',
      parent: tableId,
      name: 'Owner',
      columnType: 'string',
    })
    expect(Object.keys(listMembers(handle)?.[0] ?? {})).toEqual([
      'name',
      'contact',
      'tags',
    ])

    const [city] = nodesAt(variables, ['Table: Table 1', 'Row 1', 'Contact'])
    expect(city.value).toBe('Porto')
    expect(top?.variable?.place).toEqual({ block: tableId })
    expect(table[0].variable?.place).toEqual({ block: tableId, row })
    expect(cells[1].variable?.place).toEqual({
      block: tableId,
      row,
      column: contactCol,
    })
    expect(pageBlock(tableId)).toEqual({
      pageId: routingState.selectedId,
      block: { id: tableId, type: 'table' },
      inside: pageDocumentState.snapshot.inside?.[tableId],
    })
    expect(cells[0].variable?.drawn).toEqual({
      value: { type: 'string', value: 'Write spec' },
    })
    expect(cells[1].variable?.drawn).toEqual({
      value: { type: 'dict', value: { city: 'Porto' } },
    })
    expect(city.variable?.drawn).toEqual({
      value: { type: 'dict', value: { city: 'Porto' } },
      key: 'city',
    })
    expect(city.variable?.place).toEqual({
      block: tableId,
      row,
      column: contactCol,
    })
    expect(city.variable?.handle).toEqual({
      kind: 'property',
      block: row,
      name: contactCol,
      path: ['city'],
      type: 'string',
      typed: true,
      source: {
        kind: 'cell',
        label: 'Table 1 › Row 1 › Contact › city',
        block: tableId,
      },
    })
  })
  it('offers a 0-row table with columns whole and exposes its columns to ExpressionValues', () => {
    const tableId = newSectionId()
    const [amountCol, unnamedCol] = [newColumnId(), newColumnId()]
    openPage(
      [
        {
          id: newSectionId(),
          type: 'heading',
          level: 2,
          value: '<p>Budget</p>',
        },
        { id: tableId, type: 'table' },
      ],
      {
        [tableId]: [
          {
            id: amountCol,
            type: 'column',
            parent: tableId,
            name: 'Amount',
            columnType: 'integer',
          },
          {
            id: unnamedCol,
            type: 'column',
            parent: tableId,
            name: '',
            columnType: 'string',
          },
        ],
      },
    )
    const variables = pageVariables()
    const top = nodesAt(variables, []).find(
      (node) => node.label === 'Table: Budget',
    )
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
    expect(
      expr.values.find((entry) => entry.attrs.block === tableId),
    ).toMatchObject({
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
  it('ignores legacy block.table when inside holds no column blocks', () => {
    const tableId = newSectionId()
    openPage([
      {
        id: tableId,
        type: 'table',
        table: {
          columns: [{ id: newColumnId(), name: 'Legacy', type: 'string' }],
          rows: [],
        },
      } as unknown as PageSectionEntry,
    ])
    expect(
      pageVariables().filter((variable) => variable.handle.kind === 'list'),
    ).toEqual([])
  })
  it('offers a checklist of the page as fields of its entry blocks', () => {
    const [checklist, own, pointing] = [
      newSectionId(),
      newSectionId(),
      newSectionId(),
    ]
    const pointed = newDocumentId()
    openPage([{ id: checklist, type: 'checklist' }], {
      [checklist]: [
        {
          id: own,
          type: 'entry',
          parent: checklist,
          checked: true,
          label: '<p>Write <b>spec</b></p>',
        },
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
    const top = nodesAt(variables, []).find(
      (node) => node.label === 'Checklist: Checklist 1',
    )
    expect(top?.variable?.handle).toEqual({
      kind: 'list',
      block: checklist,
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
      source: {
        kind: 'checklist',
        label: 'Checklist 1',
        block: checklist,
        fields: { checked: 'checked', label: 'label' },
      },
    })
    expect(top?.variable?.description).toBe(
      'Checklist · []{ checked: boolean, label: text }',
    )
    const entries = nodesAt(variables, ['Checklist: Checklist 1'])
    expect(
      entries.map((node) => [node.label, node.hint, node.children.length]),
    ).toEqual([
      ['Entry 1', 'Write spec', 2],
      ['Entry 2', 'Own', 2],
    ])
    expect(entries[0].variable?.handle).toMatchObject({
      kind: 'object',
      fields: {
        checked: { name: 'checked', block: own, type: 'boolean' },
        label: { name: 'label', block: own, type: 'string' },
      },
      source: {
        kind: 'entry',
        label: 'Checklist 1 › Entry 1',
        block: checklist,
      },
    })
    expect(entries[1].variable?.handle).toMatchObject({
      kind: 'object',
      fields: {
        checked: { name: 'checked', block: pointing, type: 'boolean' },
        label: { name: 'label', block: pointing, type: 'string' },
      },
    })
    const [checkedField, labelField] = nodesAt(variables, [
      'Checklist: Checklist 1',
      'Entry 1',
    ])
    expect([checkedField.value, labelField.value]).toEqual([
      'true',
      'Write spec',
    ])
    expect(
      nodesAt(variables, ['Checklist: Checklist 1', 'Entry 2']).map(
        (node) => node.value,
      ),
    ).toEqual(['false', 'Own'])
    expect(checkedField.variable?.handle).toEqual({
      kind: 'property',
      name: 'checked',
      block: own,
      type: 'boolean',
      source: {
        kind: 'entry',
        label: 'Checklist 1 › Entry 1 › checked',
        block: checklist,
      },
    })
    expect(top?.variable?.place).toEqual({ block: checklist })
    expect(entries[0].variable?.place).toEqual({ block: checklist, entry: own })
    expect(entries[1].variable?.place).toEqual({
      block: checklist,
      entry: pointing,
    })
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
      nodesAt(variables, ['Checklist: Checklist 1', 'Entry 2'])[0].variable
        ?.key,
    )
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
  it('offers an empty checklist of the page whole', () => {
    const checklist = newSectionId()
    openPage([{ id: checklist, type: 'checklist' }])
    const lists = pageVariables().filter(
      (variable) => variable.handle.kind === 'list',
    )
    expect(lists.map((variable) => variable.handle)).toMatchObject([
      { block: checklist, in_page: true },
    ])
  })
  it('offers nothing for a view of a checklist', () => {
    const [checklist, entry, view] = [
      newSectionId(),
      newSectionId(),
      newSectionId(),
    ]
    openPage(
      [
        { id: checklist, type: 'checklist' },
        {
          id: view,
          type: 'view',
          view: { $ref: newDocumentId(), block: newSectionId() },
        },
      ],
      {
        [checklist]: [
          {
            id: entry,
            type: 'entry',
            parent: checklist,
            checked: false,
            label: 'Draft',
          },
        ],
      },
    )
    const variables = pageVariables()
    const blocks = variables.flatMap(({ handle }) => [
      handle.source?.block,
      ...(handle.kind === 'list' ? [handle.block] : []),
    ])
    expect(blocks).toContain(checklist)
    expect(blocks).not.toContain(view)
    expect(
      variables.map((variable) => variable.path[0] ?? variable.name),
    ).toEqual([
      'Properties',
      'Checklist: Checklist 1',
      'Checklist: Checklist 1',
      'Checklist: Checklist 1',
      'Checklist: Checklist 1',
    ])
  })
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
          {
            id: commentId,
            type: 'comment',
            parent: commentsId,
            body: 'Looks good',
          },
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
      source: {
        kind: 'comments',
        label: 'Design Discussion',
        block: commentsId,
      },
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
      source: {
        kind: 'poll_field',
        label: 'Lunch spot? › Closed',
        block: pollId,
      },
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
      expr.values.find(
        (v) => v.attrs.block === pollId && v.attrs.field === 'closed',
      ),
    ).toMatchObject({
      node: 'value',
      type: 'boolean',
      attrs: { block: pollId, field: 'closed' },
    })
  })

  it('exposes recurring blocks, child tasks, and live task state fields as variables', () => {
    const recurringId = newSectionId()
    const taskId = newSectionId()
    const compId = newSectionId()
    const aliceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const bobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    openPage(
      [
        {
          id: recurringId,
          type: 'recurring',
          recurring: { title: 'Cat Care' },
        },
      ],
      {
        [recurringId]: [
          {
            id: taskId,
            type: 'recurring_task',
            parent: recurringId,
            title: 'Clean cat bowl',
            schedule: { every_minutes: 60 },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            poolMode: 'include',
            assignees: [aliceId, bobId],
            rotateAfter: 1,
            rotationSeed: 1,
            createdAt: '2026-12-15T08:00:00.000Z',
          },
        ],
        [taskId]: [
          {
            id: compId,
            type: 'recurring_completion',
            parent: taskId,
            count: 1,
            completedBy: aliceId,
            completedAt: '2026-12-15T09:05:00.000Z',
            scheduledFor: '2026-12-15T09:00:00.000Z',
          },
        ],
      },
    )

    const variables = pageVariables()
    const recurringNode = nodesAt(variables, []).find(
      (node) => node.label === 'Recurring tasks: Cat Care',
    )
    expect(recurringNode?.variable?.handle).toMatchObject({
      kind: 'list',
      block: recurringId,
      in_page: true,
      source: {
        kind: 'recurring',
        label: 'Cat Care',
        block: recurringId,
      },
    })
    expect(recurringNode?.variable?.place).toEqual({ block: recurringId })
    if (recurringNode?.variable?.handle.kind !== 'list') {
      throw new Error('expected recurring list handle')
    }
    expect(listMembers(recurringNode.variable.handle)).toHaveLength(1)

    const taskNodes = nodesAt(variables, ['Recurring tasks: Cat Care'])
    expect(taskNodes.map((n) => n.label)).toEqual(['Clean cat bowl'])
    expect(taskNodes[0]?.variable?.handle).toMatchObject({
      kind: 'object',
      source: {
        kind: 'recurring_task',
        label: 'Cat Care › Clean cat bowl',
        block: taskId,
      },
    })
    expect(taskNodes[0]?.variable?.place).toEqual({
      block: recurringId,
      entry: taskId,
    })

    const taskFieldNodes = nodesAt(variables, [
      'Recurring tasks: Cat Care',
      'Clean cat bowl',
    ])
    const assigneeField = taskFieldNodes.find((n) => n.label === 'Assignee')
    expect(assigneeField?.variable?.value).toBe(bobId)
    expect(assigneeField?.variable?.place).toEqual({
      block: recurringId,
      entry: taskId,
      field: 'assignee',
    })
    const completedCountField = taskFieldNodes.find(
      (n) => n.label === 'Completed count',
    )
    expect(completedCountField?.variable?.value).toBe('1')
    const historyField = taskFieldNodes.find((n) => n.label === 'History')
    expect(historyField?.variable?.value).toBe('1 completion')
    expect(historyField?.variable?.place).toEqual({
      block: recurringId,
      entry: taskId,
      field: 'history',
    })
    const scheduleField = taskFieldNodes.find((n) => n.label === 'Schedule')
    expect(scheduleField?.variable?.value).toBe('every 60m')
    const assigneesField = taskFieldNodes.find((n) => n.label === 'Assignees')
    expect(assigneesField?.variable?.value).toBe('2 members')
    const poolModeField = taskFieldNodes.find((n) => n.label === 'Pool mode')
    expect(poolModeField?.variable?.value).toBe('include')

    const expr = pageExpressionValues()
    expect(
      expr.values.find((v) => v.attrs.block === recurringId && !v.attrs.field),
    ).toMatchObject({
      node: 'value',
      type: 'recurring',
      attrs: { block: recurringId },
    })
    expect(
      expr.values.find((v) => v.attrs.block === taskId && !v.attrs.field),
    ).toMatchObject({
      node: 'value',
      type: 'recurring_task',
      attrs: { block: taskId },
    })
    expect(
      expr.values.find(
        (v) => v.attrs.block === taskId && v.attrs.field === 'assignee',
      ),
    ).toMatchObject({
      node: 'value',
      type: 'user',
      attrs: { block: taskId, field: 'assignee' },
    })
    expect(
      expr.values.find(
        (v) => v.attrs.block === taskId && v.attrs.field === 'history',
      ),
    ).toMatchObject({
      node: 'value',
      type: 'list',
      attrs: { block: taskId, field: 'history' },
    })
  })
})
