import type { RelationMutation } from '@/lib/api/workspaceQueue'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  type DemoFolders,
  type DemoWorkspaceOptions,
  type DemoWorkspacePlan,
  planDemoWorkspace,
} from '@/lib/app/workspace/demoWorkspace/pages'
import type { DocumentId } from '@/lib/models/ids'
import {
  type IndexTree,
  workspaceChildKey,
} from '@/lib/models/workspace/indexTree'

/*
 * The demo workspace (FR-SEED, DR-0035): entry/facade assembling the batch
 * planned by `demoWorkspace/pages.ts` (and its gallery automations in
 * `demoWorkspace/automations.ts`) so the whole demo is one all-or-nothing
 * `applyDocumentBatch` followed by one `applyRelationChanges`.
 */

export {
  type DemoFolders,
  type DemoWorkspaceOptions,
  type DemoWorkspacePlan,
  planDemoWorkspace,
}

/**
 * The demo's folders in `tree`: the folders named Projects and Resources
 * directly inside the Workspace folder; null while either is missing.
 */
export function findDemoFolders(tree: IndexTree): DemoFolders | null {
  const projects = workspaceChildKey(tree, 'Projects')
  const resources = workspaceChildKey(tree, 'Resources')
  return projects && resources ? { projects, resources } : null
}

/** What the client knows when it decides whether the workspace is empty. */
export interface WorkspaceEmptinessInput {
  signedIn: boolean
  publicMode: boolean
  online: boolean
  /** No workspace index exists, and this session may not create one. */
  indexMissing: boolean
  indexReady: boolean
  /** The page list is a complete online listing, not a cached subset. */
  documentsComplete: boolean
  pageCount: number
}

/** FR-SEED-009, FR-SEED-012: whether to show the empty-workspace state. */
export function isWorkspaceEmpty(input: WorkspaceEmptinessInput): boolean {
  if (!input.signedIn || input.publicMode || !input.online) return false
  if (input.indexMissing) return true
  return input.indexReady && input.documentsComplete && input.pageCount === 0
}

/** The workspace operations adding the demo needs. */
export interface DemoSeedPort {
  /** A fresh listing of the live page documents. */
  listPages(): Promise<readonly unknown[]>
  /**
   * The folders to place the demo pages in (`findDemoFolders`), adding
   * either one the Workspace folder lacks.
   */
  ensureFolders(): Promise<DemoFolders>
  applyDocumentBatch(
    operations: readonly DocumentBatchOperation[],
  ): Promise<unknown>
  applyRelationChanges(changes: RelationMutation[]): Promise<void>
}

export type DemoSeedOutcome =
  | {
      kind: 'seeded'
      welcomeId: DocumentId
      /** Set when the pages exist but their grants could not be installed. */
      sharingError: unknown
    }
  | { kind: 'not-empty' }

/**
 * NFR-SEED-001: list the workspace again and stop without writing when a
 * page exists; otherwise make sure the folders exist, then create every
 * document in one batch and install the fixtures' grants. A failure before
 * the batch is stored rejects; a failure of the grants after it is reported
 * in the outcome, because the pages exist by then (FR-SEED-014).
 */
export async function addDemoContent(
  port: DemoSeedPort,
  options: DemoWorkspaceOptions,
): Promise<DemoSeedOutcome> {
  if ((await port.listPages()).length > 0) return { kind: 'not-empty' }
  const folders = await port.ensureFolders()
  const plan = planDemoWorkspace(options, folders)
  await port.applyDocumentBatch(plan.operations)
  let sharingError: unknown = null
  try {
    await port.applyRelationChanges(plan.relations)
  } catch (error) {
    sharingError = error
  }
  return { kind: 'seeded', welcomeId: plan.welcomeId, sharingError }
}
