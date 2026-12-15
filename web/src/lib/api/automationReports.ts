interface EntryBlock {
  id: string
}

export interface LocalChanges {
  properties: Record<string, unknown>

  fields: Record<string, Record<string, unknown>>

  labels: Record<string, string | null>

  inside: Record<string, EntryBlock[]>

  blocks?: Record<string, unknown>

  automations: string[]
}

let runsListener: ((documentId: string, runs: string) => void) | null = null
let changesListener:
  | ((document: string, changes: LocalChanges) => void)
  | null = null

export function onAutomationRuns(
  next: (documentId: string, runs: string) => void,
): void {
  runsListener = next
}

export function reportAutomationRuns(documentId: string, runs: string): void {
  if (runs !== '[]') runsListener?.(documentId, runs)
}

export function onLocalChanges(
  next: (document: string, changes: LocalChanges) => void,
): void {
  changesListener = next
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseLocalChanges(json: string): LocalChanges | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const stored = parsed
  const read = (key: string): unknown =>
    Object.hasOwn(stored, key) ? stored[key] : undefined
  const storedProperties = read('properties')
  const properties = isRecord(storedProperties) ? storedProperties : {}
  const fields: LocalChanges['fields'] = {}
  const storedFields = read('fields')
  if (isRecord(storedFields)) {
    for (const [block, values] of Object.entries(storedFields))
      if (isRecord(values)) fields[block] = values
  }
  const labels: LocalChanges['labels'] = {}
  const storedLabels = read('labels')
  if (isRecord(storedLabels)) {
    for (const [entry, text] of Object.entries(storedLabels))
      if (typeof text === 'string' || text === null) labels[entry] = text
  }
  const inside: LocalChanges['inside'] = {}
  const storedInside = read('inside')
  if (isRecord(storedInside)) {
    for (const [block, entries] of Object.entries(storedInside)) {
      if (!Array.isArray(entries)) continue
      inside[block] = entries.filter(
        (entry): entry is EntryBlock =>
          isRecord(entry) && typeof entry.id === 'string',
      )
    }
  }
  const blocks: Record<string, unknown> = {}
  const storedBlocks = read('blocks')
  if (isRecord(storedBlocks)) {
    for (const [blockId, before] of Object.entries(storedBlocks)) {
      blocks[blockId] = before
    }
  }
  const storedAutomations = read('automations')
  const automations = Array.isArray(storedAutomations)
    ? storedAutomations.filter((id): id is string => typeof id === 'string')
    : []
  const changes: LocalChanges = {
    properties,
    fields,
    labels,
    inside,
    ...(Object.keys(blocks).length > 0 ? { blocks } : {}),
    automations,
  }
  const empty = [properties, fields, labels, inside, blocks].every(
    (map) => Object.keys(map).length === 0,
  )
  return empty && automations.length === 0 ? null : changes
}

export function reportLocalChanges(document: string, changes: string): void {
  if (changes === '{}' || !changesListener) return
  const parsed = parseLocalChanges(changes)
  if (parsed) changesListener(document, parsed)
}
