import { describe, expect, it } from 'vitest'
import {
  linkBlockAlign,
  linkBlockLayout,
  linkDisplay,
  linkHost,
  linkHref,
  linkImageBlob,
  linkPreviewFromAnswer,
  linkShownAs,
  linkText,
  loneLink,
  parseLinkLabelInput,
  parseLinkPreview,
  parseLinkValue,
  withLinkLabel,
  withLinkShownAs,
} from './link'

const BLOB = '0b7f3c4e-5a8d-4c1e-9f2a-1d3b5c7e9a0b'

describe('link values', () => {
  it('keeps only http and https hrefs, in the URL parser form', () => {
    expect(linkHref(' https://example.com ')).toBe('https://example.com/')
    expect(linkHref('http://example.com/a?b=c')).toBe(
      'http://example.com/a?b=c',
    )
    expect(linkHref('javascript:alert(1)')).toBeNull()
    expect(linkHref('ftp://example.com')).toBeNull()
    expect(linkHref('example.com')).toBeNull()
    expect(linkHref('')).toBeNull()
    expect(linkHref(42)).toBeNull()
  })
  it('reads a link with a valid preview and display', () => {
    expect(
      parseLinkValue({
        href: 'https://example.com',
        display: 'preview',
        preview: {
          title: ' Example ',
          description: 'A page',
          site: 'Example',
          image: { blob: BLOB },
        },
      }),
    ).toEqual({
      href: 'https://example.com/',
      display: 'preview',
      preview: {
        title: 'Example',
        description: 'A page',
        site: 'Example',
        image: { blob: BLOB },
      },
    })
  })
  it('drops a link whose href is not http or https', () => {
    expect(parseLinkValue({ href: 'javascript:alert(1)' })).toBeNull()
    expect(parseLinkValue('https://example.com')).toBeNull()
    expect(parseLinkValue(null)).toBeNull()
  })
  it('drops a preview with any invalid part and keeps the link', () => {
    const href = 'https://example.com/'
    for (const preview of [
      { title: '' },
      { title: 7 },
      { title: 'x'.repeat(301) },
      { title: 'Ok', description: 'x'.repeat(1001) },
      { title: 'Ok', site: 'x'.repeat(101) },
      { title: 'Ok', image: { blob: 'not-a-uuid' } },
      { title: 'Ok', image: BLOB },
    ]) {
      expect(parseLinkValue({ href, preview })).toEqual({ href })
    }
    expect(parseLinkValue({ href, display: 'huge' })).toEqual({ href })
  })

  it('accepts texts at their limits', () => {
    expect(
      parseLinkPreview({
        title: 'x'.repeat(300),
        description: 'y'.repeat(1000),
        site: 'z'.repeat(100),
      }),
    ).not.toBeNull()
  })
  it('names a compact link by its title, else its href', () => {
    expect(linkText({ href: 'https://example.com/' })).toBe(
      'https://example.com/',
    )
    expect(
      linkText({ href: 'https://example.com/', preview: { title: 'Example' } }),
    ).toBe('Example')
    expect(linkDisplay({ href: 'https://example.com/' })).toBe('compact')
    expect(
      linkDisplay({ href: 'https://example.com/', display: 'preview' }),
    ).toBe('preview')
    expect(linkShownAs({ href: 'https://example.com/' })).toBe('link')
    expect(
      linkShownAs({ href: 'https://example.com/', display: 'preview' }),
    ).toBe('side')
    expect(
      linkShownAs({
        href: 'https://example.com/',
        display: 'preview',
        layout: 'stacked',
      }),
    ).toBe('stacked')
    const base = {
      href: 'https://example.com/',
      preview: { title: 'Example' },
    }
    expect(withLinkShownAs(base, 'side')).toEqual({
      href: 'https://example.com/',
      display: 'preview',
      preview: { title: 'Example' },
    })
    expect(withLinkShownAs(base, 'stacked')).toEqual({
      href: 'https://example.com/',
      display: 'preview',
      layout: 'stacked',
      preview: { title: 'Example' },
    })
    expect(
      withLinkShownAs(
        { ...base, display: 'preview', layout: 'stacked' },
        'link',
      ),
    ).toEqual({
      href: 'https://example.com/',
      display: 'compact',
      preview: { title: 'Example' },
    })
    expect(
      parseLinkValue({
        href: 'https://example.com/',
        label: '  Custom Docs  ',
        display: 'preview',
        layout: 'stacked',
      }),
    ).toEqual({
      href: 'https://example.com/',
      label: 'Custom Docs',
      display: 'preview',
      layout: 'stacked',
    })
    expect(
      parseLinkValue({
        href: 'https://example.com/',
        label: '   ',
      }),
    ).toEqual({ href: 'https://example.com/' })
    expect(
      linkText({
        href: 'https://example.com/',
        label: 'Docs',
        preview: { title: 'Example' },
      }),
    ).toBe('Docs')
    expect(
      withLinkShownAs(
        { ...base, label: 'Docs', display: 'preview', layout: 'stacked' },
        'link',
      ),
    ).toEqual({
      href: 'https://example.com/',
      label: 'Docs',
      display: 'compact',
      preview: { title: 'Example' },
    })
    expect(withLinkLabel(base, '  Custom Docs  ')).toEqual({
      href: 'https://example.com/',
      label: 'Custom Docs',
      preview: { title: 'Example' },
    })
    expect(
      withLinkLabel(
        { ...base, label: 'Custom Docs', display: 'preview', layout: 'stacked' },
        '   ',
      ),
    ).toEqual({
      href: 'https://example.com/',
      display: 'preview',
      layout: 'stacked',
      preview: { title: 'Example' },
    })
    expect(() => parseLinkLabelInput('x'.repeat(301))).toThrow(
      'Display text must be 300 characters or fewer',
    )
  })
  it('reads a link block layout, side unless it says stacked', () => {
    expect(
      linkBlockLayout({ href: 'https://example.com/', layout: 'stacked' }),
    ).toBe('stacked')
    expect(linkBlockLayout({ href: 'https://example.com/' })).toBe('side')
    expect(
      linkBlockLayout({ href: 'https://example.com/', layout: 'side' }),
    ).toBe('side')
    expect(
      linkBlockLayout({ href: 'https://example.com/', layout: 'grid' }),
    ).toBe('side')
    expect(linkBlockLayout(null)).toBe('side')
    expect(linkBlockLayout('stacked')).toBe('side')
  })
  it('reads a link block alignment, left unless it says center or right', () => {
    const href = 'https://example.com/'
    expect(linkBlockAlign({ href, align: 'center' })).toBe('center')
    expect(linkBlockAlign({ href, align: 'right' })).toBe('right')
    expect(linkBlockAlign({ href })).toBe('left')
    for (const align of [
      'left',
      'justify',
      'start',
      'CENTER',
      '',
      1,
      null,
      { x: 1 },
    ]) {
      expect(linkBlockAlign({ href, align })).toBe('left')
    }
    expect(linkBlockAlign(null)).toBe('left')
    expect(linkBlockAlign('center')).toBe('left')
    expect(linkBlockAlign(['center'])).toBe('left')
  })

  it('reads hosts and thumbnails', () => {
    expect(linkHost('https://www.example.com/a')).toBe('example.com')
    expect(linkHost('not a url')).toBe('not a url')
    expect(
      linkImageBlob({
        href: 'https://example.com/',
        preview: { title: 'x', image: { blob: BLOB as never } },
      }),
    ).toBe(BLOB)
    expect(linkImageBlob(null)).toBeNull()
  })
  it('reads the endpoint answer', () => {
    expect(
      linkPreviewFromAnswer({
        url: 'https://example.com/',
        title: 'Example',
        description: null,
        site: 'example.com',
        image: { id: BLOB, media_type: 'image/png', size: 10 },
      }),
    ).toEqual({ title: 'Example', site: 'example.com', image: { blob: BLOB } })
    expect(linkPreviewFromAnswer({ title: 'Example', image: null })).toEqual({
      title: 'Example',
    })
    expect(linkPreviewFromAnswer({ title: '' })).toBeNull()
    expect(linkPreviewFromAnswer('nope')).toBeNull()
  })
  it('recognises a lone pasted link', () => {
    expect(loneLink('  https://example.com/a  ')).toBe('https://example.com/a')
    expect(loneLink('see https://example.com')).toBeNull()
    expect(loneLink('https://a.com https://b.com')).toBeNull()
    expect(loneLink('mailto:a@b.c')).toBeNull()
  })
})
