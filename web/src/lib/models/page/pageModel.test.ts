import { describe, expect, it } from 'vitest'
import {
  leadingEmoji,
  setTitleEmoji,
  splitTitleEmoji,
  stripLeadingEmoji,
} from './pageModel'

describe('pageModel emoji segmentation', () => {
  it('splits complex emoji graphemes from titles without corruption or fabrication', () => {
    const cases: Array<
      [string, { emoji: string | null; separator: string; text: string }]
    > = [
      [
        '🧑‍🚀 Launch plan',
        { emoji: '🧑‍🚀', separator: ' ', text: 'Launch plan' },
      ],
      [
        '👨‍👩‍👧‍👦 Team roster',
        { emoji: '👨‍👩‍👧‍👦', separator: ' ', text: 'Team roster' },
      ],
      ['🇺🇸 US launch', { emoji: '🇺🇸', separator: ' ', text: 'US launch' }],
      ['🏴󠁧󠁢󠁥󠁮󠁧󠁿 London trip', { emoji: '🏴󠁧󠁢󠁥󠁮󠁧󠁿', separator: ' ', text: 'London trip' }],
      ['👍🏽 Approved', { emoji: '👍🏽', separator: ' ', text: 'Approved' }],
      [
        '👩🏽‍✈️ Flight deck',
        { emoji: '👩🏽‍✈️', separator: ' ', text: 'Flight deck' },
      ],
      ['☺️ Welcome', { emoji: '☺️', separator: ' ', text: 'Welcome' }],
      ['❤️‍🔥 Hotfix', { emoji: '❤️‍🔥', separator: ' ', text: 'Hotfix' }],
      ['1️⃣ First step', { emoji: '1️⃣', separator: ' ', text: 'First step' }],
      ['#️⃣ Hashtag', { emoji: '#️⃣', separator: ' ', text: 'Hashtag' }],
      ['*️⃣ Asterisk', { emoji: '*️⃣', separator: ' ', text: 'Asterisk' }],
      ['🧑‍🚀 Hello ', { emoji: '🧑‍🚀', separator: ' ', text: 'Hello ' }],
      ['🚀NoSpace', { emoji: '🚀', separator: '', text: 'NoSpace' }],
      ['🚀', { emoji: '🚀', separator: '', text: '' }],
    ]

    for (const [input, expected] of cases) {
      const parts = splitTitleEmoji(input)
      expect(parts, input).toEqual(expected)
      expect(`${parts.emoji ?? ''}${parts.separator}${parts.text}`).toBe(input)
      expect(leadingEmoji(input)).toBe(expected.emoji)
    }
  })
  it('returns null emoji for plain titles, digits, text-presentation selectors, and incomplete indicators', () => {
    for (const input of [
      '',
      '10 things to know',
      '#1 priority',
      '*star* note',
      'Plain title',
      '  Trimmed  ',
      '🇺 single indicator',
      '✈\uFE0E Flight',
      '©\uFE0E Copyright',
    ]) {
      expect(leadingEmoji(input), input).toBeNull()
      expect(splitTitleEmoji(input), input).toEqual({
        emoji: null,
        separator: '',
        text: input,
      })
    }
  })
  it('replaces, prepends, and removes leading emoji in setTitleEmoji without fabricating defaults', () => {
    expect(setTitleEmoji('📄 Launch', '🧑‍🚀')).toBe('🧑‍🚀 Launch')
    expect(setTitleEmoji('🧑‍🚀 Launch', '🇺🇸')).toBe('🇺🇸 Launch')
    expect(setTitleEmoji('🇺🇸 Launch', '👨‍👩‍👧‍👦')).toBe('👨‍👩‍👧‍👦 Launch')
    expect(setTitleEmoji('👍🏽 Launch', '1️⃣')).toBe('1️⃣ Launch')
    expect(setTitleEmoji('Plain title', '🚀')).toBe('🚀 Plain title')
    expect(setTitleEmoji('', '🚀')).toBe('🚀')
    expect(setTitleEmoji('🧑‍🚀 Launch', '')).toBe('Launch')
    expect(setTitleEmoji('🇺🇸 Launch', '   ')).toBe('Launch')
    expect(setTitleEmoji('🚀', '')).toBe('')
    expect(setTitleEmoji('Plain title', '')).toBe('Plain title')
  })
  it('strips only a leading emoji grapheme and surrounding whitespace', () => {
    expect(stripLeadingEmoji('🚀 Launch checklist')).toBe('Launch checklist')
    expect(stripLeadingEmoji('👨‍👩‍👧‍👦  Team notes')).toBe('Team notes')
    expect(stripLeadingEmoji('Plain title')).toBe('Plain title')
    expect(stripLeadingEmoji('🚀')).toBe('')
  })
})
