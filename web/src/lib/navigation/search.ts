import { fuzzyScore as scoreCandidate } from '@/lib/models/workspace/globalSearch'

export function fuzzyScore(field: string, query: string): number | null {
  if (query.trim() === '' || field.trim() === '') return null
  return scoreCandidate(query, field)
}
