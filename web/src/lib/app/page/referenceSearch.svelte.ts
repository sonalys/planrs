import { readCachedState, readRecentOfflineDocuments } from '@/lib/api/offline'
import { canReadReference } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  documentSummary,
  pageTitle,
} from '@/lib/app/core/documents.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { membersState } from '@/lib/app/workspace/members.svelte'
import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
import { type DocumentId, isDocumentId } from '@/lib/models/ids'
import type { ReferenceTargetDetails } from '@/lib/models/page/referencePicker'
import type { RemoteReferenceDocumentHit } from '@/lib/models/page/referenceSearch'
import type { DocumentSummary } from '@/lib/models/types'
import { flattenFolders } from '@/lib/models/workspace/folders'
import {
  resolveSearchHighlightTerms,
  rewriteOfflineSearchQuery,
} from '@/lib/models/workspace/globalSearch'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import {
  extractReferenceTargetFromState,
  loadReferenceTarget,
  readLiveReferenceTarget,
  referencePropertyOptionsForRecord,
} from './references.svelte'

const MAX_TARGET_CACHE = 48
const MAX_ENRICH_DOCS = 6

interface CachedTarget {
  updatedAt: string
  details: ReferenceTargetDetails
}

function isStandalonePage(document: DocumentSummary): boolean {
  if (document.deleted_at) return false
  if (document.properties?.content_type !== 'page') return false
  const parent = document.properties?.parent
  if (typeof parent === 'string' && parent !== '') return false
  const folder = document.properties?.folder
  return typeof folder === 'string' && folder !== ''
}

function buildFolderNameByKey(): Map<string, string> {
  const flatFolders = flattenFolders(workspaceIndexState.pageTree)
  const map = new Map<string, string>()
  for (const node of flatFolders) {
    if (!isCollectionNode(node) && typeof node.filter.folder === 'string') {
      map.set(node.filter.folder, node.name)
    }
  }
  return map
}

function folderNameByDocId(): Map<string, string> {
  const byKey = buildFolderNameByKey()
  const byDoc = new Map<string, string>()
  for (const doc of documentsState.documents) {
    const folderKey =
      typeof doc.properties.folder === 'string' ? doc.properties.folder : ''
    const name = byKey.get(folderKey)
    if (name) byDoc.set(doc.id, name)
  }
  return byDoc
}

