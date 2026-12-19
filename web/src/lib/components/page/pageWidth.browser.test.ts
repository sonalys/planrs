import { page } from 'vitest/browser'
import { describe, expect, it } from 'vitest'

function buildFixture(width: 'thin' | 'wide' | 'full'): {
  host: HTMLElement
  article: HTMLElement
} {
  const host = document.createElement('div')
  host.style.width = '1440px'
  host.style.margin = '0'
  host.style.padding = '0'
  host.innerHTML = `
    <div class="page-shell">
      <article class="page" data-width="${width}">
        <section class="block flow-run page-block" data-testid="text"><div class="page-block-content">Paragraph</div></section>
        <section class="block table-block page-block" data-testid="table"><div class="page-block-content">Table</div></section>
        <section class="block checklist-block page-block" data-testid="checklist"><div class="page-block-content">Checklist</div></section>
        <section class="block recurring-section page-block" data-testid="recurring"><div class="page-block-content">Recurring</div></section>
        <section class="block page-block view-block table-block" data-testid="view-table"><div class="page-block-content">View table</div></section>
        <section class="block canvas-block page-block" data-testid="canvas"><div class="page-block-content"><div class="canvas-slot"><div class="canvas-root"></div></div></div></section>
        <section class="block map-section page-block" data-testid="map"><div class="page-block-content"><div class="map-card-slot"><div class="map-card"></div></div></div></section>
        <section class="block page-block view-block canvas-view-block" data-testid="view-canvas"><div class="page-block-content"><div class="canvas-slot"><div class="canvas-root"></div></div></div></section>
        <section class="block embed-section-block page-block" data-testid="embed"><div class="page-block-content"><div class="embed-card"></div></div></section>
        <section class="block poll-section page-block" data-testid="poll"><div class="page-block-content"><div class="poll-card"></div></div></section>
        <section class="block file-section-block page-block" data-testid="file"><div class="page-block-content"><div class="file-card"></div></div></section>
        <section class="block math-section page-block" data-testid="math"><div class="page-block-content"><div class="math-card"></div></div></section>
        <section class="block comments-section page-block" data-testid="comments"><div class="page-block-content"><div class="comments-card"></div></div></section>
      </article>
    </div>
  `
  document.body.append(host)
  const article = host.querySelector<HTMLElement>('article.page')
  if (!article) throw new Error('missing article.page')
  return { host, article }
}

