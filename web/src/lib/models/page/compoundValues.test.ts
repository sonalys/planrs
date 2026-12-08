import { describe, expect, it } from 'vitest'
import {
  addDictEntries,
  convertTypedValue,
  defaultListItem,
  dictKeyProblem,
  isTextItemType,
  listItemText,
  moveListItem,
  parseDictLines,
  parseListItems,
  renameDictKey,
  splitPastedLines,
} from './compoundValues'

describe('list items', () => {
  // FR-PROP-035
  it('types text, numbers, dates, URLs, and coordinates as text', () => {
    expect(
      ['string', 'url', 'integer', 'float', 'date', 'coordinates'].every(
        (type) => isTextItemType(type as never),
      ),
    ).toBe(true)
    expect(isTextItemType('boolean')).toBe(false)
    expect(isTextItemType('reference')).toBe(false)
    expect(isTextItemType('user')).toBe(false)
  })

  // FR-PROP-035
  it('reads an item as the text it is edited as', () => {
    expect(listItemText('string', 'alpha')).toBe('alpha')
    expect(listItemText('integer', 7)).toBe('7')
    expect(listItemText('integer', null)).toBe('')
    expect(listItemText('coordinates', { lat: 1.5, lng: -2 })).toBe('1.5, -2')
  })

  // FR-PROP-007
  it('starts a new item from the type default', () => {
    expect(defaultListItem('boolean')).toBe(false)
    expect(defaultListItem('string')).toBe('')
    expect(defaultListItem('integer')).toBe(0)
    expect(defaultListItem('reference')).toBeNull()
  })

  // FR-PROP-037
  it('splits pasted text into its non-blank lines', () => {
    expect(splitPastedLines(' alpha \r\n\r\nbeta\n  \ngamma\r')).toEqual([
      'alpha',
      'beta',
      'gamma',
    ])
    expect(splitPastedLines('   ')).toEqual([])
  })

  // FR-PROP-036, FR-PROP-037
  it('parses each text as the item type', () => {
    expect(parseListItems('integer', ['1', ' 2 ', '3'])).toEqual([1, 2, 3])
    expect(parseListItems('string', [' alpha '])).toEqual(['alpha'])
  })

  // FR-PROP-036
  it('reports the parser reason for one invalid text', () => {
    expect(() => parseListItems('integer', ['1.5'])).toThrow(
      /^Enter a whole number$/,
    )
  })

  // FR-PROP-037
  it('names the invalid line among several', () => {
    expect(() => parseListItems('integer', ['1', 'two', '3'])).toThrow(
      'Enter a number: two',
    )
  })

  // FR-PROP-041
  it('moves an item one position without touching the others', () => {
    const items = ['a', 'b', 'c']
    expect(moveListItem(items, 0, 1)).toEqual(['b', 'a', 'c'])
    expect(moveListItem(items, 2, 1)).toEqual(['a', 'c', 'b'])
    expect(items).toEqual(['a', 'b', 'c'])
  })

  // FR-PROP-041
  it('leaves the list as it is when the move has nowhere to go', () => {
    expect(moveListItem(['a', 'b'], 0, -1)).toEqual(['a', 'b'])
    expect(moveListItem(['a', 'b'], 1, 2)).toEqual(['a', 'b'])
  })
})

