import { describe, expect, it } from 'vitest'
import { documentId } from '@/lib/models/ids'
import {
  FILE_SIZE_LIMIT,
  type FileCategory,
  fileCategory,
  fileCategoryLabel,
  fileExtension,
  formatFileSize,
  isImageFile,
  parseFileConfig,
} from './file'

const BLOB = documentId('0190a000-0000-7000-8000-0000000000f1')

describe('FILE_SIZE_LIMIT', () => {
  it('matches the 50 MiB blob upload limit', () => {
    expect(FILE_SIZE_LIMIT).toBe(50 * 1024 * 1024)
  })
})

describe('parseFileConfig', () => {
  it('parses a complete file block record including image dimensions', () => {
    expect(
      parseFileConfig({
        blob: BLOB,
        name: 'architecture.png',
        mediaType: 'image/png',
        size: 14_541,
        width: 1280,
        height: 720,
      }),
    ).toEqual({
      blob: BLOB,
      name: 'architecture.png',
      mediaType: 'image/png',
      size: 14_541,
      width: 1280,
      height: 720,
    })
  })
  it('returns undefined for non-objects or missing/empty blob ids', () => {
    expect(parseFileConfig(null)).toBeUndefined()
    expect(parseFileConfig(undefined)).toBeUndefined()
    expect(parseFileConfig('blob')).toBeUndefined()
    expect(parseFileConfig([])).toBeUndefined()
    expect(parseFileConfig({})).toBeUndefined()
    expect(parseFileConfig({ blob: '' })).toBeUndefined()
    expect(parseFileConfig({ blob: '   ' })).toBeUndefined()
    expect(parseFileConfig({ blob: 42 })).toBeUndefined()
  })
  it('falls back cleanly when name, mediaType, size, or dimensions are malformed', () => {
    expect(
      parseFileConfig({
        blob: BLOB,
        name: 123,
        mediaType: null,
        size: -10,
        width: 0,
        height: Number.NaN,
      }),
    ).toEqual({
      blob: BLOB,
      name: 'Untitled file',
      mediaType: 'application/octet-stream',
      size: 0,
    })

    expect(
      parseFileConfig({
        blob: BLOB,
        name: '   ',
        mediaType: '   ',
        size: Number.POSITIVE_INFINITY,
        width: -5,
        height: '400',
      }),
    ).toEqual({
      blob: BLOB,
      name: 'Untitled file',
      mediaType: 'application/octet-stream',
      size: 0,
    })
  })
  it('sanitizes control and invisible format characters in metadata', () => {
    expect(
      parseFileConfig({
        blob: BLOB,
        name: 'invoice\u202efdp.exe\u0007.pdf',
        mediaType: 'application/pdf\u0000',
        size: 1024.4,
      }),
    ).toEqual({
      blob: BLOB,
      name: 'invoicefdp.exe.pdf',
      mediaType: 'application/pdf',
      size: 1024,
    })
  })
  it('keeps only positive finite dimensions within bounds', () => {
    expect(
      parseFileConfig({
        blob: BLOB,
        name: 'photo.jpg',
        mediaType: 'image/jpeg',
        size: 2048,
        width: 640.4,
        height: 480.6,
      }),
    ).toEqual({
      blob: BLOB,
      name: 'photo.jpg',
      mediaType: 'image/jpeg',
      size: 2048,
      width: 640,
      height: 481,
    })

    expect(
      parseFileConfig({
        blob: BLOB,
        name: 'photo.jpg',
        mediaType: 'image/jpeg',
        size: 2048,
        width: 1_000_000,
        height: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({
      blob: BLOB,
      name: 'photo.jpg',
      mediaType: 'image/jpeg',
      size: 2048,
    })
  })
})

describe('isImageFile', () => {
  it('recognizes image/* media types case-insensitively and ignores parameters', () => {
    expect(isImageFile({ mediaType: 'image/png' })).toBe(true)
    expect(isImageFile({ mediaType: 'IMAGE/JPEG' })).toBe(true)
    expect(isImageFile({ mediaType: 'image/svg+xml; charset=utf-8' })).toBe(
      true,
    )
    expect(isImageFile({ mediaType: 'application/pdf' })).toBe(false)
    expect(isImageFile({ mediaType: 'application/octet-stream' })).toBe(false)
  })
})

describe('fileCategory and fileCategoryLabel', () => {
  it.each<[string, string, FileCategory, string]>([
    ['image/png', 'diagram.png', 'image', 'Image'],
    ['application/pdf', 'spec.pdf', 'pdf', 'PDF'],
    [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'proposal.docx',
      'document',
      'Document',
    ],
    [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'budget.xlsx',
      'spreadsheet',
      'Spreadsheet',
    ],
    ['text/csv', 'metrics.csv', 'spreadsheet', 'Spreadsheet'],
    [
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'deck.pptx',
      'presentation',
      'Presentation',
    ],
    ['application/zip', 'release.zip', 'archive', 'Archive'],
    ['video/mp4', 'demo.mp4', 'video', 'Video'],
    ['audio/mpeg', 'podcast.mp3', 'audio', 'Audio'],
    ['application/json', 'config.json', 'code', 'Code'],
    ['text/plain', 'main.rs', 'code', 'Code'],
    ['text/plain', 'notes.txt', 'text', 'Text'],
    ['text/markdown', 'README.md', 'text', 'Text'],
    ['application/octet-stream', 'archive.tar.gz', 'archive', 'Archive'],
    ['application/octet-stream', 'unknown.bin', 'file', 'File'],
  ])(
    'classifies (%s, %s) as %s (%s)',
    (mediaType, name, expectedCategory, expectedLabel) => {
      const category = fileCategory(mediaType, name)
      expect(category).toBe(expectedCategory)
      expect(fileCategoryLabel(category)).toBe(expectedLabel)
    },
  )
})

describe('fileExtension', () => {
  it('extracts uppercase extensions from filename and falls back to media type', () => {
    expect(fileExtension('report.pdf', 'application/pdf')).toBe('PDF')
    expect(fileExtension('archive.tar.gz', 'application/gzip')).toBe('GZ')
    expect(fileExtension('Budget.Xlsx', 'application/octet-stream')).toBe(
      'XLSX',
    )
    expect(fileExtension('no-extension', 'application/pdf')).toBe('PDF')
    expect(fileExtension('.gitignore', 'text/plain')).toBe('TXT')
    expect(fileExtension('trailing.', 'application/json')).toBe('JSON')
    expect(fileExtension('notes v2. draft copy', 'text/plain')).toBe('TXT')
    expect(fileExtension('Untitled file', 'application/octet-stream')).toBe('')
  })
})

describe('formatFileSize', () => {
  it('formats byte sizes into human-readable units', () => {
    expect(formatFileSize(0)).toBe('0 B')
    expect(formatFileSize(-12)).toBe('0 B')
    expect(formatFileSize(Number.NaN)).toBe('0 B')
    expect(formatFileSize(842)).toBe('842 B')
    expect(formatFileSize(1024)).toBe('1 KB')
    expect(formatFileSize(14_541)).toBe('14.2 KB')
    expect(formatFileSize(3_774_874)).toBe('3.6 MB')
    expect(formatFileSize(50 * 1024 * 1024)).toBe('50 MB')
    expect(formatFileSize(1024 * 1024 * 1024)).toBe('1 GB')
    expect(formatFileSize(1023.95 * 1024)).toBe('1 MB')
  })
})
