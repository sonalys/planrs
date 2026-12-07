// FR-ASSISTIVE-013: every swatch keeps at least 4.5:1 contrast with white
// initials on avatar badges in both color schemes.
export const COLLAB_COLORS = [
  '#be123c',
  '#6d28d9',
  '#1d4ed8',
  '#0f766e',
  '#b45309',
  '#be185d',
  '#4338ca',
  '#0e7490',
]

export function avatarColor(id: string): string {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  }
  return COLLAB_COLORS[hash % COLLAB_COLORS.length] ?? 'var(--accent)'
}
