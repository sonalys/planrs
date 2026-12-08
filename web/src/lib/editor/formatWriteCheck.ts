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

/**
 * Why a node, with everything in it, is not what the format holds: an
 * attribute or a mark's value outside its constraints, a mark set the
 * schema refuses, or content its node does not hold. Null when it fits.
 * The constraints are enforced (`strictAttributes`), as they are not while
 * the binding reads stored content.
 */
function formatMisfit(node: ProseMirrorNode): string | null {
  try {
    strictAttributes(() => node.check())
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** A block at the top of a document, and where it starts. */
interface PlacedBlock {
  node: ProseMirrorNode
  pos: number
}

/**
 * The blocks at the top of `after` that are not in `before`: an unchanged
 * block is the same node before and after a change, so only the blocks a
 * change wrote are read.
 */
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

/** Why the first of `blocks` that is not what the format holds is not, or null. */
function blocksMisfit(blocks: readonly PlacedBlock[]): string | null {
  for (const { node } of blocks) {
    const misfit = formatMisfit(node)
    if (misfit !== null) return misfit
  }
  return null
}

/**
 * A node's or a mark's attributes brought inside their constraints
 * (`repaired`): `attrs` itself when every value fits, a repaired copy, or
 * null when a value fits in no way.
 */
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

/**
 * A transaction bringing every attribute and mark value in `blocks` inside
 * the format's constraints, or null when none is outside them: a node's
 * value is repaired in place, an inline node whose value fits in no way
 * (a mention naming nobody) is removed, and a mark is repaired or, when its
 * value fits in no way, dropped. What is not a value (content a node does
 * not hold) is left as it is.
 */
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
  // Repairs in place move nothing; removals go last, from the end.
  for (const { from, to } of removed.reverse()) transaction.delete(from, to)
  return transaction.docChanged ? transaction : null
}

const formatWriteCheckKey = new PluginKey('formatWriteCheck')

/** Whether a misfit write throws (the tests) rather than being repaired. */
let refuseMisfits = false

/**
 * Makes a write the format does not hold throw from the editor's dispatch,
 * so a test sees it (DR-0068 (c): the suites check every editor
 * transaction). The test setups turn it on; the app repairs the write.
 */
export function refuseFormatMisfitsForTests(on: boolean): void {
  refuseMisfits = on
}

const MISFIT = 'The editor wrote what the rich-text format does not hold'

/**
 * DR-0068 (c), package 5 step 5d-2: the format's constraints are checked
 * where the editor writes. A transaction of this editor (its commands,
 * input rules, paste, and the app's own writes through it) that would store
 * a value the format does not hold throws under the tests, so the path that
 * wrote it is caught. In the app the edit is kept and the value repaired
 * in the same step (`repairTransaction`), and logged: a value the misfit
 * check (`schemaFit.ts`) refuses would make the page read-only for every
 * writer, so no edit of the writer's may store one (FR-EDITOR-069). The
 * binding's own transactions, which bring in what another writer stored,
 * are neither checked nor repaired: content the editor cannot represent is
 * the misfit check's, which runs before the binding reads it.
 */
export const formatWriteCheck = Extension.create({
  name: 'formatWriteCheck',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: formatWriteCheckKey,
        filterTransaction: (transaction) => {
          if (!refuseMisfits) return true
          if (!transaction.docChanged || isChangeOrigin(transaction)) return true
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
