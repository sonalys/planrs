import { describe, expect, it } from 'vitest'
import { SECTION_COMMANDS, filterSectionCommands } from './sectionCommands'

describe('section commands', () => {
  it('lists every command when the query is empty', () => {
    expect(filterSectionCommands(SECTION_COMMANDS, '')).toHaveLength(
      SECTION_COMMANDS.length,
    )
    expect(filterSectionCommands(SECTION_COMMANDS, '   ')).toHaveLength(
      SECTION_COMMANDS.length,
    )
  })

  it('matches labels and aliases case-insensitively', () => {
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'H1').map(
        (command) => command.command,
      ),
    ).toEqual(['heading1'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'todo').map(
        (command) => command.command,
      ),
    ).toEqual(['checklist'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'grid').map(
        (command) => command.command,
      ),
    ).toEqual(['table'])
  })

  it('returns no commands when nothing matches', () => {
    expect(filterSectionCommands(SECTION_COMMANDS, 'nope')).toEqual([])
  })
})
