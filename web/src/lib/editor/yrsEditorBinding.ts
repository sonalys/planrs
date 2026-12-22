import { keymap } from '@tiptap/pm/keymap'
import {
  Fragment,
  type Mark,
  type Node as ProseMirrorNode,
  type ResolvedPos,
  type Schema,
} from '@tiptap/pm/model'
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import {
  AddMarkStep,
  AttrStep,
  RemoveMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
} from '@tiptap/pm/transform'
import type { EditorView } from '@tiptap/pm/view'
import type { WasmCrdtDocument, WasmEditorBridge } from '@/lib/api/wasm'
import {
  emitCrdtLocalUpdate,
  notifyLabelEdited,
  onCrdtExternalChange,
} from '@/lib/collab/crdtBus'
import { strictAttributes } from './formatConstraints'
import { pmJsonMisfit } from './schemaFit'

export interface YrsEditorSyncMeta {
  isRemote?: boolean
  isUndo?: boolean
}

export interface YrsEditorSyncState {
  bridge: WasmEditorBridge
  doc: WasmCrdtDocument | null
  labelId: string | null
  isChangeOrigin: boolean
  isUndoRedoOperation: boolean
}

export const HISTORY_BOUNDARY_META = 'planrsHistoryBoundary'

export const yrsEditorSyncPluginKey = new PluginKey<YrsEditorSyncState>(
  'yrsEditorSync',
)

export function isWasmChangeOrigin(tr: Transaction): boolean {
  const meta = tr.getMeta(yrsEditorSyncPluginKey) as
    | YrsEditorSyncMeta
    | undefined
  return Boolean(meta?.isRemote)
}

export function isYrsEditorUndo(tr: Transaction): boolean {
  const meta = tr.getMeta(yrsEditorSyncPluginKey) as
    | YrsEditorSyncMeta
    | undefined
  return Boolean(meta?.isUndo)
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0)
  }
  return btoa(binary)
}

