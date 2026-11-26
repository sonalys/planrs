import { render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PageToc from './PageToc.svelte'

interface HeadingSpec {
  text: string
  level: number
  section: string
}

function buildPage(headings: HeadingSpec[]): void {
  const main = document.createElement('div')
  main.className = 'main'
  const page = document.createElement('div')
  page.className = 'page'
  for (const heading of headings) {
    const block = document.createElement('div')
    block.className = 'page-block heading-block'
    block.dataset.pageSection = heading.section
    const input = document.createElement('input')
    input.className = 'heading-input'
    input.value = heading.text
    input.dataset.headingLevel = String(heading.level)
    block.appendChild(input)
    page.appendChild(block)
  }
  document.body.append(main, page)
}

afterEach(() => {
  document.body.replaceChildren()
  localStorage.clear()
})

describe('PageToc', () => {
  it('lists the document headings with their levels and focus keys', async () => {
    buildPage([
      { text: '  Overview  ', level: 1, section: 'section-intro' },
      { text: 'Details', level: 2, section: 'section-details' },
      { text: '   ', level: 2, section: 'section-empty' },
      { text: 'Appendix', level: 3, section: 'section-appendix' },
    ])
    // A heading outside the rendered page must never appear in the ToC.
    const stray = document.createElement('div')
    stray.innerHTML =
      '<div class="heading-input" data-heading-level="1">Stray</div>'
    document.body.appendChild(stray)

    const onopen = vi.fn()
    const onstatechange = vi.fn()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000301',
      onopen,
      onstatechange,
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const nav = await screen.findByRole('navigation', {
      name: 'Page headings',
    })
    const items = Array.from(nav.querySelectorAll('button'))
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      'Overview',
      'Details',
      'Appendix',
    ])
    expect(items.map((item) => item.style.paddingLeft)).toEqual([
      '8px',
      '20px',
      '32px',
    ])
    expect(within(nav).queryByText('Stray')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(onstatechange).toHaveBeenCalledWith({
        open: true,
        available: true,
      }),
    )

    await userEvent.click(items[1])
    expect(onopen).toHaveBeenCalledWith('section-details')
  })

  it('rescans when a heading is renamed', async () => {
    buildPage([{ text: 'Old heading', level: 2, section: 'section-rename' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000302',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    expect(
      await screen.findByRole('button', { name: 'Old heading' }),
    ).toBeInTheDocument()

    const input = document.querySelector<HTMLInputElement>(
      '.page .heading-input',
    )
    if (!input) throw new Error('heading input missing')
    input.value = 'New heading'
    input.dispatchEvent(new Event('input', { bubbles: true }))

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'New heading' }),
      ).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('button', { name: 'Old heading' }),
    ).not.toBeInTheDocument()
  })

  it('stays hidden when the document has no headings', async () => {
    buildPage([{ text: '   ', level: 2, section: 'section-empty' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000303',
    })

    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(
      screen.queryByRole('button', { name: 'Open contents' }),
    ).not.toBeInTheDocument()
  })
})
