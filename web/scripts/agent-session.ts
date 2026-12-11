/**
 * A signed-in session on this checkout's agent preview, over the API only.
 * It reuses the session in the cookie jar, or runs first-run setup or signs
 * in and writes a jar `curl -b` reads. With --demo it adds the demo
 * workspace the way an administrator's client does (DR-0035): the app's own
 * seed code plans the documents and the WASM core writes their content, and
 * GraphQL stores them. Run by `scripts/agent-env.sh` (`up` and `wait`) and
 * `scripts/agent-session.sh`, which pass:
 *
 *   --url <web-url> --credentials <file> --cookies <jar> --log <file>
 *   [--cookie-name NAME] [--write-pages FILE] [--demo] [--page TITLE]
 *   [--user NAME] [--page-only]
 *   --pages-file <file> --page-only [--page TITLE]
 *
 * It prints `signed in as …` (unless --page-only) and `page: <url>`, the
 * target URL for the welcome page or the page --page names. On failure it
 * prints `failed: <step>` and the end of the log, and adds the `failed:` line
 * to the log.
 */

import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import type { WasmCrdtDocument } from '@/lib/api/wasm'
import type { RelationMutation } from '@/lib/api/workspaceQueue'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import type {
  DemoFolders,
  DemoSeedPort,
} from '@/lib/app/workspace/demoWorkspace'
import {
  INDEX_CONTENT_TYPE,
  PAGE_CONTENT_TYPE,
  PAGE_TEMPLATE_SECTIONS,
} from '@/lib/models/documentShapes'
import { newDocumentId, tryUserId } from '@/lib/models/ids'
import { splitPageName } from '@/lib/models/page/pageModel'
import type { PageSectionEntry } from '@/lib/models/types'
import type { IndexTree } from '@/lib/models/workspace/indexTree'
import {
  DEFAULT_SESSION_COOKIE_NAME,
  isValidCookieName,
} from './devSessionCookie'

/** A failure to report as `failed: <message>`, with the log when it helps. */
class Failure extends Error {
  constructor(
    message: string,
    readonly showLog = true,
  ) {
    super(message)
  }
}

interface Options {
  url: string
  credentials: string
  cookies: string
  log: string
  cookieName: string
  /** Optional path to persist the page list for sandbox-safe offline `wait`. */
  writePages: string | null
  /** Optional path to read a cached page list offline without HTTP. */
  pagesFile: string | null
  demo: boolean
  pageOnly: boolean
  /** Print the page's blocks instead of the target URL line. */
  blocks: boolean
  /** Print the target as JSON for scripts/agent-shot.mjs instead. */
  targetJson: boolean
  page: string | null
  user: string | null
}

function parseOptions(argv: readonly string[]): Options {
  const values = new Map<string, string>()
  const switches = new Set<string>()
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (
      flag === '--demo' ||
      flag === '--page-only' ||
      flag === '--blocks' ||
      flag === '--target-json'
    ) {
      switches.add(flag)
      continue
    }
    const value = argv[index + 1]
    if (!flag.startsWith('--') || value === undefined) {
      throw new Failure(`unknown option ${flag}`, false)
    }
    values.set(flag.slice(2), value)
    index += 1
  }
  const required = (name: string): string => {
    const value = values.get(name)
    if (!value) throw new Failure(`--${name} is required`, false)
    return value
  }
  const user = values.get('user') ?? null
  if (user !== null && !USERNAME.test(user)) {
    throw new Failure(
      '--user takes letters, numbers, hyphens, and underscores',
      false,
    )
  }
  const cookieName =
    values.get('cookie-name')?.trim() || DEFAULT_SESSION_COOKIE_NAME
  if (!isValidCookieName(cookieName)) {
    throw new Failure(
      '--cookie-name takes letters, numbers, hyphens, and underscores',
      false,
    )
  }
  const pagesFile = values.get('pages-file')?.trim() || null
  return {
    url: pagesFile ? (values.get('url') ?? '') : required('url'),
    credentials: pagesFile
      ? (values.get('credentials') ?? '')
      : required('credentials'),
    cookies: pagesFile ? (values.get('cookies') ?? '') : required('cookies'),
    log: pagesFile ? (values.get('log') ?? '') : required('log'),
    cookieName,
    writePages: values.get('write-pages')?.trim() || null,
    pagesFile,
    demo: switches.has('--demo'),
    pageOnly: switches.has('--page-only'),
    blocks: switches.has('--blocks'),
    targetJson: switches.has('--target-json'),
    page: values.get('page')?.trim() || null,
    user,
  }
}

