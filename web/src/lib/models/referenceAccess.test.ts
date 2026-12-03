import { describe, expect, it } from 'vitest'
import { referenceAccessKind, referenceVisibility } from './referenceAccess'

const TARGET = '0190a000-0000-7000-8000-000000000202'

describe('referenceAccessKind', () => {
  it('distinguishes missing metadata from a denial', () => {
    expect(referenceAccessKind(null, TARGET)).toBe('unknown')
    expect(referenceAccessKind(undefined, TARGET)).toBe('unavailable')
    expect(referenceAccessKind({ canReadDocumentById: () => true }, TARGET)).toBe(
      'readable',
    )
    expect(
      referenceAccessKind({ canReadDocumentById: () => false }, TARGET),
    ).toBe('unreadable')
  })

  it('treats a malformed target as unavailable', () => {
    expect(
      referenceAccessKind(
        {
          canReadDocumentById: () => {
            throw new Error('invalid id')
          },
        },
        TARGET,
      ),
    ).toBe('unavailable')
  })
})

describe('referenceVisibility', () => {
  it('requests an unknown target online but keeps it hidden until resolved', () => {
    expect(
      referenceVisibility('unknown', { denied: false, online: true }),
    ).toEqual({ visible: false, request: true, offline: false })
  })

  // FR-ACCESS-012: hidden, but as not available offline, not redacted.
  it('fails closed offline for an unknown target, as not available offline', () => {
    expect(
      referenceVisibility('unknown', { denied: false, online: false }),
    ).toEqual({ visible: false, request: false, offline: true })
  })

  it('hides a server denial even when the local snapshot still says readable', () => {
    expect(
      referenceVisibility('readable', { denied: true, online: true }),
    ).toEqual({ visible: false, request: false, offline: false })
    expect(
      referenceVisibility('unknown', { denied: true, online: true }),
    ).toEqual({ visible: false, request: false, offline: false })
    // FR-ACCESS-012: a denial stays a denial offline.
    expect(
      referenceVisibility('unknown', { denied: true, online: false }),
    ).toEqual({ visible: false, request: false, offline: false })
  })

  it('hides unreadable targets', () => {
    expect(
      referenceVisibility('unreadable', { denied: false, online: true }),
    ).toEqual({ visible: false, request: false, offline: false })
    // FR-ACCESS-012: the local model saying no is a denial offline too.
    expect(
      referenceVisibility('unreadable', { denied: false, online: false }),
    ).toEqual({ visible: false, request: false, offline: false })
  })

  it('shows readable targets and keeps the WASM-unavailable fallback', () => {
    expect(
      referenceVisibility('readable', { denied: false, online: false }),
    ).toEqual({ visible: true, request: false, offline: false })
    expect(
      referenceVisibility('unavailable', { denied: false, online: false }),
    ).toEqual({ visible: true, request: false, offline: false })
  })
})
