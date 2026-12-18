import { ApiError, graphqlErrorStatus } from './errors'

let sessionEndedHandler: (() => void) | null = null

export function setSessionEndedHandler(handler: (() => void) | null): void {
  sessionEndedHandler = handler
}

export function reportSessionEnded(): void {
  sessionEndedHandler?.()
}

export function isSessionEndedError(error: unknown): boolean {
  if (!(error instanceof ApiError) || !error.acknowledged) return false
  if (
    error.code === 'SESSION_EXPIRED' ||
    error.code === 'UNAUTHENTICATED'
  ) {
    return true
  }
  if (error.code === 'INVALID_CREDENTIALS') return false
  return graphqlErrorStatus(error.code, error.message, error.status) === 401
}
