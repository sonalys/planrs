import { describe, expect, it } from 'vitest'
import { CANVAS_BLOCK_PROPERTY } from '@/lib/models/canvas/canvasBlock'
import { documentId, newSectionId } from '@/lib/models/ids'
import type { Snapshot } from '@/lib/models/types'
import { snapshotBlobIds } from './documentBlobs'

/*
 * Requirements: every valid blob id referenced by a document snapshot (image
 * blocks, link block thumbnails, URL properties, table URL cells, and canvas
 * image/link objects) is extracted once for offline sync reconciliation
 * (FR-IMAGE-063).
 */

function emptySnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    shape: null,
    sections: {},
    properties: {},
    ...overrides,
  }
}

describe('snapshotBlobIds', () => {
  // FR-IMAGE-063, FR-FILE-015
  it('extracts unique valid blob ids from blocks, properties, table cells, and canvas objects', () => {
    const imgBlob = documentId('0190a000-0000-7000-8000-00000000e001')
    const fileBlob = documentId('0190a000-0000-7000-8000-00000000e009')
    const linkBlockBlob = documentId('0190a000-0000-7000-8000-00000000e002')
    const urlPropBlob = documentId('0190a000-0000-7000-8000-00000000e003')
    const urlListBlob = documentId('0190a000-0000-7000-8000-00000000e004')
    const urlDictBlob = documentId('0190a000-0000-7000-8000-00000000e005')
    const tableCellBlob = documentId('0190a000-0000-7000-8000-00000000e006')
    const canvasImgBlob = documentId('0190a000-0000-7000-8000-00000000e007')
    const canvasLinkBlob = documentId('0190a000-0000-7000-8000-00000000e008')

    const pageSnapshot = emptySnapshot({
      blocks: [
        { id: newSectionId(), type: 'image', image: { blob: imgBlob } },
        // Duplicate blob id is returned once.
        { id: newSectionId(), type: 'image', image: { blob: imgBlob } },
        // Malformed blob id is ignored.
        {
          id: newSectionId(),
          type: 'image',
          image: { blob: 'not-a-uuid' as unknown as typeof imgBlob },
        },
        {
          id: newSectionId(),
          type: 'file',
          file: {
            blob: fileBlob,
            name: 'report.pdf',
            mediaType: 'application/pdf',
            size: 1024,
          },
        },
        // Duplicate file blob and malformed file blob are deduplicated/ignored.
        {
          id: newSectionId(),
          type: 'file',
          file: {
            blob: fileBlob,
            name: 'report-copy.pdf',
            mediaType: 'application/pdf',
            size: 1024,
          },
        },
        {
          id: newSectionId(),
          type: 'file',
          file: {
            blob: 'not-a-uuid' as unknown as typeof fileBlob,
            name: 'bad.bin',
            mediaType: 'application/octet-stream',
            size: 1,
          },
        },
        {
          id: newSectionId(),
          type: 'link',
          link: {
            href: 'https://example.com',
            preview: { title: 'Example', image: { blob: linkBlockBlob } },
          },
        },
      ],
      properties: {
        website: {
          type: 'url',
          value: {
            href: 'https://example.com/a',
            preview: { title: 'A', image: { blob: urlPropBlob } },
          },
        },
        links: {
          type: 'list',
          item_type: 'url',
          value: [
            {
              href: 'https://example.com/b',
              preview: { title: 'B', image: { blob: urlListBlob } },
            },
          ],
        },
        bookmarks: {
          type: 'dict',
          item_type: 'url',
          value: {
            docs: {
              href: 'https://example.com/c',
              preview: { title: 'C', image: { blob: urlDictBlob } },
            },
          },
        },
      },
      inside: {
        table1: [
          {
            id: 'row1',
            type: 'row',
            col1: {
              type: 'url',
              value: {
                href: 'https://example.com/d',
                preview: { title: 'D', image: { blob: tableCellBlob } },
              },
            },
          },
        ],
        canvas1: [
          {
            id: 'obj-img',
            type: 'canvas_object',
            [CANVAS_BLOCK_PROPERTY]: {
              type: 'image',
              image: { blob: canvasImgBlob },
            },
          },
          {
            id: 'obj-link',
            type: 'canvas_object',
            [CANVAS_BLOCK_PROPERTY]: {
              type: 'link',
              link: {
                href: 'https://example.com/canvas',
                preview: { title: 'Canvas', image: { blob: canvasLinkBlob } },
              },
            },
          },
        ],
      },
    })

    // FR-IMAGE-063, FR-CANVAS-237: canvas image and link preview blobs live
    // inside the page snapshot's `inside` map rather than object documents.
    expect(snapshotBlobIds(pageSnapshot)).toEqual([
      imgBlob,
      fileBlob,
      linkBlockBlob,
      urlPropBlob,
      urlListBlob,
      urlDictBlob,
      canvasImgBlob,
      canvasLinkBlob,
      tableCellBlob,
    ])
  })

  it('returns an empty list for documents without blobs', () => {
    expect(
      snapshotBlobIds(
        emptySnapshot({
          blocks: [{ id: newSectionId(), type: 'text', value: '<p>Hello</p>' }],
          properties: { title: 'Plain page' },
        }),
      ),
    ).toEqual([])
  })
})
