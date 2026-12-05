import {
  createProperty,
  propertiesById,
  readsPropertiesById,
  removePropertyById,
  setPropertyValue,
  trimPropertyName,
  type WasmCrdtDocument,
} from './wasm'

/*
 * DR-0068 6a-3b: every writer of a page's property by name goes through
 * these two functions. A document that reads its properties by name, every
 * document until the loaders declare pages (6a-3c), is written by name as
 * before. A declared page's user property is written by id, as an
 * automation writes it (FR-PROP-094): the name resolves to the oldest
 * property carrying it, whose value is set or which is removed; a value for
 * a name no property shows creates one. The keys a declared page keeps by
 * name (`title`, `source`, `path`) are written by name there too.
 *
 * A rename is still a removal and a create here (the panel writes the
 * whole map, `writePageProperties`), which on a declared page drops the
 * property's id; package 6a-3c moves the panel's rename to
 * `renameProperty`, which keeps it (FR-PROP-088).
 */

/** The keys a declared page still writes by name (FR-PROP-091). */
const PAGE_KEYS_BY_NAME = new Set(['title', 'source', 'path'])

/** The id of the oldest property the page shows under `name`. */
function oldestCarrying(
  document: WasmCrdtDocument,
  name: string,
): string | undefined {
  const trimmed = trimPropertyName(name)
  return propertiesById(document).find((property) => property.name === trimmed)
    ?.id
}

/**
 * Writes `value` to the property `name` of the page `pageId`, held by
 * `document`; the update. Created at `now` when a declared page shows no
 * property under `name`.
 */
export function writePageProperty(
  document: WasmCrdtDocument,
  pageId: string,
  name: string,
  value: unknown,
  now: number = Date.now(),
): Uint8Array {
  if (!readsPropertiesById(document)) {
    return document.setProperty(name, JSON.stringify(value))
  }
  // A system key, padded or not, is that key, written by name.
  const trimmed = trimPropertyName(name)
  if (PAGE_KEYS_BY_NAME.has(trimmed)) {
    return document.setProperty(trimmed, JSON.stringify(value))
  }
  const id = oldestCarrying(document, name)
  return id === undefined
    ? createProperty(document, pageId, name, value, now).update
    : setPropertyValue(document, id, value)
}

/**
 * Writes a table row's properties, which it keeps by name (FR-PROP-101),
 * to the new row's page `document`; the updates that wrote something.
 * `source` is written first, in a statement of its own, so the row is
 * never a page without one, which a declared page would read by id and
 * refuse to write by name: `Object.entries` lists integer-like keys first,
 * so a column named `2024` would otherwise come before it.
 */
export function writeTableRowProperties(
  document: WasmCrdtDocument,
  properties: Record<string, unknown> & { source: string },
): Uint8Array[] {
  const updates = [
    document.setProperty('source', JSON.stringify(properties.source)),
  ]
  for (const [name, value] of Object.entries(properties)) {
    if (name === 'source') continue
    updates.push(document.setProperty(name, JSON.stringify(value)))
  }
  return updates.filter((update) => update.length > 0)
}

/**
 * Removes the property `name` of the page `document` holds; the update,
 * empty when a declared page shows no property under `name`.
 */
export function removePageProperty(
  document: WasmCrdtDocument,
  name: string,
): Uint8Array {
  if (!readsPropertiesById(document)) return document.removeProperty(name)
  const trimmed = trimPropertyName(name)
  if (PAGE_KEYS_BY_NAME.has(trimmed)) return document.removeProperty(trimmed)
  const id = oldestCarrying(document, name)
  return id === undefined
    ? new Uint8Array()
    : removePropertyById(document, id)
}
