export interface IconShape {
  type: 'path' | 'circle' | 'rect'
  d?: string
  cx?: number
  cy?: number
  r?: number
  x?: number
  y?: number
  width?: number
  height?: number
  rx?: number
  fill?: 'currentColor' | 'none'
  stroke?: 'currentColor' | 'none'
  strokeWidth?: number
}

export interface IconDefinition {
  viewBox: string
  width: number
  height: number
  fill?: 'currentColor' | 'none'
  stroke?: 'currentColor' | 'none'
  strokeWidth?: number
  strokeLinecap?: 'round' | 'butt' | 'square'
  strokeLinejoin?: 'round' | 'miter' | 'bevel'
  /** Default class used when the caller does not supply one. */
  className?: string
  shapes: IconShape[]
  /** Replacement shapes for the saved state of the offline icon. */
  savedShapes?: IconShape[]
}
