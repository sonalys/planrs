import { describe, expect, it } from 'vitest'
import { WIRE_VERSION } from '@/lib/api/wire'
import fingerprints from './schemaFingerprint.json'
import {
  editorSchemaDescription,
  editorSchemaFingerprint,
} from './schemaFingerprint'

/*
 * FR-WS-016: a change to the editor's document schema raises the wire
 * version, so a browser running an older schema is disconnected and reloads
 * before it opens a document written with the newer one.
 * `schemaFingerprint.json` is append-only: one entry per wire version that
 * changed the schema.
 */

interface FingerprintEntry {
  wire: number
  fingerprint: string
}

const entries: FingerprintEntry[] = fingerprints

describe('editor schema fingerprint', () => {
  // FR-WS-016
  // FR-WS-017: a change of the stored layout raises the wire version.
  it('matches the last recorded wire version', async () => {
    const fingerprint = await editorSchemaFingerprint()
    const last = entries.at(-1)
    if (fingerprint !== last?.fingerprint) {
      expect.fail(
        [
          'The editor schema changed: raise `version` in src/controller/websocket.protocol, ' +
            'run `make wire`, and append { wire: <new version>, fingerprint: ' +
            `${fingerprint} } to schemaFingerprint.json.`,
          `Recorded: ${JSON.stringify(last)}`,
          'Current schema description:',
          JSON.stringify(JSON.parse(editorSchemaDescription()), null, 2),
        ].join('\n'),
      )
    }
  })

  // FR-WS-016
  it('lists wire versions in increasing order, ending at the current one', () => {
    expect(entries.length).toBeGreaterThan(0)
    for (let index = 1; index < entries.length; index += 1) {
      expect(
        entries[index].wire,
        `entry ${index} must name a newer wire version than entry ${index - 1}`,
      ).toBeGreaterThan(entries[index - 1].wire)
    }
    // The last entry names the version the build speaks: a version raised
    // for any reason gets an entry, so a later change of the schema cannot
    // be recorded under a version browsers already speak.
    expect(
      entries.at(-1)?.wire,
      'add an entry for the current wire version, with the fingerprint it has',
    ).toBe(WIRE_VERSION)
    for (const entry of entries) {
      expect(entry.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  // FR-WS-016, DR-0068 (j): wire 3 changed the stored layout of a page's
  // properties (by id, package 6a-3c), not the editor's schema, so its
  // entry carries the fingerprint wire 2 recorded.
  it('records the layout bump of wire 3 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(3)).toBeDefined()
    expect(fingerprint(3)).toBe(fingerprint(2))
  })

  // FR-WS-016, DR-0076 (FR-AUTO-231): wire 4 added the optional bounded `ui`
  // layout field on stored shape-2 automation rules, not an editor schema
  // change, so its entry carries the fingerprint wire 3 recorded.
  it('records the layout bump of wire 4 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(4)).toBeDefined()
    expect(fingerprint(4)).toBe(fingerprint(3))
  })

  // FR-WS-017, DR-0096 (FR-AUTO-284, FR-AUTO-289): wire 8 added the
  // `map:automation-traces` CRDT root and optional shape-2 trace metadata
  // (`RuleAction::Let`, `TraceMeta`, traced boolean condition trees), not an
  // editor schema change, so its entry carries the fingerprint wire 7 recorded.
  it('records the layout bump of wire 8 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(8)).toBeDefined()
    expect(fingerprint(8)).toBe(fingerprint(7))
  })

  // FR-WS-017, DR-0100 (FR-COLLAB-088): wire 9 added the `map:commenters`
  // CRDT register root, not an editor schema change, so its entry carries the
  // fingerprint wire 8 recorded.
  it('records the layout bump of wire 9 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(9)).toBeDefined()
    expect(fingerprint(9)).toBe(fingerprint(8))
  })

  // FR-WS-017, DR-0103 (FR-ACCESS-017, FR-ACCESS-018): wire 10 added `none`
  // access relations and `inherit = none` inheritance breaks in
  // `AccessChanged` snapshots, not an editor schema change, so its entry
  // carries the fingerprint wire 9 recorded.
  it('records the layout bump of wire 10 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(10)).toBeDefined()
    expect(fingerprint(10)).toBe(fingerprint(9))
  })

  // FR-WS-016
  it('describes the schema without depending on extension order', () => {
    const description = JSON.parse(editorSchemaDescription())
    expect(Object.keys(description)).toEqual(['page', 'sectionContent', 'text'])
    expect(Object.keys(description.page.nodes)).toEqual(
      [...Object.keys(description.page.nodes)].sort(),
    )
    expect(description.page.nodes).toHaveProperty('section')
    expect(description.page.nodes).toHaveProperty('widget')
    expect(description.text.nodes).not.toHaveProperty('h')
    expect(description.page.marks).toHaveProperty('link')
  })
})
