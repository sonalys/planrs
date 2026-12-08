import { generateHTML } from '@tiptap/html'
import { Document } from '@tiptap/extension-document'
import { Paragraph } from '@tiptap/extension-paragraph'
import { Text } from '@tiptap/extension-text'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { MAX_CHECKLIST_INDENT } from '@/lib/models/page/checklistIndent'

/**
 * Task items in a checklist list carry the referenced document id and the row
 * key as attributes. The markup is native Tiptap task-list HTML; each row's
 * label editor is mounted into the item content by ChecklistBlock.
 */
const ChecklistTaskItem = TaskItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      key: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-checklist-key'),
        renderHTML: (attributes) =>
          attributes.key
            ? { 'data-checklist-key': String(attributes.key) }
            : {},
      },
      ref: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-checklist-target'),
        renderHTML: (attributes) =>
          attributes.ref
            ? { 'data-checklist-target': String(attributes.ref) }
            : {},
      },
      indent: {
        default: 0,
        parseHTML: (element) =>
          Number.parseInt(element.getAttribute('data-indent') ?? '', 10) || 0,
        renderHTML: (attributes) =>
          attributes.indent ? { 'data-indent': String(attributes.indent) } : {},
      },
    }
  },
})

const ChecklistTaskList = TaskList.configure({
  HTMLAttributes: { class: 'checklist-list' },
})

/** Build one native task list from the block's reference-backed items. */
function checklistListContent(
  items: readonly ChecklistItemState[],
): Record<string, unknown> {
  if (items.length === 0) return { type: 'doc', content: [] }
  return {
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
          // The stock paragraph of this private schema (`listExtensions`):
          // the HTML a checklist is drawn with, never stored text.
          content: [{ type: 'paragraph' }],
        })),
      },
    ],
  }
}

const listExtensions = [
  Document,
  Paragraph,
  Text,
  ChecklistTaskList,
  ChecklistTaskItem,
]

/** Render the native Tiptap task list markup for the block's items. */
export function checklistListHTML(
  items: readonly ChecklistItemState[],
): string {
  if (items.length === 0) return ''
  return generateHTML(checklistListContent(items), listExtensions)
}
