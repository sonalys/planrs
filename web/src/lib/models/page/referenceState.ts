import type { DocumentId } from '@/lib/models/ids'

export interface ReferenceState {
  key: string
  sourceSection: string
  sourceIndex: number | null
  targetId: DocumentId
  sections: string[]
  property: string | null
  status: 'connecting' | 'live' | 'error' | 'closed'
  value?: unknown
  values?: Record<string, unknown>
  present?: boolean
  eventId?: number
  error?: string
  redacted?: boolean

  offline?: boolean
}

type ReferencePlace = Pick<
  ReferenceState,
  'sourceSection' | 'targetId' | 'sections' | 'property'
>

export function referenceIdentity(place: ReferencePlace): string {
  return `${place.sourceSection}|${place.targetId}|${JSON.stringify(place.sections)}|${place.property ?? ''}`
}

export function movedReferences(
  previous: readonly ReferenceState[],
  liveKeys: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): Map<string, ReferenceState> {
  const moved = new Map<string, ReferenceState>()
  for (const state of previous) {
    if (liveKeys.has(state.key) || state.redacted) continue
    moved.set(referenceIdentity(state), state)
  }
  return moved
}
