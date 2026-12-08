import { describe, expect, it } from 'vitest'
import { queuedBlobCount } from '@/lib/api/offline'
import './connection.svelte'
import { noticesState } from './notices.svelte'

/*
 * Requirements: when this page can no longer use the device's storage,
 * because a newer version of the app upgraded it in another tab, the member
 * is told once to reload, rather than losing the page's writes unseen.
 */

describe('the device storage upgraded by another tab', () => {
  it('tells the member to reload this page', async () => {
    expect(await queuedBlobCount()).toBe(0)

    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('planrs-offline', 99)
      request.onsuccess = () => {
        request.result.close()
        resolve()
      }
      request.onerror = () => reject(request.error)
    })

    expect(noticesState.noticeTone).toBe('warning')
    expect(noticesState.editorNotice).toBe(
      'A newer version of planrs was opened in another tab. Reload this page to keep saving changes on this device.',
    )
  })
})
