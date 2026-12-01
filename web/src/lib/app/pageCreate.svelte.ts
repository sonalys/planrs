import { tick } from 'svelte'
import {
  withPageSocket,
  writeTemplatePageBlocks,
  writeTemplateProperties,
} from '@/lib/api/documentSockets'
import type { DocumentSocket } from '@/lib/api/socket'
import { errorText, type WasmCrdtDocument } from '@/lib/api/wasm'
import {
  firstFolderWithFilter,
  type ResolvedFolder,
} from '@/lib/models/folders'
import { newSectionId } from '@/lib/models/ids'
import { pageNameWithIcon } from '@/lib/models/pageModel'
import type {
  DocumentSummary,
  PageSectionEntry,
  PageTemplateOptions,
  ReferenceAnnotation,
  SectionType,
} from '@/lib/models/types'
import { canCreateFolderKey } from './access.svelte'
import { workspace } from './connection.svelte'
import { documentsState, PAGE_CONTENT_TYPE } from './documents.svelte'
import { layoutState } from './layout.svelte'
import { createChecklistDocument } from './linkedChecklist.svelte'
import { noticesState, showNotice } from './notices.svelte'
import { selectPageTitleText } from './pageSections.svelte'
import { pushRoute, routingState, selectPage } from './routing.svelte'
import { resolvePageTree, workspaceIndexState } from './workspaceIndex.svelte'
import {
  expandSidebarFolderPath,
  workspaceTreeState,
} from './workspaceTree.svelte'

export const PAGE_TEMPLATE_SECTIONS: Record<string, SectionType> = {
  checklist: 'array',
  scratch: 'string',
}

class PageCreateState {
  creatingPage = $state(false)
}

export const pageCreateState = new PageCreateState()

function definePageTemplate(
  document: WasmCrdtDocument,
  pageSocket: DocumentSocket,
): void {
  const update = document.defineShape(
    'page',
    JSON.stringify(PAGE_TEMPLATE_SECTIONS),
  )
  if (update.length > 0) pageSocket.sendUpdate(update)
}

export function writeTemplateSection(
  document: WasmCrdtDocument,
  pageSocket: DocumentSocket,
  section: string,
  value: unknown,
): void {
  const update = document.setSection(section, JSON.stringify(value))
  if (update.length > 0) pageSocket.sendUpdate(update)
}

async function createTemplatePage(
  options: PageTemplateOptions,
): Promise<DocumentSummary> {
  const page = await workspace.createDocument({
    ...(options.properties ?? {}),
    content_type: PAGE_CONTENT_TYPE,
  })
  const name = pageNameWithIcon(options.title, options.icon)
  const pageSections: PageSectionEntry[] = []
  if (options.introHeading) {
    const level = options.introHeadingLevel ?? 2
    pageSections.push({
      id: newSectionId(),
      type: 'text',
      value: `<h${level}>${options.introHeading}</h${level}>`,
    })
  }
  pageSections.push({
    id: newSectionId(),
    type: 'text',
    value: options.intro,
  })
  for (const section of options.extraText ?? []) {
    if (section.heading) {
      const level = section.level ?? 2
      pageSections.push({
        id: newSectionId(),
        type: 'text',
        value: `<h${level}>${section.heading}</h${level}>`,
      })
    }
    pageSections.push({
      id: newSectionId(),
      type: 'text',
      value: section.value,
    })
  }
  if (options.table) {
    if (options.tableHeading) {
      const level = options.tableHeadingLevel ?? 2
      pageSections.push({
        id: newSectionId(),
        type: 'text',
        value: `<h${level}>${options.tableHeading}</h${level}>`,
      })
    }
    pageSections.push({
      id: newSectionId(),
      type: 'table',
      table: options.table,
    })
  }
  if (options.includeChecklist !== false) {
    pageSections.push(
      options.linkedChecklist
        ? { id: newSectionId(), type: 'view' }
        : { id: newSectionId(), type: 'checklist' },
    )
  }
  await withPageSocket(page.id, async (document, pageSocket) => {
    definePageTemplate(document, pageSocket)
    writeTemplateProperties(document, pageSocket, {
      title: name,
      ...(options.userProperties ?? {}),
    })
    writeTemplatePageBlocks(document, pageSocket, pageSections)
    if (options.includeChecklist === false) return
    if (options.linkedChecklist) {
      writeTemplateSection(document, pageSocket, 'checklist', [
        {
          $ref: options.linkedChecklist.id,
          section: options.linkedChecklist.section,
        },
      ])
    } else {
      const checklist: ReferenceAnnotation[] = []
      for (const entry of options.checklist) {
        checklist.push(
          await createChecklistDocument(entry.label, entry.done, page.id),
        )
      }
      writeTemplateSection(document, pageSocket, 'checklist', checklist)
    }
  })
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [page.id]: name || '📄 Untitled',
  }
  return page
}

export async function newPage(targetFolder?: ResolvedFolder): Promise<void> {
  if (pageCreateState.creatingPage) return
  const folder =
    targetFolder ??
    workspaceTreeState.selectedFolder ??
    firstFolderWithFilter(workspaceIndexState.pageTree)
  if (!folder) {
    noticesState.editorError = 'The page index has no folder with a filter'
    return
  }
  if (!canCreateFolderKey(folder.filter.folder)) {
    noticesState.editorError = `You do not have permission to create pages in ${folder.name}.`
    return
  }
  expandSidebarFolderPath(folder.id)
  pageCreateState.creatingPage = true
  noticesState.editorError = ''
  try {
    const page = await createTemplatePage({
      title: 'Untitled',
      icon: '📄',
      intro: '',
      checklist: [],
      includeChecklist: false,
      properties: { ...folder.filter },
    })
    await resolvePageTree(true)
    routingState.selectedFolderId = folder.id
    await selectPage(page.id)
    pushRoute(page.id, folder.id)
    layoutState.mobileSidebarOpen = false
    showNotice(`Page created in ${folder.name}.`)
    await tick()
    selectPageTitleText()
  } catch (error) {
    noticesState.editorError = errorText(error)
  } finally {
    pageCreateState.creatingPage = false
  }
}