export function base64ToBytes(encoded: string): Uint8Array | null {
  try {
    const binary = atob(encoded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

interface SubtreePatch {
  path: number[]
  node: Record<string, unknown>
}

interface RootSplice {
  index: number
  delete: number
  nodes: Record<string, unknown>[]
}

type RemotePatch =
  | { kind: 'none' }
  | { kind: 'subtrees'; patches: SubtreePatch[] }
  | { kind: 'rootSplices'; splices: RootSplice[] }
  | { kind: 'full'; doc: Record<string, unknown> }

type LocalBatchOp =
  | {
      op: 'editText'
      path: number[]
      offset: number
      delete: number
      insert: string
      marks: Record<string, unknown>
      clear_marks: string[]
    }
  | {
      op: 'formatText'
      path: number[]
      offset: number
      len: number
      mark: string
      attrs: Record<string, unknown> | null
    }
  | {
      op: 'setAttr'
      path: number[]
      key: string
      value: unknown
    }
  | {
      op: 'splitBlock'
      parent_path: number[]
      child_idx: number
      xml_child_idx: number
      offset: number
      new_tag: string
      new_attrs: Record<string, unknown>
    }
  | {
      op: 'joinBlocks'
      parent_path: number[]
      first_child_idx: number
    }
  | {
      op: 'replaceChildren'
      parent_path: number[]
      start_idx: number
      delete_count: number
      nodes: Record<string, unknown>[]
    }

const DELETE_ALL_CHILDREN = 0xffff_ffff

function ancestorPath($pos: ResolvedPos, depth: number): number[] {
  const path: number[] = []
  for (let d = 0; d < depth; d += 1) {
    path.push($pos.index(d))
  }
  return path
}

function resolveInlineLocation(
  textblock: ProseMirrorNode,
  parentOffset: number,
  preferLeftText = true,
): { xmlChildIdx: number; textOffset: number; isText: boolean } {
  if (textblock.childCount === 0) {
    return { xmlChildIdx: 0, textOffset: 0, isText: true }
  }
  let pmOffset = 0
  let xmlChildIdx = 0
  let i = 0
  while (i < textblock.childCount) {
    const child = textblock.child(i)
    if (child.isText) {
      const runStart = pmOffset
      let runLen = 0
      while (i < textblock.childCount && textblock.child(i).isText) {
        runLen += textblock.child(i).nodeSize
        i += 1
      }
      const runEnd = runStart + runLen
      if (
        parentOffset < runEnd ||
        (parentOffset === runEnd &&
          (preferLeftText || i === textblock.childCount))
      ) {
        return {
          xmlChildIdx,
          textOffset: Math.max(0, parentOffset - runStart),
          isText: true,
        }
      }
      pmOffset = runEnd
      xmlChildIdx += 1
    } else {
      if (parentOffset === pmOffset) {
        return { xmlChildIdx, textOffset: 0, isText: false }
      }
      pmOffset += child.nodeSize
      xmlChildIdx += 1
      i += 1
    }
  }
  return { xmlChildIdx, textOffset: 0, isText: false }
}

function xmlLocationToParentOffset(
  textblock: ProseMirrorNode,
  targetXmlChildIdx: number,
  textOffset: number,
): number {
  if (!textblock.inlineContent) {
    let offset = 0
    const limit = Math.min(targetXmlChildIdx, textblock.childCount)
    for (let i = 0; i < limit; i += 1) {
      offset += textblock.child(i).nodeSize
    }
    return offset
  }
  let pmOffset = 0
  let xmlChildIdx = 0
  let i = 0
  while (i < textblock.childCount) {
    const child = textblock.child(i)
    if (child.isText) {
      let runLen = 0
      while (i < textblock.childCount && textblock.child(i).isText) {
        runLen += textblock.child(i).nodeSize
        i += 1
      }
      if (xmlChildIdx === targetXmlChildIdx) {
        return pmOffset + Math.min(textOffset, runLen)
      }
      pmOffset += runLen
      xmlChildIdx += 1
    } else {
      if (xmlChildIdx === targetXmlChildIdx) {
        return pmOffset
      }
      pmOffset += child.nodeSize
      xmlChildIdx += 1
      i += 1
    }
  }
  return pmOffset
}

function marksRecord(marks: readonly Mark[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const mark of marks) {
    if (mark.type.name === 'ychange') continue
    out[mark.type.name] = mark.attrs
  }
  return out
}

function clearMarkNames(
  prevMarks: readonly Mark[],
  nextMarks: readonly Mark[],
): string[] {
  if (prevMarks.length === 0) return []
  const nextNames = new Set(nextMarks.map((m) => m.type.name))
  const cleared: string[] = []
  for (const prev of prevMarks) {
    if (prev.type.name !== 'ychange' && !nextNames.has(prev.type.name)) {
      cleared.push(prev.type.name)
    }
  }
  return cleared
}

function rangeHasInlineAtom(
  textblock: ProseMirrorNode,
  fromOffset: number,
  toOffset: number,
): boolean {
  let pos = 0
  for (let i = 0; i < textblock.childCount; i += 1) {
    const child = textblock.child(i)
    const end = pos + child.nodeSize
    if (end > fromOffset && pos < toOffset && !child.isText) {
      return true
    }
    pos = end
  }
  return false
}

function nodeContentJson(node: ProseMirrorNode): Record<string, unknown>[] {
  const list: Record<string, unknown>[] = []
  for (let i = 0; i < node.childCount; i += 1) {
    list.push(node.child(i).toJSON() as Record<string, unknown>)
  }
  return list
}

function resolveNodeAtPath(
  doc: ProseMirrorNode,
  path: readonly number[],
): ProseMirrorNode | null {
  let current: ProseMirrorNode = doc
  for (const idx of path) {
    if (idx < 0 || idx >= current.childCount) return null
    current = current.child(idx)
  }
  return current
}

function pathStartPos(doc: ProseMirrorNode, path: readonly number[]): number {
  let current: ProseMirrorNode = doc
  let pos = 0
  for (const idx of path) {
    for (let i = 0; i < idx; i += 1) {
      pos += current.child(i).nodeSize
    }
    current = current.child(idx)
    pos += 1
  }
  return pos
}

function pathNodeRange(
  doc: ProseMirrorNode,
  path: readonly number[],
): { from: number; to: number } | null {
  if (path.length === 0) return { from: 0, to: doc.content.size }
  let current: ProseMirrorNode = doc
  let pos = 0
  for (let depth = 0; depth < path.length; depth += 1) {
    const idx = path[depth]
    if (idx === undefined || idx < 0 || idx >= current.childCount) return null
    for (let i = 0; i < idx; i += 1) {
      pos += current.child(i).nodeSize
    }
    const next = current.child(idx)
    if (depth === path.length - 1) {
      return { from: pos, to: pos + next.nodeSize }
    }
    pos += 1
    current = next
  }
  return null
}

function buildLcaReplaceOp(
  beforeDoc: ProseMirrorNode,
  afterDoc: ProseMirrorNode,
  from: number,
  to: number,
  step: Step,
  forceBlockParent: boolean,
): LocalBatchOp {
  const $fromBefore = beforeDoc.resolve(from)
  const $toBefore = beforeDoc.resolve(to)
  let lcaDepth = $fromBefore.sharedDepth(to)
  if (step instanceof ReplaceStep) {
    if (step.slice.openStart > 0) {
      lcaDepth = Math.min(lcaDepth, $fromBefore.depth - step.slice.openStart)
    }
    if (step.slice.openEnd > 0) {
      lcaDepth = Math.min(lcaDepth, $toBefore.depth - step.slice.openEnd)
    }
    if (lcaDepth < 0) lcaDepth = 0
  }
  if (
    forceBlockParent &&
    $fromBefore.node(lcaDepth).isTextblock &&
    lcaDepth > 0
  ) {
    lcaDepth -= 1
  }
  const parentBefore = $fromBefore.node(lcaDepth)
  const parentPath = ancestorPath($fromBefore, lcaDepth)

  if (parentBefore.isTextblock) {
    const parentPos = $fromBefore.before(lcaDepth)
    const mappedParentPos = step.getMap().map(parentPos, -1)
    const afterParent = afterDoc.nodeAt(mappedParentPos)
    return {
      op: 'replaceChildren',
      parent_path: parentPath,
      start_idx: 0,
      delete_count: DELETE_ALL_CHILDREN,
      nodes: afterParent ? nodeContentJson(afterParent) : [],
    }
  }

  const startIdx = $fromBefore.index(lcaDepth)
  const endIdxBefore =
    $toBefore.depth > lcaDepth
      ? $toBefore.indexAfter(lcaDepth)
      : $toBefore.index(lcaDepth)
  const deleteCount = Math.max(0, endIdxBefore - startIdx)

  const parentStartPos = lcaDepth === 0 ? 0 : $fromBefore.start(lcaDepth)
  let endPosBefore = parentStartPos
  for (let i = 0; i < endIdxBefore; i += 1) {
    endPosBefore += parentBefore.child(i).nodeSize
  }
  const mappedEndPos = step.getMap().map(endPosBefore, 1)
  const afterParent = resolveNodeAtPath(afterDoc, parentPath)
  const afterParentStart = pathStartPos(afterDoc, parentPath)
  const newNodes: Record<string, unknown>[] = []
  if (afterParent) {
    let cursor = afterParentStart
    for (let i = 0; i < afterParent.childCount; i += 1) {
      const child = afterParent.child(i)
      const childEnd = cursor + child.nodeSize
      if (i >= startIdx && cursor < mappedEndPos) {
        newNodes.push(child.toJSON() as Record<string, unknown>)
      }
      cursor = childEnd
    }
  }
  return {
    op: 'replaceChildren',
    parent_path: parentPath,
    start_idx: startIdx,
    delete_count: deleteCount,
    nodes: newNodes,
  }
}

function translateStep(
  step: Step,
  beforeDoc: ProseMirrorNode,
  afterDoc: ProseMirrorNode,
): LocalBatchOp[] {
  if (step instanceof ReplaceStep) {
    const $from = beforeDoc.resolve(step.from)
    const $to = beforeDoc.resolve(step.to)
    const slice = step.slice

    if (
      $from.sameParent($to) &&
      $from.parent.isTextblock &&
      slice.openStart === 0 &&
      slice.openEnd === 0
    ) {
      const textblock = $from.parent
      const blockPath = ancestorPath($from, $from.depth)
      const fromOff = $from.parentOffset
      const toOff = $to.parentOffset
      const sliceChildCount = slice.content.childCount
      const sliceOnlySingleOrNoText =
        sliceChildCount === 0 ||
        (sliceChildCount === 1 && slice.content.firstChild?.isText === true)

      if (
        sliceOnlySingleOrNoText &&
        !rangeHasInlineAtom(textblock, fromOff, toOff)
      ) {
        const locFrom = resolveInlineLocation(textblock, fromOff, true)
        const locTo = resolveInlineLocation(textblock, toOff, true)
        if (
          locFrom.isText &&
          locTo.isText &&
          locFrom.xmlChildIdx === locTo.xmlChildIdx
        ) {
          const textNode =
            sliceChildCount === 1 ? slice.content.firstChild : null
          const insertText = textNode?.text ?? ''
          const nextMarks = textNode ? textNode.marks : []
          const prevMarks = fromOff > 0 ? $from.marks() : []
          return [
            {
              op: 'editText',
              path: [...blockPath, locFrom.xmlChildIdx],
              offset: locFrom.textOffset,
              delete: toOff - fromOff,
              insert: insertText,
              marks: marksRecord(nextMarks),
              clear_marks:
                insertText.length > 0
                  ? clearMarkNames(prevMarks, nextMarks)
                  : [],
            },
          ]
        }
      }

      const afterBlock = resolveNodeAtPath(afterDoc, blockPath)
      return [
        {
          op: 'replaceChildren',
          parent_path: blockPath,
          start_idx: 0,
          delete_count: DELETE_ALL_CHILDREN,
          nodes: afterBlock ? nodeContentJson(afterBlock) : [],
        },
      ]
    }

    if (
      step.from === step.to &&
      $from.parent.isTextblock &&
      $from.depth >= 1 &&
      slice.openStart === 1 &&
      slice.openEnd === 1 &&
      slice.content.childCount === 2 &&
      slice.content.firstChild?.content.size === 0 &&
      slice.content.lastChild?.content.size === 0
    ) {
      const parentDepth = $from.depth - 1
      const parentPath = ancestorPath($from, parentDepth)
      const childIdx = $from.index(parentDepth)
      const loc = resolveInlineLocation($from.parent, $from.parentOffset, true)
      const newBlock = slice.content.lastChild
      if (newBlock) {
        return [
          {
            op: 'splitBlock',
            parent_path: parentPath,
            child_idx: childIdx,
            xml_child_idx: loc.xmlChildIdx,
            offset: loc.textOffset,
            new_tag: newBlock.type.name,
            new_attrs: { ...newBlock.attrs },
          },
        ]
      }
    }

    if (
      slice.size === 0 &&
      $from.depth === $to.depth &&
      $from.depth >= 1 &&
      $from.parent.isTextblock &&
      $to.parent.isTextblock &&
      $from.node($from.depth - 1) === $to.node($to.depth - 1) &&
      $from.index($from.depth - 1) + 1 === $to.index($to.depth - 1) &&
      $from.parentOffset === $from.parent.content.size &&
      $to.parentOffset === 0
    ) {
      const parentDepth = $from.depth - 1
      return [
        {
          op: 'joinBlocks',
          parent_path: ancestorPath($from, parentDepth),
          first_child_idx: $from.index(parentDepth),
        },
      ]
    }

    return [
      buildLcaReplaceOp(
        beforeDoc,
        afterDoc,
        step.from,
        step.to,
        step,
        slice.openStart > 0 || slice.openEnd > 0 || !$from.sameParent($to),
      ),
    ]
  }

  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
    const ops: LocalBatchOp[] = []
    const isAdd = step instanceof AddMarkStep
    beforeDoc.nodesBetween(step.from, step.to, (node, pos) => {
      if (!node.isTextblock) return true
      const contentStart = pos + 1
      const contentEnd = contentStart + node.content.size
      const rangeStart = Math.max(step.from, contentStart) - contentStart
      const rangeEnd = Math.min(step.to, contentEnd) - contentStart
      if (rangeEnd <= rangeStart) return false
      const $inside = beforeDoc.resolve(contentStart)
      const blockPath = ancestorPath($inside, $inside.depth)

      let pmOffset = 0
      let xmlChildIdx = 0
      let i = 0
      while (i < node.childCount) {
        const child = node.child(i)
        if (child.isText) {
          const runStart = pmOffset
          const runParts: Array<{ start: number; end: number; node: ProseMirrorNode }> =
            []
          let runLen = 0
          while (i < node.childCount && node.child(i).isText) {
            const textChild = node.child(i)
            runParts.push({
              start: runStart + runLen,
              end: runStart + runLen + textChild.nodeSize,
              node: textChild,
            })
            runLen += textChild.nodeSize
            i += 1
          }
          const runEnd = runStart + runLen
          const overlapStart = Math.max(rangeStart, runStart)
          const overlapEnd = Math.min(rangeEnd, runEnd)
          if (overlapEnd > overlapStart) {
            if (isAdd) {
              for (const part of runParts) {
                const partStart = Math.max(overlapStart, part.start)
                const partEnd = Math.min(overlapEnd, part.end)
                if (partEnd <= partStart) continue
                for (const existing of part.node.marks) {
                  if (
                    existing.type !== step.mark.type &&
                    step.mark.type.excludes(existing.type)
                  ) {
                    ops.push({
                      op: 'formatText',
                      path: [...blockPath, xmlChildIdx],
                      offset: partStart - runStart,
                      len: partEnd - partStart,
                      mark: existing.type.name,
                      attrs: null,
                    })
                  }
                }
              }
            }
            ops.push({
              op: 'formatText',
              path: [...blockPath, xmlChildIdx],
              offset: overlapStart - runStart,
              len: overlapEnd - overlapStart,
              mark: step.mark.type.name,
              attrs: isAdd ? { ...step.mark.attrs } : null,
            })
          }
          pmOffset = runEnd
          xmlChildIdx += 1
        } else {
          pmOffset += child.nodeSize
          xmlChildIdx += 1
          i += 1
        }
      }
      return false
    })
    return ops
  }

  if (step instanceof AttrStep) {
    const $pos = beforeDoc.resolve(step.pos)
    const childIdx = $pos.parent.isTextblock
      ? resolveInlineLocation($pos.parent, $pos.parentOffset, false).xmlChildIdx
      : $pos.index($pos.depth)
    const path = [...ancestorPath($pos, $pos.depth), childIdx]
    return [
      {
        op: 'setAttr',
        path,
        key: step.attr,
        value: step.value ?? null,
      },
    ]
  }

  if (step instanceof ReplaceAroundStep) {
    return [
      buildLcaReplaceOp(beforeDoc, afterDoc, step.from, step.to, step, true),
    ]
  }

  return [
    {
      op: 'replaceChildren',
      parent_path: [],
      start_idx: 0,
      delete_count: DELETE_ALL_CHILDREN,
      nodes: nodeContentJson(afterDoc),
    },
  ]
}

function dispatchSingleOp(
  bridge: WasmEditorBridge,
  op: LocalBatchOp,
): Uint8Array {
  switch (op.op) {
    case 'editText':
      return bridge.editText(
        new Uint32Array(op.path),
        op.offset,
        op.delete,
        op.insert,
        Object.keys(op.marks).length === 0 ? '{}' : JSON.stringify(op.marks),
        op.clear_marks.length === 0 ? '[]' : JSON.stringify(op.clear_marks),
      )
    case 'formatText':
      return bridge.formatText(
        new Uint32Array(op.path),
        op.offset,
        op.len,
        op.mark,
        op.attrs === null ? 'null' : JSON.stringify(op.attrs),
      )
    case 'setAttr':
      return bridge.setElementAttr(
        new Uint32Array(op.path),
        op.key,
        op.value === null || op.value === undefined
          ? 'null'
          : JSON.stringify(op.value),
      )
    case 'splitBlock':
      return bridge.splitBlock(
        new Uint32Array(op.parent_path),
        op.child_idx,
        op.xml_child_idx,
        op.offset,
        op.new_tag,
        Object.keys(op.new_attrs).length === 0
          ? '{}'
          : JSON.stringify(op.new_attrs),
      )
    case 'joinBlocks':
      return bridge.joinBlocks(
        new Uint32Array(op.parent_path),
        op.first_child_idx,
      )
    case 'replaceChildren':
      return bridge.replaceChildren(
        new Uint32Array(op.parent_path),
        op.start_idx,
        op.delete_count,
        JSON.stringify(op.nodes),
      )
  }
}

function comparePathsDesc(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0)
    if (diff !== 0) return diff
  }
  return b.length - a.length
}

