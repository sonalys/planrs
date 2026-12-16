import { render, waitFor } from '@testing-library/svelte'
import { expect } from 'vitest'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

export const textA = '0190a000-0000-7000-8000-000000000801'
export const checklist = '0190a000-0000-7000-8000-000000000803'
export const textC = '0190a000-0000-7000-8000-000000000806'
export const firstItem = '0190a000-0000-7000-8000-000000000901'
export const secondItem = '0190a000-0000-7000-8000-000000000902'

const cachedPngBlobs = new Map<string, Promise<Blob>>()

export function pngBlob(width: number, height: number): Promise<Blob> {
  const key = `${width}x${height}`
  let pending = cachedPngBlobs.get(key)
  if (!pending) {
    pending = new Promise<Blob>((resolve, reject) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      canvas.toBlob((blob) => {
        if (blob) resolve(blob)
        else reject(new Error('no image'))
      }, 'image/png')
    })
    cachedPngBlobs.set(key, pending)
  }
  return pending
}

export async function resetDragSelection(): Promise<void> {
  await new Promise((done) => requestAnimationFrame(done))
  window.getSelection()?.removeAllRanges()
  window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }))
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur()
  }
  await new Promise((done) => requestAnimationFrame(done))
}

export const coord = (x: number, y: number) => ({ coords: { x, y } })

export function section(
  id: string,
  entry: Omit<PageSectionEntry, 'id'>,
): PageSectionEntry {
  return { id: trySectionId(id) as PageSectionEntry['id'], ...entry }
}

const sections: PageSectionEntry[] = [
  section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
  section(checklist, { type: 'checklist' }),
  section(textC, {
    type: 'text',
    value: '<p>tail text after checklist</p>',
  }),
]

function item(
  key: string,
  targetId: string,
  label: string,
): ChecklistItemState {
  return {
    key,
    index: 0,
    indent: 0,
    targetId: documentId(targetId),
    mapping: { label: 'title', done: 'done' },
    values: {},
    labelIsProperty: false,
    label: `<p>${label}</p>`,
    done: false,
    loaded: true,
    status: 'live',
  }
}

export const items = [
  item('checklist:0', firstItem, 'first checklist label'),
  item(
    'checklist:1',
    secondItem,
    `second checklist label <span data-doc-ref="${firstItem}" data-doc-property="title">Related page</span>`,
  ),
]

export function setup(
  onPasteChecklistSection?: (
    sectionId: string,
    entries: Array<{ html: string; text: string }>,
  ) => void,
  onCutChecklistSelection?: (removed: ChecklistItemState[]) => void,
) {
  const result = render(PageSectionsHarness, {
    sections,
    newSectionAfterKey: null,
    checklistItems: items,
    checklistSupported: true,
    onPasteChecklistSection,
    onCutChecklistSelection,
  })
  return result.container
}

export async function flowAndLabels(container: HTMLElement) {
  const flow = await waitFor(() => {
    const editor = container.querySelector<HTMLElement>('[data-flow-editor]')
    if (!editor) throw new Error('flow missing')
    return editor
  })
  await waitFor(() => {
    expect(
      container.querySelectorAll('.check-row .rich-text-content'),
    ).toHaveLength(2)
  })
  return {
    flow,
    labels: [
      ...container.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ],
  }
}
