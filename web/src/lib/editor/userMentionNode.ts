import { mergeAttributes, Node } from '@tiptap/core'
import { anyString, nonEmptyString, withoutForbidden } from './formatConstraints'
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
        parseHTML: (element) => {
          const user = withoutForbidden(element.getAttribute('data-user-id') ?? '')
          return user === '' ? null : user
        },
        renderHTML: (attributes) =>
          attributes[MENTION_USER_ATTR]
            ? { 'data-user-id': attributes[MENTION_USER_ATTR] }
            : {},
        // A mention names its member: required, never empty.
        validate: nonEmptyString(`${MENTION_NODE}.${MENTION_USER_ATTR}`, {
          nullable: false,
        }),
      },
      label: {
        default: '',
        parseHTML: (element) =>
          withoutForbidden(element.textContent?.replace(/^@/, '') ?? ''),
        renderHTML: () => ({}),
        validate: anyString(`${MENTION_NODE}.label`),
      },
    }
  },
  parseHTML() {
    // A mention that names nobody is no mention: its text is kept as text.
    return [
      {
        tag: '[data-user-id]',
        getAttrs: (element) =>
          withoutForbidden(element.getAttribute('data-user-id') ?? '') === ''
            ? false
            : null,
      },
    ]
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
