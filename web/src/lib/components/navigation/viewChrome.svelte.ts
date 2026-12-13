import { getContext, setContext, untrack, type Snippet } from 'svelte'

/**
 * Shared shell chrome and scoped back-button host contexts (DR-0109,
 * FR-NAV-024, FR-NAV-025). Pure Svelte 5 state with zero `@/lib/app/` imports
 * so both app-shell views (`components/app/*`) and pure domain views
 * (`FolderView`, `UserProfile`) can contribute topbar slots and back actions
 * cleanly under DR-0083.
 */

export interface ViewBackAction {
  /** Visible button text; defaults to `'Back'`. */
  label?: string
  /** Optional contextual accessible name (should contain `label`, WCAG 2.5.3). */
  ariaLabel?: string
  /** Tooltip describing the parent destination (`title` attribute). */
  title: string
  /** Handler invoked when Back is clicked or unwound via Escape. */
  action: () => void
  /** When true, shell-level Escape unwinds this back step. */
  escape?: boolean
}

export interface ViewBackEntry extends ViewBackAction {
  id: symbol
}

interface SnippetEntry {
  id: symbol
  snippet: Snippet
}

export class ViewChrome {
  private actionEntries = $state.raw<readonly SnippetEntry[]>([])
  private presenceEntries = $state.raw<readonly SnippetEntry[]>([])
  private escapeEntries = $state.raw<readonly ViewBackEntry[]>([])

  /** Active right-side topbar actions snippet contributed by the mounted view. */
  get topbarActions(): Snippet | null {
    return this.actionEntries.at(-1)?.snippet ?? null
  }

  /** Active collaborator presence snippet contributed by the mounted view. */
  get topbarPresence(): Snippet | null {
    return this.presenceEntries.at(-1)?.snippet ?? null
  }

  registerTopbarActions(id: symbol, snippet: Snippet): () => void {
    untrack(() => {
      this.actionEntries = [
        ...this.actionEntries.filter((entry) => entry.id !== id),
        { id, snippet },
      ]
    })
    return () => {
      untrack(() => {
        if (this.actionEntries.some((entry) => entry.id === id)) {
          this.actionEntries = this.actionEntries.filter(
            (entry) => entry.id !== id,
          )
        }
      })
    }
  }

  registerTopbarPresence(id: symbol, snippet: Snippet): () => void {
    untrack(() => {
      this.presenceEntries = [
        ...this.presenceEntries.filter((entry) => entry.id !== id),
        { id, snippet },
      ]
    })
    return () => {
      untrack(() => {
        if (this.presenceEntries.some((entry) => entry.id === id)) {
          this.presenceEntries = this.presenceEntries.filter(
            (entry) => entry.id !== id,
          )
        }
      })
    }
  }

  registerEscapeBack(id: symbol, back: ViewBackAction): () => void {
    const next: ViewBackEntry = { id, ...back }
    untrack(() => {
      this.escapeEntries = [
        ...this.escapeEntries.filter((entry) => entry.id !== id),
        next,
      ]
    })
    return () => {
      untrack(() => {
        if (this.escapeEntries.some((entry) => entry.id === id)) {
          this.escapeEntries = this.escapeEntries.filter(
            (entry) => entry.id !== id,
          )
        }
      })
    }
  }

  /** Invokes the topmost Escape-enabled back step. Returns true if handled. */
  handleEscape(): boolean {
    const top = untrack(() => this.escapeEntries.at(-1) ?? null)
    if (!top) return false
    top.action()
    return true
  }
}

export class ViewBackHost {
  private overrides = $state.raw<readonly ViewBackEntry[]>([])

  /** Topmost back override registered by a nested sub-view, if any. */
  get activeOverride(): ViewBackEntry | null {
    return this.overrides.at(-1) ?? null
  }

  register(id: symbol, back: ViewBackAction): () => void {
    const next: ViewBackEntry = { id, ...back }
    untrack(() => {
      this.overrides = [
        ...this.overrides.filter((entry) => entry.id !== id),
        next,
      ]
    })
    return () => {
      this.unregister(id)
    }
  }

  unregister(id: symbol): void {
    untrack(() => {
      if (this.overrides.some((entry) => entry.id === id)) {
        this.overrides = this.overrides.filter((entry) => entry.id !== id)
      }
    })
  }
}

const VIEW_CHROME_KEY = Symbol('planrs:view-chrome')
const VIEW_BACK_HOST_KEY = Symbol('planrs:view-back-host')

export function createViewChrome(): ViewChrome {
  return new ViewChrome()
}

export function setViewChrome(chrome: ViewChrome): ViewChrome {
  return setContext(VIEW_CHROME_KEY, chrome)
}

export function getViewChrome(): ViewChrome | null {
  return getContext<ViewChrome | undefined>(VIEW_CHROME_KEY) ?? null
}

export function createViewBackHost(): ViewBackHost {
  return new ViewBackHost()
}

export function setViewBackHost(host: ViewBackHost): ViewBackHost {
  return setContext(VIEW_BACK_HOST_KEY, host)
}

export function getViewBackHost(): ViewBackHost | null {
  return getContext<ViewBackHost | undefined>(VIEW_BACK_HOST_KEY) ?? null
}
