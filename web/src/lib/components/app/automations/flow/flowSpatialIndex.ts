const CELL_SHIFT = 8

function cellKey(cx: number, cy: number): number {
  return ((cx + 32768) << 16) | ((cy + 32768) & 0xffff)
}

export class SpatialHashGrid {
  private cells = new Map<number, number[]>()
  private bounds = new Float32Array(0)
  private cellRanges = new Int32Array(0)
  private stamps = new Uint32Array(0)
  private stampSeq = 1
  private itemCount = 0

  rebuild(
    count: number,
    readBounds: (
      index: number,
      out: Float32Array,
      offset: number,
    ) => void,
  ): void {
    this.cells.clear()
    this.itemCount = count
    if (this.bounds.length < count * 4) {
      this.bounds = new Float32Array(Math.max(64, count * 4))
      this.cellRanges = new Int32Array(Math.max(64, count * 4))
      this.stamps = new Uint32Array(Math.max(16, count))
    }
    this.stamps.fill(0, 0, count)
    this.stampSeq = 1

    for (let i = 0; i < count; i += 1) {
      const off = i * 4
      readBounds(i, this.bounds, off)
      this.insertItem(i, off)
    }
  }

  private insertItem(index: number, off: number): void {
    const cMinX = Math.floor(this.bounds[off]) >> CELL_SHIFT
    const cMinY = Math.floor(this.bounds[off + 1]) >> CELL_SHIFT
    const cMaxX = Math.floor(this.bounds[off + 2]) >> CELL_SHIFT
    const cMaxY = Math.floor(this.bounds[off + 3]) >> CELL_SHIFT

    this.cellRanges[off] = cMinX
    this.cellRanges[off + 1] = cMinY
    this.cellRanges[off + 2] = cMaxX
    this.cellRanges[off + 3] = cMaxY

    for (let cy = cMinY; cy <= cMaxY; cy += 1) {
      for (let cx = cMinX; cx <= cMaxX; cx += 1) {
        const key = cellKey(cx, cy)
        const bucket = this.cells.get(key)
        if (bucket) {
          bucket.push(index)
        } else {
          this.cells.set(key, [index])
        }
      }
    }
  }

  updateItem(
    index: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ): void {
    if (index < 0 || index >= this.itemCount) return
    const off = index * 4
    const newCMinX = Math.floor(minX) >> CELL_SHIFT
    const newCMinY = Math.floor(minY) >> CELL_SHIFT
    const newCMaxX = Math.floor(maxX) >> CELL_SHIFT
    const newCMaxY = Math.floor(maxY) >> CELL_SHIFT

    const oldCMinX = this.cellRanges[off]
    const oldCMinY = this.cellRanges[off + 1]
    const oldCMaxX = this.cellRanges[off + 2]
    const oldCMaxY = this.cellRanges[off + 3]

    this.bounds[off] = minX
    this.bounds[off + 1] = minY
    this.bounds[off + 2] = maxX
    this.bounds[off + 3] = maxY

    if (
      newCMinX === oldCMinX &&
      newCMinY === oldCMinY &&
      newCMaxX === oldCMaxX &&
      newCMaxY === oldCMaxY
    ) {
      return
    }

    for (let cy = oldCMinY; cy <= oldCMaxY; cy += 1) {
      for (let cx = oldCMinX; cx <= oldCMaxX; cx += 1) {
        const bucket = this.cells.get(cellKey(cx, cy))
        if (!bucket) continue
        const pos = bucket.indexOf(index)
        if (pos !== -1) {
          const last = bucket.pop()
          if (last !== undefined && pos < bucket.length) {
            bucket[pos] = last
          }
        }
      }
    }

    this.insertItem(index, off)
  }

  queryRect(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    out: number[],
  ): number {
    out.length = 0
    if (this.itemCount === 0) return 0

    let stamp = this.stampSeq + 1
    if (stamp >= 0xfffffff0) {
      this.stamps.fill(0, 0, this.itemCount)
      stamp = 1
    }
    this.stampSeq = stamp

    const cMinX = Math.floor(minX) >> CELL_SHIFT
    const cMinY = Math.floor(minY) >> CELL_SHIFT
    const cMaxX = Math.floor(maxX) >> CELL_SHIFT
    const cMaxY = Math.floor(maxY) >> CELL_SHIFT

    const bounds = this.bounds
    const cellSpan = (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1)
    if (cellSpan > this.itemCount) {
      for (let i = 0; i < this.itemCount; i += 1) {
        const off = i * 4
        if (
          bounds[off + 2] >= minX &&
          bounds[off] <= maxX &&
          bounds[off + 3] >= minY &&
          bounds[off + 1] <= maxY
        ) {
          out.push(i)
        }
      }
      return out.length
    }

    const stamps = this.stamps

    for (let cy = cMinY; cy <= cMaxY; cy += 1) {
      for (let cx = cMinX; cx <= cMaxX; cx += 1) {
        const bucket = this.cells.get(cellKey(cx, cy))
        if (!bucket) continue
        for (let i = 0; i < bucket.length; i += 1) {
          const idx = bucket[i]
          if (stamps[idx] === stamp) continue
          stamps[idx] = stamp
          const off = idx * 4
          if (
            bounds[off + 2] >= minX &&
            bounds[off] <= maxX &&
            bounds[off + 3] >= minY &&
            bounds[off + 1] <= maxY
          ) {
            out.push(idx)
          }
        }
      }
    }
    return out.length
  }

  queryPoint(x: number, y: number, pad: number, out: number[]): number {
    return this.queryRect(x - pad, y - pad, x + pad, y + pad, out)
  }

  clear(): void {
    this.cells.clear()
    this.itemCount = 0
  }
}