const USERNAME = /^[A-Za-z0-9_-]+$/
const RESTART =
  "restart the preview with 'bash scripts/agent-env.sh down' and then 'up --fresh'"
const WELCOME_TITLE = 'Welcome to planrs'

const options = parseOptionsOrExit()
let sessionCookie: string | null = null

function parseOptionsOrExit(): Options {
  try {
    return parseOptions(process.argv.slice(2))
  } catch (error) {
    console.error(`failed: ${errorMessage(error)}`)
    process.exit(2)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function log(line: string): void {
  if (!options.log) return
  appendFileSync(options.log, `${line}\n`)
}

/** Replace a file in one step, readable only by this user. */
function writePrivate(path: string, text: string): void {
  const temporary = `${path}.tmp.${process.pid}`
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, path)
}

// --- HTTP through the preview's Vite proxy ------------------------------------

interface Answer {
  status: number
  text: string
  headers: Headers
}

async function request(
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (sessionCookie) headers.Cookie = `${options.cookieName}=${sessionCookie}`
  try {
    const response = await fetch(new URL(path, options.url), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    // Request bodies carry the password, so only answers are logged.
    log(`${method} ${path} -> ${response.status} ${text.slice(0, 300)}`)
    return { status: response.status, text, headers: response.headers }
  } catch (error) {
    log(`${method} ${path} -> ${errorMessage(error)}`)
    throw new Failure(`${method} ${path}: ${errorMessage(error)}`)
  }
}

async function graphql<T>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const answer = await request('POST', 'api/graphql', { query, variables })
  let payload: { data?: T | null; errors?: Array<{ message?: string }> }
  try {
    payload = JSON.parse(answer.text) as typeof payload
  } catch {
    throw new Error(`GraphQL answered ${answer.status}`)
  }
  const message = payload.errors?.[0]?.message
  if (answer.status !== 200 || message !== undefined || !payload.data) {
    throw new Error(message ?? `GraphQL answered ${answer.status}`)
  }
  return payload.data
}

// --- Signing in ------------------------------------------------------------------

interface Credentials {
  username: string
  password: string
}

function readCredentials(): Credentials | null {
  if (!existsSync(options.credentials)) return null
  const fields = new Map<string, string>()
  for (const line of readFileSync(options.credentials, 'utf8').split('\n')) {
    const separator = line.indexOf('=')
    if (separator > 0) {
      fields.set(line.slice(0, separator), line.slice(separator + 1))
    }
  }
  const username = fields.get('USERNAME')
  const password = fields.get('PASSWORD')
  return username && password ? { username, password } : null
}

const PASSWORD_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** Letters and digits only, well under the 71-byte limit (FR-AUTH-008). */
function newPassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return Array.from(
    bytes,
    (byte) => PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length],
  ).join('')
}

/**
 * Keep the session cookie of a setup or login answer, and write it as a
 * Netscape cookie jar for `curl -b`.
 */
function keepSession(answer: Answer): void {
  const prefix = `${options.cookieName}=`
  const cookie = answer.headers
    .getSetCookie()
    .find((value) => value.startsWith(prefix))
  const token = cookie?.slice(prefix.length).split(';')[0]
  if (!cookie || !token) throw new Failure('no session cookie in the answer')
  sessionCookie = token
  const maxAge = Number(/Max-Age=(\d+)/i.exec(cookie)?.[1] ?? 86_400)
  const expires = Math.floor(Date.now() / 1000) + maxAge
  const host = new URL(options.url).hostname
  writePrivate(
    options.cookies,
    `# Netscape HTTP Cookie File\n#HttpOnly_${host}\tFALSE\t/\tFALSE\t${expires}\t${options.cookieName}\t${token}\n`,
  )
}

