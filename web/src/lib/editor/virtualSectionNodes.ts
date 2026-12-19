import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { AllSelection, Plugin, PluginKey } from '@tiptap/pm/state'
import type { NodeViewConstructor } from '@tiptap/pm/view'
import { OFFERED_HEADING_LEVELS } from './formatConstraints'
import {
  HEADING_LEVEL_ATTR,
  HEADING_NODE,
  SECTION_NODE,
  WIDGET_NODE,
} from './storedNames'
import { sectionHeadingLevel } from './virtualSectionRange'
import { isWasmChangeOrigin } from './yrsEditorBinding'

export const flowStructureUpdate = new PluginKey('flowStructureUpdate')

export type SectionHostRole = 'widget' | 'draft'

export interface SectionHostMount {
  dom: HTMLDivElement
  destroy: () => void
}

type SectionHostMounter<Context> = (
  context: Context | null,
  sectionId: string,
  role: SectionHostRole,
) => SectionHostMount | null

type DraftHostRegistrar<Context> = (
  context: Context | null,
  sectionId: string,
  container: HTMLElement,
) => (() => void) | null

function isDraftHostNode(node: globalThis.Node | null): boolean {
  if (!node) return false
  const element = node instanceof Element ? node : node.parentElement
  return element?.closest('.page-section-draft-host') !== null
}

