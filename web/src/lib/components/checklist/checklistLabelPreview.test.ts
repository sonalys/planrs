import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  BOLD_MARK,
  BREAK_NODE,
  CODE_MARK,
  COLOR_MARK,
  COLOR_VALUE_ATTR,
  ITALIC_MARK,
  LINK_MARK,
  MENTION_NODE,
  MENTION_USER_ATTR,
  PARAGRAPH_NODE,
  REF_DOC_ATTR,
  REF_NODE,
  REF_PATH_ATTR,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
  STRIKE_MARK,
  UNDERLINE_MARK,
} from '@/lib/editor/storedNames'
import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
import { documentId, userId } from '@/lib/models/ids'
import {
  CIRCULAR_REFERENCE,
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  REDACTED_REASON,
  REDACTED_REFERENCE,
} from '@/lib/models/page/references'
import {
  captureContainerSelection,
  createPassiveSelectionHandle,
  domPointAtTextOffset,
  extractLabelReferences,
  isLabelSchemaBlocked,
  renderPassiveLabelHtml,
  restoreContainerSelection,
  serializePassiveLabelSelection,
  textOffsetInContainer,
} from './checklistLabelPreview'

const ALICE_ID = userId('0190a000-0000-7000-8000-000000000001')
const BOB_ID = userId('0190a000-0000-7000-8000-000000000002')
const DOC_A = documentId('0190a000-0000-7000-8000-000000000101')
const DOC_B = documentId('0190a000-0000-7000-8000-000000000102')

function makeLabelDoc(
  populate: (root: Y.XmlElement) => void,
): { doc: Y.Doc; root: Y.XmlElement } {
  const doc = new Y.Doc()
  const root = doc.getXmlElement('label')
  doc.transact(() => {
    populate(root)
  })
  return { doc, root }
}

