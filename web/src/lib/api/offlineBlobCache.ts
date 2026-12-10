import type { DocumentId } from '@/lib/models/ids'
import {
  BLOB_CONTENTS,
  BLOB_ENTRIES,
  openDatabase,
  withLock,
} from './offlineDb'

/**
 * Content-addressed local blob cache in IndexedDB (DR-0092, FR-IMAGE-061).
 *
 * `blobEntries` maps each blob document id to its SHA-256 digest and metadata;
 * `blobContents` stores each unique byte payload once keyed by SHA-256, so
 * identical files uploaded or viewed under multiple blob ids are stored once.
 * Entries are bounded by total unique byte size and entry count with LRU
 * eviction, scoped to the device owner, excluded from unsent-change counts,
 * and cleared with the rest of `planrs-offline` on sign-out.
 */

/** Default byte cap on unique cached blob payloads (100 MiB). */
const MAX_CACHED_BLOB_BYTES = 100 * 1024 * 1024
/** Default entry cap on cached blob metadata records. */
const MAX_CACHED_BLOB_ENTRIES = 200

export interface CachedBlobEntry {
  /** The blob document id. */
  blob: DocumentId
  /** SHA-256 hex digest (64 lowercase hex chars) naming `blobContents`. */
  sha256: string
  /** File name when known, or empty string. */
  name: string
  /** Normalized media type. */
  media_type: string
  /** Byte length of the payload. */
  size: number
  /** Device owner user id when cached (FR-SESSION-020). */
  owner: string | null
  /** Last stored or read timestamp (ms) for LRU eviction. */
  accessedAt: number
}

interface CachedBlobContent {
  /** SHA-256 hex digest (64 lowercase hex chars). */
  sha256: string
  /** Byte length of `bytes`. */
  size: number
  /** Raw bytes stored as `ArrayBuffer` for cross-browser IndexedDB cloning. */
  bytes: ArrayBuffer
}

export interface CachedBlob {
  blob: DocumentId
  sha256: string
  name: string
  media_type: string
  size: number
  owner: string | null
  bytes: ArrayBuffer
}

export interface CacheLocalBlobInput {
  blob: DocumentId
  bytes: ArrayBuffer
  name?: string
  media_type: string
  owner: string | null
  accessedAt?: number
}

export interface CacheLocalBlobOptions {
  maxBytes?: number
  maxEntries?: number
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift))
}

/**
 * Pure-JS FIPS 180-4 SHA-256 fallback for environments without
 * `crypto.subtle` (e.g. non-TLS LAN origins).
 */
