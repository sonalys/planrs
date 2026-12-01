import { describe, expect, it } from 'vitest'
import {
  applyPropertyPatch,
  defaultTablePropertyValue,
  isColorValue,
  newPropertyProblem,
  normalizeColor,
  parsePropertyValue,
  PROPERTY_TYPE_OPTIONS,
  propertyInputValue,
  propertyValueHtml,
  renamePropertyKey,
} from './properties'
import {
  defaultListItem,
  isTextItemType,
  LIST_ITEM_TYPE_OPTIONS,
  parseListItems,
} from './compoundValues'

/*
 * Requirements: a page shows a table of CRDT-backed properties, including the
 * title. Writable pages can add, type, edit, and delete properties. Types are
 * `string`, `url`, `reference`, `user`, `integer`, `float`, `boolean`, `date`,
 * `list`, `dict`, and `coordinates` (`lat, lng`). Reference values use the rich
 * text reference picker so they can target a page, a section, or a property of
 * another page; user values use the member directory, lists expand into child
 * rows with one shared item type, and dictionaries nest typed values
 * recursively. Structural metadata such as `folder` and `content_type` is not
 * shown there. Reference labels use the target's title/property and redact
 * unreadable targets.
 */

describe('propertyValueHtml', () => {
  const lookups = {
    documents: [{ id: 'doc-1', title: 'Roadmap & Plan' }],
    users: [{ id: 'user-1', username: 'alice' }],
  }

  it('renders references as semantic document atoms', () => {
    expect(
      propertyValueHtml(
        { type: 'reference', value: { $ref: 'doc-1' } },
        lookups,
      ),
    ).toBe(
      '<span data-doc-ref="doc-1" data-doc-property="title" class="document-reference">Roadmap &amp; Plan</span>',
    )
  })

  it('keeps a reference target property in the clipboard atom', () => {
    expect(
      propertyValueHtml(
        {
          type: 'reference',
          value: { $ref: 'doc-1', property: 'status' },
        },
        lookups,
      ),
    ).toBe(
      '<span data-doc-ref="doc-1" data-doc-property="status" class="document-reference">Roadmap &amp; Plan</span>',
    )
  })

  it('keeps a reference target section in the clipboard atom', () => {
    expect(
      propertyValueHtml(
        {
          type: 'reference',
          value: { $ref: 'doc-1', section: 'overview' },
        },
        lookups,
      ),
    ).toBe(
      '<span data-doc-ref="doc-1" data-doc-section="overview" class="document-reference">Roadmap &amp; Plan</span>',
    )
  })

  it('renders users as mention atoms', () => {
    expect(
      propertyValueHtml({ type: 'user', value: { $user: 'user-1' } }, lookups),
    ).toBe('<span data-user-id="user-1" class="user-mention">@alice</span>')
  })

  it('renders URLs as links and escapes plain strings', () => {
    expect(
      propertyValueHtml({
        type: 'url',
        value: 'https://example.com/?a=1&b=2',
      }),
    ).toBe(
      '<a href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://example.com/?a=1&amp;b=2</a>',
    )
    expect(propertyValueHtml('<unsafe>')).toBe('&lt;unsafe&gt;')
  })

  it('keeps unsafe URL schemes as text', () => {
    expect(
      propertyValueHtml({ type: 'url', value: 'javascript:alert(1)' }),
    ).toBe('javascript:alert(1)')
  })

  it('keeps dates in their stored ISO format', () => {
    expect(propertyValueHtml({ type: 'date', value: '2026-11-26' })).toBe(
      '2026-11-26',
    )
  })

  it('renders lists and dictionaries with nested references', () => {
    expect(
      propertyValueHtml(
        {
          type: 'list',
          item_type: 'reference',
          value: [{ $ref: 'doc-1' }, { $ref: 'missing' }],
        },
        lookups,
      ),
    ).toBe(
      '<ul><li><span data-doc-ref="doc-1" data-doc-property="title" class="document-reference">Roadmap &amp; Plan</span></li><li><span data-doc-ref="missing" data-doc-property="title" class="document-reference">Untitled</span></li></ul>',
    )
    expect(
      propertyValueHtml(
        {
          type: 'dict',
          value: {
            owner: { type: 'user', value: { $user: 'user-1' } },
            status: 'active',
          },
        },
        lookups,
      ),
    ).toBe(
      '<ul><li><strong>owner</strong>: <span data-user-id="user-1" class="user-mention">@alice</span></li><li><strong>status</strong>: active</li></ul>',
    )
  })

  it('renders booleans as true or false text', () => {
    expect(propertyValueHtml({ type: 'boolean', value: true })).toBe('true')
    expect(propertyValueHtml({ type: 'boolean', value: false })).toBe('false')
  })
})