function docFromJsonOrEmpty(
  json: Record<string, unknown>,
  schema: Schema,
): ProseMirrorNode {
  if (!Array.isArray(json.content) || json.content.length === 0) {
    const empty = schema.topNodeType.createAndFill()
    if (empty) return empty
  }
  return schema.nodeFromJSON(json)
}

function validatedDocFromJson(
  json: Record<string, unknown>,
  schema: Schema,
): ProseMirrorNode {
  const misfit = pmJsonMisfit(json, schema)
  if (misfit !== null) throw new Error(misfit)
  const doc = docFromJsonOrEmpty(json, schema)
  strictAttributes(() => doc.check())
  return doc
}

export function hydrateDocFromBridge(
  bridge: WasmEditorBridge,
  schema: Schema,
): { doc: ProseMirrorNode | null; invalid: boolean } {
  bridge.takeRemotePatch()
  if (!bridge.hasContent()) {
    return { doc: null, invalid: false }
  }
  try {
    const json = JSON.parse(bridge.toPmDocJson()) as Record<string, unknown>
    return { doc: validatedDocFromJson(json, schema), invalid: false }
  } catch {
    return { doc: null, invalid: true }
  }
}

function initProseMirrorDocFromBridge(
  bridge: WasmEditorBridge,
  schema: Schema,
  validate = false,
): ProseMirrorNode {
  const raw = bridge.toPmDocJson()
  const json = JSON.parse(raw) as Record<string, unknown>
  return validate
    ? validatedDocFromJson(json, schema)
    : docFromJsonOrEmpty(json, schema)
}

