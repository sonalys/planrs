import type { PageSectionEntry } from '@/lib/models/types'

export type PageFlowRun =
  | {
      kind: 'flow'
      key: string
      /** Page index of the run's first section. */
      pageIndex: number
      sections: PageSectionEntry[]
    }
  | {
      kind: 'section'
      key: string
      /** Page index of the single section. */
      pageIndex: number
      section: PageSectionEntry
    }

/** Text and heading sections can share one rich-text editor. */
function isFlowSection(
  section: PageSectionEntry,
): section is PageSectionEntry & { type: 'text' | 'heading' } {
  return section.type === 'text' || section.type === 'heading'
}

/**
 * Coalesce maximal contiguous runs of text/heading sections. Checklist, table,
 * and view sections stay separate blocks and act as hard selection boundaries.
 */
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

/** All section ids contained in a run, in page order. */
export function pageFlowRunIds(run: PageFlowRun): string[] {
  return run.kind === 'flow'
    ? run.sections.map((section) => section.id)
    : [run.section.id]
}

/** Locate the run that owns a section id. */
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
