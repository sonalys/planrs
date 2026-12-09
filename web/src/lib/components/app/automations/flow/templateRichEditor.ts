/**
 * ProseMirror rich-text editor backing `TemplatePillInput.svelte`
 * (`FR-AUTO-258`, `FR-AUTO-259`): single continuous editable text field with
 * inline atomic `#Reference` chips, live label redraws on input rename,
 * single-key Backspace/Delete chip removal, and `#` autocomplete query tracking.
 */

import { baseKeymap } from '@tiptap/pm/commands'
import { history, redo, undo } from '@tiptap/pm/history'
import { keymap } from '@tiptap/pm/keymap'
import {
  type Attrs,
  type Node as ProseMirrorNode,
  Schema,
} from '@tiptap/pm/model'
import {
  EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import {
  Decoration,
  DecorationSet,
  EditorView,
  type NodeView,
} from '@tiptap/pm/view'
import type { TemplateSegment, ValueRef } from '@/lib/models/automations/flowGraph'

export interface TemplateHashQuery {
  from: number
  to: number
  query: string
}

export interface TemplateChipDisplay {
  label: string
  missing?: boolean
  title?: string
}

export interface TemplateRichEditorOptions {
  element: HTMLElement
  segments: readonly TemplateSegment[]
  editable: boolean
  placeholder: string
  describeChip: (segment: Exclude<TemplateSegment, { kind: 'text' }>) => TemplateChipDisplay
  onChange: (segments: TemplateSegment[]) => void
  onQueryChange: (query: TemplateHashQuery | null) => void
  onKeyDown?: (event: KeyboardEvent) => boolean
  onBlur?: () => void
}

export interface TemplateRichEditor {
  readonly view: EditorView
  setSegments: (segments: readonly TemplateSegment[]) => void
  setEditable: (editable: boolean) => void
  setPlaceholder: (placeholder: string) => void
  setAttributes: (attrs: Record<string, string | undefined>) => void
  redraw: () => void
  insertChip: (
    segment: Exclude<TemplateSegment, { kind: 'text' }>,
    range?: { from: number; to: number },
  ) => void
  getHashQuery: () => TemplateHashQuery | null
  focus: () => void
  destroy: () => void
}

/** Normalizes segments so adjacent text slots merge and a text slot borders every chip. */
export function normalizeTemplateSegments(
  segments: readonly TemplateSegment[],
): TemplateSegment[] {
  const out: TemplateSegment[] = []
  for (const seg of segments) {
    if (seg.kind === 'text') {
      const last = out[out.length - 1]
      if (last?.kind === 'text') last.text += seg.text
      else out.push({ kind: 'text', text: seg.text })
    } else {
      if (out.length === 0 || out[out.length - 1]?.kind !== 'text') {
        out.push({ kind: 'text', text: '' })
      }
      out.push(seg)
    }
  }
  if (out.length === 0 || out[out.length - 1]?.kind !== 'text') {
    out.push({ kind: 'text', text: '' })
  }
  return out
}

const templateSchema = new Schema({
  nodes: {
    doc: {
      content: 'paragraph+',
    },
    paragraph: {
      content: 'inline*',
      toDOM() {
        return ['p', 0]
      },
      parseDOM: [{ tag: 'p' }],
    },
    text: {
      group: 'inline',
    },
    templateChip: {
      group: 'inline',
      inline: true,
      atom: true,
      selectable: true,
      attrs: {
        chipKind: { default: 'input' },
        inputId: { default: '' },
        refJson: { default: '' },
        xml: { default: '' },
      },
      toDOM(node) {
        return [
          'span',
          {
            class: 'flow-template-chip',
            'data-template-chip': String(node.attrs.chipKind ?? 'input'),
            'data-input-id': String(node.attrs.inputId ?? ''),
            'data-ref-json': String(node.attrs.refJson ?? ''),
            'data-xml': String(node.attrs.xml ?? ''),
            contenteditable: 'false',
          },
          node.attrs.chipKind === 'input'
            ? `#${String(node.attrs.inputId ?? '')}`
            : node.attrs.chipKind === 'expr'
              ? `$\u007bexpression\u007d`
              : '#value',
        ]
      },
      parseDOM: [
        {
          tag: 'span[data-template-chip]',
          getAttrs(dom) {
            if (!(dom instanceof HTMLElement)) return false
            const chipKind = dom.dataset.templateChip
            if (
              chipKind !== 'input' &&
              chipKind !== 'ref' &&
              chipKind !== 'expr'
            ) {
              return false
            }
            return {
              chipKind,
              inputId: dom.dataset.inputId ?? '',
              refJson: dom.dataset.refJson ?? '',
              xml: dom.dataset.xml ?? '',
            }
          },
        },
      ],
    },
  },
  marks: {},
})

function segmentToChipAttrs(
  segment: Exclude<TemplateSegment, { kind: 'text' }>,
): Attrs {
  if (segment.kind === 'input') {
    return {
      chipKind: 'input',
      inputId: segment.inputId,
      refJson: '',
      xml: '',
    }
  }
  if (segment.kind === 'ref') {
    return {
      chipKind: 'ref',
      inputId: '',
      refJson: JSON.stringify(segment.ref),
      xml: '',
    }
  }
  return {
    chipKind: 'expr',
    inputId: '',
    refJson: '',
    xml: segment.xml,
  }
}

function chipAttrsToSegment(
  attrs: Attrs,
): Exclude<TemplateSegment, { kind: 'text' }> | null {
  const chipKind = attrs.chipKind
  if (chipKind === 'input') {
    const inputId = typeof attrs.inputId === 'string' ? attrs.inputId : ''
    return inputId ? { kind: 'input', inputId } : null
  }
  if (chipKind === 'ref') {
    if (typeof attrs.refJson !== 'string' || !attrs.refJson) return null
    try {
      const ref = JSON.parse(attrs.refJson) as ValueRef
      return { kind: 'ref', ref }
    } catch {
      return null
    }
  }
  if (chipKind === 'expr') {
    return { kind: 'expr', xml: typeof attrs.xml === 'string' ? attrs.xml : '' }
  }
  return null
}

/** Converts `TemplateSegment[]` into a ProseMirror `doc`. */
function segmentsToTemplateDoc(
  segments: readonly TemplateSegment[],
): ProseMirrorNode {
  const rows: ProseMirrorNode[][] = [[]]
  for (const seg of segments) {
    if (seg.kind === 'text') {
      const parts = seg.text.split('\n')
      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) rows.push([])
        const chunk = parts[i]
        if (chunk.length > 0) {
          rows[rows.length - 1].push(templateSchema.text(chunk))
        }
      }
    } else {
      rows[rows.length - 1].push(
        templateSchema.nodes.templateChip.create(segmentToChipAttrs(seg)),
      )
    }
  }
  return templateSchema.nodes.doc.create(
    null,
    rows.map((content) => templateSchema.nodes.paragraph.create(null, content)),
  )
}

