import { withDocumentSocket } from '@/lib/api/documentSockets'
import { DocumentSocket } from '@/lib/api/socket'
import { errorText } from '@/lib/api/wasm'
import { richTextToPlainText } from '@/lib/editor/richText'
import {
  checklistDoneProperty,
  checklistEntryMapping,
  withChecklistEntryMapping,
} from '@/lib/models/checklist'
import type { DocumentId } from '@/lib/models/ids'
import {
  isReferenceAnnotation,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import {
  accessState,
  checklistSourceCanWrite,
  referenceReadState,
} from './access.svelte'
import { checklistItemsState } from './checklistItems.svelte'
import { workspace } from './connection.svelte'
import { documentsState, PAGE_CONTENT_TYPE } from './documents.svelte'
import { noticesState, showWarning } from './notices.svelte'
import { applySectionValues, pageDocumentState } from './pageDocument.svelte'
import { routingState } from './routing.svelte'

let checklistSourceRef = $derived.by(() => {
  const value = pageDocumentState.snapshot.sections.checklist
  if (isReferenceAnnotation(value) && typeof value.section === 'string') {
    return value
  }
  if (Array.isArray(value) && value.length === 1) {
    const first = value[0]
    if (isReferenceAnnotation(first) && typeof first.section === 'string') {
      return first
    }
  }
  return null
})

class LinkedChecklistState {
  checklistSourceId = $derived<DocumentId | null>(
    checklistSourceRef?.$ref ?? null,
  )
  checklistSourceSection = $derived(checklistSourceRef?.section ?? 'checklist')
  linkedChecklistAnnotations = $state<ReferenceAnnotation[]>([])
  linkedChecklistItemValues = $state<
    Record<DocumentId, Record<string, unknown>>
  >({})
  linkedChecklistItemRedacted = $state<Record<DocumentId, boolean>>({})
  /**
   * FR-ACCESS-012: entries hidden only because the device is offline and
   * knows nothing of them; shown as not available offline.
   */
  linkedChecklistItemOffline = $state<Record<DocumentId, boolean>>({})
  checklistMigrationPage = $state<DocumentId | null>(null)
}

export const linkedChecklistState = new LinkedChecklistState()

let linkedChecklistSocket: DocumentSocket | null = null

const linkedChecklistItemSockets = new Map<DocumentId, DocumentSocket>()

export async function createChecklistDocument(
  label: string,
  done: boolean,
  parentId?: string,
  richLabel?: string,
): Promise<ReferenceAnnotation> {
  const document = await workspace.createDocument({
    content_type: PAGE_CONTENT_TYPE,
    ...(parentId ? { parent: parentId } : {}),
  })
  const labelPath = richLabel ? 'checklist_label' : 'title'
  const title = richLabel ? richTextToPlainText(label) : label
  await withDocumentSocket(
    document.id,
    (checklistDocument, checklistSocket) => {
      const titleUpdate = checklistDocument.setProperty(
        'title',
        JSON.stringify(title),
      )
      if (titleUpdate.length > 0) checklistSocket.sendUpdate(titleUpdate)
      if (richLabel) {
        const labelUpdate = checklistDocument.setProperty(
          labelPath,
          JSON.stringify(richLabel),
        )
        if (labelUpdate.length > 0) checklistSocket.sendUpdate(labelUpdate)
      }
      const doneUpdate = checklistDocument.setProperty(
        'done',
        JSON.stringify(checklistDoneProperty(done)),
      )
      if (doneUpdate.length > 0) checklistSocket.sendUpdate(doneUpdate)
    },
    'properties',
  )
  documentsState.documents = [
    {
      ...document,
      properties: {
        ...document.properties,
        title,
        ...(richLabel ? { [labelPath]: richLabel } : {}),
        done: checklistDoneProperty(done),
      },
    },
    ...documentsState.documents.filter((entry) => entry.id !== document.id),
  ]
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [document.id]: title,
  }
  return {
    $ref: document.id,
    properties: { label: labelPath, done: 'done' },
  }
}

function stopLinkedChecklist(): void {
  linkedChecklistSocket?.close()
  linkedChecklistSocket = null
  for (const socket of linkedChecklistItemSockets.values()) socket.close()
  linkedChecklistItemSockets.clear()
  linkedChecklistState.linkedChecklistAnnotations = []
  linkedChecklistState.linkedChecklistItemValues = {}
  linkedChecklistState.linkedChecklistItemRedacted = {}
  linkedChecklistState.linkedChecklistItemOffline = {}
}

/** FR-ACCESS-012: mark or clear an entry as not available offline. */
function setLinkedChecklistItemOffline(id: DocumentId, offline: boolean): void {
  if ((linkedChecklistState.linkedChecklistItemOffline[id] === true) === offline) {
    return
  }
  const next = { ...linkedChecklistState.linkedChecklistItemOffline }
  if (offline) next[id] = true
  else delete next[id]
  linkedChecklistState.linkedChecklistItemOffline = next
}

