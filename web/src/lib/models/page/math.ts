export interface MathBlockConfig {
  latex: string
}

export const MAX_MATH_LATEX_LENGTH = 10_000

export interface MathSnippet {
  label: string
  latex: string
}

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

export function clampMathLatex(latex: string): string {
  return latex.length > MAX_MATH_LATEX_LENGTH
    ? latex.slice(0, MAX_MATH_LATEX_LENGTH)
    : latex
}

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
