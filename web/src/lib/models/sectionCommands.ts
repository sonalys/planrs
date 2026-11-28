export const SECTION_COMMANDS = [
  {
    command: 'text',
    type: 'text',
    label: 'Text',
    icon: '¶',
    aliases: 'text paragraph p',
  },
  {
    command: 'heading1',
    type: 'heading',
    level: 1,
    label: 'Heading 1',
    icon: 'H1',
    aliases: 'h1 heading1 heading-1 title',
  },
  {
    command: 'heading2',
    type: 'heading',
    level: 2,
    label: 'Heading 2',
    icon: 'H2',
    aliases: 'h2 heading2 heading-2 subtitle',
  },
  {
    command: 'heading3',
    type: 'heading',
    level: 3,
    label: 'Heading 3',
    icon: 'H3',
    aliases: 'h3 heading3 heading-3',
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
