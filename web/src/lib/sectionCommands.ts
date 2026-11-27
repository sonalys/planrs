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
  return commands.filter((command) =>
    `${command.label} ${command.aliases}`.toLowerCase().includes(normalized),
  )
}
