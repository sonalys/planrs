import type { SchedulePreview } from '@/lib/models/automations/automations'
import { initWasm, isWasmLoaded } from './wasm'

let wasmReadyVersion = $state(0)
let wasmInitPromise: Promise<void> | null = null
let fallbackOccurrenceCount = 0
const FALLBACK_PREVIEW = Symbol('recurring.fallbackPreview')

export function recurringWasmVersion(): number {
  return wasmReadyVersion
}

export function recurringFallbackOccurrenceCount(): number {
  return fallbackOccurrenceCount
}

export function markFallbackOccurrence(): void {
  fallbackOccurrenceCount += 1
}

export function markFallbackSchedulePreview(preview: SchedulePreview): void {
  Object.defineProperty(preview, FALLBACK_PREVIEW, {
    value: true,
    enumerable: false,
  })
}

export function isFallbackSchedulePreview(preview: SchedulePreview): boolean {
  return FALLBACK_PREVIEW in preview
}

export function waitForRecurringWasm(): Promise<void> {
  if (isWasmLoaded()) return Promise.resolve()
  if (!wasmInitPromise) {
    wasmInitPromise = initWasm()
      .then(() => {
        wasmReadyVersion += 1
      })
      .catch(() => {})
      .finally(() => {
        wasmInitPromise = null
      })
  }
  return wasmInitPromise
}