describe('boolean property values', () => {
  // FR-PROP-002
  it('offers boolean wherever a property type is chosen', () => {
    expect(PROPERTY_TYPE_OPTIONS.map((option) => option.value)).toContain(
      'boolean',
    )
  })

  it('parses stored booleans from common text forms', () => {
    expect(parsePropertyValue('boolean', 'true')).toBe(true)
    expect(parsePropertyValue('boolean', 'yes')).toBe(true)
    expect(parsePropertyValue('boolean', '1')).toBe(true)
    expect(parsePropertyValue('boolean', 'false')).toBe(false)
    expect(parsePropertyValue('boolean', 'no')).toBe(false)
    expect(parsePropertyValue('boolean', '')).toBe(false)
    expect(() => parsePropertyValue('boolean', 'maybe')).toThrow(
      'Enter true or false',
    )
  })

  it('starts empty table booleans unchecked', () => {
    expect(defaultTablePropertyValue('boolean')).toEqual({
      type: 'boolean',
      value: false,
    })
  })

  it('renders the editor and clipboard text form', () => {
    expect(propertyInputValue({ type: 'boolean', value: true })).toBe('true')
    expect(propertyInputValue({ type: 'boolean', value: false })).toBe('false')
  })
})

describe('renamePropertyKey', () => {
  it('renames a property without changing its value or position', () => {
    expect(
      renamePropertyKey(
        { alpha: 'one', beta: 'two', gamma: 'three' },
        'beta',
        'renamed',
      ),
    ).toEqual({ alpha: 'one', renamed: 'two', gamma: 'three' })
  })

  it('rejects collisions and missing names', () => {
    expect(renamePropertyKey({ alpha: 'one' }, 'alpha', 'alpha')).toEqual({
      alpha: 'one',
    })
    expect(
      renamePropertyKey({ alpha: 'one', beta: 'two' }, 'alpha', 'beta'),
    ).toBeNull()
    expect(renamePropertyKey({ alpha: 'one' }, 'missing', 'beta')).toBeNull()
  })
})

describe('applyPropertyPatch', () => {
  it('merges a partial patch over the current properties', () => {
    expect(
      applyPropertyPatch({ alpha: 'one', beta: 'two' }, { beta: 'new' }),
    ).toEqual({ alpha: 'one', beta: 'new' })
  })

  it('replaces the map so a renamed key cannot keep its old entry', () => {
    const current = { alpha: 'one', beta: 'two' }
    const renamed = renamePropertyKey(current, 'alpha', 'gamma')
    expect(applyPropertyPatch(current, renamed ?? {}, true)).toEqual({
      beta: 'two',
      gamma: 'one',
    })
  })
})

describe('parsePropertyValue validation', () => {
  // FR-PROP-026
  it('rejects a date that is not on the calendar', () => {
    expect(parsePropertyValue('date', '2026-02-28')).toBe('2026-02-28')
    expect(parsePropertyValue('date', '2028-02-29')).toBe('2028-02-29')
    expect(() => parsePropertyValue('date', '2026-02-31')).toThrow(
      'That date does not exist',
    )
    expect(() => parsePropertyValue('date', '2026-13-01')).toThrow(
      'That date does not exist',
    )
    expect(() => parsePropertyValue('date', 'next friday')).toThrow(
      'Enter a date as YYYY-MM-DD',
    )
  })

  // FR-PROP-030
  it('explains an invalid URL in its own words', () => {
    expect(() => parsePropertyValue('url', 'example.com')).toThrow(
      'Enter a valid URL',
    )
    expect(() => parsePropertyValue('url', 'ftp://example.com')).toThrow(
      'URL must start with http:// or https://',
    )
  })

  // FR-PROP-031
  it('rejects an integer that cannot be stored exactly', () => {
    expect(parsePropertyValue('integer', '9007199254740991')).toBe(
      Number.MAX_SAFE_INTEGER,
    )
    expect(() =>
      parsePropertyValue('integer', '99999999999999999999'),
    ).toThrow('That whole number is too large to store exactly')
    expect(() =>
      parsePropertyValue('integer', '-9007199254740993'),
    ).toThrow('That whole number is too large to store exactly')
  })
})

