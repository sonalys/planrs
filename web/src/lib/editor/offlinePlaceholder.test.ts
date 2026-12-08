import { describe, expect, it } from 'vitest'
import { OFFLINE_REFERENCE } from '@/lib/models/page/references'
import {
  OFFLINE_PLACEHOLDER_ATTRIBUTE,
  offlinePlaceholdersIn,
  stripOfflinePlaceholders,
  textWithoutOfflinePlaceholders,
} from './offlinePlaceholder'

/*
 * Requirements: FR-ACCESS-013. Copied content never carries the "not
 * available offline" text; a reference keeps its target so it resolves once
 * pasted online.
 */

const REF = '0190a000-0000-7000-8000-000000000301'

function copied(): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = `<p>See <span class="document-reference reference-offline" data-doc-ref="${REF}"><span class="document-reference-label" ${OFFLINE_PLACEHOLDER_ATTRIBUTE}>${OFFLINE_REFERENCE}</span></span> now</p><table><tr><td><span class="property-reference-offline" ${OFFLINE_PLACEHOLDER_ATTRIBUTE}>${OFFLINE_REFERENCE}</span></td><td>Kept</td></tr></table>`
  return root
}

describe('copying content not available offline', () => {
  // FR-ACCESS-013
  it('keeps the reference and drops the placeholder text', () => {
    const root = copied()
    stripOfflinePlaceholders(root)
    expect(root.innerHTML).not.toContain(OFFLINE_REFERENCE)
    const reference = root.querySelector('[data-doc-ref]')
    expect(reference?.getAttribute('data-doc-ref')).toBe(REF)
    expect(root.textContent).toBe('See  nowKept')
  })

  // FR-ACCESS-013
  it('reads text without the placeholder, leaving the shown content alone', () => {
    const root = copied()
    expect(textWithoutOfflinePlaceholders(root)).not.toContain(OFFLINE_REFERENCE)
    expect(textWithoutOfflinePlaceholders(root)).toContain('Kept')
    // The page still shows it.
    expect(root.textContent).toContain(OFFLINE_REFERENCE)
  })

  // FR-ACCESS-013
  it('finds the placeholders a copied range covers', () => {
    const root = copied()
    document.body.append(root)
    const range = document.createRange()
    range.selectNodeContents(root.querySelector('p') as HTMLElement)
    expect(offlinePlaceholdersIn(root, range)).toHaveLength(1)
    root.remove()
  })
})