async function signIn(): Promise<Credentials> {
  const status = await request('GET', 'api/setup')
  let required: unknown
  try {
    required = (JSON.parse(status.text) as { required?: unknown }).required
  } catch {
    required = undefined
  }
  if (status.status !== 200 || typeof required !== 'boolean') {
    throw new Failure('setup status')
  }
  const stored = readCredentials()
  if (required) {
    const credentials = {
      username: options.user ?? stored?.username ?? 'admin',
      password: stored?.password ?? newPassword(),
    }
    writePrivate(
      options.credentials,
      `USERNAME=${credentials.username}\nPASSWORD=${credentials.password}\n`,
    )
    const answer = await request('POST', 'api/setup', credentials)
    if (answer.status < 200 || answer.status > 299) {
      throw new Failure('creating the administrator')
    }
    keepSession(answer)
    return credentials
  }
  if (!stored) {
    throw new Failure(
      `the workspace is already set up and this preview has no stored credentials; ${RESTART}`,
      false,
    )
  }
  if (options.user && options.user !== stored.username) {
    throw new Failure(
      `this preview's administrator is ${stored.username}, not ${options.user}; ${RESTART}`,
      false,
    )
  }
  const answer = await request('POST', 'api/login', stored)
  if (answer.status < 200 || answer.status > 299) {
    throw new Failure(
      `signing in as ${stored.username} with the stored credentials was refused; ${RESTART}`,
    )
  }
  keepSession(answer)
  return stored
}

/** The session token in the cookie jar, if there is one. */
function readJarToken(): string | null {
  if (!existsSync(options.cookies)) return null
  for (const line of readFileSync(options.cookies, 'utf8').split('\n')) {
    const fields = line.split('\t')
    if (fields[5] === options.cookieName && fields[6]) return fields[6]
  }
  return null
}

interface SignedInUser {
  id: string
  username: string
}

/** Who the session cookie signs in, or null when it signs in nobody. */
async function currentUser(): Promise<SignedInUser | null> {
  try {
    return (
      await graphql<{ me: SignedInUser | null }>(
        'query Me { me { id username } }',
      )
    ).me
  } catch {
    return null
  }
}

/**
 * The session in the cookie jar while it still signs in this preview's
 * administrator; otherwise a new one from setup or sign-in.
 */
async function ensureSession(): Promise<Credentials> {
  const stored = readCredentials()
  sessionCookie = stored ? readJarToken() : null
  const user = sessionCookie ? await currentUser() : null
  if (stored && user?.username === stored.username) {
    if (options.user && options.user !== stored.username) {
      throw new Failure(
        `this preview's administrator is ${stored.username}, not ${options.user}; ${RESTART}`,
        false,
      )
    }
    return stored
  }
  sessionCookie = null
  return signIn()
}

// --- Documents -------------------------------------------------------------------

interface ListedDocument {
  id: string
  properties: string
}

/** Every live document matching `filter`, page by page. */
async function listDocuments(
  filter: Record<string, string>,
): Promise<ListedDocument[]> {
  const documents: ListedDocument[] = []
  let before: string | null = null
  for (let page = 0; page < 1000; page += 1) {
    const data: {
      documents: { items: ListedDocument[]; nextCursor: string | null }
    } = await graphql(
      `query Documents($filterJson: String, $before: String, $limit: Int) {
        documents(filterJson: $filterJson, before: $before, limit: $limit) {
          items { id properties }
          nextCursor
        }
      }`,
      { filterJson: JSON.stringify(filter), before, limit: 100 },
    )
    documents.push(...data.documents.items)
    before = data.documents.nextCursor
    if (!before) return documents
  }
  throw new Error('the document list did not end')
}

let wasmLoaded = false

/** Load the WASM core once, from the bytes `bun run build:wasm` made. */
async function loadWasm(): Promise<void> {
  if (wasmLoaded) return
  const wasm = new URL('../src/wasm/planrs_bg.wasm', import.meta.url)
  if (!existsSync(wasm)) {
    throw new Failure(
      'web/src/wasm is not built; run bun run --cwd web build:wasm',
      false,
    )
  }
  const { initSync } = await import('@/wasm/planrs.js')
  initSync({ module: readFileSync(wasm) })
  wasmLoaded = true
}

