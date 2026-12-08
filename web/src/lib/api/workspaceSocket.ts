/**
 * Transport-neutral workspace operations facade.
 *
 * Feature code talks to this entry point. The implementation is split across
 * `workspaceCache` (local cache, filter matching, offline fallbacks),
 * `workspaceGraphqlMappers` (GraphQL DTO parsers and remote adapter), and
 * `workspaceClient` (`WorkspaceClient` RPC delegation and outbox replay).
 */
export {
  encodeCreationContent,
  queueLocalCreation,
  type DocumentBatchOperation,
  type WorkspaceSocket,
} from './workspaceCache'

export { WorkspaceClient } from './workspaceClient'
