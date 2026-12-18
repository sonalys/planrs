import { describe, expect, it } from 'vitest'
import {
  applyPropertyPatch,
  DEFAULT_DOCUMENT_WIDTH,
  defaultTablePropertyValue,
  DOCUMENT_WIDTH_PROPERTY,
  DOCUMENT_WIDTH_VALUES,
  documentWidthFromProperties,
  editedLink,
  isColorValue,
  isReservedPropertyName,
  newPropertyProblem,
  normalizeColor,
  parseDocumentWidth,
  parsePropertyValue,
  PROPERTY_TYPE_OPTIONS,
  propertyInputValue,
  propertyValueHtml,
  renamePropertyKey,
  STRUCTURAL_PROPERTY_KEYS,
  urlPropertyLink,
} from './properties'
import {
  defaultListItem,
  isTextItemType,
  LIST_ITEM_TYPE_OPTIONS,
  parseListItems,
} from './compoundValues'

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
        value: { href: 'https://example.com/?a=1&b=2' },
      }),
    ).toBe(
      '<a href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://example.com/?a=1&amp;b=2</a>',
    )
    expect(propertyValueHtml('<unsafe>')).toBe('&lt;unsafe&gt;')
  })
  it('names a copied link by its preview title', () => {
    expect(
      propertyValueHtml({
        type: 'url',
        value: {
          href: 'https://example.com/',
          display: 'preview',
          preview: { title: 'Example <home>' },
        },
      }),
    ).toBe(
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">Example &lt;home&gt;</a>',
    )
  })
  it('copies nothing for a url value that is not a link', () => {
    expect(
      propertyValueHtml({
        type: 'url',
        value: { href: 'javascript:alert(1)' },
      }),
    ).toBe('')
    expect(
      propertyValueHtml({ type: 'url', value: 'https://example.com/' }),
    ).toBe('')
    expect(propertyValueHtml({ type: 'url', value: null })).toBe('')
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
  it('explains an invalid URL in its own words', () => {
    expect(() => parsePropertyValue('url', 'example.com')).toThrow(
      'Enter a valid URL',
    )
    expect(() => parsePropertyValue('url', 'ftp://example.com')).toThrow(
      'URL must start with http:// or https://',
    )
  })
  it('reads a URL as a link and an empty URL as null', () => {
    expect(parsePropertyValue('url', ' https://example.com ')).toEqual({
      href: 'https://example.com/',
    })
    expect(parsePropertyValue('url', '   ')).toBeNull()
    expect(defaultTablePropertyValue('url')).toEqual({
      type: 'url',
      value: null,
    })
  })
  it('edits a link as its href and any other url shape as empty', () => {
    const link = {
      href: 'https://example.com/',
      display: 'preview',
      preview: { title: 'Example' },
    }
    expect(propertyInputValue({ type: 'url', value: link })).toBe(
      'https://example.com/',
    )
    expect(urlPropertyLink({ type: 'url', value: link })).toEqual(link)
    for (const value of [null, 'https://example.com/', { href: 'nope' }]) {
      expect(propertyInputValue({ type: 'url', value })).toBe('')
      expect(urlPropertyLink({ type: 'url', value })).toBeNull()
    }
    expect(urlPropertyLink({ type: 'string', value: link.href })).toBeNull()
  })
  it('keeps the stored preview for the same href and only the display for a new one', () => {
    const stored = {
      href: 'https://example.com/',
      display: 'preview' as const,
      preview: { title: 'Example' },
    }
    expect(editedLink(stored, { href: 'https://example.com/' })).toBe(stored)
    expect(editedLink(stored, { href: 'https://other.test/' })).toEqual({
      href: 'https://other.test/',
      display: 'preview',
    })
    expect(editedLink(null, { href: 'https://other.test/' })).toEqual({
      href: 'https://other.test/',
    })
    expect(
      editedLink(null, { href: 'https://other.test/' }, 'preview'),
    ).toEqual({ href: 'https://other.test/', display: 'preview' })
    expect(
      editedLink(
        null,
        { href: 'https://other.test/' },
        'preview',
        'stacked',
        'Custom Docs',
      ),
    ).toEqual({
      href: 'https://other.test/',
      label: 'Custom Docs',
      display: 'preview',
      layout: 'stacked',
    })
    expect(
      editedLink(
        { ...stored, label: 'Docs' },
        { href: 'https://other.test/' },
      ),
    ).toEqual({
      href: 'https://other.test/',
      label: 'Docs',
      display: 'preview',
    })
    expect(editedLink(stored, null)).toBeNull()
  })
  it('rejects an integer that cannot be stored exactly', () => {
    expect(parsePropertyValue('integer', '9007199254740991')).toBe(
      Number.MAX_SAFE_INTEGER,
    )
    expect(() => parsePropertyValue('integer', '99999999999999999999')).toThrow(
      'That whole number is too large to store exactly',
    )
    expect(() => parsePropertyValue('integer', '-9007199254740993')).toThrow(
      'That whole number is too large to store exactly',
    )
  })
})