/** A document's content, from its stored updates; the caller frees it. */
async function loadDocument(id: string): Promise<WasmCrdtDocument> {
  await loadWasm()
  const { WasmCrdtDocument: CrdtDocument } = await import('@/lib/api/wasm')
  const updates: string[] = []
  let before: string | null = null
  do {
    const data: {
      documentEvents: {
        items: Array<{ updateBase64: string }>
        nextCursor: string | null
      }
    } = await graphql(
      `query DocumentEvents($id: String!, $before: String, $limit: Int) {
        documentEvents(id: $id, before: $before, limit: $limit) {
          items { updateBase64 }
          nextCursor
        }
      }`,
      { id, before, limit: 100 },
    )
    updates.push(...data.documentEvents.items.map((item) => item.updateBase64))
    before = data.documentEvents.nextCursor
  } while (before)
  const document = new CrdtDocument()
  try {
    // The events come newest first.
    for (const update of updates.reverse()) {
      document.applyUpdate(Buffer.from(update, 'base64'))
    }
  } catch (error) {
    document.free()
    throw error
  }
  return document
}

/** The index's folder tree, from the document's stored updates. */
async function readIndexTree(id: string): Promise<IndexTree> {
  const { readIndex } = await import('@/lib/collab/indexDocument')
  const document = await loadDocument(id)
  try {
    return readIndex(document)
  } finally {
    document.free()
  }
}

const blocksByPage = new Map<string, PageSectionEntry[]>()

/** A page's blocks, in order, from its stored updates. */
async function pageBlocks(pageId: string): Promise<PageSectionEntry[]> {
  const known = blocksByPage.get(pageId)
  if (known) return known
  const { parseSnapshot } = await import('@/lib/api/wasm')
  const document = await loadDocument(pageId)
  try {
    const blocks = parseSnapshot(document).blocks ?? []
    blocksByPage.set(pageId, blocks)
    return blocks
  } finally {
    document.free()
  }
}

/** The id of a page's last block, which the app renders last. */
async function lastBlockId(pageId: string): Promise<string | null> {
  return (await pageBlocks(pageId)).at(-1)?.id ?? null
}

/** A block's kind; a view names the kind of the block it shows. */
async function blockKind(block: PageSectionEntry): Promise<string> {
  if (block.type !== 'view') return block.type
  if (!block.view) return 'view(unlinked)'
  const source = (await pageBlocks(block.view.$ref).catch(() => [])).find(
    (candidate) => candidate.id === block.view?.block,
  )
  return `view(${source?.type ?? 'unreadable'})`
}

