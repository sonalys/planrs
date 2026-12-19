import { getContext, setContext } from 'svelte'
import type { ReferenceSearchProvider } from '@/lib/models/page/referenceSearch'

const REFERENCE_SEARCH_KEY = Symbol('planrs-reference-search')

export function setReferenceSearchProvider(
  provider: ReferenceSearchProvider,
): void {
  setContext(REFERENCE_SEARCH_KEY, provider)
}

export function getReferenceSearchProvider(): ReferenceSearchProvider | null {
  try {
    return (
      getContext<ReferenceSearchProvider | undefined>(REFERENCE_SEARCH_KEY) ??
      null
    )
  } catch {
    return null
  }
}
