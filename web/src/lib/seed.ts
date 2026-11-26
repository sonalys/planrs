import { newColumnId, tryFolderKey } from './ids'
import type { DocumentId, FolderKey, SubjectId, UserId } from './ids'
import type { DocumentSummary, PageTemplateOptions } from './types'

export interface SeedFolder {
  id: string
  name: string
  filter: Record<string, string>
}

export interface SeedContext {
  folders: SeedFolder[]
  userId: UserId | null
  username: string
  isAdmin: boolean
  createPage(options: PageTemplateOptions): Promise<DocumentSummary>
  setPageUserProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<void>
  setRelation(
    subject: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
    relation: 'viewer' | 'editor' | 'blocked',
  ): Promise<void>
}

export interface SeedResult {
  welcomePageId: DocumentId
  workspaceFolderId: string
  warnings: string[]
}

function reference(
  id: DocumentId,
  label: string,
  options: { section?: string; property?: string } = {},
): string {
  const property = options.property ?? (options.section ? undefined : 'title')
  const attrs = [
    `data-doc-ref="${id}"`,
    options.section ? `data-doc-section="${options.section}"` : '',
    property ? `data-doc-property="${property}"` : '',
    'class="document-reference"',
  ]
    .filter(Boolean)
    .join(' ')
  return `<span ${attrs}>${label}</span>`
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : String(error)
}

