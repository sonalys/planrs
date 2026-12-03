import type { SectionType } from './types'

/**
 * The content types and declared sections of the documents the workspace is
 * built from. Kept free of app state so code outside the app, such as the
 * agent session script that seeds the demo through the API, uses the same
 * values.
 */

/** The content type of a page document. */
export const PAGE_CONTENT_TYPE = 'page'

/** The sections every page document declares. */
export const PAGE_TEMPLATE_SECTIONS: Record<string, SectionType> = {
  checklist: 'array',
  scratch: 'string',
}

/** The content type of the single workspace index document. */
export const INDEX_CONTENT_TYPE = 'workspace-index'

/** The sections the workspace index declares. */
export const INDEX_TEMPLATE_SECTIONS: Record<string, SectionType> = {
  title: 'string',
  tree: 'string',
  scratch: 'string',
}
