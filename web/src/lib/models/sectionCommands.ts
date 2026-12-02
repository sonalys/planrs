export const SECTION_COMMANDS = [
  {
    command: 'text',
    type: 'text',
    label: 'Text',
    icon: '¶',
    aliases: 'text paragraph p',
  },
  {
    command: 'checklist',
    type: 'checklist',
    label: 'Checklist',
    icon: '☑',
    aliases: 'checklist todo task',
  },
  {
    command: 'view',
    type: 'view',
    label: 'View',
    icon: '▤',
    aliases: 'view linked table checklist',
  },
  {
    command: 'table',
    type: 'table',
    label: 'Table',
    icon: '▦',
    aliases: 'table grid',
  },
  {
    command: 'canvas',
    type: 'canvas',
    label: 'Canvas',
    icon: '◇',
    aliases: 'canvas whiteboard board draw diagram shapes',
  },
  {
    command: 'image',
    type: 'image',
    label: 'Image',
    icon: '▣',
    aliases: 'image picture photo img upload',
  },
] as const

export type SectionCommand = (typeof SECTION_COMMANDS)[number]
export type SectionCommandId = SectionCommand['command']

export function filterSectionCommands(
  commands: readonly SectionCommand[],
  query: string,
): SectionCommand[] {
  const normalized = query.trim().toLowerCase()
  if (normalized === '') return [...commands]
  // Rank exact ids and aliases above substring matches so `/table` picks
  // Table even though the view command also mentions tables in its aliases.
  const ranked: Array<{ command: SectionCommand; score: number }> = []
  for (const command of commands) {
    const label = command.label.toLowerCase()
    const aliases = command.aliases.toLowerCase().split(/\s+/)
    let score = 0
    if (command.command === normalized) score = 5
    else if (aliases.includes(normalized)) score = 4
    else if (label.startsWith(normalized)) score = 3
    else if (aliases.some((alias) => alias.startsWith(normalized))) score = 2
    else if (`${label} ${command.aliases}`.toLowerCase().includes(normalized)) {
      score = 1
    }
    if (score > 0) ranked.push({ command, score })
  }
  return ranked
    .sort((left, right) => right.score - left.score)
    .map((entry) => entry.command)
}
