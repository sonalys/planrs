import { describe, expect, it } from 'vitest'
import {
  BLOCK_TYPES,
  BlockType,
  VIEWABLE_BLOCK_TYPES,
} from '@/lib/models/page/blockType'
import { blockFields } from '@/lib/navigation/focusNavigation'
import {
  ARROWS,
  boundaryPlaces,
  describeSpot,
  dispatchArrow,
  expectedBlockContract,
  FIXTURES,
  OPPOSITE,
  PAIRS,
  renderPair,
  sameSpot,
  settle,
  where,
} from '@/test/pageArrowKeysBrowserHelpers'

describe('arrow keys and their opposites across every pair of blocks', () => {
  it('has a fixture for every block type and a view of every other one', () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...BLOCK_TYPES].sort())
    expect(
      FIXTURES[BlockType.View].map((fixture) => fixture.shows?.type),
    ).toEqual(VIEWABLE_BLOCK_TYPES)
  })
  it.each(PAIRS)('%s', async (_name, from, to) => {
    const { blocks } = await renderPair(from, to)
    const [first, second] = blocks
    if (!first || !second) throw new Error('blocks missing')
    for (const [fixture, block] of [
      [from, first],
      [to, second],
    ] as const) {
      const contract = expectedBlockContract(block, fixture.shows)
      expect(blockFields(block.id).length).toBe(contract.fields)
      expect(
        document.querySelector(`[data-block-start="${block.id}"]`) !== null,
      ).toBe(contract.hasBlockEdges)
      expect(
        document.querySelector(`[data-block-end="${block.id}"]`) !== null,
      ).toBe(contract.hasBlockEdges)
    }
    const failures: string[] = []
    for (const [place, put] of boundaryPlaces(first, second)) {
      if (!put()) continue
      await settle()
      const initial = where()
      for (const key of ARROWS) {
        if (!put()) break
        if (!sameSpot(where(), initial)) {
          await settle()
        }
        const start = where()
        await dispatchArrow(key)
        const moved = where()
        if (sameSpot(moved, start)) continue
        await dispatchArrow(OPPOSITE[key])
        let back = where()
        if (!sameSpot(back, start)) {
          await settle()
          back = where()
        }
        if (!sameSpot(back, start)) {
          failures.push(
            `${place}: ${key} then ${OPPOSITE[key]} went ${describeSpot(start)} → ${describeSpot(moved)} → ${describeSpot(back)}`,
          )
        }
      }
    }
    expect(failures).toEqual([])
  })
})
