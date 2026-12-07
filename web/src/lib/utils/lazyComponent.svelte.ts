/**
 * Shared Svelte 5 lazy-component loader (same single-promise reactive pattern
 * as `lazyRichTextEditor.svelte.ts`). Sharing one loaded component across all
 * callers lets subsequent mounts render synchronously in the same pass.
 */
export interface LazyComponent<T> {
  /** Starts loading on first call and returns the component once ready. */
  get(): T | null
  /** Pre-warms the chunk without requiring a render. */
  preload(): Promise<void>
}

export function createLazyComponent<T>(
  loader: () => Promise<{ default: T }>,
): LazyComponent<T> {
  let component = $state.raw<T | null>(null)
  let loading: Promise<void> | null = null

  function preload(): Promise<void> {
    if (component !== null) return Promise.resolve()
    if (loading === null) {
      loading = loader()
        .then((module) => {
          component = module.default
        })
        .catch(() => {
          // Allow a retry if a transient failure or deploy recovers.
          loading = null
        })
    }
    return loading
  }

  return {
    get(): T | null {
      if (component === null) void preload()
      return component
    },
    preload,
  }
}