/** A page's blocks by kind, in order of first appearance: `text×10, …`. */
async function describeBlocks(pageId: string | null): Promise<string> {
  const counts = new Map<string, number>()
  for (const block of pageId ? await pageBlocks(pageId) : []) {
    const kind = await blockKind(block)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return (
    [...counts]
      .map(([kind, count]) => (count > 1 ? `${kind}×${count}` : kind))
      .join(', ') || 'none'
  )
}

async function applyDocumentBatch(
  operations: readonly DocumentBatchOperation[],
): Promise<unknown> {
  if (operations.length === 0) return []
  return graphql(
    `mutation ApplyDocumentBatch($operations: [DocumentBatchOperation!]!) {
      applyDocumentBatch(operations: $operations) { id }
    }`,
    {
      operations: operations.map((operation) => ({
        id: operation.id,
        sourceId: operation.sourceId ?? null,
        propertiesJson: JSON.stringify(operation.properties),
        updateBase64: operation.update
          ? Buffer.from(operation.update).toString('base64')
          : null,
      })),
    },
  )
}

async function applyRelationChanges(
  changes: RelationMutation[],
): Promise<void> {
  if (changes.length === 0) return
  await graphql(
    `mutation ApplyRelationChanges($changes: [RelationChangeInput!]!) {
      applyRelationChanges(changes: $changes)
    }`,
    {
      changes: changes.map((change) => ({
        subjectId: change.subject_id,
        objectType: change.object_type,
        objectId: change.object_id,
        relation: change.kind === 'set_relation' ? change.relation : null,
      })),
    },
  )
}

/**
 * The demo folders of the workspace index, by key (`findDemoFolders`). On a
 * fresh workspace no index exists until an administrator's client makes
 * one; this makes it holding its folders as blocks and the title as a
 * property (FR-INDEX-018, FR-INDEX-020) in the write that creates it. An
 * index without the demo folders would need them added live, which only
 * the socket does.
 */
async function ensureFolders(): Promise<DemoFolders> {
  const { findDemoFolders } = await import('@/lib/app/workspace/demoWorkspace')
  const [index] = await listDocuments({ content_type: INDEX_CONTENT_TYPE })
  if (index) {
    const folders = findDemoFolders(await readIndexTree(index.id))
    if (!folders) {
      throw new Failure(
        'demo: the page index exists without the demo folders; restart with up --fresh',
        false,
      )
    }
    return folders
  }
  await loadWasm()
  const { WasmCrdtDocument: CrdtDocument } = await import('@/lib/api/wasm')
  const { readIndex, seedIndex } = await import('@/lib/collab/indexDocument')
  const document = new CrdtDocument()
  let update: Uint8Array
  let folders: DemoFolders | null
  try {
    seedIndex(document)
    update = document.encodeState()
    folders = findDemoFolders(readIndex(document))
  } finally {
    document.free()
  }
  if (!folders)
    throw new Failure('demo: the new page index has no demo folders')
  await applyDocumentBatch([
    {
      id: newDocumentId(),
      properties: { content_type: INDEX_CONTENT_TYPE },
      update,
    },
  ])
  return folders
}

/** Add the demo when the workspace has no pages; the welcome page's id. */
async function seedDemo(): Promise<string | null> {
  const me = await currentUser()
  const ownerId = tryUserId(me?.id ?? '')
  if (!me || !ownerId) throw new Failure('demo: no signed-in user')
  await loadWasm()
  const { addDemoContent } = await import('@/lib/app/workspace/demoWorkspace')
  // The planner writes the shared page's public link from the app's origin
  // (FR-PROP-064), which in a browser is `location`.
  Object.defineProperty(globalThis, 'location', {
    value: new URL(options.url),
    configurable: true,
  })
  const port: DemoSeedPort = {
    listPages: () => listDocuments({ content_type: PAGE_CONTENT_TYPE }),
    ensureFolders,
    applyDocumentBatch,
    applyRelationChanges,
  }
  let outcome: Awaited<ReturnType<typeof addDemoContent>>
  try {
    outcome = await addDemoContent(port, {
      owner: { id: ownerId, username: me.username },
      pageContentType: PAGE_CONTENT_TYPE,
      pageShape: PAGE_TEMPLATE_SECTIONS,
    })
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`demo: ${errorMessage(error)}`)
  }
  if (outcome.kind === 'not-empty') return null
  if (outcome.sharingError !== null) {
    throw new Failure(
      `demo: the pages were added, but sharing them failed: ${errorMessage(outcome.sharingError)}`,
    )
  }
  return outcome.welcomeId
}

// --- Pages -----------------------------------------------------------------------

interface Page {
  id: string
  /** The title without its leading icon, as `--page` names it. */
  title: string
  /** Placed in a folder, not an entry of another page's checklist or table. */
  topLevel: boolean
}

function describePages(documents: readonly ListedDocument[]): Page[] {
  return documents.map((document) => {
    let properties: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(document.properties)
      if (parsed && typeof parsed === 'object') {
        properties = parsed as Record<string, unknown>
      }
    } catch {
      // A page without readable properties has no title to match.
    }
    const name = typeof properties.title === 'string' ? properties.title : ''
    return {
      id: document.id,
      title: splitPageName(name).title.trim(),
      topLevel: !('parent' in properties),
    }
  })
}

/** The page titled `wanted`, ignoring case and a leading icon. */
function findPage(pages: readonly Page[], wanted: string): Page | null {
  const key = splitPageName(wanted.trim()).title.trim().toLowerCase()
  const matches = pages.filter((page) => page.title.toLowerCase() === key)
  return matches.find((page) => page.topLevel) ?? matches[0] ?? null
}

interface Target {
  url: string
  /** The page to open; null opens the app without one. */
  pageId: string | null
  /** The page's last block, shown once its content has arrived. */
  blockId: string | null
  /** The page's title without its icon; null for the app. */
  title: string | null
}

interface PagesSnapshot {
  url: string
  defaultPage: string
  pages: Page[]
}

