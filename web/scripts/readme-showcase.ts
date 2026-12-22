import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  declarePage,
  initWasmSync,
  pagesById,
  parseSnapshot,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { addFolders, placePages } from '@/lib/collab/indexDocument'
import { objectRefStoredValue } from '@/lib/models/canvas/canvas'
import {
  INDEX_CONTENT_TYPE,
  PAGE_CONTENT_TYPE,
  PAGE_TEMPLATE_SECTIONS,
} from '@/lib/models/documentShapes'
import {
  type DocumentId,
  type FolderKey,
  groupSubject,
  newCanvasObjectId,
  newColumnId,
  newDocumentId,
  newMapObjectId,
  newRowId,
  newSectionId,
  type UserId,
  uuidv7,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { POLL_OPTION_BLOCK_TYPE, pollVoteFieldKey } from '@/lib/models/page/poll'
import type { PropertyType } from '@/lib/models/page/properties'
import {
  type FolderBlock,
  newFolderBlock,
} from '@/lib/models/workspace/indexTree'
import { DEFAULT_SESSION_COOKIE_NAME } from './devSessionCookie'

const SHOWCASE_USER = 'clara'
const SHOWCASE_PASSWORD = 'ShowcasePass123!_clara'
const TRIP_TITLE = '🇵🇹 Lisbon Trip'
const MAP_TITLE = '🗺️ Lisbon City Map'
const REMODEL_TITLE = '🎨 Kitchen Remodel'
const CHORES_TITLE = '🏡 Weekly Home Chores'

interface CliOptions {
  url: string
  cookies: string
  cookieName: string
  themePath: string
}

function parseArgs(argv: readonly string[]): CliOptions {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = argv[i + 1]
    if (!flag?.startsWith('--') || next === undefined) {
      throw new Error(`Invalid argument: ${flag ?? ''}`)
    }
    values.set(flag.slice(2), next)
    i += 1
  }
  const url = values.get('url')
  const cookies = values.get('cookies')
  if (!url || !cookies) {
    throw new Error('Required flags: --url <url> --cookies <cookie-jar>')
  }
  return {
    url,
    cookies,
    cookieName: values.get('cookie-name') || DEFAULT_SESSION_COOKIE_NAME,
    themePath:
      values.get('theme') || resolve('../themes/apple-glass/theme.json'),
  }
}

function readCookie(path: string, cookieName: string): string {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const fields = line.split('\t')
    if (fields[5] === cookieName && fields[6]) return fields[6]
  }
  throw new Error(`Missing cookie ${cookieName} in ${path}`)
}

function str(value: string) {
  return { type: 'string', value }
}
function num(value: number) {
  return { type: 'float', value }
}
function int(value: number) {
  return { type: 'integer', value }
}
function bool(value: boolean) {
  return { type: 'boolean', value }
}
function dateVal(value: string) {
  return { type: 'date', value }
}
function refVal(id: DocumentId) {
  return { type: 'reference', value: { $ref: id } }
}
function coordsVal(lat: number, lng: number) {
  return { type: 'coordinates', value: { lat, lng } }
}
function strList(value: string[]) {
  return { type: 'list', item_type: 'string', value }
}
function refHtml(id: DocumentId, label: string): string {
  return `<span data-doc-ref="${id}" data-doc-property="title" class="document-reference">${label}</span>`
}
function mentionHtml(id: UserId, label: string): string {
  return `<span data-user-id="${id}" class="user-mention">@${label}</span>`
}

interface PageOperation {
  id: DocumentId
  properties: Record<string, unknown>
  update: Uint8Array
}

function buildPageOp(spec: {
  id: DocumentId
  folder: string
  title: string
  width?: 'thin' | 'wide' | 'full'
  properties?: Record<string, unknown>
  blocks: Array<Record<string, unknown>>
  inside?: Array<{ block: Record<string, unknown>; parent: string }>
}): PageOperation {
  const doc = new WasmCrdtDocument()
  try {
    if (pagesById()) declarePage(doc, spec.id)
    doc.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    writePageProperty(doc, spec.id, 'title', spec.title)
    for (const [k, v] of Object.entries(spec.properties ?? {})) {
      writePageProperty(doc, spec.id, k, v)
    }
    doc.setPageBlocks(JSON.stringify(spec.blocks))
    if (spec.inside && spec.inside.length > 0) {
      doc.addBlocks(JSON.stringify(spec.inside))
    }
    return {
      id: spec.id,
      properties: {
        content_type: PAGE_CONTENT_TYPE,
        folder: spec.folder,
        ...(spec.width ? { width: spec.width } : {}),
      },
      update: doc.encodeState(),
    }
  } finally {
    doc.free()
  }
}

