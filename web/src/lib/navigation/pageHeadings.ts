/**
 * The page's headings, as the contents panel lists them (`FR-SECTION-013`,
 * `FR-SECTION-099`, `FR-SECTION-100`, `FR-SECTION-102`, `FR-NAV-016`,
 * DR-0015, DR-0097).
 *
 * A page heading is an `h1`, `h2`, or `h3` heading node with text in one of the
 * page editor's text or heading blocks. Opaque widgets (views, checklists,
 * tables, canvases) and anything outside the page editor, such as the
 * properties panel, hold no page headings. Choosing a heading writes its owning
 * block UUID (`blockId`) to `#/p/<page-id>/b/<block-id>` while scrolling directly
 * to the heading element without moving caret focus.
 */

/** A text or heading block of the page editor (`section` in `virtualSections.ts`). */
const PAGE_TEXT_BLOCK = '[data-flow-editor] [data-page-section][data-section-kind]'
const HEADING = 'h1, h2, h3'

export interface PageHeading {
  element: HTMLElement
  text: string
  level: 1 | 2 | 3
  /** Owning text or heading block UUID (`FR-NAV-016`). */
  blockId: string
}

function headingText(element: HTMLElement): string {
  return (element.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function headingLevel(element: HTMLElement): 1 | 2 | 3 {
  return element.tagName === 'H1' ? 1 : element.tagName === 'H3' ? 3 : 2
}

/** The headings with text in one text or heading block, in order. */
function blockHeadings(block: Element): HTMLElement[] {
  return [...block.querySelectorAll<HTMLElement>(HEADING)].filter(
    (element) => headingText(element) !== '',
  )
}

/** Every page heading under `root`, in page order. */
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
