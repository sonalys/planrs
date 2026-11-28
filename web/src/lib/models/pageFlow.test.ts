import { describe, expect, it } from 'vitest'
import {
  type PageFlowRun,
  pageFlowRunForSection,
  pageFlowRunIds,
  pageFlowRuns,
} from '@/lib/models/pageFlow'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: neighboring text and heading sections share one rich-text
 * flow editor, while checklists, tables, and views remain separate blocks and
 * break the flow into runs.
 */

let nextId = 0
function section(
  type: PageSectionEntry['type'],
  overrides: Partial<PageSectionEntry> = {},
): PageSectionEntry {
  nextId += 1
  return {
    id: `section-${nextId}` as PageSectionEntry['id'],
    type,
    ...overrides,
  }
}

function ids(runs: PageFlowRun[]): string[] {
  return runs.flatMap((run) =>
    run.kind === 'flow'
      ? run.sections.map((entry) => entry.id)
      : [run.section.id],
  )
}

describe('pageFlowRuns', () => {
  it('coalesces adjacent text and heading sections into one run', () => {
    const sections = [
      section('heading'),
      section('text'),
      section('heading'),
      section('text'),
    ]
    const runs = pageFlowRuns(sections)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.kind).toBe('flow')
    expect(ids(runs)).toEqual(sections.map((entry) => entry.id))
  })

  it('splits runs at checklist, table, and view boundaries', () => {
    const first = section('text')
    const checklist = section('checklist')
    const table = section('table')
    const second = section('heading')
    const view = section('view')
    const third = section('text')
    const runs = pageFlowRuns([first, checklist, table, second, view, third])

    expect(runs.map((run) => run.kind)).toEqual([
      'flow',
      'section',
      'section',
      'flow',
      'section',
      'flow',
    ])
    expect(ids(runs)).toEqual([
      first.id,
      checklist.id,
      table.id,
      second.id,
      view.id,
      third.id,
    ])
  })

  it('keeps a single heading as its own one-section flow', () => {
    const heading = section('heading', { level: 2 })
    const runs = pageFlowRuns([heading])
    expect(runs).toHaveLength(1)
    expect(runs[0]?.kind).toBe('flow')
    if (runs[0]?.kind !== 'flow') throw new Error('expected flow run')
    expect(runs[0].sections.map((entry) => entry.id)).toEqual([heading.id])
    expect(runs[0].pageIndex).toBe(0)
  })

  it('returns no runs for an empty page', () => {
    expect(pageFlowRuns([])).toEqual([])
  })

  it('finds the run that owns a section id', () => {
    const first = section('text')
    const table = section('table')
    const second = section('heading')
    const sections = [first, table, second]
    expect(pageFlowRunForSection(sections, first.id)?.kind).toBe('flow')
    expect(pageFlowRunForSection(sections, table.id)?.kind).toBe('section')
    expect(pageFlowRunForSection(sections, second.id)?.kind).toBe('flow')
    expect(pageFlowRunForSection(sections, 'missing')).toBeNull()
  })

  it('lists run ids in page order', () => {
    const first = section('text')
    const second = section('heading')
    const table = section('table')
    const runs = pageFlowRuns([first, second, table])
    const flow = runs[0]
    const block = runs[1]
    if (!flow || !block) throw new Error('runs missing')
    expect(pageFlowRunIds(flow)).toEqual([first.id, second.id])
    expect(pageFlowRunIds(block)).toEqual([table.id])
  })
})