function computeDiffRange(
  oldContent: Fragment,
  nextContent: Fragment,
): { start: number; endA: number; endB: number } | null {
  const start = oldContent.findDiffStart(nextContent)
  if (start === null) return null
  const diffEnd = oldContent.findDiffEnd(nextContent)
  let endA = diffEnd ? diffEnd.a : oldContent.size
  let endB = diffEnd ? diffEnd.b : nextContent.size
  if (endA < start || endB < start) {
    const shift = start - Math.min(endA, endB)
    endA += shift
    endB += shift
  }
  return { start, endA, endB }
}

function replaceNodeContentDiff(
  tr: Transaction,
  contentStart: number,
  oldNode: ProseMirrorNode,
  nextNode: ProseMirrorNode,
): void {
  const diff = computeDiffRange(oldNode.content, nextNode.content)
  if (!diff) return
  const slice = nextNode.slice(diff.start, diff.endB)
  tr.replace(contentStart + diff.start, contentStart + diff.endA, slice)
}

function replaceNodePreservingMarkup(
  tr: Transaction,
  from: number,
  to: number,
  nextNode: ProseMirrorNode,
): void {
  const oldNode = tr.doc.nodeAt(from)
  if (!oldNode || from + oldNode.nodeSize !== to || !oldNode.sameMarkup(nextNode)) {
    tr.replaceWith(from, to, nextNode)
    return
  }
  replaceNodeContentDiff(tr, from + 1, oldNode, nextNode)
}

