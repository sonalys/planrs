<script lang="ts">
  import { onMount } from 'svelte'
  import {
    Editor,
    Extension,
    getMarkRange,
    getSchema,
    mergeAttributes,
    Node,
  } from '@tiptap/core'
  import BubbleMenu from '@tiptap/extension-bubble-menu'
  import Collaboration from '@tiptap/extension-collaboration'
  import { Color } from '@tiptap/extension-color'
  import Link from '@tiptap/extension-link'
  import Placeholder from '@tiptap/extension-placeholder'
  import { TextStyle } from '@tiptap/extension-text-style'
  import { generateJSON } from '@tiptap/html'
  import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
  import StarterKit from '@tiptap/starter-kit'
  import { yCursorPlugin } from '@tiptap/y-tiptap'
  import type { Awareness } from 'y-protocols/awareness'
  import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
  import type { Doc } from 'yjs'
  import { isRichTextEmpty, normalizeRichText } from './richText'

  const LinkWithTitle = Link.extend({
    renderHTML({ HTMLAttributes }) {
      return [
        'a',
        mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
          title:
            typeof HTMLAttributes.href === 'string'
              ? HTMLAttributes.href
              : undefined,
        }),
        0,
      ]
    },
  })

  const DocumentReference = Node.create({
    name: 'documentReference',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,
    addAttributes() {
      return {
        docId: {
          default: null,
          parseHTML: (element) => element.getAttribute('data-doc-ref'),
          renderHTML: (attributes) => ({
            'data-doc-ref': attributes.docId,
          }),
        },
        docSection: {
          default: null,
          parseHTML: (element) => element.getAttribute('data-doc-section'),
          renderHTML: (attributes) =>
            attributes.docSection
              ? { 'data-doc-section': attributes.docSection }
              : {},
        },
        docProperty: {
          default: null,
          parseHTML: (element) => element.getAttribute('data-doc-property'),
          renderHTML: (attributes) =>
            attributes.docProperty
              ? { 'data-doc-property': attributes.docProperty }
              : {},
        },
        label: {
          default: '',
          parseHTML: (element) => element.textContent ?? '',
          renderHTML: () => ({}),
        },
      }
    },
    parseHTML() {
      return [{ tag: 'span[data-doc-ref]' }]
    },
    renderHTML({ HTMLAttributes }) {
      const label =
        typeof HTMLAttributes.label === 'string' ? HTMLAttributes.label : ''
      const { label: _label, ...attributes } = HTMLAttributes
      return [
        'span',
        mergeAttributes(attributes, {
          class: 'document-reference',
        }),
        label,
      ]
    },
    addNodeView() {
      return ({ node, getPos }) => {
        const dom = document.createElement('span')
        const render = (current: typeof node) => {
          dom.className = 'document-reference'
          dom.textContent =
            typeof current.attrs.label === 'string'
              ? current.attrs.label
              : ''
          for (const [name, value] of [
            ['data-doc-ref', current.attrs.docId],
            ['data-doc-section', current.attrs.docSection],
            ['data-doc-property', current.attrs.docProperty],
          ] as const) {
            if (typeof value === 'string' && value !== '') {
              dom.setAttribute(name, value)
            } else {
              dom.removeAttribute(name)
            }
          }
        }
        render(node)
        dom.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          const position = getPos?.()
          if (typeof position !== 'number') return
          dom.dispatchEvent(
            new CustomEvent('planrs-edit-reference', {
              bubbles: true,
              detail: {
                position,
                clientX: event.clientX,
                clientY: event.clientY,
              },
            }),
          )
        })
        return {
          dom,
          update: (next) => {
            if (next.type !== node.type) return false
            render(next)
            return true
          },
        }
      }
    },
  })

  function collaborationSchemaExtensions() {
    return [
      StarterKit.configure({
        link: false,
        trailingNode: false,
      }),
      DocumentReference,
      LinkWithTitle.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
      }),
      TextStyle,
      Color,
    ]
  }

  function fragmentHasText(fragment: { toString(): string }): boolean {
    return (
      fragment
        .toString()
        .replace(/<[^>]*>/g, '')
        .replace(/\u200b/g, '')
        .trim() !== ''
    )
  }

  async function seedCollaborationFragment(
    config: CollaborationConfig,
    html: string,
  ): Promise<void> {
    const meta = config.doc.getMap('planrs-collab')
    const flag = `seeded:${config.section}`
    if (meta.get(flag) === true) return
    const fragment = config.doc.getXmlFragment(config.section)
    if (fragmentHasText(fragment)) {
      meta.set(flag, true)
      return
    }
    if (isRichTextEmpty(html)) {
      meta.set(flag, true)
      return
    }

    // Claim the seed so two clients opening an uncollaborative page at the
    // same time cannot both insert the legacy content.
    const token = `${config.doc.clientID}:${Math.random().toString(36).slice(2)}`
    meta.set(flag, token)
    if (meta.get(flag) !== token) return
    await new Promise((resolve) => setTimeout(resolve, 350))
    if (meta.get(flag) !== token) return
    if (fragmentHasText(fragment)) {
      meta.set(flag, true)
      return
    }

    try {
      const extensions = collaborationSchemaExtensions()
      const json = generateJSON(normalizeRichText(html), extensions)
      const schema = getSchema(extensions)
      prosemirrorJSONToYXmlFragment(schema, json, fragment)
      meta.set(flag, true)
    } catch (error) {
      console.warn('Could not seed collaborative text', error)
    }
  }

  function cursorAwareness(
    awareness: Awareness,
    cursorSection: string,
  ): Awareness {
    return new Proxy(awareness, {
      get(target, property, receiver) {
        if (property === 'getStates') {
          return () => {
            const states = new Map<number, Record<string, unknown>>()
            for (const [client, state] of target.getStates()) {
              const value = state as Record<string, unknown>
              states.set(client, {
                ...value,
                cursor: value[cursorSection] ?? null,
              })
            }
            return states
          }
        }
        if (property === 'getLocalState') {
          return () => {
            const state = target.getLocalState() as Record<
              string,
              unknown
            > | null
            if (!state) return null
            return { ...state, cursor: state[cursorSection] ?? null }
          }
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as Awareness
  }

  function collaborationCaret(config: CollaborationConfig) {
    const cursorSection = `cursor:${config.section}`
    const caretAwareness = cursorAwareness(config.awareness, cursorSection)
    return Extension.create({
      name: 'collaborationCaret',
      priority: 999,
      addProseMirrorPlugins() {
        return [
          new Plugin({
            key: new PluginKey(`collaboration-caret-${config.section}`),
            view: () => {
              config.awareness.setLocalStateField('user', config.user)
              return {
                destroy: () => {
                  config.awareness.setLocalStateField(cursorSection, null)
                },
              }
            },
          }),
          yCursorPlugin(
            caretAwareness,
            {
              cursorBuilder: (user: { name?: string; color?: string }) => {
                const color = user.color ?? '#888888'
                const cursor = document.createElement('span')
                cursor.classList.add('collaboration-caret')
                cursor.style.borderColor = color
                const label = document.createElement('span')
                label.className = 'collaboration-caret-label'
                label.style.backgroundColor = color
                label.textContent = user.name ?? 'Guest'
                cursor.appendChild(document.createTextNode('\u2060'))
                cursor.appendChild(label)
                cursor.appendChild(document.createTextNode('\u2060'))
                return cursor
              },
              selectionBuilder: (user: { color?: string }) => ({
                style: `background-color: ${user.color ?? '#888888'}70`,
                class: 'collaboration-selection',
              }),
            },
            cursorSection,
          ),
        ]
      },
    })
  }

  interface ReferenceSelection {
    id: string
    section: string | null
    property: string | null
  }

  interface ReferencePropertyOption {
    path: string
    label: string
    depth: number
    value: string
    type?: string
  }

  interface ReferenceDocumentOption {
    id: string
    title: string
    properties?: ReferencePropertyOption[]
  }

  interface ReferencePickerRow {
    type: string
    name: string
    value: string
    section: string | null
    property: string | null
    depth: number
    missing?: boolean
  }

  interface CollaborationConfig {
    doc: Doc
    section: string
    awareness: Awareness
    user: { name: string; color: string }
  }

  interface Props {
    value: string
    placeholder?: string
    ariaLabel?: string
    compact?: boolean
    inlineOnly?: boolean
    singleLine?: boolean
    readOnly?: boolean
    collaboration?: CollaborationConfig | null
    referenceOptions?: ReferenceDocumentOption[]
    onDocumentReferencePick?: (option: ReferenceDocumentOption) => void
    referenceValueResolver?: (
      id: string,
      section: string,
    ) => Promise<string>
    referencePropertyValueResolver?: (
      id: string,
      property: string,
    ) => Promise<string>
    loadReferenceTarget?: (id: string) => Promise<{
      properties: ReferencePropertyOption[]
      sections: Array<{ key: string; label: string; value?: string }>
    }>
    referenceValues?: Record<string, string>
    onreferenceschange?: (references: ReferenceSelection[]) => void
    onchange: (html: string) => void
    onfocus?: () => void
    onblur?: (html: string) => void
  }

  let {
    value,
    placeholder = '',
    ariaLabel = 'Rich text',
    compact = false,
    inlineOnly = false,
    singleLine = false,
    readOnly = false,
    collaboration = null,
    referenceOptions = [],
    onDocumentReferencePick,
    referenceValueResolver,
    referencePropertyValueResolver,
    loadReferenceTarget,
    referenceValues = {},
    onreferenceschange,
    onchange,
    onfocus,
    onblur,
  }: Props = $props()

  const TEXT_COLORS = [
    { name: 'Gray', value: '#787774' },
    { name: 'Brown', value: '#9f6b53' },
    { name: 'Orange', value: '#d9730d' },
    { name: 'Yellow', value: '#cb912f' },
    { name: 'Green', value: '#448361' },
    { name: 'Blue', value: '#337ea9' },
    { name: 'Purple', value: '#9065b0' },
    { name: 'Pink', value: '#c14c8a' },
    { name: 'Red', value: '#d44c47' },
  ]

  let editorElement = $state<HTMLDivElement | null>(null)
  let toolbarElement = $state<HTMLDivElement | null>(null)
  let editor: Editor | null = null
  let ready = $state(false)
  let revision = $state(0)
  let colorOpen = $state(false)
  let linkOpen = $state(false)
  let linkLabel = $state('')
  let linkUrl = $state('')
  let referenceOpen = $state(false)
  let referenceStage = $state<'document' | 'section'>('document')
  let referenceQuery = $state('')
  let referenceStart = $state<number | null>(null)
  let referencePosition = $state({ x: 0, y: 0 })
  let referenceIndex = $state(0)
  let referenceDoc = $state<ReferenceDocumentOption | null>(null)
  let referenceSectionIndex = $state(0)
  let referenceFallbackSection = $state<string | null>(null)
  let referenceFallbackProperty = $state<string | null>(null)
  let referenceLoading = $state(false)
  let referenceEditing = $state(false)
  let referenceLoadError = $state('')
  let referenceLoadToken = 0
  let referenceDetails = $state<{
    properties: ReferencePropertyOption[]
    sections: Array<{ key: string; label: string; value?: string }>
  } | null>(null)
  let lastReferenceIds = ''
  let syncing = false

  function isActive(name: string): boolean {
    revision
    return editor?.isActive(name) ?? false
  }

  function isHeading(level: number): boolean {
    revision
    return editor?.isActive('heading', { level }) ?? false
  }

  function currentColor(): string {
    revision
    return editor?.getAttributes('textStyle').color ?? ''
  }

  function canUndo(): boolean {
    revision
    return editor?.can().undo() ?? false
  }

  function canRedo(): boolean {
    revision
    return editor?.can().redo() ?? false
  }

  function run(action: (current: Editor) => void): void {
    if (!editor) return
    action(editor)
    revision += 1
  }

  function focusInput(node: HTMLInputElement): void {
    node.focus()
    node.select()
  }

  function setTextColor(value: string): void {
    run((current) => current.chain().focus().setColor(value).run())
    colorOpen = false
  }

  function resetTextColor(): void {
    run((current) => current.chain().focus().unsetColor().run())
    colorOpen = false
  }

  function normalizeLinkHref(value: string): string {
    const text = value.trim()
    if (text === '') return ''
    if (/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(text)) {
      return text
    }
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) return `mailto:${text}`
    if (/^\+?[\d\s().-]{6,}$/.test(text)) {
      return `tel:${text.replace(/[^\d+]/g, '')}`
    }
    return `https://${text}`
  }

  function pastedLinkHref(value: string): string | null {
    const text = value.trim()
    if (text === '') return null
    if (/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(text)) {
      return text
    }
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) return `mailto:${text}`
    if (/^\+?[\d\s().-]{6,}$/.test(text)) {
      return `tel:${text.replace(/[^\d+]/g, '')}`
    }
    if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+([/?#][^\s]*)?$/i.test(text)) {
      return `https://${text}`
    }
    return null
  }

  function openLinkEditor(): void {
    if (!editor) return
    const current = editor
    const { state } = current
    const linkType = state.schema.marks.link
    const href = current.getAttributes('link').href
    let from = state.selection.from
    let to = state.selection.to
    if (linkType && current.isActive('link')) {
      const range = getMarkRange(state.doc.resolve(from), linkType)
      if (range) {
        from = range.from
        to = range.to
      }
    }
    linkLabel = state.doc.textBetween(from, to, ' ')
    linkUrl = typeof href === 'string' ? href : ''
    linkOpen = true
    colorOpen = false
  }

  function applyLink(): void {
    if (!editor) return
    const href = normalizeLinkHref(linkUrl)
    const linkType = editor.state.schema.marks.link
    if (href === '' || !linkType) return
    const current = editor
    const { state } = current
    let from = state.selection.from
    let to = state.selection.to
    if (current.isActive('link')) {
      const range = getMarkRange(state.doc.resolve(from), linkType)
      if (range) {
        from = range.from
        to = range.to
      }
    }
    const selected = state.doc.textBetween(from, to, ' ')
    const label = linkLabel.trim() || selected || linkUrl.trim() || href
    const mark = linkType.create({
      href,
      target: '_blank',
      rel: 'noopener noreferrer nofollow',
    })
    const transaction = state.tr
    if (selected !== label) {
      transaction.insertText(label, from, to)
      transaction.addMark(from, from + label.length, mark)
    } else {
      transaction.addMark(from, to, mark)
    }
    current.view.dispatch(transaction.scrollIntoView())
    current.commands.focus()
    revision += 1
    linkOpen = false
  }

  function removeLink(): void {
    run((current) => current.chain().focus().unsetLink().run())
    linkOpen = false
  }

  function extractReferences(html: string): ReferenceSelection[] {
    if (!html.includes('data-doc-ref')) return []
    const container = document.createElement('div')
    container.innerHTML = html
    const references: ReferenceSelection[] = []
    const seen = new Set<string>()
    for (const element of container.querySelectorAll('[data-doc-ref]')) {
      const id = element.getAttribute('data-doc-ref') ?? ''
      if (id === '') continue
      const section = element.getAttribute('data-doc-section') || null
      const property = element.getAttribute('data-doc-property') || null
      const key = `${id}|${section ?? ''}|${property ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      references.push({ id, section, property })
    }
    return references.sort(
      (left, right) =>
        left.id.localeCompare(right.id) ||
        (left.section ?? '').localeCompare(right.section ?? '') ||
        (left.property ?? '').localeCompare(right.property ?? ''),
    )
  }

  function reportReferences(): void {
    if (!editor || !onreferenceschange) return
    const references = extractReferences(editor.getHTML())
    const key = JSON.stringify(references)
    if (key === lastReferenceIds) return
    lastReferenceIds = key
    onreferenceschange(references)
  }

  function syncReferenceLabels(): void {
    if (!ready || !editor) return
    const { state } = editor
    const nodeType = state.schema.nodes.documentReference
    if (!nodeType) return
    const replacements: Array<{
      position: number
      attrs: Record<string, unknown>
    }> = []
    state.doc.descendants((node, position) => {
      if (node.type !== nodeType) return
      const docId = typeof node.attrs.docId === 'string' ? node.attrs.docId : ''
      const docSection =
        typeof node.attrs.docSection === 'string' && node.attrs.docSection !== ''
          ? node.attrs.docSection
          : null
      const docProperty =
        typeof node.attrs.docProperty === 'string' &&
        node.attrs.docProperty !== ''
          ? node.attrs.docProperty
          : null
      if (docId === '') return
      const next =
        referenceValues[
          `${docId}|${docSection ?? ''}|${docProperty ?? ''}`
        ]
      if (
        next === undefined ||
        next === '' ||
        next === '[Redacted]' ||
        next === node.attrs.label
      ) {
        return
      }
      replacements.push({
        position,
        attrs: {
          ...node.attrs,
          label: next,
        },
      })
    })
    if (replacements.length === 0) return
    const transaction = state.tr
    for (const replacement of replacements.sort(
      (left, right) => right.position - left.position,
    )) {
      transaction.setNodeMarkup(
        replacement.position,
        undefined,
        replacement.attrs,
      )
    }
    editor.view.dispatch(transaction)
  }

  function decorateReferenceLabels(): void {
    if (!ready || !editor) return
    for (const element of editor.view.dom.querySelectorAll<HTMLElement>(
      'span[data-doc-ref]',
    )) {
      const id = element.getAttribute('data-doc-ref') ?? ''
      const section = element.getAttribute('data-doc-section') || ''
      const property = element.getAttribute('data-doc-property') || ''
      const redacted =
        referenceValues[`${id}|${section}|${property}`] === '[Redacted]'
      element.classList.toggle('reference-redacted', redacted)
      if (redacted) {
        element.setAttribute(
          'title',
          'You do not have access to this document.',
        )
      } else {
        element.setAttribute('title', 'Click to edit reference')
      }
    }
  }

  function selectionTouchesReference(state: EditorState): boolean {
    const nodeType = state.schema.nodes.documentReference
    if (!nodeType) return false
    let found = false
    state.doc.nodesBetween(
      state.selection.from,
      state.selection.to,
      (node) => {
        if (node.type === nodeType) {
          found = true
          return false
        }
        return undefined
      },
    )
    return found
  }

  function currentReferenceOptions(): ReferenceDocumentOption[] {
    const query = referenceQuery.trim().toLowerCase()
    return referenceOptions
      .filter(
        (option) =>
          query === '' || option.title.toLowerCase().includes(query),
      )
      .slice(0, 8)
  }

  function referenceSectionOptions(): ReferencePickerRow[] {
    const properties =
      referenceDetails?.properties ?? referenceDoc?.properties ?? []
    const sections = referenceDetails?.sections ?? []
    const rows: ReferencePickerRow[] = sections.map((section) => ({
      type: 'text',
      name: '',
      value: section.value ?? '',
      section: section.key,
      property: null,
      depth: 0,
    }))
    if (!properties.some((property) => property.path === 'title')) {
      rows.push({
        type: 'string',
        name: 'title',
        value: referenceDoc?.title ?? '',
        section: null,
        property: 'title',
        depth: 0,
      })
    }
    for (const property of properties) {
      rows.push({
        type: property.type ?? 'property',
        name: property.label,
        value: property.value,
        section: null,
        property: property.path,
        depth: property.depth,
      })
    }
    const fallbacks: ReferencePickerRow[] = []
    if (
      referenceFallbackSection !== null &&
      !rows.some((row) => row.section === referenceFallbackSection)
    ) {
      fallbacks.push({
        type: 'text',
        name: referenceFallbackSection,
        value: '',
        section: referenceFallbackSection,
        property: null,
        depth: 0,
        missing: true,
      })
    }
    if (
      referenceFallbackProperty !== null &&
      !rows.some((row) => row.property === referenceFallbackProperty)
    ) {
      fallbacks.push({
        type: 'property',
        name: referenceFallbackProperty,
        value: '',
        section: null,
        property: referenceFallbackProperty,
        depth: 0,
        missing: true,
      })
    }
    if (fallbacks.length > 0) rows.unshift(...fallbacks)
    return rows
  }

  function closeReferencePicker(): void {
    referenceOpen = false
    referenceStage = 'document'
    referenceQuery = ''
    referenceStart = null
    referenceIndex = 0
    referenceDoc = null
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    referenceLoading = false
    referenceEditing = false
    referenceLoadError = ''
    referenceDetails = null
    referenceLoadToken += 1
  }

  function openReferencePicker(current: Editor): void {
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    referenceStart = from - 1
    referenceQuery = ''
    referenceIndex = 0
    referenceDoc = null
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    referenceLoading = false
    referenceEditing = false
    referenceLoadError = ''
    referenceDetails = null
    referenceLoadToken += 1
    referenceStage = 'document'
    referencePosition = {
      x: Math.min(coords.left, window.innerWidth - 352),
      y: Math.min(coords.bottom + 6, window.innerHeight - 292),
    }
    referenceOpen = true
  }

  async function loadReferenceDetails(
    option: ReferenceDocumentOption,
    targetSection: string | null = null,
    targetProperty: string | null = null,
  ): Promise<void> {
    const token = ++referenceLoadToken
    referenceLoading = loadReferenceTarget !== undefined
    referenceLoadError = ''
    referenceDetails = null
    if (loadReferenceTarget) {
      try {
        const details = await loadReferenceTarget(option.id)
        if (token !== referenceLoadToken) return
        referenceDetails = details
      } catch (error) {
        if (token !== referenceLoadToken) return
        referenceLoadError =
          error instanceof Error ? error.message : String(error)
      } finally {
        if (token === referenceLoadToken) referenceLoading = false
      }
    }
    if (token !== referenceLoadToken) return
    referenceFallbackSection = targetSection
    referenceFallbackProperty = targetProperty
    const sections = referenceSectionOptions()
    const index = sections.findIndex(
      (entry) =>
        entry.section === targetSection && entry.property === targetProperty,
    )
    referenceSectionIndex = index >= 0 ? index : 0
  }

  function chooseReferenceDocument(option: ReferenceDocumentOption): void {
    if (onDocumentReferencePick) {
      const start = referenceStart
      const end = editor?.state.selection.from
      if (editor && start !== null && end !== undefined) {
        editor.chain().focus().deleteRange({ from: start, to: end }).run()
      }
      closeReferencePicker()
      onDocumentReferencePick(option)
      return
    }
    referenceDoc = option
    referenceStage = 'section'
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    void loadReferenceDetails(option)
  }

  function openReferenceEditor(
    element: HTMLElement,
    range: { from: number; to: number },
    clientX: number,
    clientY: number,
  ): void {
    const docId = element.getAttribute('data-doc-ref') ?? ''
    if (docId === '') return
    const docSection = element.getAttribute('data-doc-section') || null
    const docProperty =
      element.getAttribute('data-doc-property') ||
      (docSection === null ? 'title' : null)
    const option =
      referenceOptions.find((entry) => entry.id === docId) ?? {
        id: docId,
        title: element.textContent?.trim() || 'Document',
      }
    referenceDoc = option
    referenceStage = 'section'
    referenceEditing = true
    referenceQuery = ''
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    referenceStart = range.from
    referencePosition = {
      x: Math.min(clientX, window.innerWidth - 352),
      y: Math.min(clientY + 8, window.innerHeight - 292),
    }
    referenceOpen = true
    void loadReferenceDetails(option, docSection, docProperty)
  }

  function detectReferenceTrigger(current: Editor): void {
    if (referenceOpen && !referenceEditing) {
      const { from, to } = current.state.selection
      if (
        from !== to ||
        referenceStart === null ||
        from < referenceStart
      ) {
        closeReferencePicker()
        return
      }
      const text = current.state.doc.textBetween(
        referenceStart,
        from,
        '\n',
        '\0',
      )
      if (!text.startsWith('#')) {
        closeReferencePicker()
        return
      }
      referenceQuery = text.slice(1)
      const options = currentReferenceOptions()
      if (referenceIndex >= options.length) referenceIndex = 0
      return
    }
    const { selection } = current.state
    if (!selection.empty || selection.from <= 0) return
    const from = selection.from
    const previous = current.state.doc.textBetween(from - 1, from)
    if (previous !== '#') return
    const before = from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    if (before !== '' && !/\s/.test(before)) return
    openReferencePicker(current)
  }

  async function insertReference(
    option: ReferenceDocumentOption,
    section: string | null = null,
    property: string | null = null,
  ): Promise<void> {
    if (!editor || referenceStart === null) return
    const start = referenceStart
    const end = editor.state.selection.from
    let text = option.title || 'Untitled'
    closeReferencePicker()
    if (property && referencePropertyValueResolver) {
      try {
        const value = await referencePropertyValueResolver(
          option.id,
          property,
        )
        const cleaned = value.replace(/\s+/g, ' ').trim()
        if (cleaned !== '') text = cleaned
      } catch {
        // Keep the document title when the property cannot be resolved.
      }
    } else if (section && section !== 'title' && referenceValueResolver) {
      try {
        const value = await referenceValueResolver(option.id, section)
        const cleaned = value.replace(/\s+/g, ' ').trim()
        if (cleaned !== '') text = cleaned
      } catch {
        // Keep the document title when the section cannot be resolved.
      }
    }
    if (!editor) return
    editor
      .chain()
      .focus()
      .deleteRange({ from: start, to: end })
      .insertContent([
        {
          type: 'documentReference',
          attrs: {
            docId: option.id,
            docSection: section,
            docProperty: property,
            label: text,
          },
        },
        { type: 'text', text: ' ' },
      ])
      .run()
    reportReferences()
  }

  function insertSelectedReferenceSection(): void {
    const option = referenceDoc
    if (!option) return
    const sections = referenceSectionOptions()
    const selected = sections[referenceSectionIndex]
    void insertReference(
      option,
      selected?.section ?? null,
      selected?.property ?? null,
    )
  }

  onMount(() => {
    if (!editorElement || !toolbarElement) return
    editor = new Editor({
      element: editorElement,
      editable: !readOnly,
      extensions: [
        StarterKit.configure({
          link: false,
          trailingNode: false,
          ...(collaboration ? { undoRedo: false } : {}),
        }),
        DocumentReference,
        LinkWithTitle.configure({
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
        }),
        TextStyle,
        Color,
        Placeholder.configure({ placeholder }),
        BubbleMenu.configure({
          element: toolbarElement,
          shouldShow: ({ editor: current, state }) =>
            current.isEditable &&
            !referenceOpen &&
            !state.selection.empty &&
            !selectionTouchesReference(state),
          options: {
            placement: 'top',
            offset: 8,
            strategy: 'fixed',
          },
        }),
        ...(collaboration
          ? [
              Collaboration.configure({
                document: collaboration.doc,
                field: collaboration.section,
              }),
              collaborationCaret(collaboration),
            ]
          : []),
      ],
      content: collaboration ? '' : normalizeRichText(value),
      editorProps: {
        handlePaste: (view, event) => {
          const text = event.clipboardData?.getData('text/plain') ?? ''
          const href = pastedLinkHref(text)
          const linkType = view.state.schema.marks.link
          if (!href || !linkType) return false
          event.preventDefault()
          const { from, to } = view.state.selection
          const trimmed = text.trim()
          const transaction = view.state.tr.insertText(trimmed, from, to)
          transaction.addMark(
            from,
            from + trimmed.length,
            linkType.create({
              href,
              target: '_blank',
              rel: 'noopener noreferrer nofollow',
            }),
          )
          view.dispatch(transaction.scrollIntoView())
          return true
        },
        handleKeyDown: (view, event) => {
          if (
            !referenceOpen &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            selectionTouchesReference(view.state) &&
            (event.key.length === 1 ||
              event.key === 'Backspace' ||
              event.key === 'Delete' ||
              event.key === 'Enter')
          ) {
            event.preventDefault()
            return true
          }
          if (referenceOpen) {
            if (event.key === 'Escape') {
              event.preventDefault()
              closeReferencePicker()
              return true
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const offset = event.key === 'ArrowDown' ? 1 : -1
              if (referenceStage === 'document') {
                const options = currentReferenceOptions()
                if (options.length === 0) return true
                referenceIndex =
                  (referenceIndex + offset + options.length) % options.length
              } else {
                const sections = referenceSectionOptions()
                referenceSectionIndex =
                  (referenceSectionIndex + offset + sections.length) %
                  sections.length
              }
              return true
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              if (referenceStage === 'document') {
                const option = currentReferenceOptions()[referenceIndex]
                if (option) chooseReferenceDocument(option)
              } else {
                insertSelectedReferenceSection()
              }
              return true
            }
          }
          if (singleLine && event.key === 'Enter') {
            event.preventDefault()
            view.dom.blur()
            return true
          }
          return false
        },
        attributes: {
          class: 'rich-text-content',
          role: 'textbox',
          'aria-label': ariaLabel,
          'aria-multiline': singleLine ? 'false' : 'true',
          spellcheck: 'true',
        },
      },
      onUpdate: ({ editor: current }) => {
        if (!syncing) onchange(current.getHTML())
        detectReferenceTrigger(current)
        reportReferences()
        decorateReferenceLabels()
      },
      onSelectionUpdate: ({ editor: current }) => {
        if (current.state.selection.empty) {
          colorOpen = false
          linkOpen = false
        }
        if (referenceOpen && !referenceEditing) {
          const { from, to } = current.state.selection
          if (referenceStart === null || from !== to || from < referenceStart) {
            closeReferencePicker()
          } else {
            const text = current.state.doc.textBetween(
              referenceStart,
              from,
              '\n',
              '\0',
            )
            if (!text.startsWith('#')) closeReferencePicker()
            else referenceQuery = text.slice(1)
          }
        }
      },
      onFocus: () => onfocus?.(),
      onBlur: ({ editor: current }) => onblur?.(current.getHTML()),
      onTransaction: () => {
        if (!syncing) revision += 1
      },
    })
    const openLink = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const reference = target?.closest('[data-doc-ref]')
      if (reference && editorElement?.contains(reference) && editor) {
        const current = editor
        const nodeType = current.state.schema.nodes.documentReference
        if (nodeType) {
          const position = current.view.posAtDOM(reference, 0)
          const candidate = current.state.doc.nodeAt(position)
          const start =
            candidate?.type === nodeType ? position : position - 1
          const node =
            candidate?.type === nodeType
              ? candidate
              : current.state.doc.nodeAt(start)
          if (node?.type === nodeType) {
            event.preventDefault()
            const range = { from: start, to: start + node.nodeSize }
            current.chain().focus().setNodeSelection(start).run()
            openReferenceEditor(
              reference as HTMLElement,
              range,
              event.clientX,
              event.clientY,
            )
            return
          }
        }
      }
      const anchor = target?.closest('a')
      if (!anchor || !editorElement?.contains(anchor)) return
      const href = anchor.getAttribute('href')
      if (!href) return
      event.preventDefault()
      window.open(
        href,
        anchor.getAttribute('target') || '_blank',
        'noopener,noreferrer',
      )
    }
    const editReference = (event: Event) => {
      if (!editor) return
      const detail = (event as CustomEvent<{
        position: number
        clientX: number
        clientY: number
      }>).detail
      if (!detail || typeof detail.position !== 'number') return
      const nodeType = editor.state.schema.nodes.documentReference
      let start = detail.position
      let node = editor.state.doc.nodeAt(start)
      for (const offset of [-1, 1, -2, 2, -3, 3]) {
        if (node?.type === nodeType) break
        start = detail.position + offset
        node = editor.state.doc.nodeAt(start)
      }
      if (node?.type !== nodeType) return
      referenceEditing = true
      editor.chain().focus().setNodeSelection(start).run()
      openReferenceEditor(
        event.target as HTMLElement,
        {
          from: start,
          to: start + node.nodeSize,
        },
        detail.clientX,
        detail.clientY,
      )
    }
    editorElement.addEventListener('click', openLink)
    editorElement.addEventListener('planrs-edit-reference', editReference)
    ready = true
    reportReferences()
    if (collaboration) {
      void seedCollaborationFragment(collaboration, value)
    }
    return () => {
      ready = false
      colorOpen = false
      editorElement?.removeEventListener('click', openLink)
      editorElement?.removeEventListener('planrs-edit-reference', editReference)
      editor?.destroy()
      editor = null
    }
  })

  $effect(() => {
    if (ready && editor) editor.setEditable(!readOnly)
  })

  $effect(() => {
    if (collaboration) return
    const next = normalizeRichText(value)
    if (!ready || !editor) return
    if (next === editor.getHTML()) return
    syncing = true
    editor.commands.setContent(next, { emitUpdate: false })
    syncing = false
    reportReferences()
  })

  $effect(() => {
    referenceValues
    syncReferenceLabels()
    decorateReferenceLabels()
  })
</script>

<div
  class="rich-text-section"
  class:compact
  class:inline-only={inlineOnly}
  class:read-only={readOnly}
>
  <div
    class="rich-text-toolbar"
    role="toolbar"
    aria-label="Text formatting"
    bind:this={toolbarElement}
  >
    <button
      type="button"
      class:active={isActive('bold')}
      title="Bold"
      aria-label="Bold"
      onclick={() => run((current) => current.chain().focus().toggleBold().run())}
    >
      <strong>B</strong>
    </button>
    <button
      type="button"
      class:active={isActive('italic')}
      title="Italic"
      aria-label="Italic"
      onclick={() => run((current) => current.chain().focus().toggleItalic().run())}
    >
      <em>I</em>
    </button>
    <button
      type="button"
      class:active={isActive('underline')}
      title="Underline"
      aria-label="Underline"
      onclick={() =>
        run((current) => current.chain().focus().toggleUnderline().run())}
    >
      <span class="underline">U</span>
    </button>
    <button
      type="button"
      class:active={isActive('strike')}
      title="Strikethrough"
      aria-label="Strikethrough"
      onclick={() =>
        run((current) => current.chain().focus().toggleStrike().run())}
    >
      <span class="strike">S</span>
    </button>
    <button
      type="button"
      class:active={isActive('code')}
      title="Inline code"
      aria-label="Inline code"
      onclick={() => run((current) => current.chain().focus().toggleCode().run())}
    >
      <span class="mono">{'</>'}</span>
    </button>
    <div class="rich-text-link-control">
      <button
        type="button"
        class:active={linkOpen || isActive('link')}
        title="Link"
        aria-label="Link"
        aria-expanded={linkOpen}
        onclick={openLinkEditor}
      >
        🔗
      </button>
      {#if linkOpen}
        <form
          class="rich-text-link-panel"
          onsubmit={(event) => {
            event.preventDefault()
            applyLink()
          }}
        >
          <label class="rich-text-link-row">
            <span>Label</span>
            <input
              bind:value={linkLabel}
              placeholder="Link text"
              aria-label="Link label"
              onkeydown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  linkOpen = false
                  editor?.commands.focus()
                }
              }}
            />
          </label>
          <label class="rich-text-link-row">
            <span>URL</span>
            <input
              bind:value={linkUrl}
              use:focusInput
              placeholder="Paste link, email, or phone"
              aria-label="Link URL"
              onkeydown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  linkOpen = false
                  editor?.commands.focus()
                }
              }}
            />
          </label>
          <div class="rich-text-link-actions">
            <button type="submit" title="Apply link" aria-label="Apply link">
              Apply
            </button>
            {#if isActive('link')}
              <button
                type="button"
                title="Remove link"
                aria-label="Remove link"
                onclick={removeLink}
              >
                Remove
              </button>
            {/if}
          </div>
        </form>
      {/if}
    </div>
    {#if !inlineOnly}
      <span class="rich-text-separator"></span>
      <button
        type="button"
        class:active={isHeading(1)}
        title="Heading 1"
        aria-label="Heading 1"
        onclick={() =>
          run((current) =>
            current.chain().focus().toggleHeading({ level: 1 }).run(),
          )}
      >
        H1
      </button>
    <button
      type="button"
      class:active={isHeading(2)}
      title="Heading 2"
      aria-label="Heading 2"
      onclick={() =>
        run((current) =>
          current.chain().focus().toggleHeading({ level: 2 }).run(),
        )}
    >
      H2
    </button>
    <button
      type="button"
      class:active={isHeading(3)}
      title="Heading 3"
      aria-label="Heading 3"
      onclick={() =>
        run((current) =>
          current.chain().focus().toggleHeading({ level: 3 }).run(),
        )}
    >
      H3
    </button>
    <button
      type="button"
      class:active={isActive('bulletList')}
      title="Bullet list"
      aria-label="Bullet list"
      onclick={() =>
        run((current) => current.chain().focus().toggleBulletList().run())}
    >
      •≡
    </button>
    <button
      type="button"
      class:active={isActive('orderedList')}
      title="Numbered list"
      aria-label="Numbered list"
      onclick={() =>
        run((current) => current.chain().focus().toggleOrderedList().run())}
    >
      1≡
    </button>
    <button
      type="button"
      class:active={isActive('blockquote')}
      title="Quote"
      aria-label="Quote"
      onclick={() =>
        run((current) => current.chain().focus().toggleBlockquote().run())}
    >
      ❝
    </button>
      <button
        type="button"
        class:active={isActive('codeBlock')}
        title="Code block"
        aria-label="Code block"
        onclick={() =>
          run((current) => current.chain().focus().toggleCodeBlock().run())}
      >
        {'{ }'}
      </button>
    {/if}
    <span class="rich-text-separator"></span>
    <div class="rich-text-color-control">
      <button
        type="button"
        class:active={colorOpen || currentColor() !== ''}
        title="Text color"
        aria-label="Text color"
        aria-expanded={colorOpen}
        onclick={() => (colorOpen = !colorOpen)}
      >
        <span
          class="rich-text-color-a"
          style={`--rich-color:${currentColor() || 'var(--text)'}`}
        >
          A
        </span>
      </button>
      {#if colorOpen}
        <div class="rich-text-colors" role="menu" aria-label="Text color">
          {#each TEXT_COLORS as color (color.value)}
            <button
              type="button"
              class="rich-text-color-swatch"
              class:active={currentColor() === color.value}
              style={`--swatch:${color.value}`}
              title={color.name}
              aria-label={color.name}
              onclick={() => setTextColor(color.value)}
            ></button>
          {/each}
          <button
            type="button"
            class="rich-text-color-reset"
            onclick={resetTextColor}
          >
            Default
          </button>
        </div>
      {/if}
    </div>
    <span class="rich-text-separator"></span>
    <button
      type="button"
      title="Undo"
      aria-label="Undo"
      disabled={!canUndo()}
      onclick={() => run((current) => current.chain().focus().undo().run())}
    >
      ↶
    </button>
    <button
      type="button"
      title="Redo"
      aria-label="Redo"
      disabled={!canRedo()}
      onclick={() => run((current) => current.chain().focus().redo().run())}
    >
      ↷
    </button>
  </div>
  <div class="rich-text-editor" bind:this={editorElement}></div>
  {#if referenceOpen}
    <div
      class="reference-picker"
      style={`left: ${referencePosition.x}px; top: ${referencePosition.y}px`}
      role="listbox"
      tabindex="-1"
      aria-label="Reference a document"
      onmousedown={(event) => {
        if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
      }}
    >
      {#if referenceStage === 'document'}
        {#if currentReferenceOptions().length === 0}
          <div class="reference-picker-empty">No documents found</div>
        {:else}
          {#each currentReferenceOptions() as option, index (option.id)}
            <button
              type="button"
              class:active={index === referenceIndex}
              onmouseenter={() => (referenceIndex = index)}
              onclick={() => chooseReferenceDocument(option)}
            >
              {option.title}
            </button>
          {/each}
        {/if}
      {:else if referenceDoc}
        <div class="reference-picker-header">{referenceDoc.title}</div>
        {#if referenceLoading}
          <div class="reference-picker-empty">Loading sections and properties…</div>
        {:else}
        {#if referenceLoadError}
          <div class="reference-picker-error">{referenceLoadError}</div>
        {/if}
        <div class="reference-picker-table">
          <div class="reference-picker-row reference-picker-table-head">
            <span>Type</span>
            <span>Name</span>
            <span>Value</span>
          </div>
          {#each referenceSectionOptions() as row, index (row.property ?? row.section ?? 'document')}
            <button
              type="button"
              class="reference-picker-row"
              class:active={index === referenceSectionIndex}
              onmouseenter={() => (referenceSectionIndex = index)}
              onclick={() =>
                insertReference(referenceDoc!, row.section, row.property)}
              title={row.property ?? row.section ?? undefined}
            >
              <span class="reference-picker-kind">{row.type}</span>
              {#if row.name !== ''}
                <span
                  class="reference-picker-name"
                  style={`padding-left: ${row.depth * 12}px`}
                >
                  {row.name}
                  {#if row.missing}
                    <span class="reference-picker-missing">missing</span>
                  {/if}
                </span>
              {/if}
              <span
                class="reference-picker-option-value"
                class:reference-picker-value-wide={row.name === ''}
              >
                {row.value.trim() || '—'}
              </span>
            </button>
          {/each}
        </div>
        {/if}
      {/if}
    </div>
  {/if}
</div>
