import { NetworkError } from '@/lib/api/client'
import {
  type Repository,
  RepositoryProblemsError,
  type RepositoryStatus,
  repositoriesApi,
} from '@/lib/api/repositories'
import { connectionState } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'

const REPOSITORIES_OFFLINE_MESSAGE = 'Repositories need a connection.'

function repositoriesOnline(): boolean {
  return (
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine)
  )
}

function messageOf(error: unknown): string {
  if (error instanceof NetworkError) return 'No connection to the server.'
  if (error instanceof Error) return error.message
  return String(error)
}

export type RepositoriesChangeEvent =
  | { kind: 'added'; repository: Repository }
  | { kind: 'removed'; id: string }

type RepositoriesListener = (event: RepositoriesChangeEvent) => void

const listeners = new Set<RepositoriesListener>()

export function onRepositoriesChanged(
  listener: RepositoriesListener,
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notifyChanged(event: RepositoriesChangeEvent): void {
  for (const listener of listeners) {
    listener(event)
  }
}

class RepositoriesState {
  loading = $state(false)
  loaded = $state(false)
  statusLoading = $state(false)
  error = $state('')
  statusError = $state('')
  notice = $state('')
  items = $state<Repository[]>([])
  statuses = $state<Record<string, RepositoryStatus>>({})
  busy = $state<string | null>(null)
}

export const repositoriesState = new RepositoriesState()

let listGeneration = 0
let statusGeneration = 0

export async function loadRepositories(): Promise<Repository[]> {
  if (!repositoriesOnline()) {
    repositoriesState.error = REPOSITORIES_OFFLINE_MESSAGE
    return repositoriesState.items
  }
  const generation = ++listGeneration
  repositoriesState.loading = true
  repositoriesState.error = ''
  try {
    const items = await repositoriesApi.list()
    if (generation !== listGeneration) return repositoriesState.items
    repositoriesState.items = items
    repositoriesState.loaded = true
    return items
  } catch (error) {
    if (generation === listGeneration) {
      repositoriesState.error = messageOf(error)
    }
    return repositoriesState.items
  } finally {
    if (generation === listGeneration) {
      repositoriesState.loading = false
    }
  }
}

export async function loadRepositoriesStatus(): Promise<void> {
  if (!repositoriesOnline()) {
    repositoriesState.statusError = REPOSITORIES_OFFLINE_MESSAGE
    return
  }
  const generation = ++statusGeneration
  repositoriesState.statusLoading = true
  repositoriesState.statusError = ''
  try {
    const statuses = await repositoriesApi.status()
    if (generation !== statusGeneration) return
    const nextStatuses: Record<string, RepositoryStatus> = {}
    for (const entry of statuses) {
      nextStatuses[entry.id] = entry
    }
    repositoriesState.statuses = nextStatuses
    if (statuses.length > 0 && !repositoriesState.loaded) {
      repositoriesState.items = statuses.map((entry) => ({
        id: entry.id,
        url: entry.url,
        name: entry.name,
        added_at: entry.added_at,
        last_error: entry.last_error,
      }))
      repositoriesState.loaded = true
    } else {
      syncRepositoriesStatus(
        statuses.map((entry) => ({
          id: entry.id,
          name: entry.name,
          error: entry.last_error ?? null,
        })),
      )
    }
  } catch (error) {
    if (generation === statusGeneration) {
      repositoriesState.statusError = messageOf(error)
    }
  } finally {
    if (generation === statusGeneration) {
      repositoriesState.statusLoading = false
    }
  }
}

export async function loadRepositoriesPage(): Promise<void> {
  await Promise.all([loadRepositories(), loadRepositoriesStatus()])
}

export function syncRepositoriesStatus(
  entries: ReadonlyArray<{
    id: string
    name?: string | null
    error: string | null
  }>,
): void {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  repositoriesState.items = repositoriesState.items.map((repo) => {
    const fresh = byId.get(repo.id)
    if (!fresh) return repo
    return {
      ...repo,
      name: fresh.name || repo.name,
      last_error: fresh.error,
    }
  })
}

export async function addRepository(url: string): Promise<string | null> {
  repositoriesState.busy = 'add'
  repositoriesState.error = ''
  try {
    const repository = await repositoriesApi.add(url.trim())
    listGeneration += 1
    statusGeneration += 1
    repositoriesState.items = [...repositoriesState.items, repository]
    repositoriesState.loaded = true
    repositoriesState.notice = `Added repository ${repository.name || repository.url}.`
    notifyChanged({ kind: 'added', repository })
    void loadRepositoriesStatus()
    return null
  } catch (error) {
    if (error instanceof RepositoryProblemsError) return error.message
    return messageOf(error)
  } finally {
    repositoriesState.busy = null
  }
}

export function removeRepository(
  repository: Repository,
  onRemoved?: () => void,
): void {
  requestConfirm({
    title: 'Remove this repository?',
    message: `Stores will stop listing plugins and themes from ${repository.name || repository.url}. Plugins and themes already installed from it stay installed.`,
    confirmLabel: 'Remove repository',
    action: async () => {
      repositoriesState.busy = repository.id
      try {
        await repositoriesApi.remove(repository.id)
        listGeneration += 1
        statusGeneration += 1
        repositoriesState.statusLoading = false
        repositoriesState.items = repositoriesState.items.filter(
          (entry) => entry.id !== repository.id,
        )
        const nextStatuses = { ...repositoriesState.statuses }
        delete nextStatuses[repository.id]
        repositoriesState.statuses = nextStatuses
        repositoriesState.notice = `Removed repository ${repository.name || repository.url}.`
        notifyChanged({ kind: 'removed', id: repository.id })
        onRemoved?.()
      } catch (error) {
        repositoriesState.error = messageOf(error)
      } finally {
        repositoriesState.busy = null
      }
    },
  })
}

export function resetRepositoriesState(): void {
  listGeneration += 1
  statusGeneration += 1
  repositoriesState.loading = false
  repositoriesState.loaded = false
  repositoriesState.statusLoading = false
  repositoriesState.error = ''
  repositoriesState.statusError = ''
  repositoriesState.notice = ''
  repositoriesState.items = []
  repositoriesState.statuses = {}
  repositoriesState.busy = null
}
