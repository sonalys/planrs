import { describe, expect, it } from 'vitest'
import { WIRE_VERSION } from '@/lib/api/wire'
import fingerprints from './schemaFingerprint.json'
import {
  editorSchemaDescription,
  editorSchemaFingerprint,
} from './schemaFingerprint'

interface FingerprintEntry {
  wire: number
  fingerprint: string
}

const entries: FingerprintEntry[] = fingerprints

describe('editor schema fingerprint', () => {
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
  it('lists wire versions in increasing order, ending at the current one', () => {
    expect(entries.length).toBeGreaterThan(0)
    for (let index = 1; index < entries.length; index += 1) {
      expect(
        entries[index].wire,
        `entry ${index} must name a newer wire version than entry ${index - 1}`,
      ).toBeGreaterThan(entries[index - 1].wire)
    }
    expect(
      entries.at(-1)?.wire,
      'add an entry for the current wire version, with the fingerprint it has',
    ).toBe(WIRE_VERSION)
    for (const entry of entries) {
      expect(entry.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    }
  })
  it('records the layout bump of wire 3 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(3)).toBeDefined()
    expect(fingerprint(3)).toBe(fingerprint(2))
  })
  it('records the layout bump of wire 4 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(4)).toBeDefined()
    expect(fingerprint(4)).toBe(fingerprint(3))
  })
  it('records the layout bump of wire 8 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(8)).toBeDefined()
    expect(fingerprint(8)).toBe(fingerprint(7))
  })
  it('records the layout bump of wire 9 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(9)).toBeDefined()
    expect(fingerprint(9)).toBe(fingerprint(8))
  })
  it('records the layout bump of wire 10 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(10)).toBeDefined()
    expect(fingerprint(10)).toBe(fingerprint(9))
  })
  it('records the layout bump of wire 11 with an unchanged schema', () => {
    const fingerprint = (wire: number) =>
      entries.find((entry) => entry.wire === wire)?.fingerprint
    expect(fingerprint(11)).toBeDefined()
    expect(fingerprint(11)).toBe(fingerprint(10))
  })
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
