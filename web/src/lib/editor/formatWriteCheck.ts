import { Extension } from '@tiptap/core'
import { isChangeOrigin } from '@tiptap/extension-collaboration'
import type {
  Attrs,
  MarkType,
  NodeType,
  Node as ProseMirrorNode,
} from '@tiptap/pm/model'
import {
  type EditorState,
  Plugin,
  PluginKey,
  type Transaction,
} from '@tiptap/pm/state'
import { repaired, strictAttributes } from './formatConstraints'

function formatMisfit(node: ProseMirrorNode): string | null {
  try {
    strictAttributes(() => node.check())
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

interface PlacedBlock {
  node: ProseMirrorNode
  pos: number
}

function changedBlocks(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
): PlacedBlock[] {
  const kept = new Set<ProseMirrorNode>()
  before.forEach((child) => {
    kept.add(child)
  })
  const changed: PlacedBlock[] = []
  after.forEach((child, pos) => {
    if (!kept.has(child)) changed.push({ node: child, pos })
  })
  return changed
}

function blocksMisfit(blocks: readonly PlacedBlock[]): string | null {
  for (const { node } of blocks) {
    const misfit = formatMisfit(node)
    if (misfit !== null) return misfit
  }
  return null
}

function repairedAttrs(type: NodeType | MarkType, attrs: Attrs): Attrs | null {
  let fixed: Record<string, unknown> | null = null
  for (const [name, spec] of Object.entries(type.spec.attrs ?? {})) {
    const value = attrs[name]
    const repair = repaired(spec.validate, value, spec.default)
    if (repair === null) return null
    if (repair.value !== value) {
      fixed ??= { ...attrs }
      fixed[name] = repair.value
    }
  }
  return fixed ?? attrs
}

function repairTransaction(
  state: EditorState,
  blocks: readonly PlacedBlock[],
): Transaction | null {
  const transaction = state.tr
  const removed: { from: number; to: number }[] = []
  const visit = (node: ProseMirrorNode, pos: number): boolean => {
    const end = pos + node.nodeSize
    if (!node.isText) {
      const attrs = repairedAttrs(node.type, node.attrs)
      if (attrs === null && node.isInline) {
        removed.push({ from: pos, to: end })
        return false
      }
      if (attrs !== null && attrs !== node.attrs) {
        transaction.setNodeMarkup(pos, undefined, attrs)
      }
    }
    for (const mark of node.marks) {
      const attrs = repairedAttrs(mark.type, mark.attrs)
      if (attrs === mark.attrs) continue
      transaction.removeMark(pos, end, mark)
      if (attrs !== null) transaction.addMark(pos, end, mark.type.create(attrs))
    }
    return true
  }
  for (const { node, pos } of blocks) {
    if (!visit(node, pos)) continue
    node.descendants((child, offset) => visit(child, pos + 1 + offset))
  }
  for (const { from, to } of removed.reverse()) transaction.delete(from, to)
  return transaction.docChanged ? transaction : null
}

const formatWriteCheckKey = new PluginKey('formatWriteCheck')

let refuseMisfits = false

export function refuseFormatMisfitsForTests(on: boolean): void {
  refuseMisfits = on
}

const MISFIT = 'The editor wrote what the rich-text format does not hold'

export const formatWriteCheck = Extension.create({
  name: 'formatWriteCheck',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: formatWriteCheckKey,
        filterTransaction: (transaction) => {
          if (!refuseMisfits) return true
          if (!transaction.docChanged || isChangeOrigin(transaction))
            return true
          const misfit = blocksMisfit(
            changedBlocks(transaction.before, transaction.doc),
          )
          if (misfit !== null) throw new Error(`${MISFIT}: ${misfit}`)
          return true
        },
        appendTransaction: (transactions, before, after) => {
          if (refuseMisfits) return null
          if (
            !transactions.some((transaction) => transaction.docChanged) ||
            transactions.some((transaction) => isChangeOrigin(transaction))
          ) {
            return null
          }
          const blocks = changedBlocks(before.doc, after.doc)
          const misfit = blocksMisfit(blocks)
          if (misfit === null) return null
          const repair = repairTransaction(after, blocks)
          const left = repair
            ? blocksMisfit(changedBlocks(before.doc, repair.doc))
            : misfit
          console.error(
            left === null
              ? `${MISFIT}, repaired: ${misfit}`
              : `${MISFIT}, not repaired: ${left}`,
          )
          return repair
        },
      }),
    ]
  },
})