function sha256Fallback(data: Uint8Array): string {
  const bitLengthHi = Math.floor((data.length * 8) / 0x100000000)
  const bitLengthLo = (data.length * 8) >>> 0
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, bitLengthHi, false)
  view.setUint32(paddedLength - 4, bitLengthLo, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('')
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

/** Lowercase 64-character hex SHA-256 digest of `bytes`. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view =
    bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes)
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.subtle?.digest === 'function'
  ) {
    // Pass a standalone ArrayBuffer copy/slice so every SubtleCrypto
    // implementation accepts typed arrays with non-zero byteOffset too.
    const buffer =
      view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
        ? (view.buffer as ArrayBuffer)
        : (view.slice().buffer as ArrayBuffer)
    const digest = await crypto.subtle.digest('SHA-256', buffer)
    return bytesToHex(new Uint8Array(digest))
  }
  return sha256Fallback(view)
}

function matchesOwner(
  entryOwner: string | null,
  currentOwner: string | null,
): boolean {
  return entryOwner === null || entryOwner === currentOwner
}

/**
 * FR-IMAGE-061: keep a local copy of `input.blob`'s bytes deduplicated by
 * SHA-256 and bounded by LRU eviction. Best-effort: returns the SHA-256
 * digest when stored, or null when skipped (over budget or storage refused).
 */
export async function cacheLocalBlob(
  input: CacheLocalBlobInput,
  options: CacheLocalBlobOptions = {},
): Promise<string | null> {
  const maxBytes = options.maxBytes ?? MAX_CACHED_BLOB_BYTES
  const maxEntries = options.maxEntries ?? MAX_CACHED_BLOB_ENTRIES
  const size = input.bytes.byteLength
  if (size > maxBytes || maxEntries <= 0) return null
  let sha256: string
  try {
    sha256 = await sha256Hex(input.bytes)
  } catch {
    return null
  }
  try {
    return await withLock('blob-cache', async () => {
      const db = await openDatabase()
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(
          [BLOB_ENTRIES, BLOB_CONTENTS],
          'readwrite',
        )
        const entriesStore = transaction.objectStore(BLOB_ENTRIES)
        const contentsStore = transaction.objectStore(BLOB_CONTENTS)

        const allEntriesRequest = entriesStore.getAll()
        allEntriesRequest.onsuccess = () => {
          const existing = (allEntriesRequest.result as CachedBlobEntry[]).slice()
          const byBlob = new Map<DocumentId, CachedBlobEntry>()
          const refCounts = new Map<string, number>()
          const sizeBySha = new Map<string, number>()
          for (const entry of existing) {
            byBlob.set(entry.blob, entry)
            refCounts.set(entry.sha256, (refCounts.get(entry.sha256) ?? 0) + 1)
            sizeBySha.set(entry.sha256, entry.size)
          }

          const prior = byBlob.get(input.blob)
          const nextEntry: CachedBlobEntry = {
            blob: input.blob,
            sha256,
            name: input.name ?? prior?.name ?? '',
            media_type: input.media_type || prior?.media_type || 'application/octet-stream',
            size,
            owner: input.owner,
            accessedAt: input.accessedAt ?? Date.now(),
          }

          if (prior) {
            const remaining = (refCounts.get(prior.sha256) ?? 1) - 1
            if (remaining <= 0) {
              refCounts.delete(prior.sha256)
              sizeBySha.delete(prior.sha256)
              if (prior.sha256 !== sha256) contentsStore.delete(prior.sha256)
            } else {
              refCounts.set(prior.sha256, remaining)
            }
          }

          byBlob.set(input.blob, nextEntry)
          refCounts.set(sha256, (refCounts.get(sha256) ?? 0) + 1)
          sizeBySha.set(sha256, size)

          // Write bytes only if this SHA-256 digest is not already stored.
          const hasContentRequest = contentsStore.getKey(sha256)
          hasContentRequest.onsuccess = () => {
            if (hasContentRequest.result === undefined) {
              const content: CachedBlobContent = {
                sha256,
                size,
                bytes: input.bytes,
              }
              contentsStore.put(content)
            }
            entriesStore.put(nextEntry)

            let totalBytes = 0
            for (const bytesForSha of sizeBySha.values()) {
              totalBytes += bytesForSha
            }
            const evictable = [...byBlob.values()]
              .filter((entry) => entry.blob !== input.blob)
              .sort((left, right) => left.accessedAt - right.accessedAt)

            for (const victim of evictable) {
              if (byBlob.size <= maxEntries && totalBytes <= maxBytes) break
              byBlob.delete(victim.blob)
              entriesStore.delete(victim.blob)
              const remaining = (refCounts.get(victim.sha256) ?? 1) - 1
              if (remaining <= 0) {
                refCounts.delete(victim.sha256)
                const freed = sizeBySha.get(victim.sha256) ?? victim.size
                sizeBySha.delete(victim.sha256)
                totalBytes -= freed
                contentsStore.delete(victim.sha256)
              } else {
                refCounts.set(victim.sha256, remaining)
              }
            }
          }
        }

        transaction.oncomplete = () => resolve()
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline blob cache write failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline blob cache write aborted'))
      })
      return sha256
    })
  } catch {
    return null
  }
}

/**
 * Metadata-only lookup for whether the device holds a local copy of `blob`
 * for `owner`, without reading its bytes.
 */