describe('newPropertyProblem', () => {
  it('accepts a valid draft and ignores a blank name', () => {
    expect(newPropertyProblem('Owner', 'string', 'ana', ['Status'])).toBeNull()
    expect(newPropertyProblem('  ', 'integer', 'abc', [])).toBeNull()
  })
  it('reports the title and internal names as reserved', () => {
    for (const name of [
      'title',
      'folder',
      'content_type',
      'parent',
      'source',
    ]) {
      expect(newPropertyProblem(name, 'string', '', [])).toEqual({
        field: 'name',
        message: 'That property name is reserved.',
      })
    }
  })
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
  it('offers color wherever a property type is chosen', () => {
    expect(PROPERTY_TYPE_OPTIONS.map((option) => option.value)).toContain(
      'color',
    )
    expect(LIST_ITEM_TYPE_OPTIONS.map((option) => option.value)).toContain(
      'color',
    )
  })
  it('starts a table cell of a color column with no colour', () => {
    expect(defaultTablePropertyValue('color')).toEqual({
      type: 'color',
      value: '',
    })
  })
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
  it('normalises a colour without validating it', () => {
    expect(normalizeColor('  #FFC9C9 ')).toBe('#ffc9c9')
    expect(normalizeColor('Transparent')).toBe('transparent')
    expect(normalizeColor(' Red ')).toBe('red')
    expect(normalizeColor('')).toBe('')
  })
  it('stores an accepted colour in lowercase and keeps no colour empty', () => {
    expect(parsePropertyValue('color', '')).toBe('')
    expect(parsePropertyValue('color', '   ')).toBe('')
    expect(parsePropertyValue('color', ' #FFC9C9 ')).toBe('#ffc9c9')
    expect(parsePropertyValue('color', '#FA0')).toBe('#fa0')
    expect(parsePropertyValue('color', '#FA08')).toBe('#fa08')
    expect(parsePropertyValue('color', '#11223344')).toBe('#11223344')
    expect(parsePropertyValue('color', 'TRANSPARENT')).toBe('transparent')
  })
  it('rejects text that is not a color with its own message', () => {
    for (const raw of ['red', '#12', '#12345', 'ffc9c9', '#zzzzzz']) {
      expect(() => parsePropertyValue('color', raw)).toThrow(
        'Enter a color as #rrggbb',
      )
    }
    expect(newPropertyProblem('tint', 'color', 'red', [])).toEqual({
      field: 'value',
      message: 'Enter a color as #rrggbb',
    })
    expect(newPropertyProblem('tint', 'color', '#ffc9c9', [])).toBeNull()
  })
  it('edits and copies a colour as its text', () => {
    const value = { type: 'color', value: '#ffc9c9' }
    expect(propertyInputValue(value)).toBe('#ffc9c9')
    expect(propertyInputValue({ type: 'color', value: '' })).toBe('')
    expect(propertyValueHtml(value)).toBe('#ffc9c9')
  })
  it('reads list items of colours and starts a new one empty', () => {
    expect(isTextItemType('color')).toBe(true)
    expect(defaultListItem('color')).toBe('')
    expect(parseListItems('color', ['#FFC9C9', 'transparent'])).toEqual([
      '#ffc9c9',
      'transparent',
    ])
    expect(() => parseListItems('color', ['red'])).toThrow(
      'Enter a color as #rrggbb',
    )
  })
  it('reads list items of links and starts a new one empty', () => {
    expect(isTextItemType('url')).toBe(true)
    expect(defaultListItem('url')).toBeNull()
    expect(
      parseListItems('url', ['https://a.test', 'http://b.test/x']),
    ).toEqual([{ href: 'https://a.test/' }, { href: 'http://b.test/x' }])
    expect(() => parseListItems('url', ['a.test', 'https://c.test'])).toThrow(
      'Enter a valid URL: a.test',
    )
    expect(
      propertyValueHtml({
        type: 'list',
        item_type: 'url',
        value: [{ href: 'https://a.test/' }, 'https://b.test/'],
      }),
    ).toBe(
      '<ul><li><a href="https://a.test/" target="_blank" rel="noopener noreferrer">https://a.test/</a></li><li></li></ul>',
    )
  })
})

describe('document width structural property helpers', () => {
  it('treats width as a reserved structural property with thin/wide/full values', () => {
    expect(STRUCTURAL_PROPERTY_KEYS.has('width')).toBe(true)
    expect(isReservedPropertyName('width')).toBe(true)
    expect(newPropertyProblem('width', 'string', 'thin', [])).toEqual({
      field: 'name',
      message: 'That property name is reserved.',
    })
    expect(DEFAULT_DOCUMENT_WIDTH).toBe('thin')
    expect(parseDocumentWidth('thin')).toBe('thin')
    expect(parseDocumentWidth('wide')).toBe('wide')
    expect(parseDocumentWidth('full')).toBe('full')
    expect(parseDocumentWidth('narrow')).toBeNull()
    expect(parseDocumentWidth(null)).toBeNull()
    expect(documentWidthFromProperties(undefined)).toBe('thin')
    expect(documentWidthFromProperties({})).toBe('thin')
    expect(documentWidthFromProperties({ width: 'invalid' })).toBe('thin')
    expect(documentWidthFromProperties({ width: 'wide' })).toBe('wide')
    expect(documentWidthFromProperties({ width: 'full' })).toBe('full')
    expect(DOCUMENT_WIDTH_PROPERTY).toBe('width')
    expect(DOCUMENT_WIDTH_VALUES).toEqual(['thin', 'wide', 'full'])
  })
})
