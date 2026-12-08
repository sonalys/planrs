import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ColorField from './ColorField.svelte'

/** The browser suite runs as a touch device; most cases want a mouse. */
function pointer(coarse: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: coarse && query.includes('coarse'),
        media: query,
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  )
}

function popup(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.color-field-popup')
  if (!element) throw new Error('no colour popup')
  return element
}

async function open(name: string): Promise<HTMLElement> {
  const button = screen.getByRole('button', { name })
  await userEvent.click(button)
  await expect.poll(() => popup().matches(':popover-open')).toBe(true)
  // The popup fades in; until then it does not count as visible.
  await expect.poll(() => popup().getAnimations().length).toBe(0)
  return button
}

describe('ColorField', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // FR-PROP-052
  it('shows the colour as a circle with a picker button named by it', () => {
    render(ColorField, { value: '#E03131', ariaLabel: 'Accent', onchange: vi.fn() })

    const button = screen.getByRole('button', { name: 'Accent: #e03131' })
    const circle = button.querySelector<HTMLElement>('.color-field-swatch')
    expect(circle).not.toBeNull()
    expect(circle).toHaveAttribute('aria-hidden', 'true')
    expect(circle?.style.getPropertyValue('--swatch')).toBe('#e03131')
    expect(getComputedStyle(circle as HTMLElement).borderRadius).toBe('50%')
    expect(button.querySelector('svg')).not.toBeNull()
    expect(popup().matches(':popover-open')).toBe(false)
  })

  // FR-PROP-052
  it('shows no colour as an empty ring and a reader the button disabled', () => {
    render(ColorField, {
      value: '',
      ariaLabel: 'Accent',
      disabled: true,
      onchange: vi.fn(),
    })

    const button = screen.getByRole('button', { name: 'Accent: no color' })
    expect(button).toBeDisabled()
    expect(button.querySelector('.color-field-swatch')).toHaveClass('none')
  })

  // FR-PROP-059, FR-PROP-060
  it('opens the whole picker in a popup with focus in the hex field', async () => {
    pointer(false)
    render(ColorField, { value: '#e03131', ariaLabel: 'Accent', onchange: vi.fn() })

    await open('Accent: #e03131')

    expect(
      screen.getByRole('button', { name: 'Accent #e03131' }),
    ).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByRole('button', { name: 'Accent transparent' }),
    ).toHaveAttribute('aria-pressed', 'false')
    expect(
      screen.getByRole('slider', { name: 'Accent saturation and brightness' }),
    ).toBeVisible()
    expect(screen.getByRole('slider', { name: 'Accent hue' })).toBeVisible()
    const hex = screen.getByRole('textbox', {
      name: 'Accent hex',
    }) as HTMLInputElement
    await expect.poll(() => document.activeElement).toBe(hex)
    expect([hex.selectionStart, hex.selectionEnd]).toEqual([0, 7])
  })

  // FR-PROP-060
  it('starts on the stored colour on a touch screen', async () => {
    pointer(true)
    render(ColorField, { value: '#e03131', ariaLabel: 'Accent', onchange: vi.fn() })

    await open('Accent: #e03131')

    await expect
      .poll(() => document.activeElement)
      .toBe(screen.getByRole('button', { name: 'Accent #e03131' }))
  })

  // FR-PROP-059, FR-PROP-061
  it('saves a pressed preset, closes, and returns focus to the button', async () => {
    pointer(false)
    const onchange = vi.fn()
    render(ColorField, { value: '#e03131', ariaLabel: 'Accent', onchange })

    const button = await open('Accent: #e03131')
    await userEvent.click(screen.getByRole('button', { name: 'Accent #1971c2' }))

    expect(onchange).toHaveBeenCalledExactlyOnceWith('#1971c2')
    await expect.poll(() => popup().matches(':popover-open')).toBe(false)
    expect(document.activeElement).toBe(button)
  })

  // FR-PROP-054, FR-PROP-061
  it('saves a typed colour on Enter, closes, and reports the edit done', async () => {
    pointer(false)
    const onchange = vi.fn()
    const ondone = vi.fn()
    render(ColorField, { value: '', ariaLabel: 'Accent', onchange, ondone })

    const button = await open('Accent: no color')
    await expect
      .poll(() => document.activeElement)
      .toBe(screen.getByRole('textbox', { name: 'Accent hex' }))
    await userEvent.keyboard(' #1971C2 {Enter}')

    expect(onchange).toHaveBeenCalledExactlyOnceWith('#1971c2')
    expect(ondone).toHaveBeenCalledOnce()
    await expect.poll(() => popup().matches(':popover-open')).toBe(false)
    expect(document.activeElement).toBe(button)
  })

  // FR-PROP-050, FR-PROP-054
  it('keeps text that is not a colour in the open popup, with the reason', async () => {
    pointer(false)
    const onchange = vi.fn()
    const ondone = vi.fn()
    render(ColorField, { value: '#e03131', ariaLabel: 'Accent', onchange, ondone })

    await open('Accent: #e03131')
    const hex = screen.getByRole('textbox', { name: 'Accent hex' })
    await expect.poll(() => document.activeElement).toBe(hex)
    await userEvent.keyboard('red{Enter}')

    const reason = screen.getByRole('alert')
    await expect.element(reason).toHaveTextContent('Enter a color as #rrggbb')
    expect(hex).toHaveAttribute('aria-invalid', 'true')
    expect(hex).toHaveAttribute('aria-describedby', reason.id)
    expect(popup().matches(':popover-open')).toBe(true)
    expect(onchange).not.toHaveBeenCalled()
    expect(ondone).not.toHaveBeenCalled()

    // Typing clears the reason until the text is entered again.
    await userEvent.keyboard('{Backspace}')
    await expect.element(reason).toHaveTextContent('')
    expect(hex).not.toHaveAttribute('aria-describedby')
  })

  // FR-PROP-062
  it('closes on Escape without saving the text or reaching the editor around it', async () => {
    pointer(false)
    const onchange = vi.fn()
    const around = vi.fn()
    const { container } = render(ColorField, {
      value: '#e03131',
      ariaLabel: 'Accent',
      onchange,
    })
    container.addEventListener('keydown', (event) => around(event.key))

    const button = await open('Accent: #e03131')
    await expect
      .poll(() => document.activeElement)
      .toBe(screen.getByRole('textbox', { name: 'Accent hex' }))
    await userEvent.keyboard('#00ff00{Escape}')

    await expect.poll(() => popup().matches(':popover-open')).toBe(false)
    expect(document.activeElement).toBe(button)
    expect(around).not.toHaveBeenCalledWith('Escape')
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-062
  it('keeps Escape from the editor around it while open, even from the button', async () => {
    pointer(false)
    const around = vi.fn()
    const { container } = render(ColorField, {
      value: '#e03131',
      ariaLabel: 'Accent',
      onchange: vi.fn(),
    })
    container.addEventListener('keydown', (event) => around(event.key))

    const button = await open('Accent: #e03131')
    button.focus()
    await userEvent.keyboard('{Escape}')
    await expect.poll(() => popup().matches(':popover-open')).toBe(false)
    expect(around).not.toHaveBeenCalledWith('Escape')

    // Closed, Escape belongs to the editor around the field again.
    await userEvent.keyboard('{Escape}')
    expect(around).toHaveBeenCalledWith('Escape')
  })

  // FR-PROP-061
  it('returns focus to the button from the close button', async () => {
    pointer(false)
    render(ColorField, { value: '#e03131', ariaLabel: 'Accent', onchange: vi.fn() })

    const button = await open('Accent: #e03131')
    await userEvent.click(
      screen.getByRole('button', { name: 'Close color picker' }),
    )

    await expect.poll(() => popup().matches(':popover-open')).toBe(false)
    expect(document.activeElement).toBe(button)
  })

  // FR-PROP-059, FR-PROP-060
  it('places the popup by script and still focuses the hex field where CSS cannot tether it', async () => {
    pointer(false)
    const supports = CSS.supports.bind(CSS)
    vi.spyOn(CSS, 'supports').mockImplementation(
      (property: string, value?: string) => {
        if (property.startsWith('position-area')) return false
        return value === undefined ? supports(property) : supports(property, value)
      },
    )
    render(ColorField, { value: '#e03131', ariaLabel: 'Accent', onchange: vi.fn() })

    const button = await open('Accent: #e03131')

    await expect
      .poll(() => document.activeElement)
      .toBe(screen.getByRole('textbox', { name: 'Accent hex' }))
    const below = button.getBoundingClientRect().bottom
    const top = popup().getBoundingClientRect().top
    expect(top).toBeGreaterThanOrEqual(below)
    expect(top - below).toBeLessThan(20)
  })

  // FR-PROP-032
  it('names the element that describes a problem with the value', () => {
    render(ColorField, {
      value: '',
      ariaLabel: 'New property value',
      describedBy: 'new-property-problem',
      onchange: vi.fn(),
    })

    expect(
      screen.getByRole('button', { name: 'New property value: no color' }),
    ).toHaveAttribute('aria-describedby', 'new-property-problem')
  })

  // FR-PROP-062
  it('closes on a press outside it', async () => {
    pointer(false)
    render(ColorField, { value: '#e03131', ariaLabel: 'Accent', onchange: vi.fn() })
    const outside = document.createElement('button')
    outside.textContent = 'Elsewhere'
    // Clear of the popup, which opens below the field.
    outside.style.cssText = 'position: fixed; right: 0; bottom: 0'
    document.body.append(outside)

    await open('Accent: #e03131')
    await userEvent.click(outside)

    await expect.poll(() => popup().matches(':popover-open')).toBe(false)
    outside.remove()
  })

  // FR-PROP-053
  it('saves a colour dragged in the colour area once, when the pointer is released', async () => {
    pointer(false)
    const onchange = vi.fn()
    render(ColorField, { value: '#ff0000', ariaLabel: 'Accent', onchange })

    await open('Accent: #ff0000')
    const area = document.querySelector<HTMLElement>('.color-picker-area')
    if (!area) throw new Error('no colour area')
    const box = area.getBoundingClientRect()
    const at = (type: string, s: number, v: number) =>
      area.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          clientX: box.left + s * box.width,
          clientY: box.top + (1 - v) * box.height,
        }),
      )

    at('pointerdown', 0.2, 0.9)
    at('pointermove', 0.4, 0.7)
    at('pointermove', 0.5, 0.5)
    expect(onchange).not.toHaveBeenCalled()
    await expect
      .element(screen.getByRole('textbox', { name: 'Accent hex' }))
      .toHaveValue('#804040')

    at('pointerup', 0.5, 0.5)
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#804040')
    // A custom colour may still be adjusted, so the popup stays open.
    expect(popup().matches(':popover-open')).toBe(true)
  })

  // FR-PROP-109, FR-ASSISTIVE-018
  it('keeps the non-modal popover backdrop transparent and the thumb unclipped at (0%, 100%)', async () => {
    pointer(false)
    render(ColorField, { value: '#000000', ariaLabel: 'Accent', onchange: vi.fn() })

    await open('Accent: #000000')
    expect(screen.getByText('Color')).toBeVisible()

    // Non-modal <dialog popover="auto"> must not inherit dialog:modal::backdrop dimming.
    const backdropBg = getComputedStyle(popup(), '::backdrop').backgroundColor
    expect(backdropBg).toBe('rgba(0, 0, 0, 0)')

    // At #000000 (s=0, v=0 -> left: 0%, top: 100%), the thumb must stay inside the popup.
    const thumb = document.querySelector<HTMLElement>('.color-picker-area-thumb')
    if (!thumb) throw new Error('no color area thumb')
    const popupBox = popup().getBoundingClientRect()
    const thumbBox = thumb.getBoundingClientRect()
    expect(thumbBox.left).toBeGreaterThanOrEqual(popupBox.left + 1)
    expect(thumbBox.bottom).toBeLessThanOrEqual(popupBox.bottom - 1)
  })
})
