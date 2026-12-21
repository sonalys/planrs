import { tick } from 'svelte'
import {
  withPageSocket,
  writeTemplatePageBlocks,
  writeTemplateProperties,
} from '@/lib/api/documentSockets'
import { declareFromRow } from '@/lib/api/pageDeclaration'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  errorText,
  readsPropertiesById,
  setPropertySchemaContext,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import { effectiveSchemaVersionFor } from '@/lib/models/workspace/propertySchemas'
import { propertySchemasState } from './propertySchemas.svelte'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  firstFolderWithFilter,
  flattenFolders,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import { type DocumentId, newSectionId } from '@/lib/models/ids'
import type {
  DocumentSummary,
  PageSectionEntry,
  PageTemplateOptions,
} from '@/lib/models/types'
import { canCreateFolderKey } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  PAGE_CONTENT_TYPE,
} from '@/lib/app/core/documents.svelte'
import { setMobileSidebarOpen } from '@/lib/app/core/layout.svelte'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import { selectPageTitleText } from '@/lib/app/page/pageSections.svelte'
import {
  pushRoute,
  routingState,
  selectPage,
} from '@/lib/app/core/routing.svelte'
import { resolvePageTree, workspaceIndexState } from './workspaceIndex.svelte'
import {
  expandSidebarFolderPath,
  workspaceTreeState,
} from './workspaceTree.svelte'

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

export async function initializeFolderPage(
  pageId: DocumentId,
  folder: ResolvedFolder,
  title: string,
  sections: PageSectionEntry[],
): Promise<void> {
  const name = title.trim() || 'Untitled'
  await withPageSocket(pageId, (document, pageSocket) => {
    if (!readsPropertiesById(document)) {
      declareFromRow(document, pageId, PAGE_CONTENT_TYPE)
    }
    const folderKey =
      typeof folder.filter.folder === 'string' ? folder.filter.folder.trim() : ''
    if (folderKey !== '') {
      setPropertySchemaContext(
        document,
        folderKey,
        effectiveSchemaVersionFor(folderKey, propertySchemasState.records),
      )
    }
    definePageTemplate(document, pageSocket)
    writeTemplateProperties(document, pageSocket, pageId, { title: name })
    writeTemplatePageBlocks(document, pageSocket, sections)
  })
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [pageId]: name,
  }
}

async function createTemplatePage(
  options: PageTemplateOptions,
): Promise<DocumentSummary> {
  const page = await workspace.createDocument({
    ...(options.properties ?? {}),
    content_type: PAGE_CONTENT_TYPE,
  })
  const name = options.title.trim() || 'Untitled'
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
  await withPageSocket(page.id, (document, pageSocket) => {
    if (!readsPropertiesById(document)) {
      declareFromRow(document, page.id, PAGE_CONTENT_TYPE)
    }
    const folderKey =
      typeof options.properties?.folder === 'string'
        ? options.properties.folder.trim()
        : ''
    if (folderKey !== '') {
      setPropertySchemaContext(
        document,
        folderKey,
        effectiveSchemaVersionFor(folderKey, propertySchemasState.records),
      )
    }
    definePageTemplate(document, pageSocket)
    writeTemplateProperties(document, pageSocket, page.id, {
      title: name,
      ...(options.userProperties ?? {}),
    })
    writeTemplatePageBlocks(document, pageSocket, pageSections)
  })
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [page.id]: name,
  }
  return page
}

export function resolveDefaultWritableFolder(): ResolvedFolder | null {
  const selected = workspaceTreeState.selectedFolder
  if (
    selected &&
    !isCollectionNode(selected) &&
    Object.keys(selected.filter).length > 0 &&
    canCreateFolderKey(selected.filter.folder)
  ) {
    return selected
  }
  for (const folder of flattenFolders(workspaceIndexState.pageTree)) {
    if (
      !isCollectionNode(folder) &&
      Object.keys(folder.filter).length > 0 &&
      canCreateFolderKey(folder.filter.folder)
    ) {
      return folder
    }
  }
  return null
}

export function canCreateWorkspacePage(): boolean {
  return (
    authState.session !== null &&
    !pageCreateState.creatingPage &&
    resolveDefaultWritableFolder() !== null
  )
}

export async function newPage(targetFolder?: ResolvedFolder): Promise<void> {
  if (pageCreateState.creatingPage) return
  const folder =
    targetFolder ??
    resolveDefaultWritableFolder() ??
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
      title: '📄 Untitled',
      intro: '',
      properties: { ...folder.filter },
    })
    await resolvePageTree(true)
    routingState.selectedFolderId = folder.id
    await selectPage(page.id)
    pushRoute(page.id, folder.id)
    setMobileSidebarOpen(false)
    showNotice(`Page created in ${folder.name}.`)
    await tick()
    selectPageTitleText()
  } catch (error) {
    noticesState.editorError = errorText(error)
  } finally {
    pageCreateState.creatingPage = false
  }
}
