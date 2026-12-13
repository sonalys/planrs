/**
 * Shared Svelte 5 lazy-component loader (same single-promise reactive pattern
 * as `lazyRichTextEditor.svelte.ts`). Sharing one loaded component across all
 * callers lets subsequent mounts render synchronously in the same pass, while
 * tracking active load failures so routes can present a retry fallback instead
 * of a blank pane (FR-SYNC-047).
 */
export interface LazyComponent<T> {
  /** Starts loading on first call and returns the component once ready. */
  get(): T | null
  /** True when an active render/retry load failed and awaits retry. */
  readonly failed: boolean
  /** True once the lazy component has been resolved. */
  readonly loaded: boolean
  /** Pre-warms the chunk without requiring a render or entering failed state. */
  preload(): Promise<void>
  /** Clears any failure state and attempts to load the chunk again. */
  retry(): Promise<void>
}

export function createLazyComponent<T>(
  loader: () => Promise<{ default: T } | undefined>,
): LazyComponent<T> {
  let component = $state.raw<T | null>(null)
  let failed = $state(false)
  let loading: Promise<void> | null = null
  let requested = false

  function startLoad(): Promise<void> {
    if (component !== null) return Promise.resolve()
    if (loading === null) {
      loading = loader()
        .then((module) => {
          if (!module?.default) {
            throw new Error('Lazy component module has no default export')
          }
          component = module.default
          failed = false
        })
        .catch(() => {
          // Allow a retry once the network or deploy recovers.
          loading = null
          if (requested) failed = true
        })
    }
    return loading
  }

  function preload(): Promise<void> {
    if (component !== null || failed) return Promise.resolve()
    return startLoad()
  }

  function retry(): Promise<void> {
    if (component !== null) return Promise.resolve()
    requested = true
    failed = false
    return startLoad()
  }

  return {
    get(): T | null {
      requested = true
      if (component === null && !failed && loading === null) {
        void startLoad()
      }
      return component
    },
    get failed(): boolean {
      return failed
    },
    get loaded(): boolean {
      return component !== null
    },
    preload,
    retry,
  }
}
