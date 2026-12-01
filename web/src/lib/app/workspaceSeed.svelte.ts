import { errorText } from '@/lib/api/wasm'
import {
  addDemoContent,
  isWorkspaceEmpty,
  withDemoFolders,
} from '@/lib/models/demoWorkspace'
import { refreshAccessRelations } from './access.svelte'
import { authState } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import {
  documentsState,
  fetchAllPages,
  PAGE_CONTENT_TYPE,
} from './documents.svelte'
import { showNotice } from './notices.svelte'
import { PAGE_TEMPLATE_SECTIONS } from './pageCreate.svelte'
import { pushRoute, routingState, selectPage } from './routing.svelte'
import {
  resolvePageTree,
  saveTree,
  workspaceIndexState,
} from './workspaceIndex.svelte'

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

/** FR-SEED-010, FR-SEED-013: add the demo content to an empty workspace. */
export async function seedDemoWorkspace(): Promise<void> {
  const session = authState.session
  if (workspaceSeedState.seeding || !session || !authState.isAdmin) return
  workspaceSeedState.seeding = true
  workspaceSeedState.error = ''
  try {
    const outcome = await addDemoContent(
      {
        listPages: () => fetchAllPages({ content_type: PAGE_CONTENT_TYPE }),
        async ensureFolders() {
          const { tree, changed } = withDemoFolders(
            workspaceIndexState.indexTree,
          )
          if (changed && !(await saveTree(tree))) {
            throw new Error(
              workspaceIndexState.treeError ||
                workspaceIndexState.indexError ||
                'The demo folders could not be added to the page index.',
            )
          }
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
    showNotice('Added the demo content.')
  } catch (error) {
    workspaceSeedState.error = errorText(error)
  } finally {
    workspaceSeedState.seeding = false
  }
}
