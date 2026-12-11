import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import {
  type ClipboardContent,
  setClipboardAccess,
} from '@/lib/editor/clipboardCommands'
import MathBlock from './MathBlock.svelte'

/*
 * Requirements (MathBlock.spec.md):
 * - FR-MATH-001: lazy offline KaTeX display rendering without network calls.
 * - FR-MATH-002: safe rendering via `katex.render(..., { trust: false })`,
 *   never writing untrusted strings to `innerHTML`.
 * - FR-MATH-004: click-to-edit and Edit button open labeled textarea with live
 *   KaTeX preview.
 * - FR-MATH-005: inline syntax error banner without crashing.
 * - FR-MATH-006: Done and Ctrl/Cmd+Enter save (IME-safe); Cancel and Escape
 *   discard changes without calling `onChange`.
 * - FR-MATH-007: snippet helper chips insert LaTeX templates into textarea.
 * - FR-MATH-008: Copy LaTeX button available to readers and writers with
 *   external live-region status feedback.
 * - FR-MATH-009: horizontal scroll container for wide equations.
 * - FR-MATH-010: empty prompt / `initialEditing` for writers, read-only for
 *   readers (`canWrite = false`).
 */

describe('MathBlock', () => {
  // FR-MATH-001, FR-MATH-009
  it('lazily loads KaTeX offline and renders LaTeX in display mode without network requests', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      const { container } = render(MathBlock, {
        math: { latex: '\\frac{1}{2} + \\sqrt{x}' },
      })

      await vi.waitFor(() => {
        expect(container.querySelector('.katex-display')).not.toBeNull()
      })
      const card = container.querySelector('article.math-card')
      const display = container.querySelector('.math-display')
      expect(card).not.toBeNull()
      expect(display).not.toBeNull()
      expect(display?.getAttribute('tabindex')).toBe('0')
      expect(display?.querySelector('.katex')).not.toBeNull()
      expect(
        display?.querySelector('annotation[encoding="application/x-tex"]')
          ?.textContent,
      ).toBe('\\frac{1}{2} + \\sqrt{x}')
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  // FR-MATH-002
  it('blocks untrusted LaTeX commands via trust: false and never uses innerHTML', async () => {
    const source = readFileSync(
      resolve(import.meta.dirname, 'MathBlock.svelte'),
      'utf8',
    )
    expect(source).not.toMatch(/\.innerHTML\b/)
    expect(source).not.toMatch(/\{@html\b/)

    const { container } = render(MathBlock, {
      math: {
        latex:
          '\\href{javascript:alert(1)}{click} + \\htmlStyle{background:red}{x}',
      },
    })

    await vi.waitFor(() => {
      expect(container.querySelector('.katex-display')).not.toBeNull()
    })
    expect(container.querySelector('a')).toBeNull()
    expect(container.querySelector('[href]')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    const katexHtml = container.querySelector('.katex-html')
    expect(katexHtml).not.toBeNull()
    expect(katexHtml?.innerHTML).not.toContain('javascript:')
    expect(katexHtml?.innerHTML).not.toContain('background')
  })

  // FR-MATH-004
  it('opens a labeled textarea with live preview from Edit button or click-to-edit', async () => {
    const { container } = render(MathBlock, {
      math: { latex: 'E = mc^2' },
      canWrite: true,
    })

    await vi.waitFor(() => {
      expect(container.querySelector('.katex-display')).not.toBeNull()
    })

    // Click rendered display area to edit.
    const display = container.querySelector('.math-display')
    if (!display) throw new Error('math display missing')
    await fireEvent.click(display)

    const textarea = screen.getByLabelText(
      'LaTeX formula',
    ) as HTMLTextAreaElement
    expect(textarea.tagName).toBe('TEXTAREA')
    expect(textarea.value).toBe('E = mc^2')

    // Live preview updates as draft changes.
    await fireEvent.input(textarea, { target: { value: 'a^2 + b^2 = c^2' } })
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '.math-preview-surface annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe('a^2 + b^2 = c^2')
    })

    // Cancel back to display mode, then open via the Edit button.
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('LaTeX formula')).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: 'Edit formula' }))
    expect(screen.getByLabelText('LaTeX formula')).toBeTruthy()
  })

  // FR-MATH-004
  it('does not hijack an active text selection on click-to-edit', async () => {
    const { container } = render(MathBlock, {
      math: { latex: 'E = mc^2' },
      canWrite: true,
    })

    await vi.waitFor(() => {
      expect(container.querySelector('.katex-display')).not.toBeNull()
    })

    const selectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'mc^2',
    } as Selection)
    try {
      const display = container.querySelector('.math-display')
      if (!display) throw new Error('math display missing')
      await fireEvent.click(display)
      expect(screen.queryByLabelText('LaTeX formula')).toBeNull()
    } finally {
      selectionSpy.mockRestore()
    }
  })

  // FR-MATH-005
  it('shows an inline syntax error banner without crashing and clears it once valid', async () => {
    const { container } = render(MathBlock, {
      math: { latex: 'x^2' },
      canWrite: true,
      initialEditing: true,
    })

    const textarea = screen.getByLabelText(
      'LaTeX formula',
    ) as HTMLTextAreaElement

    await fireEvent.input(textarea, { target: { value: '\\frac{1}{' } })
    await vi.waitFor(() => {
      const banner = container.querySelector('.math-error')
      expect(banner).not.toBeNull()
      expect(banner?.textContent?.trim().length).toBeGreaterThan(0)
    })
    const banner = container.querySelector('.math-error')
    expect(textarea.getAttribute('aria-invalid')).toBe('true')
    expect(textarea.getAttribute('aria-describedby')).toContain(
      banner?.id ?? '',
    )
    expect(
      container.querySelector('.math-preview-surface .katex-error'),
    ).not.toBeNull()

    // Fixing syntax removes the error banner and aria-invalid.
    await fireEvent.input(textarea, { target: { value: '\\frac{1}{2}' } })
    await vi.waitFor(() => {
      expect(container.querySelector('.math-error')).toBeNull()
    })
    expect(textarea.getAttribute('aria-invalid')).toBeNull()
  })

  // FR-MATH-005
  it('renders invalid stored LaTeX in display mode with an inline error without crashing', async () => {
    const { container } = render(MathBlock, {
      math: { latex: '\\sqrt{' },
      canWrite: false,
    })

    await vi.waitFor(() => {
      expect(container.querySelector('.math-error')).not.toBeNull()
    })
    expect(container.querySelector('.katex-error')).not.toBeNull()
  })

  // FR-MATH-006
  it('saves via Done, Ctrl+Enter, and Cmd+Enter and discards via Cancel and Escape', async () => {
    const onChange = vi.fn()
    render(MathBlock, {
      math: { latex: 'x' },
      canWrite: true,
      initialEditing: true,
      onChange,
    })

    // Save via Done button.
    let textarea = screen.getByLabelText('LaTeX formula') as HTMLTextAreaElement
    await fireEvent.input(textarea, { target: { value: 'x + 1' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ latex: 'x + 1' })
    expect(screen.queryByLabelText('LaTeX formula')).toBeNull()

    // Save via Ctrl+Enter.
    onChange.mockClear()
    await fireEvent.click(screen.getByRole('button', { name: 'Edit formula' }))
    textarea = screen.getByLabelText('LaTeX formula') as HTMLTextAreaElement
    await fireEvent.input(textarea, { target: { value: 'x + 2' } })
    await fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ latex: 'x + 2' })
    expect(screen.queryByLabelText('LaTeX formula')).toBeNull()

    // Save via Cmd+Enter.
    onChange.mockClear()
    await fireEvent.click(screen.getByRole('button', { name: 'Edit formula' }))
    textarea = screen.getByLabelText('LaTeX formula') as HTMLTextAreaElement
    await fireEvent.input(textarea, { target: { value: 'x + 3' } })
    await fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ latex: 'x + 3' })
    expect(screen.queryByLabelText('LaTeX formula')).toBeNull()

    // Escape cancels without calling onChange.
    onChange.mockClear()
    await fireEvent.click(screen.getByRole('button', { name: 'Edit formula' }))
    textarea = screen.getByLabelText('LaTeX formula') as HTMLTextAreaElement
    await fireEvent.input(textarea, { target: { value: 'discarded' } })
    await fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('LaTeX formula')).toBeNull()

    // Clearing a non-empty formula emits `{ latex: '' }`.
    await fireEvent.click(screen.getByRole('button', { name: 'Edit formula' }))
    textarea = screen.getByLabelText('LaTeX formula') as HTMLTextAreaElement
    await fireEvent.input(textarea, { target: { value: '' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ latex: '' })
  })

  // FR-MATH-006
  it('ignores Ctrl+Enter and Escape while IME composition is active', async () => {
    const onChange = vi.fn()
    render(MathBlock, {
      math: { latex: 'x' },
      canWrite: true,
      initialEditing: true,
      onChange,
    })

    const textarea = screen.getByLabelText(
      'LaTeX formula',
    ) as HTMLTextAreaElement
    await fireEvent.input(textarea, { target: { value: 'x + y' } })

    // Native isComposing flag.
    await fireEvent.keyDown(textarea, {
      key: 'Enter',
      ctrlKey: true,
      isComposing: true,
    })
    await fireEvent.keyDown(textarea, { key: 'Escape', isComposing: true })
    // Safari keyCode 229 fallback.
    await fireEvent.keyDown(textarea, {
      key: 'Enter',
      ctrlKey: true,
      keyCode: 229,
    })
    await fireEvent.keyDown(textarea, { key: 'Escape', keyCode: 229 })
    // Plain Enter does not submit.
    await fireEvent.keyDown(textarea, { key: 'Enter' })

    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByLabelText('LaTeX formula')).toBeTruthy()
  })

  // FR-MATH-007
  it('inserts helper snippets at the textarea selection and updates live preview', async () => {
    const { container } = render(MathBlock, {
      math: { latex: 'y = ' },
      canWrite: true,
      initialEditing: true,
    })

    const textarea = screen.getByLabelText(
      'LaTeX formula',
    ) as HTMLTextAreaElement
    textarea.setSelectionRange(4, 4)

    await fireEvent.click(screen.getByRole('button', { name: 'Fraction' }))
    expect(textarea.value).toBe('y = \\frac{a}{b}')

    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '.math-preview-surface annotation[encoding="application/x-tex"]',
        )?.textContent,
      ).toBe('y = \\frac{a}{b}')
    })
  })

  // FR-MATH-008
  it('copies raw LaTeX for both readers and writers and announces copy status', async () => {
    const copied: ClipboardContent[] = []
    setClipboardAccess({
      canWrite: () => true,
      write: async (content) => {
        copied.push(content)
      },
    })
    try {
      const reader = render(MathBlock, {
        math: { latex: '\\sum_{i=1}^{n} i' },
        canWrite: false,
      })

      const copyBtn = screen.getByRole('button', { name: 'Copy LaTeX' })
      // Status live region lives outside the button (`copy-button` guidance).
      const status = screen.getByRole('status')
      expect(copyBtn.contains(status)).toBe(false)

      await fireEvent.click(copyBtn)
      await vi.waitFor(() => expect(copied).toHaveLength(1))
      expect(copied[0]?.getData('text/plain')).toBe('\\sum_{i=1}^{n} i')
      await vi.waitFor(() => expect(status.textContent?.trim()).toBe('Copied'))
      reader.unmount()

      // Failed clipboard write announces Copy failed.
      setClipboardAccess({
        canWrite: () => true,
        write: async () => {
          throw new Error('denied')
        },
      })
      render(MathBlock, {
        math: { latex: 'E = mc^2' },
        canWrite: true,
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Copy LaTeX' }))
      await vi.waitFor(() =>
        expect(screen.getByRole('status').textContent?.trim()).toBe(
          'Copy failed',
        ),
      )
    } finally {
      setClipboardAccess(null)
    }
  })

  // FR-MATH-010
  it('prompts writers on empty blocks, opens editor on click or initialEditing, and stays read-only for readers', async () => {
    const emptyWriter = render(MathBlock, {
      math: { latex: '' },
      canWrite: true,
    })
    const promptBtn = screen.getByRole('button', { name: 'Add math formula…' })
    await fireEvent.click(promptBtn)
    expect(screen.getByLabelText('LaTeX formula')).toBeTruthy()
    emptyWriter.unmount()

    // Reader with non-empty formula gets Copy LaTeX only, no Edit, and click
    // does not enter edit mode even when initialEditing is true.
    const readerWithFormula = render(MathBlock, {
      math: { latex: '\\pi r^2' },
      canWrite: false,
      initialEditing: true,
      onChange: vi.fn(),
    })
    expect(screen.queryByLabelText('LaTeX formula')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit formula' })).toBeNull()
    expect(
      screen.getAllByRole('button').map((button) => button.ariaLabel),
    ).toEqual(['Copy LaTeX'])

    const display = readerWithFormula.container.querySelector('.math-display')
    if (!display) throw new Error('math display missing')
    await fireEvent.click(display)
    expect(screen.queryByLabelText('LaTeX formula')).toBeNull()
    readerWithFormula.unmount()

    // Reader with empty formula gets read-only empty display and no buttons.
    render(MathBlock, {
      math: null,
      canWrite: false,
      initialEditing: true,
    })
    expect(screen.getByText('Empty math formula')).toBeTruthy()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })
})