/** Serializes a ProseMirror `doc` back into canonical normalized `TemplateSegment[]`. */
function templateDocToSegments(doc: ProseMirrorNode): TemplateSegment[] {
  const raw: TemplateSegment[] = []
  doc.forEach((paragraph, _offset, idx) => {
    if (idx > 0) raw.push({ kind: 'text', text: '\n' })
    paragraph.forEach((child) => {
      if (child.isText && child.text) {
        raw.push({ kind: 'text', text: child.text })
      } else if (child.type === templateSchema.nodes.templateChip) {
        const seg = chipAttrsToSegment(child.attrs)
        if (seg) raw.push(seg)
      }
    })
  })
  return normalizeTemplateSegments(raw)
}

/**
 * Extracts an active `#query` token immediately preceding a collapsed caret in
 * the current paragraph (stopping at whitespace, `#`, or any chip node).
 */
function detectTemplateHashQuery(
  state: EditorState,
): TemplateHashQuery | null {
  if (!state.selection.empty) return null
  const { $from } = state.selection
  if ($from.parent.type !== templateSchema.nodes.paragraph) return null

  const offset = $from.parentOffset
  let textBefore = ''
  let pos = 0
  for (let i = 0; i < $from.parent.childCount; i += 1) {
    const child = $from.parent.child(i)
    const end = pos + child.nodeSize
    if (end <= offset) {
      if (child.isText && child.text) {
        textBefore += child.text
      } else {
        // Reset at non-text inline nodes (chips) so a previous chip never leaks
        textBefore = ''
      }
      pos = end
      continue
    }
    if (pos < offset && child.isText && child.text) {
      textBefore += child.text.slice(0, offset - pos)
    }
    break
  }

  const match = /#([^\s#]*)$/.exec(textBefore)
  if (!match) return null
  return {
    from: $from.pos - match[0].length,
    to: $from.pos,
    query: match[1] ?? '',
  }
}

