import { describe, expect, it } from 'vitest'
import { packClipboardHtml, unpackClipboardHtml } from './clipboardFallback'

const PAGE = 'application/x-planrs-page+json'
const CHECKLIST = 'application/x-planrs-checklist+json'

// FR-SECTION-064
describe('clipboard formats carried in the HTML', () => {
  it('gives the same formats back after packing and unpacking', () => {
    const page = JSON.stringify([{ type: 'text', html: '<p>"quoted" & <b>bold</b></p>' }])
    const checklist = JSON.stringify([{ text: 'entry — ü 🔒', html: '<p>entry</p>' }])
    const packed = packClipboardHtml('<p>visible <b>text</b></p>', {
      [PAGE]: page,
      [CHECKLIST]: checklist,
    })

    expect(unpackClipboardHtml(packed)).toEqual({
      html: '<p>visible <b>text</b></p>',
      custom: { [PAGE]: page, [CHECKLIST]: checklist },
    })
  })

  it('survives the wrapper a browser puts around clipboard HTML', () => {
    const packed = packClipboardHtml('<p>text</p>', { [PAGE]: '[]' })
    const read = `<html><head></head><body>${packed}</body></html>`

    expect(unpackClipboardHtml(read)).toEqual({
      html: '<p>text</p>',
      custom: { [PAGE]: '[]' },
    })
  })

  it('leaves HTML alone when there is nothing of the app to carry', () => {
    expect(packClipboardHtml('<p>text</p>', {})).toBe('<p>text</p>')
    expect(packClipboardHtml('<p>text</p>', { [PAGE]: '' })).toBe('<p>text</p>')
    expect(unpackClipboardHtml('<p>text</p>')).toEqual({
      html: '<p>text</p>',
      custom: {},
    })
  })

  it('carries only the formats of the app', () => {
    const packed = packClipboardHtml('<p>text</p>', {
      'text/uri-list': 'https://example.test/',
      [PAGE]: '[]',
    })
    expect(unpackClipboardHtml(packed).custom).toEqual({ [PAGE]: '[]' })

    // A payload written by something else cannot name other formats either.
    const forged = `<span data-planrs-clipboard="${encodeURIComponent(
      JSON.stringify({ 'text/html': '<img src=x>', [CHECKLIST]: 7, [PAGE]: '[]' }),
    )}"></span><p>text</p>`
    expect(unpackClipboardHtml(forged)).toEqual({
      html: '<p>text</p>',
      custom: { [PAGE]: '[]' },
    })
  })

  it('pastes the HTML when the payload is damaged', () => {
    for (const payload of ['%', 'not json', encodeURIComponent('[1]'), '']) {
      expect(
        unpackClipboardHtml(
          `<span data-planrs-clipboard="${payload}"></span><p>text</p>`,
        ),
      ).toEqual({ html: '<p>text</p>', custom: {} })
    }
  })

  it('runs nothing the clipboard HTML names', () => {
    const marker = '__clipboardFallbackRan'
    const hostile = `<span data-planrs-clipboard="x"></span><img src="x" onerror="window.${marker} = true"><script>window.${marker} = true</script>`
    unpackClipboardHtml(hostile)
    expect((window as unknown as Record<string, unknown>)[marker]).toBeUndefined()
  })
})
