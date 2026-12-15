import { mergeAttributes, Node } from '@tiptap/core'
import {
  anyString,
  nonEmptyString,
  withoutForbidden,
} from './formatConstraints'
import { MENTION_NODE, MENTION_USER_ATTR } from './storedNames'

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
          const user = withoutForbidden(
            element.getAttribute('data-user-id') ?? '',
          )
          return user === '' ? null : user
        },
        renderHTML: (attributes) =>
          attributes[MENTION_USER_ATTR]
            ? { 'data-user-id': attributes[MENTION_USER_ATTR] }
            : {},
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
    const rawId =
      typeof attributes['data-user-id'] === 'string'
        ? attributes['data-user-id']
        : ''
    const className = rawId.startsWith('group:')
      ? 'user-mention group-mention'
      : 'user-mention'
    return [
      'span',
      mergeAttributes(attributes, { class: className }),
      `@${label}`,
    ]
  },
})
