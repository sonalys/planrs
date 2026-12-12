import { beforeEach, describe, expect, it, vi } from 'vitest'
import { newSectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements (DR-0099, FR-MATH-006, FR-EMBED-005): single-record rich blocks
 * (`math`, `embed`) persist normalized configs as one undoable step through
 * the page editor when mounted or via page history otherwise, and reject
 * read-only or invalid writes.
 */

const fake = vi.hoisted(() => ({
  canWrite: true,
  sections: [] as PageSectionEntry[],
  saved: [] as PageSectionEntry[],
  history: [] as Array<{ undo: () => unknown; redo: () => unknown }>,
  touched: 0,
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  requirePageWrite: () => fake.canWrite,
}))

vi.mock('@/lib/app/core/documents.svelte', () => ({
  touchSelectedDocument: () => {
    fake.touched += 1
  },
}))

vi.mock('./pageHistory', () => ({
  pushPageHistory: (entry: { undo: () => unknown; redo: () => unknown }) => {
    fake.history.push(entry)
  },
}))

vi.mock('./pageSections.svelte', () => ({
  findPageSection: (id: string) =>
    fake.sections.find((section) => section.id === id) ?? null,
  savePageSection: async (section: PageSectionEntry) => {
    fake.saved.push(section)
    fake.sections = fake.sections.map((entry) =>
      entry.id === section.id ? section : entry,
    )
    return true
  },
}))

const { setEmbedBlockConfig, setMathBlockConfig } = await import('./richBlocks')

describe('richBlocks', () => {
  beforeEach(() => {
    fake.canWrite = true
    fake.sections = []
    fake.saved = []
    fake.history = []
    fake.touched = 0
  })

  // FR-MATH-006
  it('writes normalized math config with undo/redo', async () => {
    const id = newSectionId()
    fake.sections = [{ id, type: 'math', math: { latex: '' } }]
    const written: PageSectionEntry[] = []
    const okEditor = await setMathBlockConfig(
      id,
      { latex: 'a^2 + b^2 = c^2' },
      () => ({
        writePageBlock: (_id, block) => {
          written.push(block)
          return true
        },
      }),
    )
    expect(okEditor).toBe(true)
    expect(written).toEqual([
      { id, type: 'math', math: { latex: 'a^2 + b^2 = c^2' } },
    ])
    expect(fake.touched).toBe(1)

    const ok = await setMathBlockConfig(id, { latex: 'E = mc^2' }, () => null)
    expect(ok).toBe(true)
    expect(fake.sections[0]?.math).toEqual({ latex: 'E = mc^2' })
    await fake.history[0]?.undo()
    expect(fake.sections[0]?.math).toEqual({ latex: '' })
    await fake.history[0]?.redo()
    expect(fake.sections[0]?.math).toEqual({ latex: 'E = mc^2' })

    // No-op when unchanged and rejected when read-only.
    expect(
      await setMathBlockConfig(id, { latex: 'E = mc^2' }, () => null),
    ).toBe(false)
    fake.canWrite = false
    expect(
      await setMathBlockConfig(id, { latex: 'x' }, () => null),
    ).toBe(false)
  })

  // FR-EMBED-005
  it('writes normalized embed config and rejects invalid non-https configs', async () => {
    const id = newSectionId()
    fake.sections = [{ id, type: 'embed' }]

    expect(
      await setEmbedBlockConfig(
        id,
        { url: 'http://insecure.test', embedUrl: 'http://insecure.test' },
        () => null,
      ),
    ).toBe(false)

    const ok = await setEmbedBlockConfig(
      id,
      {
        url: 'https://youtu.be/dQw4w9WgXcQ',
        embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
        provider: 'youtube',
      },
      () => null,
    )
    expect(ok).toBe(true)
    expect(fake.sections[0]?.embed?.provider).toBe('youtube')
    await fake.history[0]?.undo()
    expect(fake.sections[0]?.embed).toBeUndefined()
  })
})