export function syncLinkedChecklistItemSockets(
  annotations: ReferenceAnnotation[],
): void {
  const active = new Set(annotations.map((annotation) => annotation.$ref))
  for (const [id, socket] of linkedChecklistItemSockets) {
    if (active.has(id)) continue
    socket.close()
    linkedChecklistItemSockets.delete(id)
    const values = { ...linkedChecklistState.linkedChecklistItemValues }
    delete values[id]
    linkedChecklistState.linkedChecklistItemValues = values
    const redacted = { ...linkedChecklistState.linkedChecklistItemRedacted }
    delete redacted[id]
    linkedChecklistState.linkedChecklistItemRedacted = redacted
    setLinkedChecklistItemOffline(id, false)
  }
  for (const id of active) {
    if (linkedChecklistItemSockets.has(id)) continue
    const read = referenceReadState(
      id,
      linkedChecklistState.checklistSourceId ||
        routingState.selectedId ||
        undefined,
    )
    // FR-ACCESS-012: no socket is opened, so the next sync (the access model
    // is rebuilt when the connection returns) decides the entry again.
    setLinkedChecklistItemOffline(id, read === 'offline')
    if (read === 'offline') continue
    if (read === 'unreadable') {
      linkedChecklistState.linkedChecklistItemRedacted = {
        ...linkedChecklistState.linkedChecklistItemRedacted,
        [id]: true,
      }
      linkedChecklistState.linkedChecklistItemValues = {
        ...linkedChecklistState.linkedChecklistItemValues,
        [id]: {},
      }
      continue
    }
    const paths = new Set<string>()
    for (const annotation of annotations) {
      if (annotation.$ref !== id) continue
      const mapping = checklistEntryMapping(annotation)
      if (mapping.label !== '') paths.add(mapping.label)
      if (mapping.done !== '') paths.add(mapping.done)
    }
    const sections = ['properties', ...paths]
    const socket = new DocumentSocket(
      id,
      { kind: 'sections', sections },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          const values = { ...linkedChecklistState.linkedChecklistItemValues }
          const current = { ...(values[id] ?? {}) }
          if (event.present) current[event.section] = event.value
          else delete current[event.section]
          values[id] = current
          linkedChecklistState.linkedChecklistItemValues = values
        },
      },
    )
    linkedChecklistItemSockets.set(id, socket)
    socket.connect()
  }
}

function connectLinkedChecklist(
  sourceId: DocumentId,
  sourceSection: string,
): void {
  stopLinkedChecklist()
  const socket = new DocumentSocket(
    sourceId,
    { kind: 'sections', sections: [sourceSection] },
    {
      canWrite: () => false,
      onSectionEvent(event) {
        if (event.section !== sourceSection) return
        const annotations = Array.isArray(event.value)
          ? event.value.filter(isReferenceAnnotation)
          : []
        linkedChecklistState.linkedChecklistAnnotations = annotations
        syncLinkedChecklistItemSockets(annotations)
      },
    },
  )
  linkedChecklistSocket = socket
  socket.connect()
}

export function syncLinkedChecklist() {
  const source = linkedChecklistState.checklistSourceId
  const sourceSection = linkedChecklistState.checklistSourceSection
  const page = routingState.selectedId
  if (!source || source === page) {
    stopLinkedChecklist()
    return
  }
  // The hub may replay cached section values on a microtask; keep the
  // connection setup out of the effect's tracking window as well.
  let cancelled = false
  queueMicrotask(() => {
    if (cancelled) return
    connectLinkedChecklist(source, sourceSection)
  })
  return () => {
    cancelled = true
    stopLinkedChecklist()
  }
}

export function migrateChecklistEntries() {
  if (
    !routingState.selectedId ||
    !accessState.pageCanWrite ||
    !checklistItemsState.checklistSupported
  )
    return
  if (linkedChecklistState.checklistMigrationPage === routingState.selectedId)
    return
  if (linkedChecklistState.checklistSourceId) {
    if (!checklistSourceCanWrite()) return
    if (linkedChecklistState.linkedChecklistAnnotations.length === 0) return
    if (
      linkedChecklistState.linkedChecklistAnnotations.every(
        (annotation) =>
          annotation.properties && !Array.isArray(annotation.properties),
      )
    ) {
      linkedChecklistState.checklistMigrationPage = routingState.selectedId
      return
    }
    linkedChecklistState.checklistMigrationPage = routingState.selectedId
    void updateLinkedChecklistArray(
      linkedChecklistState.linkedChecklistAnnotations.map(
        withChecklistEntryMapping,
      ),
    ).catch((error) => {
      noticesState.editorError = errorText(error)
    })
    return
  }
  if (checklistItemsState.checklistRefs.length === 0) {
    linkedChecklistState.checklistMigrationPage = routingState.selectedId
    return
  }
  if (
    checklistItemsState.checklistRefs.every(
      ({ annotation }) =>
        annotation.properties && !Array.isArray(annotation.properties),
    )
  ) {
    linkedChecklistState.checklistMigrationPage = routingState.selectedId
    return
  }
  linkedChecklistState.checklistMigrationPage = routingState.selectedId
  void applySectionValues([
    [
      'checklist',
      checklistItemsState.checklistRefs.map(({ annotation }) =>
        withChecklistEntryMapping(annotation),
      ),
    ],
  ])
}

export async function updateLinkedChecklistArray(
  annotations:
    | ReferenceAnnotation[]
    | ((current: ReferenceAnnotation[]) => ReferenceAnnotation[]),
): Promise<void> {
  const sourceId = linkedChecklistState.checklistSourceId
  const sourceSection = linkedChecklistState.checklistSourceSection
  if (!sourceId) return
  if (!checklistSourceCanWrite()) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  await withDocumentSocket(
    sourceId,
    (document, pageSocket) => {
      let next = annotations
      if (typeof annotations === 'function') {
        const current: unknown = JSON.parse(
          document.getSection(sourceSection) || 'null',
        )
        next = annotations(
          Array.isArray(current) ? current.filter(isReferenceAnnotation) : [],
        )
      }
      const update = document.setSection(sourceSection, JSON.stringify(next))
      if (update.length > 0) pageSocket.sendUpdate(update)
    },
    sourceSection,
  )
}
