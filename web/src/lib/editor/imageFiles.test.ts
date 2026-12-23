import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClipboardContent } from './clipboardCommands'
import {
  clipboardImageFiles,
  clipboardTextAccompaniesImages,
  draggedFileKinds,
  draggedImageCount,
  htmlDataImageFiles,
  imageFilesOf,
  readClipboardForPaste,
  readClipboardImages,
  transferFiles,
  transferImageFiles,
} from './imageFiles'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function dragged(
  types: string[],
  items: Array<{ kind: string; type: string }>,
): DataTransfer {
  return { types, items } as unknown as DataTransfer
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('draggedImageCount', () => {
  it('counts the image files among the dragged files', () => {
    expect(
      draggedImageCount(
        dragged(
          ['Files'],
          [
            { kind: 'file', type: 'image/png' },
            { kind: 'file', type: 'text/plain' },
            { kind: 'file', type: 'image/jpeg' },
            { kind: 'string', type: 'text/uri-list' },
          ],
        ),
      ),
    ).toBe(2)
  })
  it('counts every file when the browser tells no types', () => {
    expect(
      draggedImageCount(
        dragged(
          ['Files'],
          [
            { kind: 'file', type: '' },
            { kind: 'file', type: '' },
          ],
        ),
      ),
    ).toBe(2)
  })
  it('counts one file when the browser lists none', () => {
    expect(draggedImageCount(dragged(['Files'], []))).toBe(1)
  })
  it('counts none for a drag without image files or without files', () => {
    expect(
      draggedImageCount(
        dragged(['Files'], [{ kind: 'file', type: 'application/pdf' }]),
      ),
    ).toBe(0)
    expect(
      draggedImageCount(
        dragged(['text/plain'], [{ kind: 'string', type: 'text/plain' }]),
      ),
    ).toBe(0)
    expect(draggedImageCount(null)).toBe(0)
  })
})

describe('draggedFileKinds and transferFiles', () => {
  it('classifies dragged image, non-image, and untyped files', () => {
    expect(
      draggedFileKinds(
        dragged(
          ['Files'],
          [
            { kind: 'file', type: 'image/png' },
            { kind: 'file', type: 'application/pdf' },
            { kind: 'string', type: 'text/plain' },
          ],
        ),
      ),
    ).toEqual(['image', 'file'])

    expect(
      draggedFileKinds(
        dragged(
          ['Files'],
          [
            { kind: 'file', type: 'image/png' },
            { kind: 'file', type: 'application/pdf' },
          ],
        ),
        { imagesOnly: true },
      ),
    ).toEqual(['image'])

    expect(
      draggedFileKinds(
        dragged(
          ['Files'],
          [
            { kind: 'file', type: '' },
            { kind: 'file', type: '' },
          ],
        ),
      ),
    ).toEqual(['unknown', 'unknown'])

    expect(draggedFileKinds(dragged(['Files'], []))).toEqual(['unknown'])
    expect(
      draggedFileKinds(dragged(['Files'], []), { imagesOnly: true }),
    ).toEqual(['image'])
    expect(
      draggedFileKinds(
        dragged(['Files'], [{ kind: 'file', type: 'application/pdf' }]),
        { imagesOnly: true },
      ),
    ).toEqual([])
  })

  it('extracts both image and non-image files from transfers', () => {
    const img = new File(['png'], 'photo.png', { type: '' })
    const pdf = new File(['pdf'], 'spec.pdf', { type: 'application/pdf' })
    const extracted = transferFiles({
      files: [img, pdf],
      items: [],
      types: ['Files'],
    } as unknown as DataTransfer)
    expect(extracted).toHaveLength(2)
    expect(extracted[0]?.name).toBe('photo.png')
    expect(extracted[0]?.type).toBe('image/png')
    expect(extracted[1]).toBe(pdf)
  })
})

describe('imageFilesOf and transferImageFiles', () => {
  it('preserves typed image files and infers MIME types for untyped image filenames', () => {
    const typed = new File(['png'], 'shot.png', { type: 'image/png' })
    const untyped = new File(['jpg'], 'photo.jpg', { type: '' })
    const note = new File(['txt'], 'notes.txt', { type: '' })

    const files = imageFilesOf([typed, untyped, note])
    expect(files).toHaveLength(2)
    expect(files[0]).toBe(typed)
    expect(files[1]?.name).toBe('photo.jpg')
    expect(files[1]?.type).toBe('image/jpeg')
  })

  it('uses DataTransferItem type fallback when the underlying file has an empty type', () => {
    const raw = new File(['bytes'], '', { type: '' })
    const transfer = {
      files: [],
      items: [{ kind: 'file', type: 'image/webp', getAsFile: () => raw }],
      getData: () => '',
    } as unknown as DataTransfer

    const files = transferImageFiles(transfer)
    expect(files).toHaveLength(1)
    expect(files[0]?.type).toBe('image/webp')
    expect(files[0]?.name).toBe('pasted-image.webp')
  })

  it('extracts data:image URLs from pure image HTML and ignores rich text HTML', () => {
    const html = `<meta charset="utf-8"><img src="data:image/png;base64,${TINY_PNG_BASE64}" alt="Diagram">`
    const files = htmlDataImageFiles(html)
    expect(files).toHaveLength(1)
    expect(files[0]?.type).toBe('image/png')
    expect(files[0]?.name).toBe('Diagram.png')
    expect(files[0]?.size).toBeGreaterThan(0)

    const svgHtml = `<img src="data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E">`
    const svgFiles = htmlDataImageFiles(svgHtml)
    expect(svgFiles).toHaveLength(1)
    expect(svgFiles[0]?.type).toBe('image/svg+xml')
    expect(svgFiles[0]?.name).toBe('pasted-image.svg')

    const mixedHtml = `<p>Keep text</p><img src="data:image/png;base64,${TINY_PNG_BASE64}">`
    expect(htmlDataImageFiles(mixedHtml)).toEqual([])

    const data = ClipboardContent.fromWire('', html)
    expect(clipboardImageFiles(null, data)).toHaveLength(1)
  })
})

describe('clipboardTextAccompaniesImages', () => {
  const shot = new File(['png'], 'shot.png', { type: 'image/png' })
  const photo = new File(['jpg'], 'photo.jpg', { type: 'image/jpeg' })

  it('accepts empty text, filenames, local paths, file URIs, and single image URLs', () => {
    expect(clipboardTextAccompaniesImages([shot], '')).toBe(true)
    expect(
      clipboardTextAccompaniesImages(
        [shot],
        '',
        '<meta charset="utf-8"><img src="https://example.com/a.png">',
      ),
    ).toBe(true)
    expect(clipboardTextAccompaniesImages([shot], 'shot.png')).toBe(true)
    expect(
      clipboardTextAccompaniesImages([shot, photo], 'shot.png\nphoto.jpg'),
    ).toBe(true)
    expect(
      clipboardTextAccompaniesImages([shot], '/home/user/Pictures/shot.png'),
    ).toBe(true)
    expect(
      clipboardTextAccompaniesImages(
        [shot],
        'file:///home/user/Pictures/my%20shot.png',
      ),
    ).toBe(true)
    expect(
      clipboardTextAccompaniesImages([shot], 'C:\\Users\\demo\\shot.png'),
    ).toBe(true)
    expect(
      clipboardTextAccompaniesImages(
        [shot],
        'https://cdn.example.com/image?w=800',
        '<img src="https://cdn.example.com/image?w=800">',
      ),
    ).toBe(true)
  })

  it('rejects spreadsheet cells and prose text accompanying preview images', () => {
    const cells = new File(['png'], 'cells.png', { type: 'image/png' })
    expect(clipboardTextAccompaniesImages([cells], ' cells')).toBe(false)
    expect(
      clipboardTextAccompaniesImages(
        [cells],
        ' cells',
        '<table><tr><td>cells</td></tr></table>',
      ),
    ).toBe(false)
    expect(
      clipboardTextAccompaniesImages([shot], 'See attached screenshot'),
    ).toBe(false)
    expect(
      clipboardTextAccompaniesImages(
        [shot],
        '',
        '<table><tr><td>cells</td></tr></table>',
      ),
    ).toBe(false)
    expect(clipboardTextAccompaniesImages([], '')).toBe(false)
  })
})

describe('async clipboard image reading', () => {
  it('reads one preferred image type per clipboard item and handles errors', async () => {
    const pngBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    const jpegBlob = new Blob([new Uint8Array([4, 5])], { type: 'image/jpeg' })
    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn(async () => [
          {
            types: ['image/jpeg', 'image/png', 'text/plain'],
            getType: vi.fn(async (type: string) =>
              type === 'image/png'
                ? pngBlob
                : type === 'image/jpeg'
                  ? jpegBlob
                  : new Blob(['shot.png'], { type: 'text/plain' }),
            ),
          },
        ]),
      },
    })

    const result = await readClipboardImages()
    expect(result.status).toBe('ok')
    if (result.status === 'ok') {
      expect(result.files).toHaveLength(1)
      expect(result.files[0]?.type).toBe('image/png')
      expect(result.files[0]?.name).toBe('pasted-image.png')
    }

    const full = await readClipboardForPaste()
    expect(full.status).toBe('ok')
    if (full.status === 'ok') {
      expect(full.files).toHaveLength(1)
      expect(full.data.getData('text/plain')).toBe('shot.png')
    }

    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn(async () => {
          throw new DOMException('denied', 'NotAllowedError')
        }),
      },
    })
    expect(await readClipboardImages()).toEqual({ status: 'denied' })

    vi.stubGlobal('navigator', {})
    expect(await readClipboardImages()).toEqual({ status: 'unavailable' })
  })

  it('rejects malformed data URLs with repeated semicolons in linear time', () => {
    const adversarial = `<img src="data:image/png;${';'.repeat(5000)}">`
    const start = performance.now()
    expect(htmlDataImageFiles(adversarial)).toEqual([])
    expect(performance.now() - start).toBeLessThan(200)
  })
})
