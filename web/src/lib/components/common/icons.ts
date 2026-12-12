/**
 * Single source of truth for the application's line icons.
 *
 * `Icon.svelte` renders these definitions, and places that need raw SVG (for
 * example TipTap tooltips) can call `iconMarkup` so they reuse the exact same
 * artwork instead of embedding their own copy.
 */

import { canvasIcons } from '@/lib/components/common/icons/canvas'
import { editorIcons } from '@/lib/components/common/icons/editor'
import { mapIcons } from '@/lib/components/common/icons/map'
import { miscIcons } from '@/lib/components/common/icons/misc'
import { navigationIcons } from '@/lib/components/common/icons/navigation'
import type {
  IconDefinition,
  IconShape,
} from '@/lib/components/common/icons/types'

export type { IconDefinition }

const defaultStroke = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

const iconDefinitions = {
  ...navigationIcons,
  ...editorIcons,
  ...canvasIcons,
  ...mapIcons,
  ...miscIcons,
} satisfies Record<string, IconDefinition>

export type IconName = keyof typeof iconDefinitions

export const ICONS: Record<IconName, IconDefinition> = iconDefinitions

const ICON_ATTRIBUTES: Array<keyof IconShape> = [
  'd',
  'cx',
  'cy',
  'r',
  'x',
  'y',
  'width',
  'height',
  'rx',
  'fill',
  'stroke',
  'strokeWidth',
]

function shapeMarkup(shape: IconShape): string {
  const attributes = ICON_ATTRIBUTES.filter((key) => shape[key] !== undefined)
    .map((key) => {
      const name = key === 'strokeWidth' ? 'stroke-width' : key
      return `${name}="${String(shape[key])}"`
    })
    .join(' ')
  return `<${shape.type} ${attributes} />`
}

/** Renders an icon definition as a standalone SVG string. */
export function iconMarkup(
  name: IconName,
  options: { size?: number; className?: string } = {},
): string {
  const icon = ICONS[name]
  const size = options.size
  const width = size ?? icon.width
  const height = size ?? icon.height
  const className = options.className ?? icon.className
  const classAttribute = className ? ` class="${className}"` : ''
  const fill = icon.fill ?? defaultStroke.fill
  const strokeColor = icon.stroke ?? defaultStroke.stroke
  const strokeWidth = icon.strokeWidth ?? defaultStroke.strokeWidth
  const strokeLinecap = icon.strokeLinecap ?? defaultStroke.strokeLinecap
  const strokeLinejoin = icon.strokeLinejoin ?? defaultStroke.strokeLinejoin
  return `<svg xmlns="http://www.w3.org/2000/svg"${classAttribute} viewBox="${icon.viewBox}" width="${width}" height="${height}" fill="${fill}" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="${strokeLinecap}" stroke-linejoin="${strokeLinejoin}" aria-hidden="true">${icon.shapes.map(shapeMarkup).join('')}</svg>`
}
