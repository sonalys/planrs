import { errorText } from '@/lib/api/wasm'
import { addWorkspaceFolders } from '@/lib/collab/indexDocument'
import {
  addDemoContent,
  findDemoFolders,
  isWorkspaceEmpty,
} from './demoWorkspace'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { SEEDED_FOLDERS } from '@/lib/models/workspace/indexTree'
import { refreshAccessRelations } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  fetchAllPages,
  PAGE_CONTENT_TYPE,
} from '@/lib/app/core/documents.svelte'
import { showNotice } from '@/lib/app/core/notices.svelte'
import { pushRoute, routingState, selectPage } from '@/lib/app/core/routing.svelte'
import {
  resolvePageTree,
  workspaceIndexState,
  writeIndex,
} from './workspaceIndex.svelte'
import { loadWorkspace } from './workspaceLoad'

/** How often a session without a workspace index looks for one again. */
const MISSING_INDEX_RETRY_MS = 20_000

const OFFLINE_MESSAGE = 'Adding the demo content needs a connection.'

/** The empty workspace and the administrator's demo action (FR-SEED). */
class WorkspaceSeedState {
  seeding = $state(false)
  error = $state('')
  /** FR-SEED-009, FR-SEED-012 */
  empty = $derived(
    isWorkspaceEmpty({
      signedIn: authState.session !== null,
      publicMode: authState.publicMode,
      online: connectionState.networkOnline,
      indexMissing: workspaceIndexState.indexMissing,
      indexReady: workspaceIndexState.indexReady,
      documentsComplete: documentsState.documentsComplete,
      pageCount: documentsState.documents.length,
    }),
  )
}

export const workspaceSeedState = new WorkspaceSeedState()

/**
 * FR-SEED-015: while the workspace has no index this session may create,
 * look for one again now and then, so a member's tab follows once an
 * administrator sets the workspace up. Registered as an effect by the shell.
 */
export function retryMissingWorkspaceIndex(): (() => void) | undefined {
  if (
    !workspaceIndexState.indexMissing ||
    !connectionState.networkOnline ||
    !authState.session
  )
    return undefined
  const timer = setInterval(() => void loadWorkspace(), MISSING_INDEX_RETRY_MS)
  return () => clearInterval(timer)
}

/** FR-SEED-010, FR-SEED-013, FR-SEED-014, FR-SEED-016 */
export async function seedDemoWorkspace(): Promise<void> {
  const session = authState.session
  if (workspaceSeedState.seeding || !session || !authState.isAdmin) return
  workspaceSeedState.error = ''
  if (!connectionState.networkOnline) {
    workspaceSeedState.error = OFFLINE_MESSAGE
    return
  }
  if (!workspaceIndexState.indexReady || workspaceIndexState.indexMissing) {
    workspaceSeedState.error =
      'The page index has not loaded yet. Reload the page and try again.'
    return
  }
  workspaceSeedState.seeding = true
  try {
    const outcome = await addDemoContent(
      {
        async listPages() {
          const pages = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
          // Offline the list comes from this device's cache, which cannot
          // say the workspace is empty.
          if (!connectionState.networkOnline) throw new Error(OFFLINE_MESSAGE)
          return pages
        },
        // NFR-SEED-001: the Projects and Resources folders of the Workspace
        // folder, adding only the missing ones, in one update.
        async ensureFolders() {
          if (!findDemoFolders(workspaceIndexState.indexTree)) {
            await writeIndex((document) =>
              addWorkspaceFolders(document, SEEDED_FOLDERS),
            )
          }
          const folders = findDemoFolders(workspaceIndexState.indexTree)
          if (!folders) {
            throw new Error(
              workspaceIndexState.treeError ||
                workspaceIndexState.indexError ||
                'The demo folders could not be added to the page index.',
            )
          }
          return folders
        },
        applyDocumentBatch: (operations) =>
          workspace.applyDocumentBatch(operations),
        applyRelationChanges: (changes) =>
          workspace.applyRelationChanges(changes),
      },
      {
        owner: { id: session.user_id, username: session.username ?? '' },
        pageContentType: PAGE_CONTENT_TYPE,
        pageShape: PAGE_TEMPLATE_SECTIONS,
      },
    )
    await refreshAccessRelations(true)
    await resolvePageTree(true)
    if (outcome.kind === 'not-empty') {
      showNotice('The workspace already has pages.')
      return
    }
    await selectPage(outcome.welcomeId)
    pushRoute(outcome.welcomeId, routingState.selectedFolderId)
    if (outcome.sharingError !== null) {
      showNotice(
        `Added the demo pages, but sharing them failed (${errorText(
          outcome.sharingError,
        )}). Share the Resources folder and the read-only pages from the Share dialog.`,
        'warning',
      )
    } else {
      showNotice('Added the demo content.')
    }
  } catch (error) {
    workspaceSeedState.error = errorText(error)
  } finally {
    workspaceSeedState.seeding = false
  }
}
