import { describe, expect, it } from 'vitest'
import { filterSectionCommands, SECTION_COMMANDS } from './sectionCommands'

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
      filterSectionCommands(SECTION_COMMANDS, 'paragraph').map(
        (command) => command.command,
      ),
    ).toEqual(['text'])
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
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'whiteboard').map(
        (command) => command.command,
      ),
    ).toEqual(['canvas'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'vote').map(
        (command) => command.command,
      ),
    ).toEqual(['poll'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'coordinates').map(
        (command) => command.command,
      ),
    ).toEqual(['map'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'attachment').map(
        (command) => command.command,
      ),
    ).toEqual(['file'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'latex').map(
        (command) => command.command,
      ),
    ).toEqual(['math'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'youtube').map(
        (command) => command.command,
      ),
    ).toEqual(['embed'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'discussion').map(
        (command) => command.command,
      ),
    ).toEqual(['comments'])
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'chores').map(
        (command) => command.command,
      ),
    ).toEqual(['recurring'])
  })

  it('prefers the exact command over an alias that mentions it', () => {
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'table').map(
        (command) => command.command,
      )[0],
    ).toBe('table')
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'checklist').map(
        (command) => command.command,
      )[0],
    ).toBe('checklist')
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'view').map(
        (command) => command.command,
      )[0],
    ).toBe('view')
  })

  it('returns no commands when nothing matches', () => {
    expect(filterSectionCommands(SECTION_COMMANDS, 'nope')).toEqual([])
  })
  it('provides concise descriptions and includes text formatting commands', () => {
    for (const command of SECTION_COMMANDS) {
      expect(command.description.trim().length).toBeGreaterThan(0)
    }
    const view = SECTION_COMMANDS.find((command) => command.command === 'view')
    expect(view?.description.toLowerCase()).toContain('live block')
    expect(view?.description.toLowerCase()).toContain('checklist')
    expect(view?.description.toLowerCase()).toContain('table')

    expect(
      filterSectionCommands(SECTION_COMMANDS, 'h2').map(
        (command) => command.command,
      ),
    ).toContain('h2')
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'bullet').map(
        (command) => command.command,
      ),
    ).toContain('bullet-list')
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'numbered').map(
        (command) => command.command,
      ),
    ).toContain('numbered-list')
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'quote').map(
        (command) => command.command,
      ),
    ).toContain('quote')
    expect(
      filterSectionCommands(SECTION_COMMANDS, 'code').map(
        (command) => command.command,
      ),
    ).toContain('code-block')
  })
})
