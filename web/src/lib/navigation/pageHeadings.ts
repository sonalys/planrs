/**
 * The page's headings, as the contents panel lists them and a `toc:` focus key
 * finds them again (FR-SECTION-013, FR-SECTION-100, DR-0015).
 *
 * A page heading is an `h1`, `h2`, or `h3` heading node with text in one of the
 * page editor's text or heading blocks. Opaque widgets (views, checklists,
 * tables, canvases) and anything outside the page editor, such as the
 * properties panel, hold no page headings. The headings carry no id of their
 * own, so a focus key names a heading by its block and its place among that
 * block's headings: `toc:<block id>:<index>`.
 */

/** A text or heading block of the page editor (`flowSection` in `virtualSections.ts`). */
const PAGE_TEXT_BLOCK = '[data-flow-editor] [data-page-section][data-section-kind]'
const HEADING = 'h1, h2, h3'

export const TOC_FOCUS_PREFIX = 'toc:'

export interface PageHeading {
  element: HTMLElement
  text: string
  level: 1 | 2 | 3
  /** `toc:<block id>:<index>`. */
  focusKey: string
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
    blockHeadings(block).forEach((element, index) => {
      headings.push({
        element,
        text: headingText(element),
        level: headingLevel(element),
        focusKey: `${TOC_FOCUS_PREFIX}${blockId}:${index}`,
      })
    })
  }
  return headings
}

/** The heading a `toc:` focus key names, when it is on the page. */
export function pageHeadingForFocusKey(
  key: string,
  root: ParentNode = document,
): HTMLElement | null {
  if (!key.startsWith(TOC_FOCUS_PREFIX)) return null
  const rest = key.slice(TOC_FOCUS_PREFIX.length)
  const separator = rest.lastIndexOf(':')
  if (separator <= 0) return null
  const blockId = rest.slice(0, separator)
  const index = Number(rest.slice(separator + 1))
  if (!Number.isInteger(index) || index < 0) return null
  for (const block of root.querySelectorAll<HTMLElement>(PAGE_TEXT_BLOCK)) {
    if (block.dataset.pageSection !== blockId) continue
    return blockHeadings(block)[index] ?? null
  }
  return null
}