export async function createStarterWorkspace(
  context: SeedContext,
): Promise<SeedResult> {
  const folders = context.folders.filter(
    (folder) => Object.keys(folder.filter).length > 0,
  )
  if (folders.length === 0) {
    throw new Error('The page index has no folder filters to seed into.')
  }

  const workspaceFolder = folders[0]!
  const projectFolder =
    folders.find((folder) => folder.name.toLowerCase().includes('project')) ??
    workspaceFolder
  const resourcesFolder =
    folders.find((folder) => folder.name.toLowerCase().includes('resource')) ??
    projectFolder
  const owner = context.username.trim() || 'Workspace admin'
  const docsUrl = 'https://github.com/sonalys/planrs'
  const warnings: string[] = []

  const launch = await context.createPage({
    title: 'Launch checklist',
    icon: '🚀',
    intro:
      '<p>This page owns the checklist that the <strong>Project hub</strong> renders as a live view. Toggle an item here or on the hub and both pages stay in sync.</p>',
    checklist: [
      { label: 'Ship the generic page-section model', done: true },
      { label: 'Verify offline edits replay', done: true },
      { label: 'Review sharing rules', done: false },
      { label: 'Publish the demo workspace', done: false },
    ],
    userProperties: {
      Status: { type: 'string', value: 'In progress' },
      Due: { type: 'date', value: '2026-12-15' },
    },
    properties: { ...projectFolder.filter },
  })

  const tour = await context.createPage({
    title: 'Feature tour',
    icon: '🧭',
    introHeading: 'A tour of the page model',
    intro: `<p>Every block is a generic <code>page_sections</code> entry addressed by id. Use the <strong>+</strong> handle beside a block to add another, or drag the handle to reorder. This page links to the ${reference(launch.id, '🚀 Launch checklist')}.</p>`,
    extraText: [
      {
        heading: 'Views and checklists',
        value:
          '<p>The Project hub does not own its checklist. It renders a <strong>view</strong> of the Launch checklist page, so both stay in sync. Add one with <code>/view</code> at the start of a new block and choose its source. The same page model supports other view content types.</p>',
      },
      {
        heading: 'References and mentions',
        value:
          '<p>Type <code>#</code> in a text block to insert a reference to a page, a section, or a property. Type <code>@</code> to mention a workspace member, or <code>@me</code> to tag yourself. Labels resolve live and redact when the target is not readable.</p>',
      },
      {
        heading: 'Offline first',
        value:
          '<p>Disconnect the network, type an edit, then reconnect. The pending Yrs update replays over the shared WebSocket and the server acknowledges it.</p>',
      },
    ],
    checklist: [
      { label: 'Read the page-section model', done: true },
      { label: 'Insert a reference with #', done: false },
      { label: 'Reorder a block with its handle', done: false },
    ],
    userProperties: {
      'Related page': { type: 'reference', value: { $ref: launch.id } },
      Status: { type: 'string', value: 'Draft' },
      Confidence: { type: 'float', value: 0.85 },
      Components: {
        type: 'list',
        item_type: 'string',
        value: ['text', 'checklist', 'view'],
      },
      Meta: { type: 'dict', value: { stage: 'beta', owner } },
      Region: {
        type: 'coordinates',
        value: { lat: -23.5505, lng: -46.6333 },
      },
    },
    properties: { ...projectFolder.filter },
  })

  const project = await context.createPage({
    title: 'Project hub',
    icon: '📚',
    intro: `<p>This page lives in a sub-folder and links back to the ${reference(tour.id, '🧭 Feature tour')}. Its checklist is a live view of the Launch checklist, not a local copy.</p>`,
    linkedChecklist: { id: launch.id, section: 'checklist' },
    checklist: [],
    userProperties: {
      'Related page': { type: 'reference', value: { $ref: tour.id } },
      Status: { type: 'string', value: 'Active' },
      Teams: {
        type: 'list',
        item_type: 'string',
        value: ['Design', 'Engineering'],
      },
      'Launch date': { type: 'date', value: '2026-12-15' },
      Docs: { type: 'url', value: docsUrl },
    },
    properties: { ...projectFolder.filter },
  })

  const titleColumn = newColumnId()
  const statusColumn = newColumnId()
  const dueColumn = newColumnId()
  const tracker = await context.createPage({
    title: 'Release tracker',
    icon: '📊',
    intro:
      '<p>Each row is a page and each cell independently links the property it shows. The cells below pull Status and Due from different documents, so one table can combine properties from several pages. Click a cell to edit the linked value, or use the link action to relink it.</p>',
    tableHeading: 'Tracked releases',
    checklist: [],
    includeChecklist: false,
    table: {
      columns: [
        { id: titleColumn, name: 'Title', type: 'reference' },
        { id: statusColumn, name: 'Status', type: 'string' },
        { id: dueColumn, name: 'Due', type: 'date' },
      ],
      rows: [{ $ref: launch.id }, { $ref: project.id }],
      cells: {
        [`${launch.id}|${titleColumn}`]: {
          $ref: launch.id,
          path: 'title',
        },
        [`${launch.id}|${statusColumn}`]: {
          $ref: launch.id,
          path: 'Status',
        },
        [`${launch.id}|${dueColumn}`]: {
          $ref: launch.id,
          path: 'Due',
        },
        [`${project.id}|${titleColumn}`]: {
          $ref: project.id,
          path: 'title',
        },
        [`${project.id}|${statusColumn}`]: {
          $ref: project.id,
          path: 'Status',
        },
        [`${project.id}|${dueColumn}`]: {
          $ref: project.id,
          path: 'Launch date',
        },
      },
    },
    properties: { ...projectFolder.filter },
  })

  const privateNotes = await context.createPage({
    title: 'Private notes',
    icon: '🔒',
    intro:
      '<p>This page lives in a publicly shared folder but is <strong>blocked</strong> for the public subject. Only workspace members can read it. Open it as a guest to see the reference redact.</p>',
    checklist: [
      { label: 'Confirm the public block', done: false },
      { label: 'Ask an admin for access', done: false },
    ],
    userProperties: {
      Visibility: { type: 'string', value: 'Workspace only' },
    },
    properties: { ...resourcesFolder.filter },
  })

  const shared = await context.createPage({
    title: 'Shared resources',
    icon: '🌐',
    intro: `<p>This page lives in a folder shared with <strong>anyone who has the link</strong>. The ${reference(privateNotes.id, '🔒 Private notes')} page in the same folder is blocked for public access, so guests see it as <em>Redacted</em>.</p>`,
    checklist: [
      { label: 'Open this page through its public link', done: false },
      { label: 'Compare it with Private notes as a guest', done: false },
    ],
    userProperties: {
      Visibility: { type: 'string', value: 'Anyone with the link' },
    },
    properties: { ...resourcesFolder.filter },
  })

  const welcome = await context.createPage({
    title: 'Welcome to planrs',
    icon: '👋',
    introHeading: 'Welcome to the planrs demo',
    intro: `<p>This workspace shows the full page model: generic sections, live views, typed properties, references, offline editing, and ReBAC sharing. Start with the ${reference(tour.id, '🧭 Feature tour')} or open the ${reference(project.id, '📚 Project hub')}.</p><p>The Project hub is currently ${reference(project.id, 'Active', { property: 'Status' })} and its checklist is a live view of the ${reference(launch.id, '🚀 Launch checklist')}.</p>`,
    extraText: [
      {
        heading: 'Try these features',
        value: `<ul><li>Type <code>/</code> in a new block to add a heading, a checklist, or a table.</li><li>Type <code>@</code> to mention a teammate, or <code>@me</code> to tag yourself.</li><li>Select text to format it or insert a link.</li><li>Toggle a checklist item and watch the linked view update.</li><li>Open the ${reference(tracker.id, '📊 Release tracker')} to see table cells linking properties from different documents.</li><li>Open the ${reference(shared.id, '🌐 Shared resources')} page through its public link.</li><li>Compare it with ${reference(privateNotes.id, '🔒 Private notes')} while signed out.</li></ul>`,
      },
      {
        heading: 'Sharing model',
        value:
          '<p>The <strong>Resources</strong> folder is shared with anyone who has the link. <strong>Private notes</strong> overrides that with a blocked public relation. Everything else is workspace-only. Access checks run in the WASM ReBAC core offline and on the server online.</p>',
      },
    ],
    checklist: [
      { label: 'Open the Feature tour from the sidebar', done: false },
      { label: 'Toggle a checklist item', done: false },
      { label: 'Open the Related page property', done: false },
      { label: 'Insert a reference with #', done: false },
      { label: 'Select text to format it', done: true },
    ],
    userProperties: {
      'Related page': { type: 'reference', value: { $ref: project.id } },
      Status: { type: 'string', value: 'Ready' },
      Docs: { type: 'url', value: docsUrl },
      Release: { type: 'date', value: '2026-12-15' },
      Priority: { type: 'integer', value: 1 },
      Tags: {
        type: 'list',
        item_type: 'string',
        value: ['CRDT', 'offline', 'ReBAC'],
      },
      Owner: context.userId
        ? { type: 'user', value: { $user: context.userId } }
        : { type: 'string', value: owner },
      Visibility: { type: 'string', value: 'Workspace members' },
    },
    properties: { ...workspaceFolder.filter },
  })

  const publicLink = `${location.origin}${location.pathname}#/p/${shared.id}`
  try {
    await context.setPageUserProperties(shared.id, {
      'Public link': { type: 'url', value: publicLink },
    })
    await context.setPageUserProperties(welcome.id, {
      'Public demo': { type: 'url', value: publicLink },
    })
  } catch (error) {
    warnings.push(`Demo link properties were not seeded: ${errorMessage(error)}`)
  }

  if (context.isAdmin) {
    try {
      const folderKey = tryFolderKey(resourcesFolder.filter.folder)
      if (folderKey) {
        await context.setRelation('*', 'folder', folderKey, 'viewer')
      }
      await context.setRelation('*', 'document', privateNotes.id, 'blocked')
    } catch (error) {
      warnings.push(`Sharing demo access was not seeded: ${errorMessage(error)}`)
    }
  }

  return {
    welcomePageId: welcome.id,
    workspaceFolderId: workspaceFolder.id,
    warnings,
  }
}