function applyRemotePatchToTransaction(
  tr: Transaction,
  schema: Schema,
  patchJson: string,
  meta: YrsEditorSyncMeta = { isRemote: true },
  bridge?: WasmEditorBridge,
  validate = false,
): boolean {
  const patch = JSON.parse(patchJson) as RemotePatch
  if (patch.kind === 'none') return false

  tr.setMeta(yrsEditorSyncPluginKey, meta)
  tr.setMeta('addToHistory', false)

  const applyFull = () => {
    if (!bridge) return
    const fullDoc = initProseMirrorDocFromBridge(bridge, schema, validate)
    if (!fullDoc.eq(tr.doc)) {
      replaceNodeContentDiff(tr, 0, tr.doc, fullDoc)
    }
  }

  if (patch.kind === 'subtrees') {
    const sorted = [...patch.patches].sort((a, b) =>
      comparePathsDesc(a.path, b.path),
    )
    const built: Array<{ path: number[]; node: ProseMirrorNode }> = []
    for (const item of sorted) {
      if (validate) {
        const misfit = pmJsonMisfit(item.node, schema)
        if (misfit !== null) throw new Error(misfit)
      }
      const nextNode = schema.nodeFromJSON(item.node)
      if (validate) strictAttributes(() => nextNode.check())
      built.push({ path: item.path, node: nextNode })
    }
    try {
      for (const item of built) {
        const range = pathNodeRange(tr.doc, item.path)
        if (!range) {
          applyFull()
          return tr.docChanged
        }
        replaceNodePreservingMarkup(tr, range.from, range.to, item.node)
      }
      return tr.docChanged
    } catch {
      if (!bridge) throw new Error('Could not apply remote editor patch')
      applyFull()
      return tr.docChanged
    }
  }

  if (patch.kind === 'rootSplices') {
    const built = patch.splices.map((splice) => ({
      index: splice.index,
      delete: splice.delete,
      nodes: splice.nodes.map((node) => {
        if (validate) {
          const misfit = pmJsonMisfit(node, schema)
          if (misfit !== null) throw new Error(misfit)
        }
        const builtNode = schema.nodeFromJSON(node)
        if (validate) strictAttributes(() => builtNode.check())
        return builtNode
      }),
    }))
    try {
      for (const splice of built) {
        let from = 0
        const startIdx = Math.min(splice.index, tr.doc.childCount)
        for (let i = 0; i < startIdx; i += 1) {
          from += tr.doc.child(i).nodeSize
        }
        let to = from
        const endIdx = Math.min(startIdx + splice.delete, tr.doc.childCount)
        for (let i = startIdx; i < endIdx; i += 1) {
          to += tr.doc.child(i).nodeSize
        }
        if (
          splice.nodes.length === 0 &&
          from === 0 &&
          to === tr.doc.content.size
        ) {
          const empty = schema.topNodeType.createAndFill()
          if (empty) {
            replaceNodeContentDiff(tr, 0, tr.doc, empty)
            continue
          }
        }
        if (splice.delete === 1 && splice.nodes.length === 1 && splice.nodes[0]) {
          replaceNodePreservingMarkup(tr, from, to, splice.nodes[0])
          continue
        }
        tr.replaceWith(from, to, Fragment.from(splice.nodes))
      }
      return tr.docChanged
    } catch {
      if (!bridge) throw new Error('Could not apply remote editor patch')
      applyFull()
      return tr.docChanged
    }
  }

  const fullDoc = validate
    ? validatedDocFromJson(patch.doc, schema)
    : docFromJsonOrEmpty(patch.doc, schema)
  replaceNodeContentDiff(tr, 0, tr.doc, fullDoc)
  return tr.docChanged
}

