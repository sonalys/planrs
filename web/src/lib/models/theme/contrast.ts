import { requireWasmBridge } from '@/lib/models/wasmBridge'
import type { ContrastReport, ThemeManifest, ThemeScheme } from './schema'

export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

export function contrastRatio(a: Rgba, b: Rgba): number {
  return requireWasmBridge('contrastRatio').contrastRatio(
    JSON.stringify(a),
    JSON.stringify(b),
  )
}

export function parseRgba(raw: string): Rgba | null {
  return JSON.parse(
    requireWasmBridge('parseRgba').parseRgba(raw),
  ) as Rgba | null
}

export function pickReadableForeground(backgroundColor: string): string {
  return requireWasmBridge('pickReadableForeground').pickReadableForeground(
    backgroundColor,
  )
}

export function resolveThemeColor(
  tokens: Record<string, string>,
  scheme: ThemeScheme,
  name: string,
): Rgba | null {
  return JSON.parse(
    requireWasmBridge('resolveThemeColor').resolveThemeColor(
      JSON.stringify(tokens),
      scheme,
      name,
    ),
  ) as Rgba | null
}

export function auditThemeContrast(manifest: ThemeManifest): ContrastReport {
  return JSON.parse(
    requireWasmBridge('auditThemeContrast').auditThemeContrast(
      JSON.stringify(manifest),
    ),
  ) as ContrastReport
}
