export const SECTION_COMMANDS = [
  {
    command: 'text',
    type: 'text',
    label: 'Text',
    icon: '¶',
    description: 'Plain text paragraph',
    aliases: 'text paragraph p',
  },
  {
    command: 'checklist',
    type: 'checklist',
    label: 'Checklist',
    icon: '☑',
    description: 'Interactive to-do list',
    aliases: 'checklist todo task',
  },
  {
    command: 'view',
    type: 'view',
    label: 'View',
    icon: '▤',
    description:
      'Live block from another page (checklist, table, text, canvas, map)',
    aliases: 'view linked table checklist canvas map',
  },
  {
    command: 'table',
    type: 'table',
    label: 'Table',
    icon: '▦',
    description: 'Structured rows and columns',
    aliases: 'table grid',
  },
  {
    command: 'canvas',
    type: 'canvas',
    label: 'Canvas',
    icon: '◇',
    description: 'Freeform whiteboard for diagrams and shapes',
    aliases: 'canvas whiteboard board draw diagram shapes',
  },
  {
    command: 'image',
    type: 'image',
    label: 'Image',
    icon: '▣',
    description: 'Upload or embed a picture',
    aliases: 'image picture photo img upload',
  },
  {
    command: 'poll',
    type: 'poll',
    label: 'Poll',
    icon: '▥',
    description: 'Voting poll with live results',
    aliases: 'poll vote survey question choices',
  },
  {
    command: 'map',
    type: 'map',
    label: 'Map',
    icon: '⌖',
    description: 'Interactive map with pins and links',
    aliases: 'map location pin coordinates osm place',
  },
  {
    command: 'file',
    type: 'file',
    label: 'File',
    icon: '❏',
    description: 'Attach and download any file',
    aliases: 'file attachment upload pdf document download',
  },
  {
    command: 'math',
    type: 'math',
    label: 'Math',
    icon: '∑',
    description: 'Display LaTeX formula or equation',
    aliases: 'math latex equation formula katex tex',
  },
  {
    command: 'link',
    type: 'link',
    label: 'Link',
    icon: '↗',
    description: 'Link or bookmark card with display options',
    aliases: 'link bookmark url card preview',
  },
  {
    command: 'embed',
    type: 'embed',
    label: 'Embed',
    icon: '<>',
    description: 'Sandboxed HTTPS video, design, or web embed',
    aliases: 'embed iframe youtube vimeo loom codepen figma video',
  },
  {
    command: 'comments',
    type: 'comments',
    label: 'Comments',
    icon: '◫',
    description: 'Embedded discussion and comment thread',
    aliases: 'comments comment discussion thread feedback notes',
  },
  {
    command: 'recurring',
    type: 'recurring',
    label: 'Recurring tasks',
    icon: '↻',
    description: 'Scheduled tasks with rotation and history',
    aliases: 'recurring routine chores habit schedule tasks repeat',
  },
  {
    command: 'h1',
    type: 'format',
    label: 'Heading 1',
    icon: 'H1',
    description: 'Large section heading',
    aliases: 'h1 heading1 title heading',
  },
  {
    command: 'h2',
    type: 'format',
    label: 'Heading 2',
    icon: 'H2',
    description: 'Medium section heading',
    aliases: 'h2 heading2 subtitle heading',
  },
  {
    command: 'h3',
    type: 'format',
    label: 'Heading 3',
    icon: 'H3',
    description: 'Small section heading',
    aliases: 'h3 heading3 heading',
  },
  {
    command: 'bullet-list',
    type: 'format',
    label: 'Bullet list',
    icon: '•≡',
    description: 'Unordered bulleted list',
    aliases: 'bullet ul list unordered',
  },
  {
    command: 'numbered-list',
    type: 'format',
    label: 'Numbered list',
    icon: '1≡',
    description: 'Ordered numbered list',
    aliases: 'numbered ordered ol list',
  },
  {
    command: 'quote',
    type: 'format',
    label: 'Quote',
    icon: '❝',
    description: 'Indented quotation or callout',
    aliases: 'quote blockquote callout',
  },
  {
    command: 'code-block',
    type: 'format',
    label: 'Code block',
    icon: '{}',
    description: 'Monospace code snippet',
    aliases: 'code codeblock pre snippet',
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
