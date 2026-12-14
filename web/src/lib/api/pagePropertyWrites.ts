import {
  createProperty,
  propertiesById,
  readsPropertiesById,
  removePropertyById,
  setPropertyValue,
  trimPropertyName,
  type WasmCrdtDocument,
} from './wasm'


const PAGE_KEYS_BY_NAME = new Set(['title', 'source', 'path'])

function oldestCarrying(
  document: WasmCrdtDocument,
  name: string,
): string | undefined {
  const trimmed = trimPropertyName(name)
  return propertiesById(document).find((property) => property.name === trimmed)
    ?.id
}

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
  const trimmed = trimPropertyName(name)
  if (PAGE_KEYS_BY_NAME.has(trimmed)) {
    return document.setProperty(trimmed, JSON.stringify(value))
  }
  const id = oldestCarrying(document, name)
  return id === undefined
    ? createProperty(document, pageId, name, value, now).update
    : setPropertyValue(document, id, value)
}

export function removePageProperty(
  document: WasmCrdtDocument,
  name: string,
): Uint8Array {
  if (!readsPropertiesById(document)) return document.removeProperty(name)
  const trimmed = trimPropertyName(name)
  if (PAGE_KEYS_BY_NAME.has(trimmed)) return document.removeProperty(trimmed)
  const id = oldestCarrying(document, name)
  return id === undefined ? new Uint8Array() : removePropertyById(document, id)
}