describe('document width layout and centered opaque blocks', () => {
  it('renders thin (760px), wide (1140px, +50%), and full (100%) while keeping opaque blocks at 664px centered', async () => {
    await page.viewport(1480, 900)
    const opaqueIds = [
      'canvas',
      'map',
      'view-canvas',
      'embed',
      'poll',
      'file',
      'math',
      'comments',
    ]
    const fluidIds = ['text', 'table', 'checklist', 'recurring', 'view-table']

    const cases: Array<{
      width: 'thin' | 'wide' | 'full'
      expectedArticleWidth: number
      expectedFluidWidth: number
    }> = [
      { width: 'thin', expectedArticleWidth: 760, expectedFluidWidth: 664 },
      { width: 'wide', expectedArticleWidth: 1140, expectedFluidWidth: 1044 },
      { width: 'full', expectedArticleWidth: 1440, expectedFluidWidth: 1344 },
    ]

    for (const { width, expectedArticleWidth, expectedFluidWidth } of cases) {
      const { host, article } = buildFixture(width)
      try {
        const articleRect = article.getBoundingClientRect()
        expect(Math.round(articleRect.width)).toBe(expectedArticleWidth)
        const articleCenter = articleRect.left + articleRect.width / 2

        for (const id of fluidIds) {
          const el = article.querySelector<HTMLElement>(`[data-testid="${id}"]`)
          expect(el).not.toBeNull()
          expect(Math.round(el!.getBoundingClientRect().width)).toBe(
            expectedFluidWidth,
          )
        }

        for (const id of opaqueIds) {
          const el = article.querySelector<HTMLElement>(`[data-testid="${id}"]`)
          expect(el).not.toBeNull()
          const rect = el!.getBoundingClientRect()
          expect(Math.round(rect.width)).toBe(664)
          const blockCenter = rect.left + rect.width / 2
          expect(Math.abs(blockCenter - articleCenter)).toBeLessThanOrEqual(1)
        }
      } finally {
        host.remove()
      }
    }
  })

  it('hugs start and end carets to recurring, table, canvas, and map frames across alignments and ignores nested canvas embeds', async () => {
    await page.viewport(1480, 900)
    const cases: Array<{
      sectionClass: string
      frameClass: string
      width: string
    }> = [
      {
        sectionClass: 'block recurring-section page-block',
        frameClass: 'recurring-card',
        width: '440px',
      },
      {
        sectionClass: 'block table-block page-block',
        frameClass: 'table-block-frame',
        width: '440px',
      },
      {
        sectionClass: 'block canvas-block page-block',
        frameClass: 'canvas-slot',
        width: '440px',
      },
      {
        sectionClass: 'block map-section page-block',
        frameClass: 'map-card-slot',
        width: '440px',
      },
    ]

    for (const align of ['left', 'center', 'right'] as const) {
      const host = document.createElement('div')
      host.style.width = '1440px'
      const article = document.createElement('article')
      article.className = 'page'
      article.dataset.width = 'wide'
      const sectionNodes: Array<{
        section: HTMLElement
        frame: HTMLElement
        startCaret: HTMLElement
        endCaret: HTMLElement
      }> = []

      for (const entry of cases) {
        const section = document.createElement('section')
        section.className = entry.sectionClass
        const content = document.createElement('div')
        content.className = 'page-block-content'
        const frame = document.createElement('div')
        frame.className = entry.frameClass
        frame.dataset.align = align
        frame.dataset.customWidth = ''
        frame.style.inlineSize = entry.width
        frame.style.height = '40px'
        const startCaret = document.createElement('div')
        startCaret.className = 'block-start-caret'
        const endCaret = document.createElement('div')
        endCaret.className = 'block-end-caret'
        content.append(frame)
        section.append(content, startCaret, endCaret)
        article.append(section)
        sectionNodes.push({ section, frame, startCaret, endCaret })
      }

      const outerCanvas = document.createElement('section')
      outerCanvas.className = 'block canvas-block page-block'
      const outerContent = document.createElement('div')
      outerContent.className = 'page-block-content'
      const outerSlot = document.createElement('div')
      outerSlot.className = 'canvas-slot'
      outerSlot.style.height = '40px'
      const nestedEmbed = document.createElement('div')
      nestedEmbed.className = 'table-block-frame'
      nestedEmbed.dataset.align = 'right'
      nestedEmbed.dataset.customWidth = ''
      nestedEmbed.style.inlineSize = '300px'
      outerSlot.append(nestedEmbed)
      outerContent.append(outerSlot)
      outerCanvas.append(outerContent)
      article.append(outerCanvas)

      host.append(article)
      document.body.append(host)
      try {
        const articleRect = article.getBoundingClientRect()
        const articleCenter = articleRect.left + articleRect.width / 2
        for (const { section, frame, startCaret, endCaret } of sectionNodes) {
          const frameRect = frame.getBoundingClientRect()
          const startRect = startCaret.getBoundingClientRect()
          const endRect = endCaret.getBoundingClientRect()
          expect(Math.round(frameRect.width)).toBe(440)
          expect(Math.abs(startRect.right - (frameRect.left - 3))).toBeLessThanOrEqual(1)
          expect(Math.abs(endRect.left - (frameRect.right + 3))).toBeLessThanOrEqual(1)
          if (align === 'left') {
            expect(Math.abs(frameRect.left - (articleRect.left + 48))).toBeLessThanOrEqual(1)
          } else if (align === 'center') {
            const center = frameRect.left + frameRect.width / 2
            expect(Math.abs(center - articleCenter)).toBeLessThanOrEqual(1)
          } else {
            expect(Math.abs(frameRect.right - (articleRect.right - 48))).toBeLessThanOrEqual(1)
          }
          expect(Math.round(section.getBoundingClientRect().width)).toBe(440)
        }
        const outerRect = outerCanvas.getBoundingClientRect()
        expect(Math.round(outerRect.width)).toBe(664)
        expect(
          Math.abs(outerRect.left + outerRect.width / 2 - articleCenter),
        ).toBeLessThanOrEqual(1)
      } finally {
        host.remove()
      }
    }
  })
})
