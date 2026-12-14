import type { PageSectionEntry } from '@/lib/models/types'

export type PageFlowRun =
  | {
      kind: 'flow'
      key: string

      pageIndex: number
      sections: PageSectionEntry[]
    }
  | {
      kind: 'section'
      key: string

      pageIndex: number
      section: PageSectionEntry
    }

function isFlowSection(
  section: PageSectionEntry,
): section is PageSectionEntry & { type: 'text' | 'heading' } {
  return section.type === 'text' || section.type === 'heading'
}

export function pageFlowRuns(
  sections: readonly PageSectionEntry[],
): PageFlowRun[] {
  const runs: PageFlowRun[] = []
  let pending: PageSectionEntry[] = []
  let pendingIndex = 0

  const flush = (): void => {
    if (pending.length === 0) return
    const first = pending[0]
    if (!first) return
    runs.push({
      kind: 'flow',
      key: `flow:${first.id}`,
      pageIndex: pendingIndex,
      sections: pending,
    })
    pending = []
  }

  sections.forEach((section, index) => {
    if (isFlowSection(section)) {
      if (pending.length === 0) pendingIndex = index
      pending.push(section)
      return
    }
    flush()
    runs.push({
      kind: 'section',
      key: `section:${section.id}`,
      pageIndex: index,
      section,
    })
  })
  flush()
  return runs
}

export function pageFlowRunIds(run: PageFlowRun): string[] {
  return run.kind === 'flow'
    ? run.sections.map((section) => section.id)
    : [run.section.id]
}

export function pageFlowRunForSection(
  sections: readonly PageSectionEntry[],
  id: string,
): PageFlowRun | null {
  return (
    pageFlowRuns(sections).find((run) =>
      run.kind === 'flow'
        ? run.sections.some((section) => section.id === id)
        : run.section.id === id,
    ) ?? null
  )
}