export function createReferenceSearchProvider() {
  const targetCache = new Map<string, CachedTarget>()
  let cacheOwnerId: string | null = null

  function ensureCacheOwner(): void {
    const owner = authState.session?.user_id ?? null
    if (owner !== cacheOwnerId) {
      targetCache.clear()
      cacheOwnerId = owner
    }
  }

  function readCachedTarget(
    docId: string,
    expectedUpdatedAt: string,
  ): ReferenceTargetDetails | null {
    ensureCacheOwner()
    const cached = targetCache.get(docId)
    if (!cached) return null
    if (expectedUpdatedAt !== '' && cached.updatedAt !== expectedUpdatedAt) {
      targetCache.delete(docId)
      return null
    }
    targetCache.delete(docId)
    targetCache.set(docId, cached)
    return cached.details
  }

  function writeCachedTarget(
    docId: string,
    updatedAt: string,
    details: ReferenceTargetDetails,
  ): void {
    ensureCacheOwner()
    targetCache.delete(docId)
    targetCache.set(docId, { updatedAt, details })
    while (targetCache.size > MAX_TARGET_CACHE) {
      const oldest = targetCache.keys().next().value
      if (oldest === undefined) break
      targetCache.delete(oldest)
    }
  }

  function getCachedDetails(
    docIds: readonly string[],
  ): Map<string, ReferenceTargetDetails> {
    ensureCacheOwner()
    const result = new Map<string, ReferenceTargetDetails>()
    const selectedId = routingState.selectedId
    if (selectedId) {
      const live = readLiveReferenceTarget(selectedId)
      if (live) result.set(selectedId, live)
    }
    for (const id of docIds) {
      if (result.has(id) || !isDocumentId(id)) continue
      const summary = documentSummary(id)
      const cached = readCachedTarget(id, summary?.updated_at ?? '')
      if (cached) result.set(id, cached)
    }
    return result
  }

  async function resolveTargetForSearch(
    id: DocumentId,
    summary: DocumentSummary,
  ): Promise<ReferenceTargetDetails | null> {
    if (id === routingState.selectedId) {
      const live = readLiveReferenceTarget(id)
      if (live) return live
    }
    const cached = readCachedTarget(id, summary.updated_at)
    if (cached) return cached
    if (!connectionState.networkOnline) {
      try {
        const state = await readCachedState(id)
        if (!state) return null
        const details = extractReferenceTargetFromState(
          id,
          state,
          summary.properties as Record<string, unknown>,
        )
        writeCachedTarget(id, summary.updated_at, details)
        return details
      } catch {
        return null
      }
    }
    try {
      const loaded = await loadReferenceTarget(id)
      const details: ReferenceTargetDetails = {
        properties: loaded.properties,
        sections: loaded.sections,
        tables: loaded.tables,
      }
      writeCachedTarget(id, summary.updated_at, details)
      return details
    } catch {
      return null
    }
  }

  return {
    isOnline: () => connectionState.networkOnline,
    recentDocumentIds: () =>
      readRecentOfflineDocuments()
        .toReversed()
        .map((entry) => entry.id),
    folderNameByDocId,
    getCachedDetails,
    async searchGlobalReferences(
      query: string,
      options: {
        signal?: AbortSignal
        limit?: number
        onProgress?: (partial: {
          remoteHits: RemoteReferenceDocumentHit[]
          detailsByDocId: ReadonlyMap<string, ReferenceTargetDetails>
        }) => void
      } = {},
    ) {
      const trimmed = query.trim()
      if (trimmed === '') {
        return {
          remoteHits: [],
          detailsByDocId: getCachedDetails([]),
        }
      }
      const effectiveQuery = connectionState.networkOnline
        ? trimmed
        : rewriteOfflineSearchQuery(trimmed, authState.session?.user_id)
      const hits = await workspace.searchDocuments({
        query: effectiveQuery,
        limit: options.limit ?? 20,
        signal: options.signal,
      })
      if (options.signal?.aborted) {
        return { remoteHits: [], detailsByDocId: new Map() }
      }
      const folderByKey = buildFolderNameByKey()
      const highlightDocs = documentsState.documents
        .filter(isStandalonePage)
        .map((doc) => ({ id: doc.id, title: pageTitle(doc.id) }))
      const highlightTerms = resolveSearchHighlightTerms(
        trimmed,
        membersState.userDirectory,
        membersState.groups,
        highlightDocs,
        authState.session?.user_id,
      )
      const readableHits = hits.filter((hit) =>
        canReadReference(hit.document.id),
      )
      const remoteHits: RemoteReferenceDocumentHit[] = readableHits.map(
        (hit) => {
          const folderKey =
            typeof hit.document.properties.folder === 'string'
              ? hit.document.properties.folder
              : ''
          return {
            doc: {
              id: hit.document.id,
              title: pageTitle(hit.document.id),
              properties: referencePropertyOptionsForRecord(
                hit.document.properties as Record<string, unknown>,
              ),
            },
            folderName: folderByKey.get(folderKey),
            snippet: hit.snippet,
            matchedInTitle: hit.matched_in_title,
            matchedInContent: hit.matched_in_content,
            score: hit.score,
            highlightTerms:
              highlightTerms.length > 0 ? highlightTerms : undefined,
          }
        },
      )

      const detailsByDocId = getCachedDetails(
        readableHits.map((hit) => hit.document.id),
      )
      const toEnrich = readableHits
        .filter(
          (hit) =>
            hit.matched_in_content && !detailsByDocId.has(hit.document.id),
        )
        .slice(0, MAX_ENRICH_DOCS)

      if (toEnrich.length > 0) {
        options.onProgress?.({
          remoteHits,
          detailsByDocId: new Map(detailsByDocId),
        })
        const resolved = await Promise.allSettled(
          toEnrich.map(async (hit) => ({
            id: hit.document.id,
            details: await resolveTargetForSearch(
              hit.document.id,
              hit.document,
            ),
          })),
        )
        if (options.signal?.aborted) {
          return { remoteHits, detailsByDocId }
        }
        for (const outcome of resolved) {
          if (outcome.status === 'fulfilled' && outcome.value.details) {
            detailsByDocId.set(outcome.value.id, outcome.value.details)
          }
        }
      }

      return { remoteHits, detailsByDocId }
    },
  }
}
