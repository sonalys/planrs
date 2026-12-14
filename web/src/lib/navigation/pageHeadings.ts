const PAGE_TEXT_BLOCK =
  '[data-flow-editor] [data-page-section][data-section-kind]'
const HEADING = 'h1, h2, h3'

export interface PageHeading {
  element: HTMLElement
  text: string
  level: 1 | 2 | 3

  blockId: string
}

function headingText(element: HTMLElement): string {
  return (element.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function headingLevel(element: HTMLElement): 1 | 2 | 3 {
  return element.tagName === 'H1' ? 1 : element.tagName === 'H3' ? 3 : 2
}

function blockHeadings(block: Element): HTMLElement[] {
  return [...block.querySelectorAll<HTMLElement>(HEADING)].filter(
    (element) => headingText(element) !== '',
  )
}

export function pageHeadings(root: ParentNode): PageHeading[] {
  const headings: PageHeading[] = []
  for (const block of root.querySelectorAll<HTMLElement>(PAGE_TEXT_BLOCK)) {
    const blockId = block.dataset.pageSection ?? ''
    if (blockId === '') continue
    for (const element of blockHeadings(block)) {
      headings.push({
        element,
        text: headingText(element),
        level: headingLevel(element),
        blockId,
      })
    }
  }
  return headings
}
