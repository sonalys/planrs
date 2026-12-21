import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noticesState, showWarning } from '@/lib/app/core/notices.svelte'
import {
  COPY_FAILED_WARNING,
  ClipboardContent,
  copyContent,
  packClipboardHtml,
  pngImage,
  registerClipboardOwner,
  setClipboardAccess,
  setClipboardWarningHandler,
  unpackClipboardHtml,
  writeSystemClipboard,
} from './clipboardCommands'

const PAGE = 'application/x-planrs-page+json'
const CHECKLIST = 'application/x-planrs-checklist+json'
describe('clipboard formats carried in the HTML', () => {
  it('gives the same formats back after packing and unpacking', () => {
    const page = JSON.stringify([
      { type: 'text', html: '<p>"quoted" & <b>bold</b></p>' },
    ])
    const checklist = JSON.stringify([
      { text: 'entry — ü 🔒', html: '<p>entry</p>' },
    ])
    const packed = packClipboardHtml('<p>visible <b>text</b></p>', {
      [PAGE]: page,
      [CHECKLIST]: checklist,
    })

    expect(unpackClipboardHtml(packed)).toEqual({
      html: '<p>visible <b>text</b></p>',
      custom: { [PAGE]: page, [CHECKLIST]: checklist },
    })
  })

  it('survives the wrapper a browser puts around clipboard HTML', () => {
    const packed = packClipboardHtml('<p>text</p>', { [PAGE]: '[]' })
    const read = `<html><head></head><body>${packed}</body></html>`

    expect(unpackClipboardHtml(read)).toEqual({
      html: '<p>text</p>',
      custom: { [PAGE]: '[]' },
    })
  })

  it('leaves HTML alone when there is nothing of the app to carry', () => {
    expect(packClipboardHtml('<p>text</p>', {})).toBe('<p>text</p>')
    expect(packClipboardHtml('<p>text</p>', { [PAGE]: '' })).toBe('<p>text</p>')
    expect(unpackClipboardHtml('<p>text</p>')).toEqual({
      html: '<p>text</p>',
      custom: {},
    })
  })

  it('carries only the formats of the app', () => {
    const packed = packClipboardHtml('<p>text</p>', {
      'text/uri-list': 'https://example.test/',
      [PAGE]: '[]',
    })
    expect(unpackClipboardHtml(packed).custom).toEqual({ [PAGE]: '[]' })
    const forged = `<span data-planrs-clipboard="${encodeURIComponent(
      JSON.stringify({
        'text/html': '<img src=x>',
        [CHECKLIST]: 7,
        [PAGE]: '[]',
      }),
    )}"></span><p>text</p>`
    expect(unpackClipboardHtml(forged)).toEqual({
      html: '<p>text</p>',
      custom: { [PAGE]: '[]' },
    })
  })

  it('pastes the HTML when the payload is damaged', () => {
    for (const payload of ['%', 'not json', encodeURIComponent('[1]'), '']) {
      expect(
        unpackClipboardHtml(
          `<span data-planrs-clipboard="${payload}"></span><p>text</p>`,
        ),
      ).toEqual({ html: '<p>text</p>', custom: {} })
    }
  })

  it('runs nothing the clipboard HTML names', () => {
    const marker = '__clipboardHtmlRan'
    const hostile = `<span data-planrs-clipboard="x"></span><img src="x" onerror="window.${marker} = true"><script>window.${marker} = true</script>`
    unpackClipboardHtml(hostile)
    expect(
      (window as unknown as Record<string, unknown>)[marker],
    ).toBeUndefined()
  })
})
describe('ClipboardContent', () => {
  it('goes on the clipboard as plain text and HTML that carries its formats', () => {
    const content = new ClipboardContent()
    content.setData('text/plain', 'visible')
    content.setData('text/html', '<p>visible</p>')
    content.setData(PAGE, '[1]')
    content.setData(CHECKLIST, '[2]')

    const { plain, html } = content.wire()
    expect(plain).toBe('visible')
    expect(html.endsWith('<p>visible</p>')).toBe(true)

    const read = ClipboardContent.fromWire(plain, html)
    expect([...read.types].sort()).toEqual(
      [CHECKLIST, PAGE, 'text/html', 'text/plain'].sort(),
    )
    expect(read.getData('text/html')).toBe('<p>visible</p>')
    expect(read.getData(PAGE)).toBe('[1]')
    expect(read.getData(CHECKLIST)).toBe('[2]')
  })

  it('makes HTML from the text when only the text and a format were copied', () => {
    const content = new ClipboardContent()
    content.setData('text/plain', 'a < b\nsecond')
    content.setData(PAGE, '[]')

    const read = ClipboardContent.fromWire('', content.wire().html)
    expect(read.getData('text/html')).toBe('a &lt; b<br>second')
    expect(read.getData(PAGE)).toBe('[]')
  })

  it('writes no HTML for plain text', () => {
    const content = new ClipboardContent()
    content.setData('text/plain', 'only text')
    expect(content.wire()).toEqual({ plain: 'only text', html: '' })
  })

  it('reads nothing from an empty clipboard', () => {
    expect(ClipboardContent.fromWire('', '').types).toEqual([])
    expect(ClipboardContent.fromDataTransfer(null).types).toEqual([])
  })
  it('puts no empty text on a clipboard event', () => {
    const values = new Map<string, string>()
    const event = {
      clearData: () => values.clear(),
      setData: (type: string, value: string) => values.set(type, value),
    } as unknown as DataTransfer
    const content = new ClipboardContent()
    content.setData('text/plain', '')
    content.setData('text/html', '<img src="https://planrs.test/b" alt="Plan">')
    content.setData(PAGE, '{"version":1}')

    content.writeTo(event)
    expect([...values.keys()]).toEqual(['text/html'])

    const text = new ClipboardContent()
    text.setData('text/plain', 'visible')
    text.writeTo(event)
    expect(Object.fromEntries(values)).toEqual({ 'text/plain': 'visible' })
  })
})
describe('a copy that could not be written', () => {
  afterEach(() => {
    setClipboardAccess(null)
    window.getSelection()?.removeAllRanges()
    vi.restoreAllMocks()
  })

  it('shows one warning when the copy shortcut cannot write the clipboard', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    setClipboardWarningHandler(showWarning)
    setClipboardAccess({
      canWrite: () => true,
      write: () => Promise.reject(new Error('denied')),
    })
    const owner = document.createElement('div')
    owner.textContent = 'copied'
    document.body.append(owner)
    const release = registerClipboardOwner(owner, {
      order: 'outer',
      copy: ({ data }) => {
        data.setData('text/plain', 'copied')
        return true
      },
    })
    try {
      window.getSelection()?.selectAllChildren(owner)
      const key = new KeyboardEvent('keydown', {
        key: 'c',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      owner.dispatchEvent(key)
      expect(key.defaultPrevented).toBe(true)
      await vi.waitFor(() =>
        expect(noticesState.editorNotice).toBe(COPY_FAILED_WARNING),
      )
      expect(noticesState.noticeTone).toBe('warning')
    } finally {
      setClipboardWarningHandler(null)
      release()
      owner.remove()
    }
  })
})
describe('a browser that refuses to let the page write the clipboard', () => {
  afterEach(() => {
    setClipboardAccess(null)
    window.getSelection()?.removeAllRanges()
    vi.unstubAllGlobals()
  })

  it('leaves the copy shortcut to the browser and fills its copy', async () => {
    const write = vi.fn(async () => {})
    const query = vi.fn(async () => ({ state: 'denied', onchange: null }))
    vi.stubGlobal('ClipboardItem', class {})
    vi.stubGlobal('navigator', {
      clipboard: { write, writeText: write },
      permissions: { query },
    })
    setClipboardAccess(null)
    const owner = document.createElement('div')
    owner.textContent = 'https://example.com/a'
    document.body.append(owner)
    const release = registerClipboardOwner(owner, {
      order: 'outer',
      copy: ({ data }) => {
        data.setData('text/plain', 'https://example.com/a')
        data.setData(PAGE, '{"version":1}')
        return true
      },
    })
    try {
      await vi.waitFor(() =>
        expect(query).toHaveBeenCalledWith({ name: 'clipboard-write' }),
      )
      await Promise.resolve()
      window.getSelection()?.selectAllChildren(owner)
      const key = new KeyboardEvent('keydown', {
        key: 'c',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      owner.dispatchEvent(key)
      expect(key.defaultPrevented).toBe(false)
      expect(write).not.toHaveBeenCalled()
      const carried: Record<string, string> = {}
      const copy = new Event('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(copy, 'clipboardData', {
        value: {
          types: [],
          getData: (type: string) => carried[type] ?? '',
          setData: (type: string, value: string) => {
            carried[type] = value
          },
          clearData: () => {},
        },
      })
      owner.dispatchEvent(copy)
      expect(copy.defaultPrevented).toBe(true)
      expect(carried['text/plain']).toBe('https://example.com/a')
      expect(unpackClipboardHtml(carried['text/html'] ?? '').custom).toEqual({
        [PAGE]: '{"version":1}',
      })
    } finally {
      setClipboardWarningHandler(null)
      release()
      owner.remove()
    }
  })
})
describe('copying from a button', () => {
  afterEach(() => {
    setClipboardAccess(null)
    vi.restoreAllMocks()
    Reflect.deleteProperty(document, 'execCommand')
  })

  function browserCopy(): Record<string, string> {
    const carried: Record<string, string> = {}
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn((command: string) => {
        if (command !== 'copy') return false
        const copy = new Event('copy', { bubbles: true, cancelable: true })
        Object.defineProperty(copy, 'clipboardData', {
          value: {
            types: [],
            getData: (type: string) => carried[type] ?? '',
            setData: (type: string, value: string) => {
              carried[type] = value
            },
            clearData: () => {},
          },
        })
        document.body.dispatchEvent(copy)
        return copy.defaultPrevented
      }),
    })
    return carried
  }

  function linkContent(): ClipboardContent {
    const content = new ClipboardContent()
    content.setData('text/plain', 'https://example.com/a')
    content.setData(
      'text/html',
      '<a href="https://example.com/a">https://example.com/a</a>',
    )
    return content
  }

  it('copies through the browser where the page may not write', async () => {
    const carried = browserCopy()
    const write = vi.fn(async () => {})
    setClipboardAccess({ canWrite: () => false, write })
    await expect(copyContent(linkContent())).resolves.toBe(true)
    expect(write).not.toHaveBeenCalled()
    expect(carried['text/plain']).toBe('https://example.com/a')
  })

  it('copies through the browser when the write is refused', async () => {
    const carried = browserCopy()
    setClipboardAccess({
      canWrite: () => true,
      write: () =>
        Promise.reject(new DOMException('denied', 'NotAllowedError')),
    })
    await expect(copyContent(linkContent())).resolves.toBe(true)
    expect(carried['text/plain']).toBe('https://example.com/a')
  })
})
describe('writing the system clipboard', () => {
  class TestClipboardItem {
    static supports: ((type: string) => boolean) | undefined = undefined
    readonly parts: Record<string, Blob | Promise<Blob>>
    constructor(parts: Record<string, Blob | Promise<Blob>>) {
      this.parts = parts
    }
    get types(): string[] {
      return Object.keys(this.parts)
    }
  }
  let written: TestClipboardItem[][] = []
  let resolved: Array<Record<string, Blob>> = []

  beforeEach(() => {
    written = []
    resolved = []
    TestClipboardItem.supports = undefined
    vi.stubGlobal('ClipboardItem', TestClipboardItem)
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: vi.fn(async () => {}),
        write: vi.fn(async (items: TestClipboardItem[]) => {
          written.push(items)
          for (const item of items) {
            const parts: Record<string, Blob> = {}
            for (const [type, part] of Object.entries(item.parts)) {
              parts[type] = await part
            }
            resolved.push(parts)
          }
        }),
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function imageCopy(read: () => Promise<Blob>): ClipboardContent {
    const content = new ClipboardContent()
    content.setData('text/plain', '')
    content.setData(
      'text/html',
      '<img src="https://planrs.test/api/blobs/b" alt="Plan">',
    )
    content.setData(PAGE, '{"version":1}')
    content.setImage(read)
    return content
  }

  it('writes the image as PNG with the HTML and no text', async () => {
    const png = new Blob(['png'], { type: 'image/png' })
    await writeSystemClipboard(imageCopy(async () => png))

    expect(written).toHaveLength(1)
    expect(written[0]?.[0]?.types.sort()).toEqual(['image/png', 'text/html'])
    const parts = resolved[0]
    expect(parts?.['image/png']).toBe(png)
    const html = await parts?.['text/html']?.text()
    expect(unpackClipboardHtml(html ?? '')).toEqual({
      html: '<img src="https://planrs.test/api/blobs/b" alt="Plan">',
      custom: { [PAGE]: '{"version":1}' },
    })
  })

  it('draws an image of another format again as PNG', async () => {
    const close = vi.fn()
    const drawImage = vi.fn()
    const bitmap = { width: 3, height: 2, close }
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap),
    )
    const converted = new Blob(['converted'], { type: 'image/png' })
    const canvases: Array<{ width: number; height: number }> = []
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(width: number, height: number) {
          canvases.push({ width, height })
        }
        getContext() {
          return { drawImage }
        }
        async convertToBlob(options: { type: string }) {
          expect(options.type).toBe('image/png')
          return converted
        }
      },
    )
    const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' })
    expect(await pngImage(jpeg)).toBe(converted)
    expect(createImageBitmap).toHaveBeenCalledWith(jpeg)
    expect(canvases).toEqual([{ width: 3, height: 2 }])
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0)
    expect(close).toHaveBeenCalled()

    await writeSystemClipboard(imageCopy(async () => jpeg))
    expect(resolved[0]?.['image/png']).toBe(converted)
  })

  it('still writes the text and HTML when the image cannot be read', async () => {
    await writeSystemClipboard(
      imageCopy(async () => {
        throw new Error('offline')
      }),
    )

    expect(written).toHaveLength(2)
    expect(written[1]?.[0]?.types).toEqual(['text/html'])
    const html = await resolved[0]?.['text/html']?.text()
    expect(unpackClipboardHtml(html ?? '').custom).toEqual({
      [PAGE]: '{"version":1}',
    })
  })

  it('writes no image where the browser cannot put one on the clipboard', async () => {
    TestClipboardItem.supports = (type) => type !== 'image/png'
    const read = vi.fn(async () => new Blob(['png'], { type: 'image/png' }))
    await writeSystemClipboard(imageCopy(read))

    expect(written).toHaveLength(1)
    expect(written[0]?.[0]?.types).toEqual(['text/html'])
    expect(read).not.toHaveBeenCalled()
  })

  it('writes text and HTML as before when no image was copied', async () => {
    const content = new ClipboardContent()
    content.setData('text/plain', 'visible')
    content.setData('text/html', '<p>visible</p>')
    await writeSystemClipboard(content)

    expect(written[0]?.[0]?.types.sort()).toEqual(['text/html', 'text/plain'])
    expect(await resolved[0]?.['text/plain']?.text()).toBe('visible')
  })
})
describe('form fields and table cell editors keep native clipboard actions', () => {
  afterEach(() => {
    setClipboardAccess(null)
    window.getSelection()?.removeAllRanges()
    vi.restoreAllMocks()
  })

  it('does not hijack cut, copy, paste, or deleteByCut inside a table cell editor', () => {
    const copy = vi.fn(() => true)
    const paste = vi.fn(() => true)
    setClipboardAccess({ canWrite: () => true, write: vi.fn(async () => {}) })
    const host = document.createElement('div')
    const editor = document.createElement('div')
    editor.className = 'table-cell-editor'
    const textarea = document.createElement('textarea')
    textarea.value = 'cell text'
    const select = document.createElement('select')
    const button = document.createElement('button')
    editor.append(textarea, select, button)
    host.append(editor)
    document.body.append(host)
    const release = registerClipboardOwner(host, {
      order: 'outer',
      copy,
      paste,
    })
    try {
      window.getSelection()?.selectAllChildren(host)
      textarea.focus()
      const fieldKeydown = new KeyboardEvent('keydown', {
        key: 'x',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      textarea.dispatchEvent(fieldKeydown)
      expect(fieldKeydown.defaultPrevented).toBe(false)

      const fieldCut = new Event('cut', { bubbles: true, cancelable: true })
      textarea.dispatchEvent(fieldCut)
      expect(fieldCut.defaultPrevented).toBe(false)

      const fieldBeforeInput = new InputEvent('beforeinput', {
        inputType: 'deleteByCut',
        bubbles: true,
        cancelable: true,
      })
      textarea.dispatchEvent(fieldBeforeInput)
      expect(fieldBeforeInput.defaultPrevented).toBe(false)

      const pasteIntoText = new Event('paste', {
        bubbles: true,
        cancelable: true,
      })
      textarea.dispatchEvent(pasteIntoText)
      expect(pasteIntoText.defaultPrevented).toBe(false)

      for (const target of [select, button]) {
        target.focus()
        const cut = new Event('cut', { bubbles: true, cancelable: true })
        target.dispatchEvent(cut)
        expect(cut.defaultPrevented).toBe(true)

        const beforeInput = new InputEvent('beforeinput', {
          inputType: 'deleteByCut',
          bubbles: true,
          cancelable: true,
        })
        target.dispatchEvent(beforeInput)
        expect(beforeInput.defaultPrevented).toBe(true)
      }

      expect(copy).not.toHaveBeenCalled()
      expect(paste).not.toHaveBeenCalled()
    } finally {
      release()
      host.remove()
    }
  })
  it('routes Ctrl+C to the focused owner when DOM selection holds a stale collapsed caret elsewhere', () => {
    const paragraph = document.createElement('p')
    paragraph.textContent = 'Earlier paragraph'
    const canvasSurface = document.createElement('div')
    canvasSurface.tabIndex = 0
    document.body.append(paragraph, canvasSurface)

    const range = document.createRange()
    range.setStart(paragraph.firstChild as Text, 3)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    canvasSurface.focus()

    const copy = vi.fn(({ target, data }) => {
      expect(target).toBe(canvasSurface)
      data.setData('text/plain', 'copied canvas')
      return true
    })
    setClipboardAccess({
      canWrite: () => true,
      write: vi.fn(async () => {}),
    })
    const release = registerClipboardOwner(canvasSurface, {
      order: 'target',
      copy,
    })
    try {
      const event = new KeyboardEvent('keydown', {
        key: 'c',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      canvasSurface.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(copy).toHaveBeenCalledOnce()
    } finally {
      setClipboardAccess(null)
      release()
      paragraph.remove()
      canvasSurface.remove()
    }
  })

  it('routes paste dispatched on document.body or a stale external node to a focused canvas owner', () => {
    const outside = document.createElement('p')
    outside.textContent = 'Outside'
    const canvasRoot = document.createElement('div')
    canvasRoot.setAttribute('data-canvas', 'c1')
    canvasRoot.setAttribute('data-canvas-paste', '')
    const surface = document.createElement('div')
    surface.tabIndex = 0
    canvasRoot.append(surface)
    document.body.append(outside, canvasRoot)
    surface.focus()

    const paste = vi.fn(({ target }) => {
      expect(target).toBe(surface)
      return true
    })
    const release = registerClipboardOwner(canvasRoot, {
      order: 'target',
      paste,
    })
    try {
      const bodyPaste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(bodyPaste, 'clipboardData', {
        value: { types: [], getData: () => '' },
      })
      document.body.dispatchEvent(bodyPaste)
      expect(bodyPaste.defaultPrevented).toBe(true)
      expect(paste).toHaveBeenCalledTimes(1)

      const stalePaste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(stalePaste, 'clipboardData', {
        value: { types: [], getData: () => '' },
      })
      outside.dispatchEvent(stalePaste)
      expect(stalePaste.defaultPrevented).toBe(true)
      expect(paste).toHaveBeenCalledTimes(2)
    } finally {
      release()
      outside.remove()
      canvasRoot.remove()
    }
  })

  it('cascades nested target owners innermost to outermost and prevents stale external paste from leaking past a focused canvas', () => {
    const outside = document.createElement('p')
    outside.textContent = 'Outside'
    const canvasRoot = document.createElement('div')
    canvasRoot.setAttribute('data-canvas', 'c2')
    canvasRoot.setAttribute('data-canvas-paste', '')
    const innerReadOnly = document.createElement('div')
    innerReadOnly.tabIndex = 0
    canvasRoot.append(innerReadOnly)
    document.body.append(outside, canvasRoot)
    innerReadOnly.focus()

    const innerCopy = vi.fn(() => false)
    const outerCopy = vi.fn(({ data }) => {
      data.setData('text/plain', 'copied view')
      return true
    })
    const innerPaste = vi.fn(() => false)
    let acceptOuterPaste = true
    const outerPaste = vi.fn(() => acceptOuterPaste)

    setClipboardAccess({
      canWrite: () => true,
      write: vi.fn(async () => {}),
    })
    const releaseOuter = registerClipboardOwner(canvasRoot, {
      order: 'target',
      copy: outerCopy,
      paste: outerPaste,
    })
    const releaseInner = registerClipboardOwner(innerReadOnly, {
      order: 'target',
      copy: innerCopy,
      paste: innerPaste,
    })
    try {
      const key = new KeyboardEvent('keydown', {
        key: 'c',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      innerReadOnly.dispatchEvent(key)
      expect(key.defaultPrevented).toBe(true)
      expect(innerCopy).toHaveBeenCalledOnce()
      expect(outerCopy).toHaveBeenCalledOnce()

      const pasted = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(pasted, 'clipboardData', {
        value: { types: [], getData: () => '' },
      })
      innerReadOnly.dispatchEvent(pasted)
      expect(pasted.defaultPrevented).toBe(true)
      expect(innerPaste).toHaveBeenCalledOnce()
      expect(outerPaste).toHaveBeenCalledOnce()

      acceptOuterPaste = false
      const staleDeclined = new Event('paste', {
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(staleDeclined, 'clipboardData', {
        value: { types: ['text/plain'], getData: () => 'plain' },
      })
      outside.dispatchEvent(staleDeclined)
      expect(staleDeclined.defaultPrevented).toBe(true)
    } finally {
      setClipboardAccess(null)
      releaseInner()
      releaseOuter()
      outside.remove()
      canvasRoot.remove()
    }
  })
})
