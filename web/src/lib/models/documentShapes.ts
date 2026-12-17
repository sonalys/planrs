import type { SectionType } from './types'

export const PAGE_CONTENT_TYPE = 'page'

export const USER_PROFILE_CONTENT_TYPE = 'user-profile'

export const PAGE_TEMPLATE_SECTIONS: Record<string, SectionType> = {
  checklist: 'array',
  scratch: 'string',
}

export const INDEX_CONTENT_TYPE = 'workspace-index'
