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
  /**
   * FR-ACCESS-012: hidden only because the device is offline and knows
   * nothing of the target; resolved again once the connection returns.
   */
  offline?: boolean
}

type ReferencePlace = Pick<
  ReferenceState,
  'sourceSection' | 'targetId' | 'sections' | 'property'
>

/** What a reference points at and from which section, without its position. */
export function referenceIdentity(place: ReferencePlace): string {
  return `${place.sourceSection}|${place.targetId}|${JSON.stringify(place.sections)}|${place.property ?? ''}`
}

/**
 * The resolved references whose key is no longer in use, by identity.
 *
 * A reference key includes the entry's position, so inserting, removing, or
 * reordering an entry gives every entry after it a new key. Looking a re-keyed
 * entry up here lets it keep the values it already resolved instead of showing
 * a loading placeholder until its new subscription answers.
 */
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