function applyRemotePatchToState(
  state: EditorState,
  patchJson: string,
  meta: YrsEditorSyncMeta = { isRemote: true },
  bridge?: WasmEditorBridge,
  validate = false,
): Transaction | null {
  const tr = state.tr
  return applyRemotePatchToTransaction(
    tr,
    state.schema,
    patchJson,
    meta,
    bridge,
    validate,
  )
    ? tr
    : null
}

function fullSyncTransaction(
  state: EditorState,
  bridge: WasmEditorBridge,
  meta: YrsEditorSyncMeta,
  validate = false,
): Transaction | null {
  const fullDoc = initProseMirrorDocFromBridge(bridge, state.schema, validate)
  if (fullDoc.eq(state.doc)) return null
  const tr = state.tr
  tr.setMeta(yrsEditorSyncPluginKey, meta)
  tr.setMeta('addToHistory', false)
  tr.replaceWith(0, tr.doc.content.size, fullDoc.content)
  return tr.docChanged ? tr : null
}

function applyRemotePatchToView(
  view: EditorView,
  patchJson: string,
  meta: YrsEditorSyncMeta = { isRemote: true },
  bridge?: WasmEditorBridge,
  validate = false,
): boolean {
  const tr = applyRemotePatchToState(
    view.state,
    patchJson,
    meta,
    bridge,
    validate,
  )
  if (!tr) return false
  view.dispatch(tr)
  return true
}

export function stepBridgeHistory(
  state: EditorState,
  tr: Transaction,
  dispatch: ((tr: Transaction) => void) | undefined,
  direction: 'undo' | 'redo',
  onLocalUpdate?: (update: Uint8Array) => void,
): boolean {
  const pluginState = yrsEditorSyncPluginKey.getState(state)
  if (!pluginState) return false
  const { bridge, doc } = pluginState
  const available = direction === 'undo' ? bridge.canUndo() : bridge.canRedo()
  if (!available) return false
  if (!dispatch) return true
  const result = direction === 'undo' ? bridge.undo() : bridge.redo()
  try {
    if (!result.changed) return false
    const update = result.update
    const patchJson = result.patchJson
    const prevDoc = state.doc
    const meta: YrsEditorSyncMeta = { isRemote: true, isUndo: true }
    tr.setMeta(yrsEditorSyncPluginKey, meta)
    tr.setMeta('addToHistory', false)
    applyRemotePatchToTransaction(tr, state.schema, patchJson, meta, bridge)
    if (tr.docChanged) {
      const diff = computeDiffRange(prevDoc.content, tr.doc.content)
      if (diff) {
        const targetPos = Math.max(0, Math.min(diff.endB, tr.doc.content.size))
        tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos), -1))
        tr.scrollIntoView()
      }
    }
    dispatch(tr)
    if (doc && update.byteLength > 0) {
      emitCrdtLocalUpdate(doc, update, { origin: 'undo', fromBridge: true })
    } else if (update.byteLength > 0) {
      onLocalUpdate?.(update)
    }
    return true
  } finally {
    result.free()
  }
}