export function createFlowSectionNodeView<Context>(
  registerDraftHost: DraftHostRegistrar<Context>,
  context: Context | null,
): NodeViewConstructor {
  return (node, view, getPos) => {
    let current = node
    const sectionId = String(node.attrs.id ?? '')
    const dom = document.createElement('section')
    const contentWrapper = document.createElement('div')
    contentWrapper.className = 'page-block-content'
    const editorWrapper = document.createElement('div')
    const contentDOM = document.createElement('div')
    const unregisterDraftHost = registerDraftHost(context, sectionId, dom)
    let menu: HTMLDivElement | null = null
    let trigger: HTMLButtonElement | null = null
    let levelButtons: HTMLButtonElement[] = []

    const setLevel = (level: number): void => {
      const position = getPos()
      if (typeof position !== 'number') return
      if (current.firstChild?.type.name !== HEADING_NODE) return
      const transaction = view.state.tr
      transaction.setNodeMarkup(position + 1, undefined, {
        ...current.firstChild.attrs,
        [HEADING_LEVEL_ATTR]: level,
      })
      view.dispatch(transaction)
    }

    const ensureHeadingMenu = (): HTMLDivElement => {
      if (menu) return menu
      menu = document.createElement('div')
      menu.className = 'heading-level-menu'
      menu.contentEditable = 'false'
      menu.style.userSelect = 'none'
      trigger = document.createElement('button')
      trigger.type = 'button'
      trigger.className = 'heading-level-trigger'
      trigger.setAttribute('aria-haspopup', 'menu')
      trigger.addEventListener('click', () => {
        trigger?.focus()
      })
      const options = document.createElement('div')
      options.className = 'heading-level-options'
      options.setAttribute('role', 'menu')
      options.setAttribute('aria-label', 'Heading level')
      options.addEventListener('mousedown', (event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('button[data-level]')
        ) {
          event.preventDefault()
        }
      })
      options.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return
        const button = event.target.closest<HTMLButtonElement>(
          'button[data-level]',
        )
        if (!button) return
        const level = Number(button.dataset.level)
        if (!Number.isFinite(level)) return
        event.preventDefault()
        event.stopPropagation()
        setLevel(level)
        trigger?.blur()
      })
      levelButtons = OFFERED_HEADING_LEVELS.map((level) => {
        const button = document.createElement('button')
        button.type = 'button'
        button.dataset.level = String(level)
        button.setAttribute('role', 'menuitemradio')
        button.textContent = `H${level}`
        button.title = `Heading ${level}`
        button.setAttribute('aria-label', `Heading ${level}`)
        return button
      })
      options.append(...levelButtons)
      menu.append(trigger, options)
      editorWrapper.append(menu)
      return menu
    }

    editorWrapper.append(contentDOM)
    contentWrapper.append(editorWrapper)
    dom.append(contentWrapper)

    const render = (next: ProseMirrorNode): void => {
      current = next
      const kind = next.attrs.kind === 'heading' ? 'heading' : 'text'
      const level = sectionHeadingLevel(next)
      dom.className =
        kind === 'heading'
          ? 'block heading-block page-block flow-section flow-heading'
          : 'block text-block page-block flow-section flow-text'
      dom.dataset.sectionId = String(next.attrs.id ?? '')
      dom.dataset.sectionKind = kind
      dom.dataset.pageSection = String(next.attrs.id ?? '')
      dom.dataset.focusKey = String(next.attrs.id ?? '')
      contentDOM.dataset.selectionKey = String(next.attrs.id ?? '')
      dom.setAttribute('role', 'group')
      dom.setAttribute(
        'aria-label',
        kind === 'heading' ? `Heading ${level}` : 'Text section',
      )
      editorWrapper.className =
        kind === 'heading' ? 'heading-editor' : 'section-editor'
      contentDOM.className =
        kind === 'heading' ? 'heading-input' : 'rich-text-section'
      if (kind === 'heading') {
        dom.dataset.headingLevel = String(level)
        contentDOM.dataset.headingLevel = String(level)
        if (view.editable) {
          const headingMenu = ensureHeadingMenu()
          if (trigger) {
            trigger.textContent = `H${level}`
            trigger.title = 'Heading level'
            trigger.setAttribute('aria-label', `Heading level: H${level}`)
          }
          for (const button of levelButtons) {
            const buttonLevel = Number(button.dataset.level)
            button.classList.toggle('active', buttonLevel === level)
            button.setAttribute(
              'aria-checked',
              buttonLevel === level ? 'true' : 'false',
            )
          }
          headingMenu.hidden = false
        } else if (menu) {
          menu.hidden = true
        }
      } else {
        delete dom.dataset.headingLevel
        delete contentDOM.dataset.headingLevel
        if (menu) menu.hidden = true
      }
    }

    render(node)
    return {
      dom,
      contentDOM,
      stopEvent: (event) =>
        event.target instanceof globalThis.Node &&
        (menu?.contains(event.target) === true ||
          isDraftHostNode(event.target)),
      ignoreMutation: (mutation) => {
        if (mutation.type === 'selection') return false
        if (
          menu?.contains(mutation.target) === true ||
          isDraftHostNode(mutation.target)
        ) {
          return true
        }
        if (
          mutation.type === 'childList' &&
          (mutation.target === dom || mutation.target === editorWrapper)
        ) {
          for (const added of mutation.addedNodes) {
            if (added === menu || isDraftHostNode(added)) return true
          }
          for (const removed of mutation.removedNodes) {
            if (removed === menu || isDraftHostNode(removed)) return true
          }
        }
        return false
      },
      update: (next) => {
        if (next.type !== current.type) return false
        if (next.attrs.id !== current.attrs.id) return false
        render(next)
        return true
      },
      destroy: () => {
        unregisterDraftHost?.()
      },
    }
  }
}

function isWidgetOnlyDoc(doc: ProseMirrorNode): boolean {
  if (doc.childCount === 0) return false
  for (let index = 0; index < doc.childCount; index += 1) {
    if (doc.child(index).type.name !== WIDGET_NODE) return false
  }
  return true
}