function makeTable(
  columns: Array<{ key: string; name: string; type: PropertyType }>,
  rows: Array<Record<string, unknown>>,
  tableId: string = newSectionId(),
) {
  const inside: Array<{ block: Record<string, unknown>; parent: string }> = []
  const colIds = new Map<string, string>()
  for (const col of columns) {
    const cid = newColumnId()
    colIds.set(col.key, cid)
    inside.push({
      block: { id: cid, type: 'column', name: col.name, columnType: col.type },
      parent: tableId,
    })
  }
  for (const row of rows) {
    const cells: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(row)) {
      const cid = colIds.get(k)
      if (cid && v !== undefined) cells[cid] = v
    }
    inside.push({
      block: { id: newRowId(), type: 'row', ...cells },
      parent: tableId,
    })
  }
  return {
    block: { id: tableId, type: 'table' },
    inside,
  }
}

function makeChecklist(
  items: Array<[string, boolean]>,
  checklistId: string = newSectionId(),
) {
  const inside = items.map(([label, checked]) => ({
    block: { id: newSectionId(), type: 'entry', label, checked },
    parent: checklistId,
  }))
  return {
    block: { id: checklistId, type: 'checklist' },
    inside,
  }
}

function makeRecurringTaskBlock(
  input: {
    title: string
    schedule: { every_minutes?: number; cron?: string; time_zone?: string }
    scheduleMode: 'fixed' | 'after_completion'
    rotationMode: 'unassigned' | 'rotate' | 'random'
    assignees: UserId[]
    rotateAfter: number
    nextDueAt?: string
  },
  nowMs: number,
) {
  const id = newSectionId()
  return {
    id,
    block: {
      id,
      type: 'recurring_task',
      title: input.title,
      schedule: input.schedule,
      scheduleMode: input.scheduleMode,
      rotationMode: input.rotationMode,
      assignees: input.assignees,
      rotateAfter: input.rotateAfter,
      rotationSeed: 42,
      createdAt: new Date(nowMs).toISOString(),
      ...(input.nextDueAt
        ? { nextDueAt: input.nextDueAt, nextDueCount: 1 }
        : {}),
    },
  }
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const wasmPath = new URL('../src/wasm/planrs_bg.wasm', import.meta.url)
  if (!existsSync(wasmPath)) {
    throw new Error('WASM bindings missing; run bun run --cwd web build:wasm')
  }
  initWasmSync(readFileSync(wasmPath))

  let sessionCookie = readCookie(options.cookies, options.cookieName)

  async function graphql<T>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await fetch(new URL('api/graphql', options.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${options.cookieName}=${sessionCookie}`,
      },
      body: JSON.stringify({ query, variables }),
    })
    const payload = (await res.json()) as {
      data?: T
      errors?: Array<{ message?: string }>
    }
    if (!res.ok || payload.errors?.length || !payload.data) {
      throw new Error(
        payload.errors?.[0]?.message || `GraphQL error (${res.status})`,
      )
    }
    return payload.data
  }

  async function loginToken(
    username: string,
    password: string,
  ): Promise<string> {
    const res = await fetch(new URL('api/login', options.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    if (!res.ok) throw new Error(`Login failed for ${username} (${res.status})`)
    const prefix = `${options.cookieName}=`
    const setCookie = res.headers
      .getSetCookie()
      .find((entry) => entry.startsWith(prefix))
    const token = setCookie?.slice(prefix.length).split(';')[0]
    if (!token) throw new Error(`No session cookie returned for ${username}`)
    return token
  }

  async function loginAs(username: string, password: string): Promise<string> {
    const token = await loginToken(username, password)
    sessionCookie = token
    return token
  }

  async function setUserProfile(
    user: { id: UserId; username: string },
    password: string,
    profile: { firstName: string; lastName: string; avatarFile: string },
  ): Promise<void> {
    await graphql(
      `mutation UpdateUser($id: String!, $firstName: String, $lastName: String) {
        updateUser(id: $id, firstName: $firstName, lastName: $lastName) {
          id firstName lastName
        }
      }`,
      {
        id: user.id,
        firstName: profile.firstName,
        lastName: profile.lastName,
      },
    )
    const token = await loginToken(user.username, password)
    const avatarPath = new URL(
      `./readme-avatars/${profile.avatarFile}`,
      import.meta.url,
    )
    const avatarBytes = readFileSync(avatarPath)
    const res = await fetch(new URL('api/me/avatar', options.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'image/jpeg',
        Cookie: `${options.cookieName}=${token}`,
      },
      body: avatarBytes,
    })
    if (!res.ok) {
      throw new Error(
        `Avatar upload failed for ${user.username} (${res.status})`,
      )
    }
  }

  async function ensureGroup(name: string): Promise<void> {
    try {
      await graphql(
        `mutation CreateGroup($name: String!) { createGroup(name: $name) { name } }`,
        { name },
      )
    } catch (err) {
      if (!String(err).toLowerCase().includes('exist')) throw err
    }
  }

  async function ensureUser(
    username: string,
    password: string,
    groups: string[],
  ): Promise<{ id: UserId; username: string }> {
    const existing = await graphql<{
      users: Array<{ id: string; username: string }>
    }>(`query Users { users { id username } }`)
    const hit = existing.users.find(
      (u) => u.username.toLowerCase() === username.toLowerCase(),
    )
    if (hit) return { id: hit.id as UserId, username: hit.username }
    const created = await graphql<{
      createUser: { id: string; username: string }
    }>(
      `mutation CreateUser($username: String!, $password: String!, $groups: [String!]) {
        createUser(username: $username, password: $password, groups: $groups) {
          id username
        }
      }`,
      { username, password, groups },
    )
    return {
      id: created.createUser.id as UserId,
      username: created.createUser.username,
    }
  }

  async function ensureAppleGlassTheme(): Promise<string> {
    const existing = await graphql<{ adminThemes: string }>(
      `query AdminThemes { adminThemes }`,
    )
    const parsed = JSON.parse(existing.adminThemes) as {
      installations?: Array<{ id: string; manifest?: { id?: string } }>
    }
    const found = parsed.installations?.find(
      (entry) => entry.manifest?.id === 'planrs-examples.apple-glass',
    )
    if (found) return found.id
    const manifest = JSON.parse(
      readFileSync(options.themePath, 'utf8'),
    ) as unknown
    const res = await graphql<{ installTheme: string }>(
      `mutation InstallTheme($inputJson: String!) {
        installTheme(inputJson: $inputJson)
      }`,
      {
        inputJson: JSON.stringify({
          manifest,
          enabled: true,
          is_workspace_default: false,
        }),
      },
    )
    return (JSON.parse(res.installTheme) as { id: string }).id
  }

  async function loadFirstBlockOfType(
    docId: string,
    blockType: string,
  ): Promise<string | null> {
    const data = await graphql<{
      documentEvents: { items: Array<{ updateBase64: string }> }
    }>(
      `query DocumentEvents($id: String!) {
        documentEvents(id: $id, limit: 100) {
          items { updateBase64 }
        }
      }`,
      { id: docId },
    )
    const doc = new WasmCrdtDocument()
    try {
      for (const item of [...data.documentEvents.items].reverse()) {
        doc.applyUpdate(Buffer.from(item.updateBase64, 'base64'))
      }
      const blocks = parseSnapshot(doc).blocks ?? []
      return blocks.find((b) => b.type === blockType)?.id ?? null
    } finally {
      doc.free()
    }
  }

  await ensureGroup('travelers')
  await ensureGroup('household')

  const clara = await ensureUser(SHOWCASE_USER, SHOWCASE_PASSWORD, [
    'admin',
    'member',
    'travelers',
    'household',
  ])
  const maya = await ensureUser('maya', 'ShowcasePass123!_maya', [
    'member',
    'travelers',
    'household',
  ])
  const lucas = await ensureUser('lucas', 'ShowcasePass123!_lucas', [
    'member',
    'travelers',
    'household',
  ])
  const sofia = await ensureUser('sofia', 'ShowcasePass123!_sofia', [
    'member',
    'travelers',
  ])

  await setUserProfile(clara, SHOWCASE_PASSWORD, {
    firstName: 'Clara',
    lastName: 'Silva',
    avatarFile: 'clara.jpg',
  })
  await setUserProfile(maya, 'ShowcasePass123!_maya', {
    firstName: 'Maya',
    lastName: 'Chen',
    avatarFile: 'maya.jpg',
  })
  await setUserProfile(lucas, 'ShowcasePass123!_lucas', {
    firstName: 'Lucas',
    lastName: 'Weber',
    avatarFile: 'lucas.jpg',
  })
  await setUserProfile(sofia, 'ShowcasePass123!_sofia', {
    firstName: 'Sofia',
    lastName: 'Rossi',
    avatarFile: 'sofia.jpg',
  })

  const appleGlassId = await ensureAppleGlassTheme()
  const claraCookie = await loginAs(SHOWCASE_USER, SHOWCASE_PASSWORD)

  const existingPages = await graphql<{
    documents: { items: Array<{ id: string; properties: string }> }
  }>(
    `query Pages($filterJson: String) {
      documents(filterJson: $filterJson, limit: 100) {
        items { id properties }
      }
    }`,
    { filterJson: JSON.stringify({ content_type: PAGE_CONTENT_TYPE }) },
  )

  const pageIdByTitle = new Map<string, string>()
  for (const item of existingPages.documents.items) {
    try {
      const props = JSON.parse(item.properties) as { title?: unknown }
      if (typeof props.title === 'string') {
        pageIdByTitle.set(props.title, item.id)
      }
    } catch {}
  }

  const existingTrip = pageIdByTitle.get(TRIP_TITLE)
  const existingMap = pageIdByTitle.get(MAP_TITLE)
  const existingRemodel = pageIdByTitle.get(REMODEL_TITLE)
  const existingChores = pageIdByTitle.get(CHORES_TITLE)

  if (existingTrip && existingMap && existingRemodel && existingChores) {
    const mapBlockId = (await loadFirstBlockOfType(existingMap, 'map')) ?? ''
    const canvasBlockId =
      (await loadFirstBlockOfType(existingRemodel, 'canvas')) ?? ''

    console.log(
      JSON.stringify(
        {
          url: options.url,
          cookieName: options.cookieName,
          cookie: claraCookie,
          appleGlassId,
          mapBlockId,
          canvasBlockId,
          routes: {
            trip: `/p/${existingTrip}`,
            map: `/p/${existingMap}`,
            remodel: `/p/${existingRemodel}`,
            chores: `/p/${existingChores}`,
            shareGraph: `/p/${existingTrip}/share/graph`,
          },
        },
        null,
        2,
      ),
    )
    return
  }

  const nowMs = Date.now()
  const dayMs = 86_400_000
  const tripDay1 = new Date(nowMs + 14 * dayMs)
  const tripDay2 = new Date(nowMs + 15 * dayMs)
  const tripDay3 = new Date(nowMs + 16 * dayMs)
  const pollDeadline = new Date(nowMs + 9 * dayMs)
  pollDeadline.setUTCHours(19, 0, 0, 0)

  const indexDoc = new WasmCrdtDocument()
  const rootFolder: FolderBlock = {
    id: uuidv7(),
    type: 'folder',
    name: '🏠 Workspace',
    filter: { folder: WORKSPACE_FOLDER_KEY },
  }
  const tripsFolder = newFolderBlock(rootFolder.filter, '✈️ Trips')
  const homeFolder = newFolderBlock(rootFolder.filter, '🏡 Home')
  const projectsFolder = newFolderBlock(rootFolder.filter, '✨ Projects')
  addFolders(indexDoc, [
    { block: rootFolder, parent: null },
    { block: tripsFolder, parent: rootFolder.id },
    { block: homeFolder, parent: rootFolder.id },
    { block: projectsFolder, parent: rootFolder.id },
  ])
  indexDoc.setProperty('title', JSON.stringify('planrs'))

  const tripsKey = tripsFolder.filter.folder as FolderKey
  const homeKey = homeFolder.filter.folder as FolderKey
  const projectsKey = projectsFolder.filter.folder as FolderKey

  const indexId = newDocumentId()
  const tripId = newDocumentId()
  const mapId = newDocumentId()
  const packingId = newDocumentId()
  const passportsId = newDocumentId()
  const remodelId = newDocumentId()
  const choresId = newDocumentId()
  const suppliesId = newDocumentId()
  const gardenId = newDocumentId()
  const readingId = newDocumentId()

  placePages(
    indexDoc,
    [
      passportsId,
      tripId,
      mapId,
      packingId,
      choresId,
      remodelId,
      suppliesId,
      gardenId,
      readingId,
    ],
    null,
  )
  const indexUpdate = indexDoc.encodeState()
  indexDoc.free()

  const suppliesChecklistId = newSectionId()

  const ops: PageOperation[] = [
    {
      id: indexId,
      properties: { content_type: INDEX_CONTENT_TYPE },
      update: indexUpdate,
    },
  ]

  const packingList = makeChecklist([
    ['EU power adapters and battery pack', true],
    ['Offline transit map downloaded', true],
    ['Light rain jackets for coastal wind', false],
    ['Travel coffee grinder', false],
  ])
  ops.push(
    buildPageOp({
      id: packingId,
      folder: tripsKey,
      title: '🎒 Packing List',
      width: 'wide',
      properties: {
        Status: str('In progress'),
        Trip: refVal(tripId),
      },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value: `<p>Shared packing list for ${refHtml(tripId, TRIP_TITLE)}.</p>`,
        },
        packingList.block,
      ],
      inside: packingList.inside,
    }),
  )

  const suppliesList = makeChecklist(
    [
      ['Espresso beans and oat milk', true],
      ['Dishwasher tablets', true],
      ['Olive oil and flaky sea salt', false],
      ['Fresh basil for the balcony', false],
    ],
    suppliesChecklistId,
  )
  ops.push(
    buildPageOp({
      id: suppliesId,
      folder: homeKey,
      title: '🛒 Pantry & Supplies',
      width: 'wide',
      properties: {
        Store: str('Local market'),
      },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value: '<p>Shared household groceries and restock items for the week.</p>',
        },
        suppliesList.block,
      ],
      inside: suppliesList.inside,
    }),
  )

  ops.push(
    buildPageOp({
      id: passportsId,
      folder: WORKSPACE_FOLDER_KEY,
      title: '🔐 Flights & Passports',
      properties: { Visibility: str('Private') },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value:
            '<p>Booking codes, insurance policy numbers, and emergency contacts.</p>',
        },
      ],
    }),
  )

  const tripTable = makeTable(
    [
      { key: 'plan', name: 'Plan', type: 'string' },
      { key: 'day', name: 'Date', type: 'date' },
      { key: 'status', name: 'Status', type: 'string' },
      { key: 'forecast', name: 'Forecast', type: 'string' },
      { key: 'notes', name: 'Notes', type: 'string' },
    ],
    [
      {
        plan: str('Alfama Terrace Loft'),
        day: dateVal(formatUtcDate(tripDay1)),
        forecast: str('☀️ Clear sky · 17°/11°'),
        status: str('Confirmed'),
        notes: str('Check-in 15:00 · Keybox'),
      },
      {
        plan: str('Tram 28 & Sintra Train'),
        day: dateVal(formatUtcDate(tripDay2)),
        forecast: str('⛅ Partly cloudy · 16°/10°'),
        status: str('Booked'),
        notes: str('Rossio 09:10 · Layers'),
      },
      {
        plan: str('Time Out Market'),
        day: dateVal(formatUtcDate(tripDay3)),
        forecast: str('🌦️ Light showers · 15°/11°'),
        status: str('Reserved'),
        notes: str('Cais do Sodré · 19:30'),
      },
    ],
  )
  const tripChecklist = makeChecklist([
    ['Book airport van to Alfama', true],
    ['Pin stops on the city map', true],
    ['Confirm Sunday brunch in Príncipe Real', false],
    ['Save boarding passes offline', false],
  ])
  const pollId = newSectionId()

  ops.push(
    buildPageOp({
      id: tripId,
      folder: tripsKey,
      title: TRIP_TITLE,
      width: 'wide',
      properties: {
        Status: str('Booked'),
        Departure: dateVal(formatUtcDate(tripDay1)),
        Budget: num(1840),
        'Per person': num(460),
        Confirmed: bool(true),
        Tags: strList(['Portugal', '4 days']),
        Location: coordsVal(38.7139, -9.1394),
      },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value: `<p>Four days in Lisbon with ${mentionHtml(maya.id, 'Maya Chen')}, ${mentionHtml(lucas.id, 'Lucas Weber')}, and ${mentionHtml(sofia.id, 'Sofia Rossi')}. Stops live on ${refHtml(mapId, MAP_TITLE)}; forecast updated by the Weather plugin.</p>`,
        },
        tripTable.block,
        {
          id: pollId,
          type: 'poll',
          poll: {
            question: 'Where should we eat Friday night?',
            multiple: false,
            deadline: pollDeadline.toISOString(),
          },
        },
        { id: newSectionId(), type: 'text', value: '<h2>Before we fly</h2>' },
        tripChecklist.block,
      ],
      inside: [
        ...tripTable.inside,
        ...tripChecklist.inside,
        {
          block: {
            id: newSectionId(),
            type: POLL_OPTION_BLOCK_TYPE,
            label: 'Cervejaria Ramiro (garlic prawns & clams)',
            [pollVoteFieldKey(clara.id)]: true,
            [pollVoteFieldKey(maya.id)]: true,
          },
          parent: pollId,
        },
        {
          block: {
            id: newSectionId(),
            type: POLL_OPTION_BLOCK_TYPE,
            label: 'Taberna da Rua das Flores (petiscos)',
            [pollVoteFieldKey(lucas.id)]: true,
          },
          parent: pollId,
        },
        {
          block: {
            id: newSectionId(),
            type: POLL_OPTION_BLOCK_TYPE,
            label: 'Sunset picnic at Miradouro da Graça',
            [pollVoteFieldKey(sofia.id)]: true,
          },
          parent: pollId,
        },
      ],
    }),
  )

  const mapBlockId = newSectionId()
  const pinAlfama = newMapObjectId()
  const pinCastelo = newMapObjectId()
  const pinPrincipe = newMapObjectId()
  const pinMarket = newMapObjectId()
  const pinLx = newMapObjectId()
  const pinBelem = newMapObjectId()

  ops.push(
    buildPageOp({
      id: mapId,
      folder: tripsKey,
      title: MAP_TITLE,
      width: 'full',
      properties: {
        Trip: refVal(tripId),
        City: str('Lisbon, Portugal'),
      },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value: `<p>Walking stops and tram links for ${refHtml(tripId, TRIP_TITLE)}.</p>`,
        },
        {
          id: mapBlockId,
          type: 'map',
          height: 560,
          basemap: 'detailed',
          mapTheme: 'light',
          pinLabels: true,
          scale: 'metric',
          buildings3d: true,
        },
      ],
      inside: [
        {
          block: {
            id: pinAlfama,
            type: 'map_object',
            kind: str('pin'),
            name: str('Alfama Loft'),
            coordinates: coordsVal(38.7115, -9.1235),
            icon: str('home'),
            color: str('blue'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: pinCastelo,
            type: 'map_object',
            kind: str('pin'),
            name: str('Castelo de São Jorge'),
            coordinates: coordsVal(38.7172, -9.1338),
            icon: str('camera'),
            color: str('orange'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: pinPrincipe,
            type: 'map_object',
            kind: str('pin'),
            name: str('Príncipe Real'),
            coordinates: coordsVal(38.7182, -9.1575),
            icon: str('coffee'),
            color: str('teal'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: pinMarket,
            type: 'map_object',
            kind: str('pin'),
            name: str('Time Out Market'),
            coordinates: coordsVal(38.7068, -9.1462),
            icon: str('utensils'),
            color: str('red'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: pinLx,
            type: 'map_object',
            kind: str('pin'),
            name: str('LX Factory'),
            coordinates: coordsVal(38.7034, -9.1785),
            icon: str('shop'),
            color: str('purple'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: pinBelem,
            type: 'map_object',
            kind: str('pin'),
            name: str('Pastéis de Belém'),
            coordinates: coordsVal(38.6976, -9.2032),
            icon: str('star'),
            color: str('yellow'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: newMapObjectId(),
            type: 'map_object',
            kind: str('link'),
            start: pinAlfama,
            end: pinCastelo,
            name: str(''),
            color: str('blue'),
            stroke_style: str('dashed'),
            arrow: str('end'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: newMapObjectId(),
            type: 'map_object',
            kind: str('link'),
            start: pinCastelo,
            end: pinPrincipe,
            name: str('Tram 28'),
            color: str('orange'),
            stroke_style: str('solid'),
            arrow: str('end'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: newMapObjectId(),
            type: 'map_object',
            kind: str('link'),
            start: pinPrincipe,
            end: pinMarket,
            name: str(''),
            color: str('teal'),
            stroke_style: str('dashed'),
            arrow: str('end'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: newMapObjectId(),
            type: 'map_object',
            kind: str('link'),
            start: pinMarket,
            end: pinLx,
            name: str('Tram 15E'),
            color: str('purple'),
            stroke_style: str('solid'),
            arrow: str('end'),
          },
          parent: mapBlockId,
        },
        {
          block: {
            id: newMapObjectId(),
            type: 'map_object',
            kind: str('link'),
            start: pinLx,
            end: pinBelem,
            name: str('12 min'),
            color: str('yellow'),
            stroke_style: str('dashed'),
            arrow: str('end'),
          },
          parent: mapBlockId,
        },
      ],
    }),
  )

  const canvasId = newSectionId()
  const cMeasure = newCanvasObjectId()
  const cSamples = newCanvasObjectId()
  const cQuotes = newCanvasObjectId()
  const cStart = newCanvasObjectId()
  const cChecklistId = newCanvasObjectId()
  const cTableId = newCanvasObjectId()

  const canvasChecklist = makeChecklist(
    [
      ['Matte white subway tile', true],
      ['Brushed brass pulls', true],
      ['Warm oak open shelves', false],
      ['Under-cabinet LED strip', false],
    ],
    cChecklistId,
  )
  const canvasTable = makeTable(
    [
      { key: 'trade', name: 'Quote', type: 'string' },
      { key: 'cost', name: 'Estimate', type: 'string' },
      { key: 'state', name: 'Status', type: 'string' },
    ],
    [
      {
        trade: str('Quartz countertops'),
        cost: str('$3,400'),
        state: str('Approved'),
      },
      {
        trade: str('Tile & backsplash'),
        cost: str('$1,900'),
        state: str('Scheduled'),
      },
      {
        trade: str('Lighting & outlets'),
        cost: str('$1,250'),
        state: str('Reviewing'),
      },
    ],
    cTableId,
  )

  ops.push(
    buildPageOp({
      id: remodelId,
      folder: homeKey,
      title: REMODEL_TITLE,
      width: 'full',
      properties: {
        Status: str('Planning'),
        Budget: str('$12,000'),
      },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value:
            '<p>Layout steps, finishes to pick up, and contractor quotes for the kitchen refresh.</p>',
        },
        {
          id: canvasId,
          type: 'canvas',
          height: 550,
        },
      ],
      inside: [
        {
          block: {
            id: newCanvasObjectId(),
            type: 'canvas_object',
            shape: str('text'),
            x: num(32),
            y: num(16),
            width: num(360),
            height: num(40),
            text: str('Phase 1 · Layout & Materials'),
            fill: str('transparent'),
            stroke: str('ink'),
            font_size: str('l'),
          },
          parent: canvasId,
        },
        {
          block: {
            id: cMeasure,
            type: 'canvas_object',
            shape: str('rectangle'),
            x: num(32),
            y: num(78),
            width: num(190),
            height: num(82),
            text: str('1. Measure kitchen\nOak cabinets + brass'),
            fill: str('blue'),
            stroke: str('blue'),
            stroke_width: int(2),
          },
          parent: canvasId,
        },
        {
          block: {
            id: cSamples,
            type: 'canvas_object',
            shape: str('rectangle'),
            x: num(274),
            y: num(78),
            width: num(190),
            height: num(82),
            text: str('2. Order samples\nQuartz, tile & oak'),
            fill: str('yellow'),
            stroke: str('yellow'),
            stroke_width: int(2),
          },
          parent: canvasId,
        },
        {
          block: {
            id: cQuotes,
            type: 'canvas_object',
            shape: str('rectangle'),
            x: num(516),
            y: num(78),
            width: num(190),
            height: num(82),
            text: str('3. Confirm quotes\nTile & electrical'),
            fill: str('teal'),
            stroke: str('teal'),
            stroke_width: int(2),
          },
          parent: canvasId,
        },
        {
          block: {
            id: cStart,
            type: 'canvas_object',
            shape: str('ellipse'),
            x: num(758),
            y: num(78),
            width: num(176),
            height: num(82),
            text: str('4. Start install'),
            fill: str('green'),
            stroke: str('green'),
            stroke_width: int(2),
          },
          parent: canvasId,
        },
        {
          block: {
            id: newCanvasObjectId(),
            type: 'canvas_object',
            shape: str('arrow'),
            start: objectRefStoredValue(cMeasure),
            end: objectRefStoredValue(cSamples),
            points: { type: 'list', item_type: 'float', value: [] },
            stroke: str('ink'),
            stroke_width: int(2),
            stroke_style: str('solid'),
          },
          parent: canvasId,
        },
        {
          block: {
            id: newCanvasObjectId(),
            type: 'canvas_object',
            shape: str('arrow'),
            start: objectRefStoredValue(cSamples),
            end: objectRefStoredValue(cQuotes),
            points: { type: 'list', item_type: 'float', value: [] },
            stroke: str('ink'),
            stroke_width: int(2),
            stroke_style: str('solid'),
          },
          parent: canvasId,
        },
        {
          block: {
            id: newCanvasObjectId(),
            type: 'canvas_object',
            shape: str('arrow'),
            start: objectRefStoredValue(cQuotes),
            end: objectRefStoredValue(cStart),
            points: { type: 'list', item_type: 'float', value: [] },
            stroke: str('ink'),
            stroke_width: int(2),
            stroke_style: str('dashed'),
          },
          parent: canvasId,
        },
        {
          block: {
            id: cChecklistId,
            type: 'canvas_object',
            shape: str('block'),
            x: num(32),
            y: num(208),
            width: num(360),
            height: num(212),
            text: str('Materials to pick up'),
            fill: str('transparent'),
            stroke: str('grey'),
            stroke_width: int(1),
            block: { type: 'checklist' },
          },
          parent: canvasId,
        },
        ...canvasChecklist.inside,
        {
          block: {
            id: cTableId,
            type: 'canvas_object',
            shape: str('block'),
            x: num(428),
            y: num(208),
            width: num(506),
            height: num(212),
            text: str('Contractor quotes'),
            fill: str('transparent'),
            stroke: str('grey'),
            stroke_width: int(1),
            block: { type: 'table' },
          },
          parent: canvasId,
        },
        ...canvasTable.inside,
      ],
    }),
  )

  const recurringId = newSectionId()
  const rt1 = makeRecurringTaskBlock(
    {
      title: 'Take out recycling & compost',
      schedule: { cron: '0 19 * * 3', time_zone: 'Europe/Lisbon' },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      assignees: [clara.id, maya.id, lucas.id],
      rotateAfter: 1,
    },
    nowMs,
  )
  const rt2 = makeRecurringTaskBlock(
    {
      title: 'Water balcony herbs & olive tree',
      schedule: { every_minutes: 4320 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [maya.id, clara.id],
      rotateAfter: 1,
      nextDueAt: new Date(nowMs + 26 * 3600_000).toISOString(),
    },
    nowMs - 3 * dayMs,
  )
  const rt3 = makeRecurringTaskBlock(
    {
      title: 'Restock pantry & coffee beans',
      schedule: { cron: '0 10 * * 0', time_zone: 'Europe/Lisbon' },
      scheduleMode: 'fixed',
      rotationMode: 'rotate',
      assignees: [lucas.id, clara.id, maya.id],
      rotateAfter: 1,
    },
    nowMs,
  )
  const rt4 = makeRecurringTaskBlock(
    {
      title: 'Descale espresso machine',
      schedule: { every_minutes: 20160 },
      scheduleMode: 'after_completion',
      rotationMode: 'rotate',
      assignees: [clara.id, lucas.id],
      rotateAfter: 1,
      nextDueAt: new Date(nowMs + 8 * dayMs).toISOString(),
    },
    nowMs - 14 * dayMs,
  )

  ops.push(
    buildPageOp({
      id: choresId,
      folder: homeKey,
      title: CHORES_TITLE,
      width: 'wide',
      properties: {
        Household: str('3 people'),
      },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value:
            "<p>Our weekly apartment rotation. Check off a chore when it's done so the next person gets the reminder.</p>",
        },
        {
          id: recurringId,
          type: 'recurring',
          recurring: { title: 'Household Rotation' },
        },
        {
          id: newSectionId(),
          type: 'text',
          value: '<h2>Shared shopping list</h2>',
        },
        {
          id: newSectionId(),
          type: 'view',
          view: { $ref: suppliesId, block: suppliesChecklistId },
        },
      ],
      inside: [
        { block: rt1.block, parent: recurringId },
        { block: rt2.block, parent: recurringId },
        { block: rt3.block, parent: recurringId },
        { block: rt4.block, parent: recurringId },
      ],
    }),
  )

  ops.push(
    buildPageOp({
      id: gardenId,
      folder: projectsKey,
      title: '🌿 Balcony Garden',
      properties: { Season: str('Spring') },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value:
            '<p>Notes on sun exposure, terracotta planters, and heirloom basil seeds.</p>',
        },
      ],
    }),
  )
  ops.push(
    buildPageOp({
      id: readingId,
      folder: projectsKey,
      title: '📚 Reading List',
      properties: { Year: int(2026) },
      blocks: [
        {
          id: newSectionId(),
          type: 'text',
          value: '<p>Books recommended by friends, sorted by mood and length.</p>',
        },
      ],
    }),
  )

  await graphql(
    `mutation ApplyDocumentBatch($operations: [DocumentBatchOperation!]!) {
      applyDocumentBatch(operations: $operations) { id }
    }`,
    {
      operations: ops.map((op) => ({
        id: op.id,
        propertiesJson: JSON.stringify(op.properties),
        updateBase64: Buffer.from(op.update).toString('base64'),
      })),
    },
  )

  await graphql(
    `mutation ApplyRelationChanges($changes: [RelationChangeInput!]!) {
      applyRelationChanges(changes: $changes)
    }`,
    {
      changes: [
        {
          subjectId: groupSubject('travelers'),
          objectType: 'folder',
          objectId: tripsKey,
          relation: 'editor',
        },
        {
          subjectId: '*',
          objectType: 'document',
          objectId: tripId,
          relation: 'viewer',
        },
        {
          subjectId: maya.id,
          objectType: 'document',
          objectId: tripId,
          relation: 'editor',
        },
        {
          subjectId: sofia.id,
          objectType: 'document',
          objectId: tripId,
          relation: 'viewer',
        },
        {
          subjectId: groupSubject('household'),
          objectType: 'folder',
          objectId: homeKey,
          relation: 'editor',
        },
      ],
    },
  )

  await graphql(
    `mutation SetFavorites($items: [UserFavoriteInput!]!) {
      setMyFavorites(items: $items) { targetType targetId position }
    }`,
    {
      items: [
        { targetType: 'document', targetId: tripId },
        { targetType: 'document', targetId: remodelId },
      ],
    },
  )

  console.log(
    JSON.stringify(
      {
        url: options.url,
        cookieName: options.cookieName,
        cookie: claraCookie,
        appleGlassId,
        mapBlockId,
        canvasBlockId: canvasId,
        routes: {
          trip: `/p/${tripId}`,
          map: `/p/${mapId}`,
          remodel: `/p/${remodelId}`,
          chores: `/p/${choresId}`,
          shareGraph: `/p/${tripId}/share/graph`,
        },
      },
      null,
      2,
    ),
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
