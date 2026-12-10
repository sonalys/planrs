/**
 * Document WebSocket transport facade.
 *
 * Re-exports the focused submodules (`socketReplay`, `socketTransport`, and
 * `documentSocket`) so callers keep a single stable import path.
 */
export {
  addsNothing,
  claimRefusal,
  DOCUMENT_UNAVAILABLE,
  isDocumentRefused,
  onDocumentRolledBack,
  onDocumentUpdatesSynced,
  onUpdatesRefused,
  refusalClaimed,
  setReplayEnabled,
  updateOutcome,
  type DocumentEventMessage,
  type SectionEventMessage,
  type SocketHandlers,
  type SocketStatus,
  type SubscriptionMode,
  type UpdateOutcome,
  type UpdatesRefused,
} from './socketReplay'

export {
  discardUpdatesRequiring,
  documentSynced,
  markTransportOffline,
  markTransportOnline,
  reconnectAccess,
  replayDevicePendingUpdates,
  replayPendingContent,
  setAppReload,
  subscribeAccess,
  subscribeConnectionStatus,
  syncPendingUpdates,
} from './socketTransport'

export { DocumentSocket } from './documentSocket'
