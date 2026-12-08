/**
 * The names the rich-text editor stores in the shared document: its nodes,
 * their attributes, its marks, and the body's root (DR-0068 (a), (c)). The
 * Yjs binding writes a node's name as its element's name, an attribute's
 * name as the element's attribute, and a mark's name as a formatting
 * attribute of the text, so every editor and reader of stored rich text
 * names them through these constants and never by a literal.
 *
 * Each is the format's name (`fixtures/rich-text/v1/names.json`), which
 * `storedNames.test.ts` holds them to, beside the core's own constants in
 * `src/crdt.rs`. Package 5 step 5d-2 gave them these values; before it they
 * held the names Tiptap gives its nodes (`flowSection`, `paragraph`, …).
 */

/** A text or heading block of the page body. */
export const SECTION_NODE = 'section'

/** A block of the page body that is not text (a widget). */
export const WIDGET_NODE = 'widget'

/** A reference to a document, its section, or its property. */
export const REF_NODE = 'ref'

/** The referenced document's id, on a reference. */
export const REF_DOC_ATTR = 'doc'

/** The referenced section's id, on a reference. */
export const REF_SECTION_ATTR = 'section'

/** The referenced property's id, on a reference. */
export const REF_PROPERTY_ATTR = 'property'

/** A JSON Pointer of dictionary keys below the referenced property. */
export const REF_PATH_ATTR = 'path'

/** A mention of a member. */
export const MENTION_NODE = 'mention'

/** The mentioned member's id, on a mention. */
export const MENTION_USER_ATTR = 'user'

/** A paragraph. */
export const PARAGRAPH_NODE = 'p'

/** A heading, holding its `level` (`HEADING_LEVEL_ATTR`). */
export const HEADING_NODE = 'h'

/** A heading's level, 1 to 6. */
export const HEADING_LEVEL_ATTR = 'level'

/** A paragraph's or heading's alignment. */
export const ALIGN_ATTR = 'align'

/** A bulleted list. */
export const BULLET_LIST_NODE = 'ul'

/** A numbered list. */
export const ORDERED_LIST_NODE = 'ol'

/** An item of a bulleted or numbered list. */
export const LIST_ITEM_NODE = 'li'

/** A quotation. */
export const QUOTE_NODE = 'quote'

/** A block of code. */
export const CODE_BLOCK_NODE = 'pre'

/** A code block's language. */
export const CODE_LANG_ATTR = 'lang'

/** A horizontal rule. */
export const RULE_NODE = 'hr'

/** A line break inside a block. */
export const BREAK_NODE = 'br'

/** Bold text. */
export const BOLD_MARK = 'b'

/** Italic text. */
export const ITALIC_MARK = 'i'

/** Underlined text. */
export const UNDERLINE_MARK = 'u'

/** Struck-out text. */
export const STRIKE_MARK = 's'

/** Inline code; it holds no other mark. */
export const CODE_MARK = 'code'

/** A link, holding only `href` and `title`. */
export const LINK_MARK = 'link'

/** Coloured text, holding its colour as `COLOR_VALUE_ATTR`. */
export const COLOR_MARK = 'color'

/** A colour mark's colour, `#rrggbb`. */
export const COLOR_VALUE_ATTR = 'value'

/**
 * The section key of a page's authored body; its Yjs root is
 * `richTextRoot(PAGE_BODY_ROOT)`, `text:body`.
 */
export const PAGE_BODY_ROOT = 'body'
