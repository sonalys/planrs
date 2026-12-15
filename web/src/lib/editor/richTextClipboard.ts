import { Fragment, Slice } from '@tiptap/pm/model'
import type {
  Node as ProseMirrorNode,
  ResolvedPos,
  Schema,
} from '@tiptap/pm/model'
import {
  groupMentionId,
  groupNameFromMentionId,
  MEMBER_GROUP,
} from '@/lib/models/workspace/users'
import {
  BREAK_NODE,
  CODE_MARK,
  HEADING_NODE,
  MENTION_NODE,
  MENTION_USER_ATTR,
  REF_NODE,
} from './storedNames'

export const PLANRS_CLIPBOARD_MIME = 'application/x-planrs-rich-text+json'

const CLIPBOARD_VERSION = 1

export interface ClipboardMentionUser {
  id: string
  username: string
}

interface ClipboardPayload {
  version: typeof CLIPBOARD_VERSION
  slice: unknown
}

export function clipboardTextFromSlice(
  slice: Slice,
  resolveMention?: (userId: string, label: string) => string,
): string {
  return slice.content.textBetween(
    0,
    slice.content.size,
    '\n\n',
    (node: ProseMirrorNode) => {
      if (node.type.name === REF_NODE) {
        return typeof node.attrs.label === 'string' ? node.attrs.label : ''
      }
      if (node.type.name === MENTION_NODE) {
        const label =
          typeof node.attrs.label === 'string' ? node.attrs.label : ''
        const user = node.attrs[MENTION_USER_ATTR]
        const userId = typeof user === 'string' ? user : ''
        const groupName = groupNameFromMentionId(userId)
        const name =
          groupName || resolveMention?.(userId, label) || label || 'user'
        return `@${name}`
      }
      if (node.type.name === BREAK_NODE) return '\n'
      return ''
    },
  )
}

export function mentionifySlice(
  slice: Slice,
  users: readonly ClipboardMentionUser[],
  groups: readonly { name: string }[] = [],
): Slice | null {
  const schema = slice.content.firstChild?.type.schema
  const mentionType = schema?.nodes[MENTION_NODE]
  if (!schema || !mentionType || (users.length === 0 && groups.length === 0)) {
    return null
  }

  const byName = new Map<string, { id: string; label: string }>()
  for (const group of groups) {
    const name = group.name.trim().toLowerCase()
    if (name !== '') byName.set(name, { id: groupMentionId(name), label: name })
    if (name === MEMBER_GROUP) {
      byName.set('all', { id: groupMentionId(MEMBER_GROUP), label: MEMBER_GROUP })
    }
  }
  for (const user of users) {
    const name = user.username.trim()
    if (name !== '') {
      byName.set(name.toLowerCase(), { id: user.id, label: user.username })
    }
  }
  if (byName.size === 0) return null

  let changed = false

  const transformText = (node: ProseMirrorNode): ProseMirrorNode[] => {
    if (node.marks.some((mark) => mark.type.name === CODE_MARK)) return [node]
    const text = node.text ?? ''
    const parts: ProseMirrorNode[] = []
    let cursor = 0
    let matched = false
    for (const match of text.matchAll(/(?<![\p{L}\p{N}._%+-])@([^\s@]+)/gu)) {
      const token = (match[1] ?? '').replace(/[.,;:!?)\]}"']+$/u, '')
      const target = byName.get(token.toLowerCase())
      if (!target) continue
      const start = match.index ?? 0
      if (start > cursor) {
        parts.push(schema.text(text.slice(cursor, start), node.marks))
      }
      parts.push(
        mentionType.create({
          [MENTION_USER_ATTR]: target.id,
          label: target.label,
        }),
      )
      cursor = start + 1 + token.length
      matched = true
    }
    if (!matched) return [node]
    if (cursor < text.length) {
      parts.push(schema.text(text.slice(cursor), node.marks))
    }
    changed = true
    return parts
  }

  const transformNode = (node: ProseMirrorNode): ProseMirrorNode[] => {
    if (node.type.spec.code) return [node]
    if (node.isText) return transformText(node)
    if (node.isLeaf) return [node]
    const children: ProseMirrorNode[] = []
    let childChanged = false
    node.forEach((child) => {
      const next = transformNode(child)
      if (next.length !== 1 || next[0] !== child) childChanged = true
      children.push(...next)
    })
    if (!childChanged) return [node]
    return [node.copy(Fragment.fromArray(children))]
  }

  const content: ProseMirrorNode[] = []
  slice.content.forEach((node) => {
    content.push(...transformNode(node))
  })
  if (!changed) return null
  return new Slice(Fragment.fromArray(content), slice.openStart, slice.openEnd)
}

export function sliceAt(slice: Slice, position: ResolvedPos): Slice {
  const only = slice.content.childCount === 1 ? slice.content.firstChild : null
  if (
    only?.type.name === HEADING_NODE &&
    slice.openStart === 0 &&
    slice.openEnd === 0 &&
    position.parent.type === only.type
  ) {
    return new Slice(slice.content, 1, 1)
  }
  return slice
}

export function serializePlanrsClipboard(slice: Slice): string {
  const payload: ClipboardPayload = {
    version: CLIPBOARD_VERSION,
    slice: slice.toJSON(),
  }
  return JSON.stringify(payload)
}

export function parsePlanrsClipboard(
  raw: string,
  schema: Schema,
): Slice | null {
  if (raw === '') return null
  try {
    const payload = JSON.parse(raw) as Partial<ClipboardPayload> | null
    if (!payload || payload.version !== CLIPBOARD_VERSION) return null
    if (payload.slice === null || payload.slice === undefined) return null
    return Slice.fromJSON(schema, payload.slice)
  } catch {
    return null
  }
}
