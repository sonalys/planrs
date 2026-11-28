import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import BannersHarness from '../../../test/BannersHarness.svelte'

/*
 * Requirements: the banner stack renders each notice independently and its
 * close buttons write the cleared value back through the two-way binding, so
 * the parent state does not keep showing a dismissed banner.
 */

function stack(container: HTMLElement): HTMLElement {
  const element = container.querySelector('.banner-stack')
  if (!element) throw new Error('Missing banner stack')
  return element as HTMLElement
}

describe('Banners', () => {
  it('clears the boot error through the bound prop', async () => {
    const { container } = render(BannersHarness, {
      initialBoot: 'WASM failed to load',
    })

    expect(
      within(stack(container)).getByText('WASM failed to load'),
    ).toBeVisible()
    await fireEvent.click(
      container.querySelectorAll<HTMLButtonElement>('.banner-close')[0],
    )

    expect(
      within(stack(container)).queryByText('WASM failed to load'),
    ).toBeNull()
    expect(screen.getByTestId('boot-error')).toHaveTextContent('')
  })

  it('clears editor errors and renders notice tones', async () => {
    const { container } = render(BannersHarness, {
      initialBoot: 'boot',
      initialEditor: 'Could not copy',
      initialNotice: 'Saved',
      noticeTone: 'warning',
    })

    expect(container.querySelectorAll('.banner')).toHaveLength(3)
    expect(container.querySelector('.notice-banner')).toHaveClass('warning')

    await fireEvent.click(
      container.querySelectorAll<HTMLButtonElement>('.banner-close')[1],
    )
    expect(screen.getByTestId('editor-error')).toHaveTextContent('')
    expect(within(stack(container)).getByText('boot')).toBeVisible()
    expect(within(stack(container)).getByText('Saved')).toBeVisible()
  })
})
