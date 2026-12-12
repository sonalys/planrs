import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ICONS, iconMarkup, type IconName } from './icons'

function svelteFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return svelteFiles(path)
    return entry.name.endsWith('.svelte') ? [path] : []
  })
}

describe('icons', () => {
  it('defines a drawable shape for every icon', () => {
    for (const [name, icon] of Object.entries(ICONS)) {
      expect(icon.viewBox, name).toMatch(/^0 0 \d+ \d+$/)
      expect(icon.shapes.length, name).toBeGreaterThan(0)
      expect(iconMarkup(name as IconName), name).toContain('<svg')
    }
  })

  it('renders the saved offline icon with a check mark', () => {
    const markup = iconMarkup('offline')
    expect(markup).toContain('M12 13v8')
    const icon = ICONS.offline
    expect(icon.savedShapes?.length).toBeGreaterThan(0)
  })

  it('keeps raw SVG markup inside the Icon component', () => {
    const src = join(import.meta.dirname, '..')
    // FlowEdgeSvg, CanvasObjectLayer, CanvasArrowLayer, and MapLinkLayer render
    // dynamic diagram wires/arrows (DR-0076, FR-CANVAS-228, FR-MAP-029), not UI icons.
    const allowedSvg = [
      'Icon.svelte',
      'FlowEdgeSvg.svelte',
      'CanvasObjectLayer.svelte',
      'CanvasArrowLayer.svelte',
      'MapLinkLayer.svelte',
    ]
    const offenders = svelteFiles(src).filter(
      (file) =>
        !allowedSvg.some((name) => file.endsWith(name)) &&
        readFileSync(file, 'utf8').includes('<svg'),
    )
    expect(offenders).toEqual([])
  })
})
