import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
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
  type LabelDocRef,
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
  content: unknown[],
): { doc: WasmCrdtDocument; ref: LabelDocRef } {
  const doc = new WasmCrdtDocument()
  doc.writeLabelPmDocJson('l1', JSON.stringify({ type: 'doc', content }))
  return { doc, ref: { doc, id: 'l1' } }
}

describe('checklistLabelPreview', () => {
  beforeAll(() => initWasm())

  it('escapes HTML payloads, validates SAFE_COLOR, blocks javascript: links, and normalizes HASHED_MARK names', () => {
    const { doc, ref } = makeLabelDoc([
      {
        type: PARAGRAPH_NODE,
        content: [
          {
            type: 'text',
            text: '<img src=x onerror=alert(1)>',
            marks: [
              { type: `${BOLD_MARK}--AbCd1234` },
              { type: ITALIC_MARK },
              { type: UNDERLINE_MARK },
              { type: STRIKE_MARK },
              { type: CODE_MARK },
              { type: COLOR_MARK, attrs: { [COLOR_VALUE_ATTR]: '#12ab34' } },
              {
                type: LINK_MARK,
                attrs: { href: 'https://example.com/a?x=1&y="2"' },
              },
            ],
          },
          {
            type: 'text',
            text: ' unsafe-color',
            marks: [
              {
                type: COLOR_MARK,
                attrs: {
                  [COLOR_VALUE_ATTR]: 'red; background:url(javascript:1)',
                },
              },
            ],
          },
          {
            type: 'text',
            text: ' unsafe-link',
            marks: [{ type: LINK_MARK, attrs: { href: 'javascript:alert(1)' } }],
          },
          {
            type: 'text',
            text: ' rgb-ok',
            marks: [
              {
                type: COLOR_MARK,
                attrs: { [COLOR_VALUE_ATTR]: 'rgba(10, 20, 30, 0.5)' },
              },
            ],
          },
        ],
      },
    ])

    const html = renderPassiveLabelHtml(ref, '', {
      users: [],
      referenceValues: {},
      placeholder: 'Task',
      editable: true,
    })

    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain(
      '<strong><em><u><s><code>&lt;img src=x onerror=alert(1)&gt;</code></s></u></em></strong>',
    )
    expect(html).toContain('style="color: #12ab34"')
    expect(html).toContain('href="https://example.com/a?x=1&amp;y=%222%22"')
    expect(html).not.toContain('background:url')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('style="color: rgba(10, 20, 30, 0.5)"')
    doc.free()
  })

  it('renders @self, @group, live username, and fallback mention classes and escapes display names', () => {
    const { doc, ref } = makeLabelDoc([
      {
        type: PARAGRAPH_NODE,
        content: [
          {
            type: MENTION_NODE,
            attrs: { [MENTION_USER_ATTR]: ALICE_ID, label: 'stale-alice' },
          },
          { type: BREAK_NODE },
          {
            type: MENTION_NODE,
            attrs: { [MENTION_USER_ATTR]: 'group:design' },
          },
          {
            type: MENTION_NODE,
            attrs: { [MENTION_USER_ATTR]: 'group:ops' },
          },
          {
            type: MENTION_NODE,
            attrs: { [MENTION_USER_ATTR]: BOB_ID, label: '<bob>' },
          },
          { type: MENTION_NODE },
        ],
      },
    ])

    const html = renderPassiveLabelHtml(ref, '', {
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
    doc.free()
  })

  it('renders resolved, redacted, circular, and offline references and deduplicates extractLabelReferences', () => {
    const { doc, ref } = makeLabelDoc([
      {
        type: PARAGRAPH_NODE,
        content: [
          {
            type: REF_NODE,
            attrs: {
              [REF_DOC_ATTR]: DOC_A,
              [REF_SECTION_ATTR]: 'sec-1',
              [REF_PROPERTY_ATTR]: 'title',
              [REF_PATH_ATTR]: 'work/spec',
              label: 'Stored',
            },
          },
          {
            type: REF_NODE,
            attrs: {
              [REF_DOC_ATTR]: DOC_A,
              [REF_SECTION_ATTR]: 'sec-1',
              [REF_PROPERTY_ATTR]: 'title',
            },
          },
          {
            type: REF_NODE,
            attrs: {
              [REF_DOC_ATTR]: DOC_B,
              [REF_PROPERTY_ATTR]: 'secret',
            },
          },
          {
            type: REF_NODE,
            attrs: {
              [REF_DOC_ATTR]: DOC_B,
              [REF_PROPERTY_ATTR]: 'loop',
            },
          },
          {
            type: REF_NODE,
            attrs: {
              [REF_DOC_ATTR]: DOC_B,
              [REF_PROPERTY_ATTR]: 'off',
            },
          },
          {
            type: REF_NODE,
            attrs: { [REF_DOC_ATTR]: 'not-a-uuid' },
          },
        ],
      },
    ])

    const html = renderPassiveLabelHtml(ref, '', {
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
    expect(extractLabelReferences(ref)).toEqual([
      { id: DOC_A, section: 'sec-1', property: 'title' },
      { id: DOC_B, section: null, property: 'secret' },
      { id: DOC_B, section: null, property: 'loop' },
      { id: DOC_B, section: null, property: 'off' },
    ])
    doc.free()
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

    const { doc: emptyDoc, ref: emptyRef } = makeLabelDoc([])
    expect(
      renderPassiveLabelHtml(emptyRef, '', {
        users: [],
        referenceValues: {},
        placeholder: 'Add "item"',
        editable: true,
      }),
    ).toBe(
      '<p class="is-empty is-editor-empty" data-placeholder="Add &quot;item&quot;"><br class="ProseMirror-trailingBreak"></p>',
    )

    expect(isLabelSchemaBlocked(null)).toBe(false)
    expect(isLabelSchemaBlocked(emptyRef)).toBe(false)

    const { doc: unknownDoc, ref: unknownRef } = makeLabelDoc([
      { type: 'alien_future_block' },
    ])
    expect(isLabelSchemaBlocked(unknownRef)).toBe(true)
    emptyDoc.free()
    unknownDoc.free()
  })

  it('maps DOM offsets, captures/restores selection, delegates passive selection handle, and serializes awareness parts', () => {
    const host = document.createElement('div')
    host.tabIndex = 0
    host.innerHTML = '<p>Hello <strong>world</strong>!</p>'
    document.body.append(host)

    const point = domPointAtTextOffset(host, 8)
    expect(textOffsetInContainer(host, point.node, point.offset)).toBe(8)
    const clampedEnd = domPointAtTextOffset(host, 999)
    expect(textOffsetInContainer(host, clampedEnd.node, clampedEnd.offset)).toBe(
      12,
    )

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

    const { doc, ref } = makeLabelDoc([
      {
        type: PARAGRAPH_NODE,
        content: [
          { type: 'text', text: 'Ping ' },
          {
            type: MENTION_NODE,
            attrs: { [MENTION_USER_ATTR]: ALICE_ID, label: 'alice' },
          },
          { type: 'text', text: ' now' },
        ],
      },
    ])

    const preview = document.createElement('div')
    preview.innerHTML = renderPassiveLabelHtml(ref, '', {
      users: [{ id: ALICE_ID, username: 'alice', groups: [] }],
      referenceValues: {},
      placeholder: '',
      editable: false,
    })
    document.body.append(preview)

    const fullRange = document.createRange()
    fullRange.selectNodeContents(preview)
    const parts = serializePassiveLabelSelection(
      ref,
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
    doc.free()
  })
})