const REDRAW_KEY = new PluginKey<number>('templateRichRedraw')
const EDITORS_BY_DOM = new WeakMap<Element, TemplateRichEditor>()

/** Returns the live `TemplateRichEditor` mounted on a ProseMirror DOM element, if any. */
export function templateRichEditorFor(
  dom: Element | null | undefined,
): TemplateRichEditor | undefined {
  return dom ? EDITORS_BY_DOM.get(dom) : undefined
}

/** Creates a live ProseMirror template rich-text editor mounted into `options.element`. */
export function createTemplateRichEditor(
  options: TemplateRichEditorOptions,
): TemplateRichEditor {
  let editable = options.editable
  let placeholder = options.placeholder
  let managedAttrs: Record<string, string | undefined> = {}
  const chipRedrawers = new Set<() => void>()

  const deleteChipBackward = (
    state: EditorState,
    dispatch?: (tr: Transaction) => void,
  ): boolean => {
    if (!editable) return false
    const { selection } = state
    if (!selection.empty) return false
    const { $from } = selection
    const before = $from.nodeBefore
    if (!before || before.type !== templateSchema.nodes.templateChip) {
      return false
    }
    if (dispatch) {
      dispatch(state.tr.delete($from.pos - before.nodeSize, $from.pos))
    }
    return true
  }

  const deleteChipForward = (
    state: EditorState,
    dispatch?: (tr: Transaction) => void,
  ): boolean => {
    if (!editable) return false
    const { selection } = state
    if (!selection.empty) return false
    const { $from } = selection
    const after = $from.nodeAfter
    if (!after || after.type !== templateSchema.nodes.templateChip) {
      return false
    }
    if (dispatch) {
      dispatch(state.tr.delete($from.pos, $from.pos + after.nodeSize))
    }
    return true
  }

  const placeholderPlugin = new Plugin<number>({
    key: REDRAW_KEY,
    state: {
      init: () => 0,
      apply: (tr, value) => (tr.getMeta(REDRAW_KEY) ? value + 1 : value),
    },
    props: {
      decorations(state) {
        if (!placeholder) return null
        if (
          state.doc.childCount === 1 &&
          state.doc.firstChild &&
          state.doc.firstChild.content.size === 0
        ) {
          return DecorationSet.create(state.doc, [
            Decoration.node(0, state.doc.firstChild.nodeSize, {
              class: 'is-empty',
              'data-placeholder': placeholder,
            }),
          ])
        }
        return null
      },
    },
  })

  const state = EditorState.create({
    schema: templateSchema,
    doc: segmentsToTemplateDoc(options.segments),
    plugins: [
      history(),
      keymap({
        'Mod-z': undo,
        'Mod-y': redo,
        'Shift-Mod-z': redo,
        Backspace: deleteChipBackward,
        Delete: deleteChipForward,
      }),
      keymap(baseKeymap),
      placeholderPlugin,
    ],
  })

  let lastQueryJson = 'null'
  const emitQuery = (edState: EditorState) => {
    const q = editable ? detectTemplateHashQuery(edState) : null
    const nextJson = JSON.stringify(q)
    if (nextJson !== lastQueryJson) {
      lastQueryJson = nextJson
      options.onQueryChange(q)
    }
  }

  const view = new EditorView(options.element, {
    state,
    editable: () => editable,
    attributes: () => {
      const out: Record<string, string> = {
        class: 'flow-template-prosemirror',
      }
      for (const [k, v] of Object.entries(managedAttrs)) {
        if (v !== undefined) out[k] = v
      }
      return out
    },
    nodeViews: {
      templateChip(node, editorView, getPos): NodeView {
        let curNode = node
        const dom = document.createElement('span')
        dom.contentEditable = 'false'
        dom.className = 'flow-template-chip'

        const labelEl = document.createElement('span')
        labelEl.className = 'flow-template-chip-label'
        dom.appendChild(labelEl)

        const removeBtn = document.createElement('button')
        removeBtn.type = 'button'
        removeBtn.className = 'flow-template-chip-remove'
        removeBtn.textContent = '×'
        removeBtn.addEventListener('mousedown', (event) => {
          event.preventDefault()
          event.stopPropagation()
        })
        removeBtn.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (!editable) return
          const pos = typeof getPos === 'function' ? getPos() : undefined
          if (typeof pos !== 'number') return
          const tr = editorView.state.tr.delete(pos, pos + curNode.nodeSize)
          editorView.dispatch(tr)
          editorView.focus()
        })
        dom.appendChild(removeBtn)

        const render = () => {
          const seg = chipAttrsToSegment(curNode.attrs)
          const info: TemplateChipDisplay = seg
            ? options.describeChip(seg)
            : { label: '#value' }
          dom.dataset.templateChip = String(curNode.attrs.chipKind ?? 'input')
          dom.dataset.inputId = String(curNode.attrs.inputId ?? '')
          dom.classList.toggle('is-missing', Boolean(info.missing))
          if (info.title) dom.title = info.title
          else dom.removeAttribute('title')
          labelEl.textContent = info.label
          removeBtn.setAttribute('aria-label', `Remove ${info.label}`)
          removeBtn.hidden = !editable
        }

        render()
        chipRedrawers.add(render)

        return {
          dom,
          update(nextNode) {
            if (nextNode.type !== templateSchema.nodes.templateChip) {
              return false
            }
            curNode = nextNode
            render()
            return true
          },
          stopEvent(event) {
            return (
              event.target === removeBtn ||
              (event.target instanceof Node && removeBtn.contains(event.target))
            )
          },
          ignoreMutation() {
            return true
          },
          destroy() {
            chipRedrawers.delete(render)
          },
        }
      },
    },
    handleDOMEvents: {
      keydown(_v, event) {
        if (!options.onKeyDown) return false
        return options.onKeyDown(event)
      },
      blur() {
        options.onBlur?.()
        return false
      },
    },
    dispatchTransaction(tr) {
      const nextState = view.state.apply(tr)
      view.updateState(nextState)
      if (tr.docChanged && !tr.getMeta('externalSync')) {
        options.onChange(templateDocToSegments(nextState.doc))
      }
      emitQuery(nextState)
    },
  })

  function redraw(): void {
    for (const fn of chipRedrawers) fn()
    view.dispatch(view.state.tr.setMeta(REDRAW_KEY, true).setMeta('addToHistory', false))
  }

  const api: TemplateRichEditor = {
    view,
    setSegments(segments) {
      const nextDoc = segmentsToTemplateDoc(segments)
      if (nextDoc.eq(view.state.doc)) return
      const tr = view.state.tr
        .replaceWith(0, view.state.doc.content.size, nextDoc.content)
        .setMeta('externalSync', true)
        .setMeta('addToHistory', false)
      view.dispatch(tr)
    },
    setEditable(nextEditable) {
      if (editable === nextEditable) return
      editable = nextEditable
      view.setProps({ ...view.props, editable: () => editable })
      redraw()
      emitQuery(view.state)
    },
    setPlaceholder(nextPlaceholder) {
      if (placeholder === nextPlaceholder) return
      placeholder = nextPlaceholder
      redraw()
    },
    setAttributes(attrs) {
      const prevKeys = new Set(Object.keys(managedAttrs))
      managedAttrs = { ...attrs }
      for (const key of prevKeys) {
        if (attrs[key] === undefined) {
          view.dom.removeAttribute(key)
        }
      }
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined) view.dom.removeAttribute(k)
        else view.dom.setAttribute(k, v)
      }
    },
    redraw,
    insertChip(segment, range) {
      if (!editable) return
      const chip = templateSchema.nodes.templateChip.create(
        segmentToChipAttrs(segment),
      )
      const from = range ? range.from : view.state.selection.from
      const to = range ? range.to : view.state.selection.to
      const tr = view.state.tr.replaceWith(from, to, chip)
      const afterPos = Math.min(from + chip.nodeSize, tr.doc.content.size)
      tr.setSelection(TextSelection.near(tr.doc.resolve(afterPos), 1))
      view.dispatch(tr)
      view.focus()
    },
    getHashQuery() {
      return editable ? detectTemplateHashQuery(view.state) : null
    },
    focus() {
      view.focus()
    },
    destroy() {
      EDITORS_BY_DOM.delete(view.dom)
      chipRedrawers.clear()
      view.destroy()
    },
  }
  EDITORS_BY_DOM.set(view.dom, api)
  return api
}