describe('newPropertyProblem', () => {
  it('accepts a valid draft and ignores a blank name', () => {
    expect(newPropertyProblem('Owner', 'string', 'ana', ['Status'])).toBeNull()
    expect(newPropertyProblem('  ', 'integer', 'abc', [])).toBeNull()
  })

  // FR-PROP-033
  it('reports the title and internal names as reserved', () => {
    for (const name of ['title', 'folder', 'content_type', 'parent', 'source']) {
      expect(newPropertyProblem(name, 'string', '', [])).toEqual({
        field: 'name',
        message: 'That property name is reserved.',
      })
    }
  })

  // FR-PROP-032
  it('points at the field that is wrong', () => {
    expect(newPropertyProblem(' Status ', 'string', '', ['Status'])).toEqual({
      field: 'name',
      message: 'That property already exists.',
    })
    expect(newPropertyProblem('Count', 'integer', 'abc', [])).toEqual({
      field: 'value',
      message: 'Enter a number',
    })
    expect(newPropertyProblem('Tags', 'list', 'abc', [])).toBeNull()
  })
})

describe('color properties', () => {
  // FR-PROP-048
  it('offers color wherever a property type is chosen', () => {
    expect(PROPERTY_TYPE_OPTIONS.map((option) => option.value)).toContain(
      'color',
    )
    expect(LIST_ITEM_TYPE_OPTIONS.map((option) => option.value)).toContain(
      'color',
    )
  })

  // FR-PROP-048
  it('starts a table cell of a color column with no colour', () => {
    expect(defaultTablePropertyValue('color')).toEqual({
      type: 'color',
      value: '',
    })
  })

  // FR-PROP-049
  it('recognises hex colours in either case and transparent', () => {
    for (const value of [
      '#abc',
      '#ABCD',
      '#a1b2c3',
      '#A1B2C3D4',
      'transparent',
      'Transparent',
    ]) {
      expect(isColorValue(value)).toBe(true)
    }
    for (const value of [
      '',
      '#ab',
      '#abcde',
      '#abcdefg',
      '#abcdef123',
      'abcdef',
      '#ggg',
      'red',
      ' #abc',
      null,
      7,
    ]) {
      expect(isColorValue(value)).toBe(false)
    }
  })

  // FR-PROP-049
  it('normalises a colour without validating it', () => {
    expect(normalizeColor('  #FFC9C9 ')).toBe('#ffc9c9')
    expect(normalizeColor('Transparent')).toBe('transparent')
    expect(normalizeColor(' Red ')).toBe('red')
    expect(normalizeColor('')).toBe('')
  })

  // FR-PROP-049
  it('stores an accepted colour in lowercase and keeps no colour empty', () => {
    expect(parsePropertyValue('color', '')).toBe('')
    expect(parsePropertyValue('color', '   ')).toBe('')
    expect(parsePropertyValue('color', ' #FFC9C9 ')).toBe('#ffc9c9')
    expect(parsePropertyValue('color', '#FA0')).toBe('#fa0')
    expect(parsePropertyValue('color', '#FA08')).toBe('#fa08')
    expect(parsePropertyValue('color', '#11223344')).toBe('#11223344')
    expect(parsePropertyValue('color', 'TRANSPARENT')).toBe('transparent')
  })

  // FR-PROP-050
  it('rejects text that is not a colour with its own message', () => {
    for (const raw of ['red', '#12', '#12345', 'ffc9c9', '#zzzzzz']) {
      expect(() => parsePropertyValue('color', raw)).toThrow(
        'Enter a colour as #rrggbb',
      )
    }
    expect(newPropertyProblem('tint', 'color', 'red', [])).toEqual({
      field: 'value',
      message: 'Enter a colour as #rrggbb',
    })
    expect(newPropertyProblem('tint', 'color', '#ffc9c9', [])).toBeNull()
  })

  // FR-PROP-049
  it('edits and copies a colour as its text', () => {
    const value = { type: 'color', value: '#ffc9c9' }
    expect(propertyInputValue(value)).toBe('#ffc9c9')
    expect(propertyInputValue({ type: 'color', value: '' })).toBe('')
    expect(propertyValueHtml(value)).toBe('#ffc9c9')
  })

  // FR-PROP-055
  it('reads list items of colours and starts a new one empty', () => {
    expect(isTextItemType('color')).toBe(true)
    expect(defaultListItem('color')).toBe('')
    expect(parseListItems('color', ['#FFC9C9', 'transparent'])).toEqual([
      '#ffc9c9',
      'transparent',
    ])
    expect(() => parseListItems('color', ['red'])).toThrow(
      'Enter a colour as #rrggbb',
    )
  })
})
