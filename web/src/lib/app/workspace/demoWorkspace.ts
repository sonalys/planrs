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

export {
  type DemoFolders,
  type DemoWorkspaceOptions,
  type DemoWorkspacePlan,
  planDemoWorkspace,
}

export function findDemoFolders(tree: IndexTree): DemoFolders | null {
  const projects = workspaceChildKey(tree, 'Projects')
  const resources = workspaceChildKey(tree, 'Resources')
  return projects && resources ? { projects, resources } : null
}

export interface WorkspaceEmptinessInput {
  signedIn: boolean
  publicMode: boolean
  online: boolean

  indexMissing: boolean
  indexReady: boolean

  documentsComplete: boolean
  pageCount: number
}

export function isWorkspaceEmpty(input: WorkspaceEmptinessInput): boolean {
  if (!input.signedIn || input.publicMode || !input.online) return false
  if (input.indexMissing) return true
  return input.indexReady && input.documentsComplete && input.pageCount === 0
}

export interface DemoSeedPort {
  listPages(): Promise<readonly unknown[]>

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

      sharingError: unknown
    }
  | { kind: 'not-empty' }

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
