/**
 * The names the rich-text editor stores in the shared document: its nodes,
 * their attributes, and the body's root (DR-0068 package 5, step 5b). The
 * Yjs binding writes a node's name as its element's name and an attribute's
 * name as the element's attribute, so every editor and reader of stored rich
 * text names them through these constants and never by a literal.
 *
 * Each still holds the name stored today. Package 5's rename (step 5d)
 * changes only the values, to the format's names (DR-0068 (a), (c)) given
 * in each comment, in one merge with its wire version.
 */

/** A text or heading block of the page body. Becomes `section`. */
export const SECTION_NODE = 'flowSection'

/** A block of the page body that is not text (a widget). Becomes `widget`. */
export const WIDGET_NODE = 'sectionWidget'

/** A reference to a document, its section, or its property. Becomes `ref`. */
export const REF_NODE = 'documentReference'

/** The referenced document's id, on a reference. Becomes `doc`. */
export const REF_DOC_ATTR = 'docId'

/** The referenced section's id, on a reference. Becomes `section`. */
export const REF_SECTION_ATTR = 'docSection'

/** The referenced property's name, on a reference. Becomes `property`. */
export const REF_PROPERTY_ATTR = 'docProperty'

/** A mention of a member. Becomes `mention`. */
export const MENTION_NODE = 'userMention'

/** The mentioned member's id, on a mention. Becomes `user`. */
export const MENTION_USER_ATTR = 'userId'

/** A paragraph. Becomes `p`. */
export const PARAGRAPH_NODE = 'paragraph'

/** A heading, holding its `level`. Becomes `h`. */
export const HEADING_NODE = 'heading'

/** A paragraph's or heading's alignment. Becomes `align`. */
export const ALIGN_ATTR = 'textAlign'

/**
 * The section key of a page's authored body; its Yjs root is
 * `richTextRoot(PAGE_BODY_ROOT)`. Becomes `body`.
 */
export const PAGE_BODY_ROOT = 'page-body'
