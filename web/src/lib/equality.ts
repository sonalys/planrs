/**
 * Structural equality for the JSON-like values stored in documents and
 * properties. Inline editors use it to avoid sending an update when the user
 * committed the value that was already there, including recreated objects
 * whose keys arrive in a different order.
 */
export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    left === null ||
    right === null
  ) {
    return false
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    return (
      left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]))
    )
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  // Missing keys and explicit `undefined` are the same JSON value. Keeping
  // that equivalence avoids spurious writes when editors rebuild objects with
  // optional fields present but unset.
  const keys = Object.keys(leftRecord).filter(
    (key) => leftRecord[key] !== undefined,
  )
  const rightKeys = Object.keys(rightRecord).filter(
    (key) => rightRecord[key] !== undefined,
  )
  if (keys.length !== rightKeys.length) return false
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(rightRecord, key) &&
      sameValue(leftRecord[key], rightRecord[key]),
  )
}
