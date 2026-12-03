import { describe, expect, it } from 'vitest'
import { cacheLocalUpdate, newUpdateKey } from '@/lib/api/offline'
import {
  claimRefusal,
  discardUpdatesRequiring,
  updateOutcome,
} from '@/lib/api/socket'
import { documentId } from '@/lib/models/ids'
import { indexStateWithFolder } from '@/test/crdtFixtures'
import './connection.svelte'
import { documentsState } from './documents.svelte'
import { noticesState } from './notices.svelte'

/*
 * Requirements (FR-SYNC-037, DR-0051): when the server finally refuses
 * changes, the member is told what could not be saved, once. A writer that
 * tells the member itself claims its refusal, and the generic notice stays
 * away.
 */
describe('changes the server refused', () => {
  /** A pending write to `list` that names `entry`, a document made here. */
  async function writeNaming(
    list: ReturnType<typeof documentId>,
    entry: ReturnType<typeof documentId>,
  ): Promise<string> {
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const key = newUpdateKey()
    await cacheLocalUpdate(list, key, update, [entry])
    return key
  }

  // FR-SYNC-037
  it('names the document whose changes could not be saved', async () => {
    const list = documentId('0190a000-0000-7000-8000-000000000b01')
    const entry = documentId('0190a000-0000-7000-8000-000000000b02')
    documentsState.pageTitles = { ...documentsState.pageTitles, [list]: 'Groceries' }
    await writeNaming(list, entry)
    noticesState.editorNotice = ''

    await discardUpdatesRequiring(entry, 'Forbidden')

    await expect
      .poll(() => noticesState.editorNotice)
      .toBe('Some changes to “Groceries” could not be saved: Forbidden')
    expect(noticesState.noticeTone).toBe('error')
  })

  // FR-SYNC-037
  it('leaves the notice to a writer that claimed the refusal', async () => {
    const list = documentId('0190a000-0000-7000-8000-000000000b03')
    const entry = documentId('0190a000-0000-7000-8000-000000000b04')
    const key = await writeNaming(list, entry)
    void updateOutcome(key).then((outcome) => {
      if (outcome === 'refused') claimRefusal(key)
    })
    noticesState.editorNotice = ''

    await discardUpdatesRequiring(entry, 'Forbidden')
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(noticesState.editorNotice).toBe('')
  })
})
