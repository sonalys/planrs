import { DOMSerializer, Schema } from '@tiptap/pm/model'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { MAX_CHECKLIST_INDENT } from '@/lib/models/page/checklistIndent'

const checklistSchema = new Schema({
  nodes: {
    doc: { content: 'taskList*' },
    taskList: {
      group: 'block',
      content: 'taskItem+',
      toDOM() {
        return ['ul', { 'data-type': 'taskList', class: 'checklist-list' }, 0]
      },
    },
    taskItem: {
      content: 'paragraph block*',
      attrs: {
        checked: { default: false },
        key: { default: null },
        ref: { default: null },
        indent: { default: 0 },
      },
      toDOM(node) {
        const attrs: Record<string, string> = {
          'data-type': 'taskItem',
          'data-checked': String(Boolean(node.attrs.checked)),
        }
        if (node.attrs.key) attrs['data-checklist-key'] = String(node.attrs.key)
        if (node.attrs.ref) {
          attrs['data-checklist-target'] = String(node.attrs.ref)
        }
        if (node.attrs.indent) attrs['data-indent'] = String(node.attrs.indent)
        return [
          'li',
          attrs,
          [
            'label',
            [
              'input',
              {
                type: 'checkbox',
                checked: node.attrs.checked ? 'checked' : null,
              },
            ],
            ['span'],
          ],
          ['div', 0],
        ]
      },
    },
    paragraph: {
      group: 'block',
      content: 'text*',
      toDOM() {
        return ['p', 0]
      },
    },
    text: { group: 'inline' },
  },
})

const checklistSerializer = DOMSerializer.fromSchema(checklistSchema)

export function checklistListHTML(
  items: readonly ChecklistItemState[],
): string {
  if (items.length === 0) return ''
  const doc = checklistSchema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'taskList',
        content: items.map((item) => ({
          type: 'taskItem',
          attrs: {
            checked: item.done,
            key: item.key,
            ref: item.targetId,
            indent: Math.min(item.indent, MAX_CHECKLIST_INDENT),
          },
          content: [{ type: 'paragraph' }],
        })),
      },
    ],
  })
  const host = document.createElement('div')
  host.appendChild(checklistSerializer.serializeFragment(doc.content))
  return host.innerHTML
}