export function createFlowSectionGuardPlugin(hasContext: boolean): Plugin {
  const key = new PluginKey('flowSectionGuard')
  const isSectionLike = (node: ProseMirrorNode): boolean =>
    node.type.name === SECTION_NODE || node.type.name === WIDGET_NODE
  const sameSections = (
    before: ProseMirrorNode,
    after: ProseMirrorNode,
  ): boolean => {
    let i = 0
    let j = 0
    const beforeCount = before.childCount
    const afterCount = after.childCount
    while (true) {
      while (i < beforeCount && !isSectionLike(before.child(i))) i += 1
      while (j < afterCount && !isSectionLike(after.child(j))) j += 1
      if (i >= beforeCount || j >= afterCount) {
        return i >= beforeCount && j >= afterCount
      }
      const left = before.child(i)
      const right = after.child(j)
      if (
        left !== right &&
        String(left.attrs.id ?? '') !== String(right.attrs.id ?? '')
      ) {
        return false
      }
      i += 1
      j += 1
    }
  }
  return new Plugin({
    key,
    filterTransaction: (transaction) => {
      if (!transaction.docChanged) return true
      if (isWasmChangeOrigin(transaction)) return true
      const uiEvent = transaction.getMeta('uiEvent')
      if (hasContext) {
        if (transaction.getMeta(flowStructureUpdate)) return true
      } else if (typeof uiEvent !== 'string') return true
      const before = transaction.before
      const after = transaction.doc
      if (before.childCount === after.childCount) {
        let allInterior = true
        for (let s = 0; s < transaction.mapping.maps.length; s += 1) {
          const map = transaction.mapping.maps[s]
          const stepDoc = transaction.docs[s]
          const nextDoc =
            s + 1 < transaction.docs.length ? transaction.docs[s + 1] : after
          if (
            !map ||
            !stepDoc ||
            !nextDoc ||
            stepDoc.childCount !== nextDoc.childCount
          ) {
            allInterior = false
            break
          }
          map.forEach((oldStart, oldEnd, newStart, newEnd) => {
            if (!allInterior) return
            const $oldFrom = stepDoc.resolve(oldStart)
            const $oldTo = stepDoc.resolve(oldEnd)
            const $newFrom = nextDoc.resolve(newStart)
            const $newTo = nextDoc.resolve(newEnd)
            if (
              $oldFrom.depth < 1 ||
              $oldTo.depth < 1 ||
              $newFrom.depth < 1 ||
              $newTo.depth < 1 ||
              $oldFrom.index(0) !== $oldTo.index(0) ||
              $oldFrom.index(0) !== $newFrom.index(0) ||
              $newFrom.index(0) !== $newTo.index(0)
            ) {
              allInterior = false
              return
            }
            const idx = $oldFrom.index(0)
            const prevSec = stepDoc.child(idx)
            const nextSec = nextDoc.child(idx)
            if (
              isSectionLike(prevSec) !== isSectionLike(nextSec) ||
              (isSectionLike(prevSec) &&
                String(prevSec.attrs.id ?? '') !==
                  String(nextSec.attrs.id ?? ''))
            ) {
              allInterior = false
            }
          })
          if (!allInterior) break
        }
        if (allInterior) return true
      }
      return sameSections(before, after)
    },
    view: () => ({
      update: (view, prevState) => {
        if (view.state.doc === prevState.doc) return
        if (!(view.state.selection instanceof AllSelection)) return
        if (!isWidgetOnlyDoc(view.state.doc)) return
        const ownerDoc = view.dom.ownerDocument
        const editorFocused = ownerDoc.activeElement === view.dom
        const domSelection = ownerDoc.getSelection()
        if (
          domSelection &&
          domSelection.rangeCount > 0 &&
          !domSelection.isCollapsed &&
          ((domSelection.anchorNode === view.dom &&
            domSelection.focusNode === view.dom) ||
            (editorFocused &&
              view.dom.contains(domSelection.anchorNode) &&
              view.dom.contains(domSelection.focusNode)))
        ) {
          domSelection.removeAllRanges()
        }
        if (editorFocused) {
          view.dom.blur()
        }
      },
    }),
  })
}

export function createSectionWidgetNodeView<Context>(
  mountSectionHost: SectionHostMounter<Context>,
  registerDraftHost: DraftHostRegistrar<Context>,
  context: Context | null,
): NodeViewConstructor {
  return (node) => {
    let current = node
    const sectionId = String(node.attrs.id ?? '')
    const dom = document.createElement('div')
    dom.className = 'page-section-widget-frame'
    dom.dataset.sectionWidgetFrame = sectionId
    dom.contentEditable = 'false'
    dom.tabIndex = -1
    const widgetHost = mountSectionHost(context, sectionId, 'widget')
    const unregisterDraftHost = registerDraftHost(context, sectionId, dom)
    if (widgetHost) dom.append(widgetHost.dom)
    return {
      dom,
      stopEvent: () => true,
      ignoreMutation: () => true,
      update: (next) => {
        if (next.type !== current.type) return false
        if (String(next.attrs.id ?? '') !== sectionId) return false
        current = next
        return true
      },
      destroy: () => {
        unregisterDraftHost?.()
        widgetHost?.destroy()
      },
    }
  }
}
