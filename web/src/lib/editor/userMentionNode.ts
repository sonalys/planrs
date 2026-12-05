import { mergeAttributes, Node } from '@tiptap/core'
import { MENTION_NODE, MENTION_USER_ATTR } from './storedNames'

/**
 * A mention of a user. Each editor extends it with the node view that draws
 * the user's current name: the page's rich text (`RichTextEditor.svelte`)
 * and an automation's expression field (`expressionEditor.ts`, DR-0069). It
 * sits in a module of its own so the expression field does not load the
 * page's other extensions.
 */
export const UserMentionNode = Node.create({
  name: MENTION_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return {
      [MENTION_USER_ATTR]: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-user-id'),
        renderHTML: (attributes) =>
          attributes[MENTION_USER_ATTR]
            ? { 'data-user-id': attributes[MENTION_USER_ATTR] }
            : {},
      },
      label: {
        default: '',
        parseHTML: (element) => element.textContent?.replace(/^@/, '') ?? '',
        renderHTML: () => ({}),
      },
    }
  },
  parseHTML() {
    return [{ tag: '[data-user-id]' }]
  },
  renderHTML({ HTMLAttributes }) {
    const label =
      typeof HTMLAttributes.label === 'string' ? HTMLAttributes.label : ''
    const { label: _label, ...attributes } = HTMLAttributes
    return [
      'span',
      mergeAttributes(attributes, { class: 'user-mention' }),
      `@${label}`,
    ]
  },
})
