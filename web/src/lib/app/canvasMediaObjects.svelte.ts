import type { Point } from '@/lib/models/canvas'
import type { CreateCanvasBlock } from '@/lib/models/canvasBlock'

/**
 * Image and link block objects on a canvas (FR-CANVAS-179, FR-CANVAS-180,
 * DR-0056). Stub: the image and link work fills it in.
 */

/**
 * FR-CANVAS-179: Insert → Image opens the file picker; each chosen image
 * becomes an image object around `at`.
 */
export function pickCanvasImages(
  _sectionId: string,
  _at: Point,
  _create: CreateCanvasBlock,
): void {}

/** FR-CANVAS-179: image files pasted onto or dropped on a canvas, at `at`. */
export async function insertCanvasImages(
  _sectionId: string,
  _files: File[],
  _at: Point,
  _create: CreateCanvasBlock,
): Promise<void> {}

/**
 * FR-CANVAS-180: a link object at `at`. With `href` null (Insert → Link) the
 * object asks for an address; with a pasted link its preview is requested.
 */
export async function insertCanvasLink(
  _sectionId: string,
  _href: string | null,
  _at: Point,
  _create: CreateCanvasBlock,
): Promise<void> {}
