/**
 * Where writers hand what the automations their writes triggered did, and
 * what those writes changed (FR-AUTO-015, FR-AUTO-044, FR-AUTO-087). The api
 * layer reports them; the app decides how to tell the member and which
 * automations of other documents to run.
 */

/** An entry inside a block as the core names it: its id. */
interface EntryBlock {
  id: string
}

/**
 * What a device's own write changed in one document (the core's
 * `takeLocalChanges`, DR-0066), each value as it was before the first
 * change (`null`: there was none; FR-AUTO-053).
 */
export interface LocalChanges {
  /** Each property it changed. */
  properties: Record<string, unknown>
  /** Each field of a block of the page it changed, by block, then field. */
  fields: Record<string, Record<string, unknown>>
  /**
   * Each entry whose label in `text:labels` it changed, with the plain text
   * the label showed before (`null`: it had none; DR-0068 5c).
   */
  labels: Record<string, string | null>
  /** The entries each block held before its entries changed, in order. */
  inside: Record<string, EntryBlock[]>
  /**
   * Each block record in `map:blocks` changed on this document, holding the
   * JSON value it had before the first change (`null`: it had none; `DR-0102`).
   */
  blocks?: Record<string, unknown>
  /**
   * The document's automations the change may fire that use another
   * document: the core left them to the device (FR-AUTO-044).
   */
  automations: string[]
}

let runsListener: ((runs: string) => void) | null = null
let changesListener:
  | ((document: string, changes: LocalChanges) => void)
  | null = null

/** Sets who is told of runs; the last one set is told. */
export function onAutomationRuns(next: (runs: string) => void): void {
  runsListener = next
}

/** Hands a writer's runs on; nothing happens before a listener is set. */
export function reportAutomationRuns(runs: string): void {
  if (runs !== '[]') runsListener?.(runs)
}

/** Sets who is told what a device's own write changed. */
export function onLocalChanges(
  next: (document: string, changes: LocalChanges) => void,
): void {
  changesListener = next
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Reads the core's `takeLocalChanges` JSON; `null` when it says nothing changed. */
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

/**
 * Hands on what a write of `document` changed (the JSON of
 * `takeLocalChanges`); nothing happens when it changed nothing.
 */
export function reportLocalChanges(document: string, changes: string): void {
  if (changes === '{}' || !changesListener) return
  const parsed = parseLocalChanges(changes)
  if (parsed) changesListener(document, parsed)
}
