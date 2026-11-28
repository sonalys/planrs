import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'

/**
 * POC B: keep one ProseMirror editor per section, but give the page a common
 * editable ancestor and stop each editor from preventing the browser's
 * mousedown. The browser then owns one native selection across the nested
 * editables, while each editor still syncs its own state from selectionchange.
 */
export function createBridgeEditor(
  element: HTMLElement,
  content: string,
  nativeSelection: boolean,
): Editor {
  return new Editor({
    element,
    extensions: [StarterKit.configure({ link: false })],
    content,
    editorProps: {
      handleDOMEvents: nativeSelection
        ? {
            mousedown: () => true,
          }
        : {},
    },
  })
}

export function createBridgePage(nativeSelection: boolean): {
  page: HTMLElement
  first: Editor
  second: Editor
} {
  const page = document.createElement('div')
  page.className = 'poc-bridge-page'
  page.setAttribute('contenteditable', 'true')
  document.body.appendChild(page)

  const firstHost = document.createElement('div')
  const secondHost = document.createElement('div')
  firstHost.style.padding = '12px'
  secondHost.style.padding = '12px'
  page.append(firstHost, secondHost)

  return {
    page,
    first: createBridgeEditor(
      firstHost,
      '<p>First section text</p>',
      nativeSelection,
    ),
    second: createBridgeEditor(
      secondHost,
      '<p>Second section text</p>',
      nativeSelection,
    ),
  }
}
