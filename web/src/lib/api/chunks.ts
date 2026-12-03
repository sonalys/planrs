/** An update larger than this is sent in chunks. */
export const CHUNK_SIZE = 256 * 1024
const CHUNK_HEADER_SIZE = 40
/** The largest update the server takes (FR-COLLAB-018). */
export const MAX_UPDATE_SIZE = 256 * 1024 * 1024

const MAGIC = new Uint8Array([
  0x59, 0x52, 0x53, 0x43, 0x48, 0x4e, 0x4b, 0x31,
])

function isChunkFrame(frame: Uint8Array): boolean {
  if (frame.length < MAGIC.length) return false
  return MAGIC.every((byte, index) => frame[index] === byte)
}

function transferKey(bytes: Uint8Array): string {
  let key = ''
  for (const byte of bytes) key += byte.toString(16).padStart(2, '0')
  return key
}

interface PendingTransfer {
  id: string
  nextChunk: number
  chunkCount: number
  totalLength: number
  bytes: Uint8Array
  written: number
}

/**
 * Reassembles the server's YRSCHNK1 frames. Frames that are not chunks are
 * returned as-is, matching the server's UpdateAssembler.
 */
export class ChunkAssembler {
  private pending: PendingTransfer | null = null

  push(frame: Uint8Array): Uint8Array | null {
    try {
      return this.pushInner(frame)
    } catch (error) {
      this.pending = null
      throw error
    }
  }

  private pushInner(frame: Uint8Array): Uint8Array | null {
    if (!isChunkFrame(frame)) {
      if (this.pending) {
        throw new Error('Received an unchunked update during a chunked transfer')
      }
      return frame
    }
    if (frame.length < CHUNK_HEADER_SIZE) {
      throw new Error('Incomplete YRSCHNK1 header')
    }

    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    const id = transferKey(frame.subarray(8, 24))
    const index = view.getUint32(24, false)
    const chunkCount = view.getUint32(28, false)
    const totalBig = view.getBigUint64(32, false)
    if (totalBig > BigInt(MAX_UPDATE_SIZE)) {
      throw new Error('Chunked update exceeds the 256 MiB limit')
    }
    const totalLength = Number(totalBig)
    const payload = frame.subarray(CHUNK_HEADER_SIZE)

    if (
      totalLength === 0 ||
      chunkCount === 0 ||
      index >= chunkCount ||
      chunkCount !== Math.ceil(totalLength / CHUNK_SIZE)
    ) {
      throw new Error('Invalid YRSCHNK1 metadata')
    }

    const expectedLength =
      index + 1 < chunkCount
        ? CHUNK_SIZE
        : totalLength - CHUNK_SIZE * (chunkCount - 1)
    if (payload.length !== expectedLength) {
      throw new Error('Invalid YRSCHNK1 chunk size')
    }

    if (!this.pending) {
      if (index !== 0) {
        throw new Error('YRSCHNK1 transfer did not start with the first chunk')
      }
      this.pending = {
        id,
        nextChunk: 0,
        chunkCount,
        totalLength,
        bytes: new Uint8Array(totalLength),
        written: 0,
      }
    }

    const pending = this.pending
    if (
      pending.id !== id ||
      pending.nextChunk !== index ||
      pending.chunkCount !== chunkCount ||
      pending.totalLength !== totalLength
    ) {
      throw new Error('YRSCHNK1 chunks arrived out of order')
    }

    pending.bytes.set(payload, pending.written)
    pending.written += payload.length
    pending.nextChunk += 1

    if (pending.nextChunk === pending.chunkCount) {
      if (pending.written !== pending.totalLength) {
        throw new Error('YRSCHNK1 transfer length did not match its header')
      }
      this.pending = null
      return pending.bytes
    }
    return null
  }
}

/**
 * Splits an update into YRSCHNK1 frames. The server's maximum WebSocket
 * message is CHUNK_SIZE + CHUNK_HEADER_SIZE, so every frame fits exactly.
 */
export function chunkFrames(update: Uint8Array): Uint8Array[] {
  if (update.length <= CHUNK_SIZE) return [update]

  const chunkCount = Math.ceil(update.length / CHUNK_SIZE)
  const transferId = crypto.getRandomValues(new Uint8Array(16))
  const frames: Uint8Array[] = []

  for (let index = 0; index < chunkCount; index += 1) {
    const start = index * CHUNK_SIZE
    const end = Math.min(start + CHUNK_SIZE, update.length)
    const frame = new Uint8Array(CHUNK_HEADER_SIZE + (end - start))
    frame.set(MAGIC, 0)
    frame.set(transferId, 8)
    const view = new DataView(frame.buffer)
    view.setUint32(24, index, false)
    view.setUint32(28, chunkCount, false)
    view.setBigUint64(32, BigInt(update.length), false)
    frame.set(update.subarray(start, end), CHUNK_HEADER_SIZE)
    frames.push(frame)
  }

  return frames
}
