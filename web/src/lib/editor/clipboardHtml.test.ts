import StarterKit from '@tiptap/starter-kit'
import { describe, expect, it } from 'vitest'
import {
  htmlIsLoneLink,
  sanitizeChecklistEntries,
  sanitizeInlineHtml,
  sanitizePageBlocks,
  sanitizeRichTextHtml,
} from './clipboardHtml'

/*
 * Requirements: a paste never stores clipboard HTML as it came. Any page can
 * put content under this app's clipboard types, so what a paste keeps is
 * limited to what the editor schema can hold.
 */

const extensions = [StarterKit]

const hostile =
  '<h2 onclick="steal()">Title</h2>' +
  '<p style="position:fixed">One <strong onmouseover="steal()">two</strong>' +
  '<img src="x" onerror="steal()"><script>steal()</script></p>' +
  '<iframe src="https://example.invalid"></iframe>' +
  '<section data-section-widget="table" data-section-id="w"></section>'

describe('clipboard HTML', () => {
  // FR-SECTION-063
  it('keeps the structure the editor has and drops everything else', () => {
    const clean = sanitizeRichTextHtml(hostile, extensions)
    expect(clean).toBe('<h2>Title</h2><p>One <strong>two</strong></p>')
  })

  // FR-SECTION-063
  it('runs nothing while it parses', () => {
    let ran = false
    ;(window as unknown as { steal: () => void }).steal = () => {
      ran = true
    }
    sanitizeRichTextHtml(hostile, extensions)
    sanitizeInlineHtml('<img src="x" onerror="steal()">', extensions)
    expect(ran).toBe(false)
  })

  // FR-SECTION-063
  it('reduces a label to its inline content', () => {
    expect(sanitizeInlineHtml('plain <em>label</em>', extensions)).toBe(
      'plain <em>label</em>',
    )
    expect(
      sanitizeInlineHtml(
        '<p>first <b onclick="steal()">line</b></p><p>second</p>',
        extensions,
      ),
    ).toBe('first <strong>line</strong> second')
    expect(sanitizeInlineHtml('<script>steal()</script>', extensions)).toBe('')
  })

  // FR-SECTION-063
  it('cleans checklist entries and never takes their text as markup', () => {
    const entries = sanitizeChecklistEntries(
      [
        {
          html: 'Buy <img src=x onerror=steal()>milk',
          text: 'ignored',
          indent: 1,
          done: true,
          reference: { $ref: 'r', label: 'title', done: 'done' },
        },
        { html: '', text: '<img src=x onerror=steal()> 2 < 3' },
      ],
      extensions,
    )
    expect(entries).toEqual([
      {
        html: 'Buy milk',
        text: 'Buy milk',
        indent: 1,
        done: true,
        reference: { $ref: 'r', label: 'title', done: 'done' },
      },
      {
        html: '&lt;img src=x onerror=steal()&gt; 2 &lt; 3',
        text: '<img src=x onerror=steal()> 2 < 3',
      },
    ])
  })

  // FR-SECTION-063
  it('cleans the text and checklist blocks of a page paste', () => {
    const view = {
      type: 'view' as const,
      view: { $ref: 'doc' as never, block: 'block' as never },
    }
    expect(
      sanitizePageBlocks(
        [
          { type: 'text', html: '<p onclick="steal()">a</p>' },
          { type: 'checklist', entries: [{ html: '<i>b</i>', text: 'b' }] },
          view,
        ],
        extensions,
      ),
    ).toEqual([
      { type: 'text', html: '<p>a</p>' },
      { type: 'checklist', entries: [{ html: '<em>b</em>', text: 'b' }] },
      view,
    ])
  })
})

describe('a pasted lone link', () => {
  const href = 'https://example.com/a'

  // FR-LINK-001
  it('takes HTML that holds nothing but the one link', () => {
    expect(htmlIsLoneLink(`<a href="${href}">${href}</a>`, href)).toBe(true)
    expect(
      htmlIsLoneLink(
        `<html><body><!--StartFragment--><a href="${href}">Example</a><!--EndFragment--></body></html>`,
        href,
      ),
    ).toBe(true)
  })

  // FR-LINK-002
  it('refuses HTML with more than the link, or another link', () => {
    expect(htmlIsLoneLink(`<p>See <a href="${href}">${href}</a></p>`, href)).toBe(
      false,
    )
    expect(
      htmlIsLoneLink(`<a href="${href}">a</a><a href="${href}">b</a>`, href),
    ).toBe(false)
    expect(
      htmlIsLoneLink(`<a href="${href}"><img src="x.png" alt=""></a>`, href),
    ).toBe(false)
    expect(
      htmlIsLoneLink('<a href="https://example.com/b">b</a>', href),
    ).toBe(false)
    expect(htmlIsLoneLink('<p>No link</p>', href)).toBe(false)
  })
})
