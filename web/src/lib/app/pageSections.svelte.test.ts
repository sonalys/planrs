import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { pageBlocksOf } from '@/lib/collab/pageBlocks'
import { pageDocumentState } from './pageDocument.svelte'
import { pageImageBlobs } from './pageSections.svelte'

/*
 * Requirements: the images a page holds are read from the block list the
 * editor writes, so an image whose block was added keeps its queued bytes
 * even when a later step of that change failed (FR-IMAGE-030).
 */

afterEach(() => {
  pageDocumentState.collabDoc = null
})

describe('pageImageBlobs', () => {
  it('lists the blobs of the image blocks in the block list', () => {
    const doc = new Y.Doc()
    pageBlocksOf(doc).insert(0, [
      JSON.stringify({ id: 'a', type: 'image', image: { blob: 'b-1' } }),
      JSON.stringify({ id: 'b', type: 'text', value: '<p>b-2</p>' }),
      'not json',
      JSON.stringify({ id: 'c', type: 'image', image: null }),
      JSON.stringify({ id: 'd', type: 'image', image: { blob: 'b-3' } }),
    ])
    pageDocumentState.collabDoc = doc

    expect([...pageImageBlobs()]).toEqual(['b-1', 'b-3'])
  })

  it('lists none without an open page', () => {
    expect(pageImageBlobs().size).toBe(0)
  })
})
