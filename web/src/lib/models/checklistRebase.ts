import type { ReferenceAnnotation } from './types'

/**
 * DR-0051: a checklist change computed from the list on screen (`base`),
 * applied to the list the device's replica holds now (`current`). The two
 * differ when the replica has entries the screen does not show yet: one
 * written a moment ago and still on its way to the screen, or one a
 * collaborator added. Writing `wanted` as it is would remove them.
 *
 * - Entries in `wanted` keep its order and indents.
 * - An entry `wanted` dropped from `base` stays dropped.
 * - An entry removed from `current` since `base` stays removed, unless the
 *   change adds it (an undo putting an entry back).
 * - An entry only `current` has is kept, after the entry it follows there.
 */
export function rebaseChecklistList(
  base: readonly ReferenceAnnotation[],
  wanted: readonly ReferenceAnnotation[],
  current: readonly ReferenceAnnotation[],
): ReferenceAnnotation[] {
  const inBase = new Set(base.map((entry) => entry.$ref))
  const inWanted = new Set(wanted.map((entry) => entry.$ref))
  const inCurrent = new Set(current.map((entry) => entry.$ref))
  const result = wanted.filter(
    (entry) => inCurrent.has(entry.$ref) || !inBase.has(entry.$ref),
  )
  current.forEach((entry, index) => {
    if (inBase.has(entry.$ref) || inWanted.has(entry.$ref)) return
    // Place it after the nearest entry before it that the result holds.
    let at = 0
    for (let before = index - 1; before >= 0; before -= 1) {
      const anchor = current[before]?.$ref
      const position = result.findIndex((kept) => kept.$ref === anchor)
      if (position >= 0) {
        at = position + 1
        break
      }
    }
    result.splice(at, 0, entry)
  })
  return result
}
