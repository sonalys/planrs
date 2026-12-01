import { ApiError } from './client'

/**
 * The device's session ended: the server answered `401` (FR-AUTH-016) or
 * closed the WebSocket with `4401` (FR-AUTH-017). The transport and the
 * replay queues report it here and keep what they hold (FR-SESSION-011); the
 * app layer registers the handler that shows the sign-in screen.
 */
let sessionEndedHandler: (() => void) | null = null

export function setSessionEndedHandler(handler: (() => void) | null): void {
  sessionEndedHandler = handler
}

export function reportSessionEnded(): void {
  sessionEndedHandler?.()
}

/** Whether a request was refused because the session has ended. */
export function isSessionEndedError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401
}
