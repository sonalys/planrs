export interface NewPageBlock {
  block: object
  parent?: string
  before?: string | null
  label?: string
}

export type PageBlockPlace = number | { before: string } | { after: string }
