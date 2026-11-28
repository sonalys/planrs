import { page } from 'vitest/browser'
import { describe, expect, it } from 'vitest'

describe('Banners', () => {
  it('floats a bottom-centered stack with distinct tones', async () => {
    await page.viewport(1024, 768)
    const stack = document.createElement('div')
    stack.className = 'banner-stack'
    const success = document.createElement('div')
    success.className = 'banner notice-banner'
    const warning = document.createElement('div')
    warning.className = 'banner notice-banner warning'
    const error = document.createElement('div')
    error.className = 'banner notice-banner error'
    stack.append(success, warning, error)
    document.body.append(stack)

    const style = getComputedStyle(stack)
    expect(style.position).toBe('fixed')
    expect(style.bottom).not.toBe('auto')
    expect(getComputedStyle(error).color).not.toBe(
      getComputedStyle(success).color,
    )
    expect(getComputedStyle(warning).color).not.toBe(
      getComputedStyle(success).color,
    )

    stack.remove()
  })
})
