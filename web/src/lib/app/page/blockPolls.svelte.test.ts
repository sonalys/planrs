import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  readBlock,
  setBlockFields,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { accessState } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { clearNotices } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type DocumentId,
  newDocumentId,
  newSectionId,
  type SectionId,
  userId,
} from '@/lib/models/ids'
import {
  POLL_OPTION_BLOCK_TYPE,
  type PollBlockConfig,
  parsePollConfig,
} from '@/lib/models/page/poll'
import {
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'
import {
  addPollOption,
  blockPollOptions,
  removePollOption,
  renamePollOption,
  togglePollVote,
  updatePollConfig,
} from './blockPolls.svelte'
import { pageDocumentState, refreshSnapshot } from './pageDocument.svelte'
import { clearPageHistory, stepPageHistory } from './pageHistory'
import { referencesState } from './references.svelte'

const ALICE = userId('0190a000-0000-7000-8000-000000000301')
const BOB = userId('0190a000-0000-7000-8000-000000000302')

interface Replica {
  document: WasmCrdtDocument
  sent: Uint8Array[]
  socket: DocumentSocket
}

let pageId: DocumentId

function makeReplica(document: WasmCrdtDocument): Replica {
  const sent: Uint8Array[] = []
  return {
    document,
    sent,
    socket: {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket,
  }
}

function openReplica(replica: Replica): void {
  routingState.selectedId = pageId
  pageDocumentState.crdt = replica.document
  pageDocumentState.socket = replica.socket
  pageDocumentState.collabDoc = null
  refreshSnapshot()
}

function cloneReplica(source: Replica): Replica {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(source.document.encodeState())
  return makeReplica(document)
}

function syncReplicas(first: Replica, second: Replica): void {
  const fromFirst = first.sent.splice(0)
  const fromSecond = second.sent.splice(0)
  for (const update of fromSecond) first.document.applyUpdate(update)
  for (const update of fromFirst) second.document.applyUpdate(update)
}

function seedPollPage(
  poll: PollBlockConfig = { question: 'Where to eat?' },
  labels: readonly string[] = ['Ramen', 'Tacos'],
): { replica: Replica; pollId: SectionId; optionIds: SectionId[] } {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  const pollId = newSectionId()
  const optionIds = labels.map(() => newSectionId())
  document.addBlocks(
    JSON.stringify([
      { block: { id: pollId, type: 'poll', poll } },
      ...optionIds.map((id) => ({
        block: { id, type: POLL_OPTION_BLOCK_TYPE },
        parent: pollId,
      })),
    ]),
  )
  labels.forEach((label, index) => {
    const optionId = optionIds[index]
    if (optionId) setBlockFields(document, optionId, { label })
  })
  const replica = makeReplica(document)
  openReplica(replica)
  return { replica, pollId, optionIds }
}

describe('blockPolls CRDT mutations (DR-0099)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  beforeEach(() => {
    pageId = newDocumentId()
    clearPageHistory()
    clearNotices()
    accessState.pageCanWrite = true
    accessState.pageSchemaBlocked = false
    authState.session = { user_id: ALICE, username: 'alice' }
    referencesState.referenceValues = {}
  })

  // FR-POLL-003, FR-POLL-005
  it('switches single-choice votes atomically and unvotes when clicking the chosen option', async () => {
    const { replica, pollId, optionIds } = seedPollPage()
    const [opt1, opt2] = optionIds
    if (!opt1 || !opt2) throw new Error('missing option ids')

    expect(blockPollOptions(pollId)).toEqual([
      { id: opt1, label: 'Ramen', voters: [] },
      { id: opt2, label: 'Tacos', voters: [] },
    ])

    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(blockPollOptions(pollId)).toEqual([
      { id: opt1, label: 'Ramen', voters: [ALICE] },
      { id: opt2, label: 'Tacos', voters: [] },
    ])

    // Switching option clears the previous vote and sets the new one in a single update.
    replica.sent.length = 0
    expect(await togglePollVote(pollId, opt2)).toBe(true)
    expect(replica.sent).toHaveLength(1)
    expect(blockPollOptions(pollId)).toEqual([
      { id: opt1, label: 'Ramen', voters: [] },
      { id: opt2, label: 'Tacos', voters: [ALICE] },
    ])

    // Clicking the already-chosen option withdraws the vote.
    expect(await togglePollVote(pollId, opt2)).toBe(true)
    expect(blockPollOptions(pollId)).toEqual([
      { id: opt1, label: 'Ramen', voters: [] },
      { id: opt2, label: 'Tacos', voters: [] },
    ])
  })

  // FR-POLL-004, FR-POLL-005
  it('toggles multi-choice votes independently without clearing other options', async () => {
    const { pollId, optionIds } = seedPollPage({
      question: 'Best days?',
      multiple: true,
    })
    const [opt1, opt2] = optionIds
    if (!opt1 || !opt2) throw new Error('missing option ids')

    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(await togglePollVote(pollId, opt2)).toBe(true)
    expect(blockPollOptions(pollId)).toEqual([
      { id: opt1, label: 'Ramen', voters: [ALICE] },
      { id: opt2, label: 'Tacos', voters: [ALICE] },
    ])

    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(blockPollOptions(pollId)).toEqual([
      { id: opt1, label: 'Ramen', voters: [] },
      { id: opt2, label: 'Tacos', voters: [ALICE] },
    ])
  })

  // FR-POLL-005, FR-POLL-009
  it('merges concurrent votes by distinct members and concurrent option renames cleanly', async () => {
    const { replica: first, pollId, optionIds } = seedPollPage()
    const [opt1] = optionIds
    if (!opt1) throw new Error('missing option id')

    const second = cloneReplica(first)

    // Alice votes and renames on replica 1.
    openReplica(first)
    authState.session = { user_id: ALICE, username: 'alice' }
    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(await renamePollOption(pollId, opt1, 'Spicy Ramen')).toBe(true)

    // Concurrently, Bob votes on the same option on replica 2.
    openReplica(second)
    authState.session = { user_id: BOB, username: 'bob' }
    expect(await togglePollVote(pollId, opt1)).toBe(true)

    syncReplicas(first, second)

    openReplica(first)
    expect(blockPollOptions(pollId)[0]).toEqual({
      id: opt1,
      label: 'Spicy Ramen',
      voters: [ALICE, BOB],
    })

    openReplica(second)
    expect(blockPollOptions(pollId)[0]).toEqual({
      id: opt1,
      label: 'Spicy Ramen',
      voters: [ALICE, BOB],
    })
  })

  // FR-POLL-008, FR-POLL-009, FR-POLL-010
  it('adds, renames (preserving votes), and removes poll options with undo/redo', async () => {
    const { pollId, optionIds } = seedPollPage()
    const [opt1, opt2] = optionIds
    if (!opt1 || !opt2) throw new Error('missing option ids')

    expect(await addPollOption(pollId, '   ')).toBeNull()

    const opt3 = await addPollOption(pollId, '  Sushi  ')
    expect(opt3).not.toBeNull()
    if (!opt3) throw new Error('expected option id')
    expect(blockPollOptions(pollId).map((o) => o.label)).toEqual([
      'Ramen',
      'Tacos',
      'Sushi',
    ])

    expect(await togglePollVote(pollId, opt3)).toBe(true)
    expect(await renamePollOption(pollId, opt3, 'Omakase')).toBe(true)
    expect(await renamePollOption(pollId, opt3, '   ')).toBe(false)
    expect(blockPollOptions(pollId)[2]).toEqual({
      id: opt3,
      label: 'Omakase',
      voters: [ALICE],
    })

    expect(await removePollOption(pollId, opt3)).toBe(true)
    expect(blockPollOptions(pollId).map((o) => o.id)).toEqual([opt1, opt2])

    // Undo restores the removed option along with its label and voters.
    await stepPageHistory('undo')
    expect(blockPollOptions(pollId)[2]).toEqual({
      id: opt3,
      label: 'Omakase',
      voters: [ALICE],
    })
  })

  // FR-POLL-008, FR-COLLAB-038: adding an option whose field exceeds CRDT limits
  // fails atomically with zero updates and zero orphan child blocks.
  it('leaves no orphan poll_option child block when addPollOption exceeds field limits', async () => {
    const { replica, pollId, optionIds } = seedPollPage()
    replica.sent.length = 0

    expect(await addPollOption(pollId, 'x'.repeat(300_000))).toBeNull()
    expect(replica.sent).toHaveLength(0)
    expect(blockPollOptions(pollId).map((option) => option.id)).toEqual(
      optionIds,
    )
  })

  // FR-POLL-011, FR-POLL-012, FR-POLL-013
  it('updates poll config and locks voting when closed or past deadline', async () => {
    const { replica, pollId, optionIds } = seedPollPage()
    const [opt1] = optionIds
    if (!opt1) throw new Error('missing option id')

    expect(
      await updatePollConfig(pollId, {
        question: 'Team outing?',
        multiple: true,
        closed: true,
      }),
    ).toBe(true)
    expect(parsePollConfig(readBlock(replica.document, pollId)?.poll)).toEqual({
      question: 'Team outing?',
      multiple: true,
      closed: true,
    })

    // Manually closed poll rejects votes.
    expect(await togglePollVote(pollId, opt1)).toBe(false)
    expect(blockPollOptions(pollId)[0]?.voters).toEqual([])

    // Reopening with a past deadline still locks voting.
    expect(
      await updatePollConfig(pollId, {
        question: 'Team outing?',
        multiple: true,
        deadline: '2020-01-01T00:00:00.000Z',
      }),
    ).toBe(true)
    expect(await togglePollVote(pollId, opt1)).toBe(false)

    // Extending deadline to the future unlocks voting.
    expect(
      await updatePollConfig(pollId, {
        question: 'Team outing?',
        multiple: true,
        deadline: '2099-01-01T00:00:00.000Z',
      }),
    ).toBe(true)
    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(blockPollOptions(pollId)[0]?.voters).toEqual([ALICE])
  })

  // FR-POLL-016, FR-POLL-017, FR-POLL-018, FR-POLL-019
  it('enforces live linked deadlineRef voting locks, supports fail-open states, and round-trips unlink with undo/redo', async () => {
    const remoteDoc = newDocumentId()
    const { replica, pollId, optionIds } = seedPollPage()
    const [opt1] = optionIds
    if (!opt1) throw new Error('missing option id')

    const refKey = referenceValueKey(remoteDoc, null, 'due')

    // Linking a remote property stores deadlineRef without static deadline.
    expect(
      await updatePollConfig(pollId, {
        question: 'Linked poll',
        deadlineRef: { $ref: remoteDoc, property: 'due' },
      }),
    ).toBe(true)
    expect(parsePollConfig(readBlock(replica.document, pollId)?.poll)).toEqual({
      question: 'Linked poll',
      deadlineRef: { $ref: remoteDoc, property: 'due' },
    })

    // Expired linked date locks voting.
    referencesState.referenceValues = { [refKey]: '2020-01-01' }
    expect(await togglePollVote(pollId, opt1)).toBe(false)
    expect(blockPollOptions(pollId)[0]?.voters).toEqual([])

    // Redacted, offline, and missing linked values fail open for voting.
    referencesState.referenceValues = { [refKey]: REDACTED_REFERENCE }
    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(blockPollOptions(pollId)[0]?.voters).toEqual([ALICE])

    referencesState.referenceValues = { [refKey]: OFFLINE_REFERENCE }
    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(blockPollOptions(pollId)[0]?.voters).toEqual([])

    // Future linked date allows voting; unlinking snapshots static deadline and supports undo.
    referencesState.referenceValues = { [refKey]: '2099-06-15' }
    expect(await togglePollVote(pollId, opt1)).toBe(true)
    expect(blockPollOptions(pollId)[0]?.voters).toEqual([ALICE])

    expect(
      await updatePollConfig(pollId, {
        question: 'Linked poll',
        deadline: '2099-06-16T00:00:00.000Z',
      }),
    ).toBe(true)
    expect(parsePollConfig(readBlock(replica.document, pollId)?.poll)).toEqual({
      question: 'Linked poll',
      deadline: '2099-06-16T00:00:00.000Z',
    })

    await stepPageHistory('undo')
    expect(parsePollConfig(readBlock(replica.document, pollId)?.poll)).toEqual({
      question: 'Linked poll',
      deadlineRef: { $ref: remoteDoc, property: 'due' },
    })

    // Same-page property reference reads live page properties first, even if
    // referencesState.referenceValues still holds a stale cached future date.
    replica.document.setProperty(
      'due',
      JSON.stringify({ type: 'date', value: '2020-01-01' }),
    )
    refreshSnapshot()
    referencesState.referenceValues = {
      [referenceValueKey(pageId, null, 'due')]: '2099-01-01',
    }
    expect(
      await updatePollConfig(pollId, {
        question: 'Self-linked poll',
        deadlineRef: { $ref: pageId, property: 'due' },
      }),
    ).toBe(true)
    expect(await togglePollVote(pollId, opt1)).toBe(false)
  })

  // FR-POLL-014
  it('refuses every poll mutation when the page is read-only or unsigned-in', async () => {
    const { pollId, optionIds } = seedPollPage()
    const [opt1] = optionIds
    if (!opt1) throw new Error('missing option id')

    accessState.pageCanWrite = false
    expect(await togglePollVote(pollId, opt1)).toBe(false)
    expect(await updatePollConfig(pollId, { question: 'Nope' })).toBe(false)
    expect(await addPollOption(pollId, 'Extra')).toBeNull()
    expect(await renamePollOption(pollId, opt1, 'Nope')).toBe(false)
    expect(await removePollOption(pollId, opt1)).toBe(false)

    // Also refuses voting when signed out even if pageCanWrite is true.
    accessState.pageCanWrite = true
    authState.session = null
    expect(await togglePollVote(pollId, opt1)).toBe(false)
  })
})
