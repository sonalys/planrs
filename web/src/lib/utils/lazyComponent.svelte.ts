export interface LazyComponent<T> {
  get(): T | null

  readonly failed: boolean

  readonly loaded: boolean

  preload(): Promise<void>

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
