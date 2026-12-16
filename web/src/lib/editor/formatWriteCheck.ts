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

function changedBlocksInRange(
  after: ProseMirrorNode,
  ranges: readonly { from: number; to: number }[],
): PlacedBlock[] {
  const seen = new Set<number>()
  const changed: PlacedBlock[] = []
  const maxPos = after.content.size
  for (const range of ranges) {
    const from = Math.max(0, Math.min(range.from, maxPos))
    const to = Math.max(from, Math.min(range.to, maxPos))
    const $from = after.resolve(from)
    const $to = after.resolve(to)
    const startIdx = $from.index(0)
    const endIdx = Math.min(
      after.childCount - 1,
      $to.depth > 0 ? $to.index(0) : Math.max(startIdx, $to.index(0) - 1),
    )
    if (startIdx >= after.childCount) continue
    let pos = $from.depth > 0 ? $from.before(1) : from
    if ($from.depth === 0) {
      pos = 0
      for (let i = 0; i < startIdx; i += 1) {
        pos += after.child(i).nodeSize
      }
    }
    for (let i = startIdx; i <= endIdx; i += 1) {
      const child = after.child(i)
      if (!seen.has(i)) {
        seen.add(i)
        changed.push({ node: child, pos })
      }
      pos += child.nodeSize
    }
  }
  return changed
}

function changedBlocksForTransactions(
  transactions: readonly Transaction[],
  after: ProseMirrorNode,
): PlacedBlock[] {
  const ranges: { from: number; to: number }[] = []
  for (let t = 0; t < transactions.length; t += 1) {
    const tr = transactions[t]
    if (!tr?.docChanged) continue
    for (let s = 0; s < tr.mapping.maps.length; s += 1) {
      const map = tr.mapping.maps[s]
      if (!map) continue
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        let from = newStart
        let to = newEnd
        for (let nextStep = s + 1; nextStep < tr.mapping.maps.length; nextStep += 1) {
          const nextMap = tr.mapping.maps[nextStep]
          if (!nextMap) continue
          from = nextMap.map(from, -1)
          to = nextMap.map(to, 1)
        }
        for (let nextTr = t + 1; nextTr < transactions.length; nextTr += 1) {
          const later = transactions[nextTr]
          if (!later?.docChanged) continue
          from = later.mapping.map(from, -1)
          to = later.mapping.map(to, 1)
        }
        ranges.push({ from, to })
      })
    }
  }
  if (ranges.length === 0) return []
  return changedBlocksInRange(after, ranges)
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
            changedBlocksForTransactions([transaction], transaction.doc),
          )
          if (misfit !== null) throw new Error(`${MISFIT}: ${misfit}`)
          return true
        },
        appendTransaction: (transactions, _before, after) => {
          if (refuseMisfits) return null
          if (
            !transactions.some((transaction) => transaction.docChanged) ||
            transactions.some((transaction) => isChangeOrigin(transaction))
          ) {
            return null
          }
          const blocks = changedBlocksForTransactions(transactions, after.doc)
          const misfit = blocksMisfit(blocks)
          if (misfit === null) return null
          const repair = repairTransaction(after, blocks)
          const left = repair
            ? blocksMisfit(
                changedBlocksForTransactions([...transactions, repair], repair.doc),
              )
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
