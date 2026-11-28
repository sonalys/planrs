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
}