export function pmPositionToXmlLocation(
  doc: ProseMirrorNode,
  pos: number,
): { path: number[]; offset: number } {
  const clamped = Math.max(0, Math.min(pos, doc.content.size))
  const $pos = doc.resolve(clamped)
  const blockPath = ancestorPath($pos, $pos.depth)
  if ($pos.parent.isTextblock) {
    const loc = resolveInlineLocation($pos.parent, $pos.parentOffset, true)
    if (loc.isText && $pos.parent.childCount > 0) {
      return {
        path: [...blockPath, loc.xmlChildIdx],
        offset: loc.textOffset,
      }
    }
    return { path: blockPath, offset: loc.xmlChildIdx }
  }
  return { path: blockPath, offset: $pos.index($pos.depth) }
}

export function encodePmPositionRelative(
  doc: ProseMirrorNode,
  bridge: WasmEditorBridge,
  pos: number,
  assoc = 0,
): Uint8Array | null {
  try {
    const { path, offset } = pmPositionToXmlLocation(doc, pos)
    return bridge.encodeRelativePosition(new Uint32Array(path), offset, assoc)
  } catch {
    return null
  }
}

function decodeXmlLocationToPmPosition(
  doc: ProseMirrorNode,
  decoded: { path: number[]; offset: number } | null,
): number | null {
  if (!decoded) return null
  if (decoded.path.length === 0) {
    let pos = 0
    const limit = Math.min(decoded.offset, doc.childCount)
    for (let i = 0; i < limit; i += 1) {
      pos += doc.child(i).nodeSize
    }
    return pos
  }
  const parentPath = decoded.path.slice(0, -1)
  const lastIdx = decoded.path[decoded.path.length - 1] ?? 0
  const parent = resolveNodeAtPath(doc, parentPath)
  if (parent?.isTextblock) {
    const start = pathStartPos(doc, parentPath)
    return start + xmlLocationToParentOffset(parent, lastIdx, decoded.offset)
  }
  const target = resolveNodeAtPath(doc, decoded.path)
  if (!target) return null
  const start = pathStartPos(doc, decoded.path)
  return start + xmlLocationToParentOffset(target, decoded.offset, 0)
}

export function decodePmPositionRelative(
  doc: ProseMirrorNode,
  bridge: WasmEditorBridge,
  encoded: Uint8Array,
): number | null {
  try {
    const raw = bridge.decodeRelativePosition(encoded)
    const decoded = JSON.parse(raw) as { path: number[]; offset: number } | null
    return decodeXmlLocationToPmPosition(doc, decoded)
  } catch {
    return null
  }
}

export interface YrsEditorPluginOptions {
  bridge: WasmEditorBridge
  doc?: WasmCrdtDocument | null
  labelId?: string | null
  ownsBridge?: boolean
  initialHydrated?: boolean
  onLocalUpdate?: (update: Uint8Array) => void
  onInvalidContent?: () => void
  onUnitRemoved?: () => void
  isSchemaBlocked?: () => boolean
}

export function seedBridgeFromDocIfEmpty(
  bridge: WasmEditorBridge,
  doc: WasmCrdtDocument | null,
  pmDoc: ProseMirrorNode,
  onLocalUpdate?: (update: Uint8Array) => void,
): boolean {
  if (bridge.hasContent() || bridge.isRemoved()) return false
  const ops: LocalBatchOp[] = [
    {
      op: 'replaceChildren',
      parent_path: [],
      start_idx: 0,
      delete_count: 0,
      nodes: nodeContentJson(pmDoc),
    },
  ]
  const update = bridge.applyLocalBatchNoHistory(JSON.stringify(ops))
  if (update.byteLength > 0) {
    if (doc) {
      emitCrdtLocalUpdate(doc, update, {
        origin: 'seed',
        fromBridge: true,
      })
    } else {
      onLocalUpdate?.(update)
    }
  }
  return true
}