function choosePage(
  pages: readonly Page[],
  wanted: string | null,
  welcomeId: string | null,
): Page | null {
  const page = wanted
    ? findPage(pages, wanted)
    : (pages.find((candidate) => candidate.id === welcomeId) ??
      findPage(pages, WELCOME_TITLE))
  if (wanted && !page) {
    const titles = [
      ...new Set(
        pages
          .filter((candidate) => candidate.topLevel && candidate.title)
          .map((candidate) => candidate.title),
      ),
    ].sort((a, b) => a.localeCompare(b))
    throw new Failure(
      `no page titled "${wanted}"; pages: ${titles.join(', ') || 'none'}`,
      false,
    )
  }
  return page
}

async function chooseTarget(
  pages: readonly Page[],
  welcomeId: string | null,
  needBlockId: boolean,
): Promise<Target> {
  const page = choosePage(pages, options.page, welcomeId)
  if (!page) {
    return { url: options.url, pageId: null, blockId: null, title: null }
  }
  return {
    url: `${options.url}#/p/${page.id}`,
    pageId: page.id,
    blockId: needBlockId ? await lastBlockId(page.id) : null,
    title: page.title,
  }
}

function writePagesSnapshot(
  path: string,
  baseUrl: string,
  pages: readonly Page[],
  welcomeId: string | null,
): void {
  const defaultPage = choosePage(pages, null, welcomeId)
  const snapshot: PagesSnapshot = {
    url: baseUrl,
    defaultPage: defaultPage ? `${baseUrl}#/p/${defaultPage.id}` : baseUrl,
    pages: [...pages],
  }
  writePrivate(path, `${JSON.stringify(snapshot, null, 2)}\n`)
}

function resolveOfflinePage(pagesFile: string): string {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(pagesFile, 'utf8'))
  } catch (error) {
    throw new Failure(
      `reading cached pages (${pagesFile}): ${errorMessage(error)}`,
      false,
    )
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    typeof (raw as PagesSnapshot).url !== 'string' ||
    !Array.isArray((raw as PagesSnapshot).pages)
  ) {
    throw new Failure(`invalid cached pages file: ${pagesFile}`, false)
  }
  const snapshot = raw as PagesSnapshot
  if (!options.page) {
    return snapshot.defaultPage || snapshot.url
  }
  const page = choosePage(snapshot.pages, options.page, null)
  return page ? `${snapshot.url}#/p/${page.id}` : snapshot.url
}

/** What scripts/agent-shot.mjs needs to open the target signed in. */
function targetJson(target: Target): string {
  const slug =
    (target.title ?? 'workspace')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'page'
  return JSON.stringify({
    ...target,
    slug,
    host: new URL(options.url).hostname,
    cookie: sessionCookie,
    cookieName: options.cookieName,
  })
}

// --- Output ----------------------------------------------------------------------

async function main(): Promise<void> {
  if (options.pagesFile) {
    console.log(`page: ${resolveOfflinePage(options.pagesFile)}`)
    return
  }
  const credentials = await ensureSession()
  const welcomeId = options.demo ? await seedDemo() : null
  const pages = describePages(
    await listDocuments({ content_type: PAGE_CONTENT_TYPE }),
  )
  if (options.demo && pages.length === 0) {
    throw new Failure('demo: no pages after adding the demo content')
  }
  if (options.writePages) {
    writePagesSnapshot(options.writePages, options.url, pages, welcomeId)
  }
  const target = await chooseTarget(pages, welcomeId, options.targetJson)
  if (options.blocks) {
    console.log(`blocks: ${await describeBlocks(target.pageId)}`)
    return
  }
  if (options.targetJson) {
    console.log(targetJson(target))
    return
  }
  if (!options.pageOnly) {
    console.log(
      `signed in as ${credentials.username} at ${options.url} (cookies: ${options.cookies}, credentials: ${options.credentials})`,
    )
  }
  console.log(`page: ${target.url}`)
}

try {
  await main()
} catch (error) {
  if (!options.pagesFile) log(`failed: ${errorMessage(error)}`)
  console.error(`failed: ${errorMessage(error)}`)
  if (
    !options.pagesFile &&
    (!(error instanceof Failure) || error.showLog) &&
    options.log &&
    existsSync(options.log)
  ) {
    const lines = readFileSync(options.log, 'utf8').trimEnd().split('\n')
    console.error(lines.slice(-20).join('\n'))
  }
  process.exit(1)
}