export async function readCachedBlobEntry(
  blob: DocumentId,
  owner: string | null,
): Promise<CachedBlobEntry | null> {
  try {
    const db = await openDatabase()
    return await new Promise<CachedBlobEntry | null>((resolve, reject) => {
      const transaction = db.transaction(BLOB_ENTRIES, 'readonly')
      const request = transaction.objectStore(BLOB_ENTRIES).get(blob)
      request.onsuccess = () => {
        const entry = (request.result as CachedBlobEntry | undefined) ?? null
        resolve(entry && matchesOwner(entry.owner, owner) ? entry : null)
      }
      request.onerror = () =>
        reject(request.error ?? new Error('Offline blob cache read failed'))
    })
  } catch {
    return null
  }
}

/**
 * Read a cached blob and its bytes for `owner`, or null when absent or
 * belonging to another account (FR-IMAGE-061, FR-SESSION-020).
 */
export async function readCachedBlob(
  blob: DocumentId,
  owner: string | null,
): Promise<CachedBlob | null> {
  try {
    const db = await openDatabase()
    const found = await new Promise<CachedBlob | null>((resolve, reject) => {
      const transaction = db.transaction(
        [BLOB_ENTRIES, BLOB_CONTENTS],
        'readonly',
      )
      const entryRequest = transaction.objectStore(BLOB_ENTRIES).get(blob)
      let result: CachedBlob | null = null
      entryRequest.onsuccess = () => {
        const entry = (entryRequest.result as CachedBlobEntry | undefined) ?? null
        if (!entry || !matchesOwner(entry.owner, owner)) return
        const contentRequest = transaction
          .objectStore(BLOB_CONTENTS)
          .get(entry.sha256)
        contentRequest.onsuccess = () => {
          const content =
            (contentRequest.result as CachedBlobContent | undefined) ?? null
          if (!content?.bytes) return
          result = {
            blob: entry.blob,
            sha256: entry.sha256,
            name: entry.name,
            media_type: entry.media_type,
            size: entry.size,
            owner: entry.owner,
            bytes: content.bytes,
          }
        }
      }
      transaction.oncomplete = () => resolve(result)
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('Offline blob cache read failed'))
    })
    if (found) void touchCachedBlob(blob)
    return found
  } catch {
    return null
  }
}

async function touchCachedBlob(blob: DocumentId): Promise<void> {
  try {
    await withLock('blob-cache', async () => {
      const db = await openDatabase()
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(BLOB_ENTRIES, 'readwrite')
        const store = transaction.objectStore(BLOB_ENTRIES)
        const request = store.get(blob)
        request.onsuccess = () => {
          const entry = request.result as CachedBlobEntry | undefined
          if (!entry) return
          store.put({ ...entry, accessedAt: Date.now() })
        }
        transaction.oncomplete = () => resolve()
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline blob cache touch failed'))
      })
    })
  } catch {
    // Best-effort LRU update.
  }
}

/** Fast check for whether the device holds any locally cached blobs. */
export async function hasAnyCachedBlobs(): Promise<boolean> {
  return (await cachedBlobCount()) > 0
}

/** Number of blob entries in the local cache (not counted as unsent). */
export async function cachedBlobCount(): Promise<number> {
  try {
    const db = await openDatabase()
    return await new Promise<number>((resolve, reject) => {
      const transaction = db.transaction(BLOB_ENTRIES, 'readonly')
      const request = transaction.objectStore(BLOB_ENTRIES).count()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () =>
        reject(request.error ?? new Error('Offline blob cache count failed'))
    })
  } catch {
    return 0
  }
}

/** Number of unique SHA-256 content payloads in the local blob cache. */
export async function cachedBlobContentCount(): Promise<number> {
  try {
    const db = await openDatabase()
    return await new Promise<number>((resolve, reject) => {
      const transaction = db.transaction(BLOB_CONTENTS, 'readonly')
      const request = transaction.objectStore(BLOB_CONTENTS).count()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () =>
        reject(request.error ?? new Error('Offline blob content count failed'))
    })
  } catch {
    return 0
  }
}
