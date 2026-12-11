/**
 * Pure domain model for Math formula opaque page blocks (`math`, DR-0099).
 */

/** Stored configuration for a math block under record key `math` in `map:blocks`. */
export interface MathBlockConfig {
  latex: string
}

/** Maximum LaTeX source length retained for a math block (FR-MATH-003). */
export const MAX_MATH_LATEX_LENGTH = 10_000

/** Quick-insert LaTeX template offered in math block edit mode (FR-MATH-007). */
export interface MathSnippet {
  label: string
  latex: string
}

/** Compact helper chips for inserting common LaTeX constructs while editing. */
export const MATH_SNIPPETS: ReadonlyArray<MathSnippet> = [
  { label: 'Fraction', latex: '\\frac{a}{b}' },
  { label: 'Sum', latex: '\\sum_{i=1}^{n}' },
  { label: 'Integral', latex: '\\int_{a}^{b}' },
  {
    label: 'Matrix',
    latex: '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
  },
  { label: 'Sqrt', latex: '\\sqrt{x}' },
]

/** Truncate LaTeX source to `MAX_MATH_LATEX_LENGTH` without dropping the block. */
export function clampMathLatex(latex: string): string {
  return latex.length > MAX_MATH_LATEX_LENGTH
    ? latex.slice(0, MAX_MATH_LATEX_LENGTH)
    : latex
}

/**
 * Tolerant reader for stored or untrusted math block configs (DR-0067,
 * FR-MATH-003). Never throws: accepts `{ latex: string }` (including `""`),
 * truncates over-long values to `MAX_MATH_LATEX_LENGTH`, and returns
 * `undefined` for non-objects or non-string `latex`.
 */
export function parseMathConfig(raw: unknown): MathBlockConfig | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined
  }
  const record = raw as Record<string, unknown>
  if (typeof record.latex !== 'string') {
    return undefined
  }
  return { latex: clampMathLatex(record.latex) }
}

/**
 * Insert `snippet` into `current` at `[selectionStart, selectionEnd]` (or at
 * the end when omitted), clamped to `MAX_MATH_LATEX_LENGTH` (FR-MATH-007).
 */
export function insertMathSnippet(
  current: string,
  snippet: string,
  selectionStart?: number,
  selectionEnd?: number,
): { value: string; cursor: number } {
  const len = current.length
  const rawStart =
    typeof selectionStart === 'number' && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(len, Math.trunc(selectionStart)))
      : len
  const rawEnd =
    typeof selectionEnd === 'number' && Number.isFinite(selectionEnd)
      ? Math.max(rawStart, Math.min(len, Math.trunc(selectionEnd)))
      : rawStart

  const before = current.slice(0, rawStart)
  const after = current.slice(rawEnd)
  const remaining = Math.max(
    0,
    MAX_MATH_LATEX_LENGTH - before.length - after.length,
  )
  const inserted =
    snippet.length > remaining ? snippet.slice(0, remaining) : snippet
  const value = clampMathLatex(`${before}${inserted}${after}`)
  const cursor = Math.min(value.length, before.length + inserted.length)
  return { value, cursor }
}
