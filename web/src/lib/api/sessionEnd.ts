import { ApiError, graphqlErrorStatus } from './errors'

let sessionEndedHandler: (() => void) | null = null

export function setSessionEndedHandler(handler: (() => void) | null): void {
  sessionEndedHandler = handler
}

export function reportSessionEnded(): void {
  sessionEndedHandler?.()
}

export function isSessionEndedError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    graphqlErrorStatus(error.code, error.message, error.status) === 401
  )
}