describe('dictionary entries', () => {
  const entries = {
    owner: { type: 'string', value: 'alice' },
    stage: { type: 'string', value: 'beta' },
  }

  // FR-PROP-043
  it('renames a key in place, keeping its value', () => {
    const renamed = renameDictKey(entries, 'owner', ' lead ')
    expect(Object.keys(renamed)).toEqual(['lead', 'stage'])
    expect(renamed.lead).toEqual({ type: 'string', value: 'alice' })
  })

  // FR-PROP-043
  it('refuses a blank key and one another entry uses', () => {
    expect(dictKeyProblem(entries, '  ')).toBe('A key cannot be blank.')
    expect(dictKeyProblem(entries, 'stage', 'owner')).toBe(
      'That key already exists.',
    )
    expect(dictKeyProblem(entries, 'owner', 'owner')).toBeNull()
    expect(dictKeyProblem(entries, 'lead', 'owner')).toBeNull()
  })

  // FR-PROP-043
  it('counts only the entries of the dictionary itself as taken', () => {
    expect(dictKeyProblem(entries, 'constructor')).toBeNull()
    expect(dictKeyProblem(entries, 'toString')).toBeNull()
    expect(
      Object.keys(renameDictKey(entries, 'owner', 'constructor')),
    ).toEqual(['constructor', 'stage'])
  })

  // FR-PROP-043, FR-PROP-045
  it('refuses the name that would replace the prototype', () => {
    expect(dictKeyProblem(entries, '__proto__')).toBe('That key cannot be used.')
    expect(renameDictKey(entries, 'owner', '__proto__')).toEqual(entries)
    expect(() => addDictEntries(entries, [['__proto__', 'x']])).toThrow(
      'That key cannot be used.',
    )
  })

  // FR-PROP-043
  it('leaves the entries alone when the old key is gone or the new one taken', () => {
    expect(renameDictKey(entries, 'missing', 'lead')).toEqual(entries)
    expect(renameDictKey(entries, 'owner', 'stage')).toEqual(entries)
  })

  // FR-PROP-045
  it('reads key and value lines with either separator', () => {
    expect(
      parseDictLines('env: prod\nregion = eu-west\nurl: https://a.test\nflag\n'),
    ).toEqual([
      ['env', 'prod'],
      ['region', 'eu-west'],
      ['url', 'https://a.test'],
      ['flag', ''],
    ])
  })

  // FR-PROP-045
  it('adds pasted lines as text entries after the existing ones', () => {
    const next = addDictEntries(entries, [
      ['env', 'prod'],
      ['region', 'eu'],
    ])
    expect(Object.keys(next)).toEqual(['owner', 'stage', 'env', 'region'])
    expect(next.env).toEqual({ type: 'string', value: 'prod' })
  })

  // FR-PROP-045
  it('adds nothing when a pasted key is repeated, used, or blank', () => {
    expect(() =>
      addDictEntries(entries, [
        ['env', 'a'],
        ['env', 'b'],
      ]),
    ).toThrow('That key already exists. (env)')
    expect(() => addDictEntries(entries, [['owner', 'bob']])).toThrow(
      'That key already exists. (owner)',
    )
    expect(() => addDictEntries(entries, [['', 'x']])).toThrow(
      'A key cannot be blank.',
    )
    expect(Object.keys(entries)).toEqual(['owner', 'stage'])
  })

  // FR-PROP-046
  it('keeps a value the new type can read', () => {
    expect(convertTypedValue({ type: 'string', value: '12' }, 'integer')).toEqual(
      { type: 'integer', value: 12 },
    )
    expect(convertTypedValue({ type: 'integer', value: 12 }, 'string')).toEqual({
      type: 'string',
      value: '12',
    })
    expect(convertTypedValue({ type: 'string', value: 'yes' }, 'boolean')).toEqual(
      { type: 'boolean', value: true },
    )
  })

  // FR-PROP-046
  it('starts from the empty value when the new type cannot read it', () => {
    expect(convertTypedValue({ type: 'string', value: 'soon' }, 'integer')).toEqual(
      { type: 'integer', value: null },
    )
    expect(convertTypedValue({ type: 'string', value: 'soon' }, 'list')).toEqual({
      type: 'list',
      item_type: 'string',
      value: [],
    })
    expect(
      convertTypedValue(
        { type: 'list', item_type: 'string', value: ['a'] },
        'string',
      ),
    ).toEqual({ type: 'string', value: '' })
    expect(convertTypedValue({ type: 'string', value: 'x' }, 'reference')).toEqual(
      { type: 'reference', value: null },
    )
  })

  // FR-PROP-064
  it('converts text to a link and a link to its href', () => {
    expect(
      convertTypedValue({ type: 'string', value: ' https://a.test ' }, 'url'),
    ).toEqual({ type: 'url', value: { href: 'https://a.test/' } })
    expect(
      convertTypedValue({ type: 'string', value: 'not a link' }, 'url'),
    ).toEqual({ type: 'url', value: null })
    expect(
      convertTypedValue(
        {
          type: 'url',
          value: {
            href: 'https://a.test/',
            display: 'preview',
            preview: { title: 'A' },
          },
        },
        'string',
      ),
    ).toEqual({ type: 'string', value: 'https://a.test/' })
    expect(listItemText('url', { href: 'https://a.test/' })).toBe(
      'https://a.test/',
    )
    expect(listItemText('url', null)).toBe('')
    expect(defaultListItem('url')).toBeNull()
  })
})