function createYrsEditorPlugin(options: YrsEditorPluginOptions): Plugin {
  const {
    bridge,
    doc = null,
    labelId = null,
    ownsBridge = false,
    initialHydrated = false,
    onLocalUpdate,
    onInvalidContent,
    onUnitRemoved,
    isSchemaBlocked,
  } = options

  return new Plugin<YrsEditorSyncState>({
    key: yrsEditorSyncPluginKey,
    state: {
      init() {
        return {
          bridge,
          doc,
          labelId,
          isChangeOrigin: false,
          isUndoRedoOperation: false,
        }
      },
      apply(tr, pluginState, _oldState, newState) {
        const meta = tr.getMeta(yrsEditorSyncPluginKey) as
          | YrsEditorSyncMeta
          | undefined
        const nextState: YrsEditorSyncState = {
          bridge: pluginState.bridge,
          doc: pluginState.doc,
          labelId: pluginState.labelId,
          isChangeOrigin: Boolean(meta?.isRemote),
          isUndoRedoOperation: Boolean(meta?.isUndo),
        }
        if (!tr.docChanged || meta?.isRemote) return nextState
        if (isSchemaBlocked?.() || bridge.isRemoved()) return nextState

        const recordHistory = tr.getMeta('addToHistory') !== false
        const ops: LocalBatchOp[] = []
        if (!bridge.hasContent()) {
          if (recordHistory) {
            seedBridgeFromDocIfEmpty(
              bridge,
              doc,
              tr.docs[0] ?? _oldState.doc,
              onLocalUpdate,
            )
          } else {
            ops.push({
              op: 'replaceChildren',
              parent_path: [],
              start_idx: 0,
              delete_count: 0,
              nodes: nodeContentJson(newState.doc),
            })
          }
        }
        if (ops.length === 0) {
          for (let i = 0; i < tr.steps.length; i += 1) {
            const step = tr.steps[i]
            const beforeDoc = tr.docs[i]
            const afterDoc =
              i + 1 < tr.docs.length ? tr.docs[i + 1] : newState.doc
            if (!step || !beforeDoc || !afterDoc) continue
            const translated = translateStep(step, beforeDoc, afterDoc)
            for (const op of translated) {
              ops.push(op)
            }
          }
        }
        if (ops.length === 0) return nextState

        const historyBoundary = Boolean(tr.getMeta(HISTORY_BOUNDARY_META))
        if (recordHistory && historyBoundary) bridge.stopCapturing()
        const update = !recordHistory
          ? bridge.applyLocalBatchNoHistory(JSON.stringify(ops))
          : ops.length === 1 && ops[0]
            ? dispatchSingleOp(bridge, ops[0])
            : bridge.applyLocalBatch(JSON.stringify(ops))
        if (recordHistory && historyBoundary) bridge.stopCapturing()
        if (labelId && doc) {
          notifyLabelEdited(doc)
        }
        if (update.byteLength > 0) {
          if (doc) {
            emitCrdtLocalUpdate(doc, update, {
              origin: 'local',
              fromBridge: true,
            })
          } else {
            onLocalUpdate?.(update)
          }
        }
        return nextState
      },
    },
    view(editorView) {
      let syncing = false
      let hadBridgeContent = bridge.hasContent()
      const syncFromBridge = (initial: boolean) => {
        if (syncing || editorView.isDestroyed) return
        if (bridge.isRemoved()) {
          onUnitRemoved?.()
          return
        }
        if (isSchemaBlocked?.()) return
        syncing = true
        try {
          if (initial) {
            if (initialHydrated) {
              bridge.takeRemotePatch()
              hadBridgeContent = bridge.hasContent()
              return
            }
            const hydrated = hydrateDocFromBridge(bridge, editorView.state.schema)
            hadBridgeContent = bridge.hasContent()
            if (hydrated.invalid) {
              onInvalidContent?.()
              return
            }
            if (hydrated.doc && !hydrated.doc.eq(editorView.state.doc)) {
              const tr = editorView.state.tr
              tr.setMeta(yrsEditorSyncPluginKey, { isRemote: true })
              tr.setMeta('addToHistory', false)
              tr.replaceWith(
                0,
                editorView.state.doc.content.size,
                hydrated.doc.content,
              )
              if (tr.docChanged) editorView.dispatch(tr)
            }
          } else {
            const patchJson = bridge.takeRemotePatch()
            if (patchJson === '{"kind":"none"}') return
            const nowHasContent = bridge.hasContent()
            if (!hadBridgeContent || !nowHasContent) {
              const tr = fullSyncTransaction(
                editorView.state,
                bridge,
                { isRemote: true },
                true,
              )
              if (tr) editorView.dispatch(tr)
            } else {
              applyRemotePatchToView(
                editorView,
                patchJson,
                { isRemote: true },
                bridge,
                true,
              )
            }
            hadBridgeContent = nowHasContent
          }
        } catch {
          onInvalidContent?.()
        } finally {
          syncing = false
        }
      }

      syncFromBridge(true)

      const unsub = doc
        ? onCrdtExternalChange(doc, () => {
            syncFromBridge(false)
          })
        : null

      return {
        destroy() {
          unsub?.()
          if (ownsBridge) bridge.free()
        },
      }
    },
  })
}

export function createYrsCollaborationPlugins(
  options: YrsEditorPluginOptions,
): Plugin[] {
  return [
    createYrsEditorPlugin(options),
    keymap({
      'Mod-z': (state, dispatch) =>
        stepBridgeHistory(
          state,
          state.tr,
          dispatch,
          'undo',
          options.onLocalUpdate,
        ),
      'Mod-y': (state, dispatch) =>
        stepBridgeHistory(
          state,
          state.tr,
          dispatch,
          'redo',
          options.onLocalUpdate,
        ),
      'Mod-Shift-z': (state, dispatch) =>
        stepBridgeHistory(
          state,
          state.tr,
          dispatch,
          'redo',
          options.onLocalUpdate,
        ),
    }),
  ]
}