describe('checklistLabelPreview', () => {
  it('escapes HTML payloads, validates SAFE_COLOR, blocks javascript: links, and normalizes HASHED_MARK names', () => {
    const { root } = makeLabelDoc((el) => {
      const p = new Y.XmlElement(PARAGRAPH_NODE)
      const text = new Y.XmlText()
      p.insert(0, [text])
      el.insert(0, [p])
      text.insert(0, '<img src=x onerror=alert(1)>', {
        [`${BOLD_MARK}--AbCd1234`]: {},
        [ITALIC_MARK]: {},
        [UNDERLINE_MARK]: {},
        [STRIKE_MARK]: {},
        [CODE_MARK]: {},
        [COLOR_MARK]: { [COLOR_VALUE_ATTR]: '#12ab34' },
        [LINK_MARK]: { href: 'https://example.com/a?x=1&y="2"' },
      })
      text.insert(text.length, ' unsafe-color', {
        [COLOR_MARK]: { [COLOR_VALUE_ATTR]: 'red; background:url(javascript:1)' },
      })
      text.insert(text.length, ' unsafe-link', {
        [LINK_MARK]: { href: 'javascript:alert(1)' },
      })
      text.insert(text.length, ' rgb-ok', {
        [COLOR_MARK]: { [COLOR_VALUE_ATTR]: 'rgba(10, 20, 30, 0.5)' },
      })
    })

    const html = renderPassiveLabelHtml(root, '', {
      users: [],
      referenceValues: {},
      placeholder: 'Task',
      editable: true,
    })

    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('<strong><em><u><s><code>&lt;img src=x onerror=alert(1)&gt;</code></s></u></em></strong>')
    expect(html).toContain('style="color: #12ab34"')
    expect(html).toContain('href="https://example.com/a?x=1&amp;y=%222%22"')
    expect(html).not.toContain('background:url')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('style="color: rgba(10, 20, 30, 0.5)"')
  })

  it('renders @self, @group, live username, and fallback mention classes and escapes display names', () => {
    const { root } = makeLabelDoc((el) => {
      const p = new Y.XmlElement(PARAGRAPH_NODE)
      const selfMention = new Y.XmlElement(MENTION_NODE)
      selfMention.setAttribute(MENTION_USER_ATTR, ALICE_ID)
      selfMention.setAttribute('label', 'stale-alice')

      const groupMention = new Y.XmlElement(MENTION_NODE)
      groupMention.setAttribute(MENTION_USER_ATTR, 'group:design')

      const otherGroup = new Y.XmlElement(MENTION_NODE)
      otherGroup.setAttribute(MENTION_USER_ATTR, 'group:ops')

      const unknownMention = new Y.XmlElement(MENTION_NODE)
      unknownMention.setAttribute(MENTION_USER_ATTR, BOB_ID)
      unknownMention.setAttribute('label', '<bob>')

      const bareMention = new Y.XmlElement(MENTION_NODE)

      p.insert(0, [
        selfMention,
        new Y.XmlElement(BREAK_NODE),
        groupMention,
        otherGroup,
        unknownMention,
        bareMention,
      ])
      el.insert(0, [p])
    })

    const html = renderPassiveLabelHtml(root, '', {
      users: [{ id: ALICE_ID, username: 'alice', groups: ['design'] }],
      currentUser: { id: ALICE_ID, username: 'alice', groups: ['design'] },
      referenceValues: {},
      placeholder: '',
      editable: false,
    })

    expect(html).toContain(
      `<span data-user-id="${ALICE_ID}" class="user-mention user-mention-self">@alice</span>`,
    )
    expect(html).toContain('<br>')
    expect(html).toContain(
      '<span data-user-id="group:design" class="user-mention group-mention user-mention-self">@design</span>',
    )
    expect(html).toContain(
      '<span data-user-id="group:ops" class="user-mention group-mention">@ops</span>',
    )
    expect(html).toContain(
      `<span data-user-id="${BOB_ID}" class="user-mention">@&lt;bob&gt;</span>`,
    )
    expect(html).toContain('<span class="user-mention">@user</span>')
  })

  it('renders resolved, redacted, circular, and offline references and deduplicates extractLabelReferences', () => {
    const { root } = makeLabelDoc((el) => {
      const p = new Y.XmlElement(PARAGRAPH_NODE)

      const refOk = new Y.XmlElement(REF_NODE)
      refOk.setAttribute(REF_DOC_ATTR, DOC_A)
      refOk.setAttribute(REF_SECTION_ATTR, 'sec-1')
      refOk.setAttribute(REF_PROPERTY_ATTR, 'title')
      refOk.setAttribute(REF_PATH_ATTR, 'work/spec')
      refOk.setAttribute('label', 'Stored')

      const refDup = new Y.XmlElement(REF_NODE)
      refDup.setAttribute(REF_DOC_ATTR, DOC_A)
      refDup.setAttribute(REF_SECTION_ATTR, 'sec-1')
      refDup.setAttribute(REF_PROPERTY_ATTR, 'title')

      const refRedacted = new Y.XmlElement(REF_NODE)
      refRedacted.setAttribute(REF_DOC_ATTR, DOC_B)
      refRedacted.setAttribute(REF_PROPERTY_ATTR, 'secret')

      const refCircular = new Y.XmlElement(REF_NODE)
      refCircular.setAttribute(REF_DOC_ATTR, DOC_B)
      refCircular.setAttribute(REF_PROPERTY_ATTR, 'loop')

      const refOffline = new Y.XmlElement(REF_NODE)
      refOffline.setAttribute(REF_DOC_ATTR, DOC_B)
      refOffline.setAttribute(REF_PROPERTY_ATTR, 'off')

      const refInvalid = new Y.XmlElement(REF_NODE)
      refInvalid.setAttribute(REF_DOC_ATTR, 'not-a-uuid')

      p.insert(0, [refOk, refDup, refRedacted, refCircular, refOffline, refInvalid])
      el.insert(0, [p])
    })

    const html = renderPassiveLabelHtml(root, '', {
      users: [],
      referenceValues: {
        [`${DOC_A}|sec-1|title`]: 'Live <Title>',
        [`${DOC_B}||secret`]: REDACTED_REFERENCE,
        [`${DOC_B}||loop`]: CIRCULAR_REFERENCE,
        [`${DOC_B}||off`]: OFFLINE_REFERENCE,
      },
      placeholder: '',
      editable: false,
    })

    expect(html).toContain('data-doc-path="work/spec"')
    expect(html).toContain('Live &lt;Title&gt;')
    expect(html).toContain('class="document-reference reference-redacted"')
    expect(html).toContain(`title="${REDACTED_REASON}"`)
    expect(html).toContain('class="document-reference reference-circular"')
    expect(html).toContain('class="document-reference reference-offline"')
    expect(html).toContain(`title="${OFFLINE_REASON}"`)

    expect(extractLabelReferences(null)).toEqual([])
    expect(extractLabelReferences(root)).toEqual([
      { id: DOC_A, section: 'sec-1', property: 'title' },
      { id: DOC_B, section: null, property: 'secret' },
      { id: DOC_B, section: null, property: 'loop' },
      { id: DOC_B, section: null, property: 'off' },
    ])
  })

  it('handles null/empty labelDoc fallback HTML and detects unknown schema misfits', () => {
    expect(
      renderPassiveLabelHtml(null, '<unsafe>', {
        users: [],
        referenceValues: {},
        placeholder: 'Write here',
        editable: true,
      }),
    ).toBe('<p>&lt;unsafe&gt;</p>')

    const { root: emptyRoot } = makeLabelDoc(() => {})
    expect(
      renderPassiveLabelHtml(emptyRoot, '', {
        users: [],
        referenceValues: {},
        placeholder: 'Add "item"',
        editable: true,
      }),
    ).toBe(
      '<p class="is-empty is-editor-empty" data-placeholder="Add &quot;item&quot;"><br class="ProseMirror-trailingBreak"></p>',
    )

    expect(isLabelSchemaBlocked(null)).toBe(false)
    expect(isLabelSchemaBlocked(emptyRoot)).toBe(false)

    const { root: unknownRoot } = makeLabelDoc((el) => {
      el.insert(0, [new Y.XmlElement('alien_future_block')])
    })
    expect(isLabelSchemaBlocked(unknownRoot)).toBe(true)
  })

  it('maps DOM offsets, captures/restores selection, delegates passive selection handle, and serializes awareness parts', () => {
    const host = document.createElement('div')
    host.tabIndex = 0
    host.innerHTML = '<p>Hello <strong>world</strong>!</p>'
    document.body.append(host)

    const point = domPointAtTextOffset(host, 8)
    expect(textOffsetInContainer(host, point.node, point.offset)).toBe(8)
    const clampedEnd = domPointAtTextOffset(host, 999)
    expect(textOffsetInContainer(host, clampedEnd.node, clampedEnd.offset)).toBe(12)

    const startPt = domPointAtTextOffset(host, 2)
    const endPt = domPointAtTextOffset(host, 9)
    window
      .getSelection()
      ?.setBaseAndExtent(startPt.node, startPt.offset, endPt.node, endPt.offset)
    const captured = captureContainerSelection(host)
    expect(captured).toEqual({
      anchor: 2,
      focus: 9,
      wasFocused: false,
    })

    window.getSelection()?.removeAllRanges()
    if (!captured) throw new Error('expected captured selection')
    restoreContainerSelection(host, captured, null)
    expect(window.getSelection()?.toString()).toBe('llo wor')

    const liveFocus = vi.fn(() => true)
    const liveDelete = vi.fn(() => true)
    const liveHandle: RichTextSelectionHandle = {
      dom: host,
      copyRange: () => null,
      deleteRange: liveDelete,
      focusRange: liveFocus,
      isEmpty: () => false,
      html: () => host.innerHTML,
    }
    const passive = createPassiveSelectionHandle(host, () => liveHandle)
    expect(passive.isEmpty()).toBe(false)
    expect(passive.html()).toBe(host.innerHTML)

    const range = document.createRange()
    range.setStart(startPt.node, startPt.offset)
    range.setEnd(endPt.node, endPt.offset)
    const copied = passive.copyRange(range)
    expect(copied?.text).toBe('llo wor')
    expect(copied?.html).toContain('wor')
    expect(passive.focusRange(range)).toBe(true)
    expect(liveFocus).toHaveBeenCalledTimes(1)
    expect(passive.deleteRange(range)).toBe(true)
    expect(liveDelete).toHaveBeenCalledTimes(1)

    const { root } = makeLabelDoc((el) => {
      const p = new Y.XmlElement(PARAGRAPH_NODE)
      const t1 = new Y.XmlText()
      t1.insert(0, 'Ping ')
      const mention = new Y.XmlElement(MENTION_NODE)
      mention.setAttribute(MENTION_USER_ATTR, ALICE_ID)
      mention.setAttribute('label', 'alice')
      const t2 = new Y.XmlText()
      t2.insert(0, ' now')
      p.insert(0, [t1, mention, t2])
      el.insert(0, [p])
    })

    const preview = document.createElement('div')
    preview.innerHTML = renderPassiveLabelHtml(root, '', {
      users: [{ id: ALICE_ID, username: 'alice', groups: [] }],
      referenceValues: {},
      placeholder: '',
      editable: false,
    })
    document.body.append(preview)

    const fullRange = document.createRange()
    fullRange.selectNodeContents(preview)
    const parts = serializePassiveLabelSelection(
      root,
      preview,
      fullRange,
      'checklist:row-1',
    )
    expect(parts.some((part) => part.kind === 'text')).toBe(true)
    expect(
      parts.some(
        (part) =>
          part.kind === 'opaque' &&
          part.reference.kind === 'user' &&
          part.reference.userId === ALICE_ID,
      ),
    ).toBe(true)
  })
})
