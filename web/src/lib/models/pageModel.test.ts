import { describe, expect, it } from 'vitest'
import {
  normalizeFolderIcon,
  pageNameWithIcon,
  splitPageName,
} from './pageModel'

/*
 * Requirements: FR-ASSISTIVE-017 — page and folder icons use Unicode grapheme
 * segmentation so ZWJ sequences, flags, skin-tone modifiers, variation
 * selectors, and keycaps remain intact without corrupting titles.
 */

describe('pageModel emoji segmentation', () => {
  // FR-ASSISTIVE-017
  it('splits complex emoji graphemes from page names without corruption', () => {
    const cases: Array<[string, { icon: string; title: string }]> = [
      ['🧑‍🚀 Launch plan', { icon: '🧑‍🚀', title: 'Launch plan' }],
      ['👨‍👩‍👧‍👦 Team roster', { icon: '👨‍👩‍👧‍👦', title: 'Team roster' }],
      ['🇺🇸 US launch', { icon: '🇺🇸', title: 'US launch' }],
      ['🏴󠁧󠁢󠁥󠁮󠁧󠁿 London trip', { icon: '🏴󠁧󠁢󠁥󠁮󠁧󠁿', title: 'London trip' }],
      ['👍🏽 Approved', { icon: '👍🏽', title: 'Approved' }],
      ['👩🏽‍✈️ Flight deck', { icon: '👩🏽‍✈️', title: 'Flight deck' }],
      ['☺️ Welcome', { icon: '☺️', title: 'Welcome' }],
      ['❤️‍🔥 Hotfix', { icon: '❤️‍🔥', title: 'Hotfix' }],
      ['1️⃣ First step', { icon: '1️⃣', title: 'First step' }],
      ['#️⃣ Hashtag', { icon: '#️⃣', title: 'Hashtag' }],
      ['*️⃣ Asterisk', { icon: '*️⃣', title: 'Asterisk' }],
      ['🧑‍🚀 Hello ', { icon: '🧑‍🚀', title: 'Hello ' }],
    ]

    for (const [input, expected] of cases) {
      expect(splitPageName(input), input).toEqual(expected)
    }
  })

  // FR-ASSISTIVE-017
  it('leaves plain titles, digits, and incomplete indicators untouched', () => {
    expect(splitPageName('10 things to know')).toEqual({
      icon: '📄',
      title: '10 things to know',
    })
    expect(splitPageName('#1 priority')).toEqual({
      icon: '📄',
      title: '#1 priority',
    })
    expect(splitPageName('*star* note')).toEqual({
      icon: '📄',
      title: '*star* note',
    })
    expect(splitPageName('Plain title')).toEqual({
      icon: '📄',
      title: 'Plain title',
    })
    expect(splitPageName('  Trimmed  ')).toEqual({
      icon: '📄',
      title: 'Trimmed',
    })
    expect(splitPageName('🇺 single indicator')).toEqual({
      icon: '📄',
      title: '🇺 single indicator',
    })
  })

  // FR-ASSISTIVE-017
  it('preserves full grapheme icons in pageNameWithIcon and resets to default when cleared', () => {
    expect(pageNameWithIcon('📄 Launch', '🧑‍🚀')).toBe('🧑‍🚀 Launch')
    expect(pageNameWithIcon('🧑‍🚀 Launch', '🇺🇸')).toBe('🇺🇸 Launch')
    expect(pageNameWithIcon('🇺🇸 Launch', '👨‍👩‍👧‍👦')).toBe('👨‍👩‍👧‍👦 Launch')
    expect(pageNameWithIcon('👍🏽 Launch', '1️⃣')).toBe('1️⃣ Launch')
    expect(pageNameWithIcon('🧑‍🚀 Launch', '')).toBe('📄 Launch')
    expect(pageNameWithIcon('🇺🇸 Launch', '   ')).toBe('📄 Launch')
  })

  // FR-ASSISTIVE-017
  it('normalizes folder icons by grapheme cluster and resets empty values to default', () => {
    expect(normalizeFolderIcon('🧑‍🚀')).toBe('🧑‍🚀')
    expect(normalizeFolderIcon('🇺🇸')).toBe('🇺🇸')
    expect(normalizeFolderIcon('👨‍👩‍👧‍👦')).toBe('👨‍👩‍👧‍👦')
    expect(normalizeFolderIcon('👍🏽')).toBe('👍🏽')
    expect(normalizeFolderIcon('1️⃣')).toBe('1️⃣')
    expect(normalizeFolderIcon('🧑‍🚀🇺🇸')).toBe('🧑‍🚀')
    expect(normalizeFolderIcon('')).toBe('📁')
    expect(normalizeFolderIcon('   ')).toBe('📁')
    expect(normalizeFolderIcon(null)).toBe('📁')
  })
})
