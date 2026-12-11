import { describe, expect, it } from 'vitest'
import {
  clampMathLatex,
  insertMathSnippet,
  MATH_SNIPPETS,
  MAX_MATH_LATEX_LENGTH,
  parseMathConfig,
} from './math'

describe('math block model', () => {
  // FR-MATH-003
  it('parses valid math configs including empty latex and strips extra fields', () => {
    expect(parseMathConfig({ latex: 'E = mc^2' })).toEqual({
      latex: 'E = mc^2',
    })
    expect(parseMathConfig({ latex: '' })).toEqual({ latex: '' })
    expect(parseMathConfig({ latex: 'x^2', extra: 42 })).toEqual({
      latex: 'x^2',
    })
  })

  // FR-MATH-003
  it('truncates latex longer than MAX_MATH_LATEX_LENGTH instead of dropping the block', () => {
    const overlong = 'a'.repeat(MAX_MATH_LATEX_LENGTH + 250)
    const parsed = parseMathConfig({ latex: overlong })
    expect(parsed).toEqual({
      latex: 'a'.repeat(MAX_MATH_LATEX_LENGTH),
    })
    expect(parsed?.latex.length).toBe(MAX_MATH_LATEX_LENGTH)
    expect(clampMathLatex(overlong).length).toBe(MAX_MATH_LATEX_LENGTH)
  })

  // FR-MATH-003
  it('returns undefined without throwing for invalid shapes or non-string latex', () => {
    for (const invalid of [
      null,
      undefined,
      'E = mc^2',
      42,
      true,
      [],
      ['E = mc^2'],
      {},
      { latex: null },
      { latex: 123 },
      { latex: { raw: 'x' } },
      { latex: ['x'] },
    ]) {
      expect(() => parseMathConfig(invalid)).not.toThrow()
      expect(parseMathConfig(invalid)).toBeUndefined()
    }
  })

  // FR-MATH-007
  it('exposes compact helper snippets for common LaTeX constructs', () => {
    const labels = MATH_SNIPPETS.map((snippet) => snippet.label)
    expect(labels).toEqual(['Fraction', 'Sum', 'Integral', 'Matrix', 'Sqrt'])
    for (const snippet of MATH_SNIPPETS) {
      expect(snippet.latex.trim().length).toBeGreaterThan(0)
    }
  })

  // FR-MATH-007
  it('inserts snippets at the end, at the cursor, or replacing a selection', () => {
    expect(insertMathSnippet('x + ', '\\sqrt{x}')).toEqual({
      value: 'x + \\sqrt{x}',
      cursor: 12,
    })

    expect(insertMathSnippet('a + b', '\\frac{a}{b}', 2, 2)).toEqual({
      value: 'a \\frac{a}{b}+ b',
      cursor: 13,
    })

    expect(insertMathSnippet('a + old + b', '\\sqrt{x}', 4, 7)).toEqual({
      value: 'a + \\sqrt{x} + b',
      cursor: 12,
    })
  })

  // FR-MATH-003, FR-MATH-007
  it('clamps snippet insertion to MAX_MATH_LATEX_LENGTH', () => {
    const nearlyFull = 'x'.repeat(MAX_MATH_LATEX_LENGTH - 3)
    const result = insertMathSnippet(nearlyFull, '\\sqrt{x}')
    expect(result.value.length).toBe(MAX_MATH_LATEX_LENGTH)
    expect(result.value.endsWith('\\sq')).toBe(true)
    expect(result.cursor).toBe(MAX_MATH_LATEX_LENGTH)
  })
})
