import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import FolderPropertySchema from '@/lib/components/workspace/FolderPropertySchema.svelte'
import { WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import { resolveFolderPropertySchema } from '@/lib/models/workspace/propertySchemas'
import PropertyValueEditorHarness from '@/test/PropertyValueEditorHarness.svelte'

function container(width: number): HTMLElement {
  const element = document.createElement('div')
  element.style.width = `${width}px`
  document.body.append(element)
  return element
}

describe('list items in a real layout', () => {
  it('wraps the item fields inside a 300px container', () => {
    const target = container(300)
    render(PropertyValueEditorHarness, {
      target,
      props: {
        initial: {
          type: 'list',
          item_type: 'string',
          value: [
            'design',
            'a considerably longer tag',
            'qa',
            'release',
            'docs',
            'backend',
            'frontend',
          ],
        },
      },
    })

    const bounds = target.getBoundingClientRect()
    const items = screen.getAllByRole('textbox', { name: /^List item \d+$/ })
    const rects = items.map((item) => item.getBoundingClientRect())
    for (const rect of rects) {
      expect(rect.left).toBeGreaterThanOrEqual(bounds.left)
      expect(rect.right).toBeLessThanOrEqual(bounds.right)
    }
    expect(
      new Set(rects.map((rect) => Math.round(rect.top))).size,
    ).toBeGreaterThan(1)
    const [design, longer, qa] = rects
    expect(qa?.width).toBeLessThan(design?.width ?? 0)
    expect(design?.width).toBeLessThan(longer?.width ?? 0)
    expect(longer?.width).toBeLessThan(220)

    const draft = screen
      .getByRole('textbox', { name: 'New list item' })
      .getBoundingClientRect()
    expect(draft.right).toBeLessThanOrEqual(bounds.right)
    expect(draft.width).toBeGreaterThanOrEqual(60)
  })
  it('keeps an item longer than the container inside it', () => {
    const target = container(200)
    render(PropertyValueEditorHarness, {
      target,
      props: {
        initial: {
          type: 'list',
          item_type: 'string',
          value: ['an item whose text is far wider than the space it has'],
        },
      },
    })

    const bounds = target.getBoundingClientRect()
    const rect = screen
      .getByRole('textbox', { name: 'List item 1' })
      .getBoundingClientRect()
    expect(rect.right).toBeLessThanOrEqual(bounds.right)
    expect(
      screen
        .getByRole('button', { name: 'Remove item 1' })
        .getBoundingClientRect().right,
    ).toBeLessThanOrEqual(bounds.right)
  })

  it('adds enum options on Enter without submitting the enclosing schema form and avoids a double focus ring on invalid input', async () => {
    const schema = resolveFolderPropertySchema(
      `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000009`,
      [],
    )
    const onsave = vi.fn()
    render(FolderPropertySchema, {
      schema,
      canEdit: true,
      isEmpty: true,
      onsave,
    })

    await userEvent.click(
      screen.getByRole('button', { name: /Property schema/i }),
    )
    const addButton = screen.getByRole('button', { name: 'Add property' })
    expect(addButton).toBeDisabled()

    await userEvent.selectOptions(screen.getByLabelText('Type'), 'enum')
    const optionInput = screen.getByLabelText('Options') as HTMLInputElement
    await userEvent.click(optionInput)
    await userEvent.type(optionInput, 'Alpha{Enter}Beta{Enter}Alpha{Enter}')

    expect(screen.getAllByRole('textbox', { name: /^List item \d+$/ })).toHaveLength(2)
    expect(document.activeElement).toBe(optionInput)
    expect(addButton).toBeDisabled()
    expect(document.querySelector('.folder-schema-composer .error')).toBeNull()

    const nameInput = screen.getByLabelText('Property name') as HTMLInputElement
    await userEvent.click(nameInput)
    await userEvent.type(nameInput, 'title')
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    expect(addButton).toBeDisabled()

    await expect
      .poll(() => getComputedStyle(nameInput).borderTopColor)
      .toBe('rgba(0, 0, 0, 0)')
    const styles = getComputedStyle(nameInput)
    expect(styles.outlineStyle).toBe('solid')
    expect(styles.outlineColor).not.toBe('rgba(0, 0, 0, 0)')
  })

  it('keeps chip inputs, draft input, and item type select free of nested glass backdrop filters while preserving standalone input blur', () => {
    const previousInputBackdrop =
      document.documentElement.style.getPropertyValue('--input-backdrop')
    const previousPopoverBackdrop =
      document.documentElement.style.getPropertyValue('--popover-backdrop')
    document.documentElement.style.setProperty('--input-backdrop', 'blur(12px)')
    document.documentElement.style.setProperty(
      '--popover-backdrop',
      'blur(24px) saturate(200%)',
    )
    const popover = container(320)
    popover.className = 'table-cell-editor floating'
    const standalone = document.createElement('input')
    standalone.type = 'text'
    document.body.append(standalone)
    try {
      render(PropertyValueEditorHarness, {
        target: popover,
        props: {
          initial: {
            type: 'list',
            item_type: 'string',
            value: ['DNS'],
          },
        },
      })

      const chipInput = screen.getByRole('textbox', { name: 'List item 1' })
      const draftInput = screen.getByRole('textbox', { name: 'New list item' })
      const typeSelect = screen.getByRole('combobox', {
        name: 'List item type',
      })

      for (const control of [chipInput, draftInput, typeSelect]) {
        const computed = getComputedStyle(control)
        expect(computed.backgroundColor).toBe('rgba(0, 0, 0, 0)')
        expect(computed.backdropFilter).toBe('none')
      }
      expect(getComputedStyle(standalone).backdropFilter).toContain('blur(12px)')
    } finally {
      popover.remove()
      standalone.remove()
      if (previousInputBackdrop) {
        document.documentElement.style.setProperty(
          '--input-backdrop',
          previousInputBackdrop,
        )
      } else {
        document.documentElement.style.removeProperty('--input-backdrop')
      }
      if (previousPopoverBackdrop) {
        document.documentElement.style.setProperty(
          '--popover-backdrop',
          previousPopoverBackdrop,
        )
      } else {
        document.documentElement.style.removeProperty('--popover-backdrop')
      }
    }
  })
})
