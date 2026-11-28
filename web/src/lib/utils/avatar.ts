export const COLLAB_COLORS = [
  '#e11d48',
  '#7c3aed',
  '#2563eb',
  '#0d9488',
  '#d97706',
  '#db2777',
  '#4f46e5',
  '#0891b2',
]

export function avatarColor(id: string): string {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  }
  return COLLAB_COLORS[hash % COLLAB_COLORS.length] ?? 'var(--accent)'
}
