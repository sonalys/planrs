import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { richTextRoot } from '@/lib/collab/pageBody'
import { LABELS_ROOT } from '@/lib/collab/entryLabels.svelte'
import * as stored from './storedNames'

/*
 * DR-0068 package 5 step 5d-2: the names the editor stores are the format's
 * (`fixtures/rich-text/v1/names.json`), and the core reads stored rich text
 * by the same names (`crates/planrs-crdt/src/lib.rs`), so the two cannot drift apart.
 */

// Tests run from `web/`, as `src/test/setup.ts` assumes.
const names = JSON.parse(
  readFileSync(resolve('../fixtures/rich-text/v1/names.json'), 'utf8'),
) as {
  elements: Record<string, { attributes: Record<string, unknown> }>
  marks: Record<string, { keys: Record<string, unknown> }>
  roots: Record<string, unknown>
}
const crdt = readFileSync(resolve('../crates/planrs-crdt/src/lib.rs'), 'utf8')

/** The value of a `&str` constant of `crates/planrs-crdt/src/lib.rs`. */
function rustConstant(name: string): string {
  const found = new RegExp(
    `^(?:pub )?const ${name}: &str = "([^"\\\\]*)";$`,
    'm',
  ).exec(crdt)
  if (!found) throw new Error(`crates/planrs-crdt/src/lib.rs: no constant ${name}`)
  return found[1]
}

const ELEMENTS = [
  stored.SECTION_NODE,
  stored.WIDGET_NODE,
  stored.REF_NODE,
  stored.MENTION_NODE,
  stored.PARAGRAPH_NODE,
  stored.HEADING_NODE,
  stored.BULLET_LIST_NODE,
  stored.ORDERED_LIST_NODE,
  stored.LIST_ITEM_NODE,
  stored.QUOTE_NODE,
  stored.CODE_BLOCK_NODE,
  stored.RULE_NODE,
  stored.BREAK_NODE,
]

const ATTRIBUTES: [string, string][] = [
  [stored.REF_NODE, stored.REF_DOC_ATTR],
  [stored.REF_NODE, stored.REF_SECTION_ATTR],
  [stored.REF_NODE, stored.REF_PROPERTY_ATTR],
  [stored.REF_NODE, stored.REF_PATH_ATTR],
  [stored.MENTION_NODE, stored.MENTION_USER_ATTR],
  [stored.HEADING_NODE, stored.HEADING_LEVEL_ATTR],
  [stored.HEADING_NODE, stored.ALIGN_ATTR],
  [stored.PARAGRAPH_NODE, stored.ALIGN_ATTR],
  [stored.CODE_BLOCK_NODE, stored.CODE_LANG_ATTR],
]

const MARKS = [
  stored.BOLD_MARK,
  stored.ITALIC_MARK,
  stored.UNDERLINE_MARK,
  stored.STRIKE_MARK,
  stored.CODE_MARK,
  stored.LINK_MARK,
  stored.COLOR_MARK,
]

describe('storedNames (DR-0068 5d-2)', () => {
  it('names only what the format lists', () => {
    for (const element of ELEMENTS) {
      expect(names.elements[element], element).toBeDefined()
    }
    for (const [element, attribute] of ATTRIBUTES) {
      expect(
        names.elements[element]?.attributes[attribute],
        `${element}.${attribute}`,
      ).toBeDefined()
    }
    for (const mark of MARKS) {
      expect(names.marks[mark], mark).toBeDefined()
    }
    expect(names.marks[stored.COLOR_MARK]?.keys[stored.COLOR_VALUE_ATTR]).toBeDefined()
    expect(names.roots[richTextRoot(stored.PAGE_BODY_ROOT)]).toBeDefined()
    expect(names.roots[LABELS_ROOT]).toBeDefined()
  })

  it('names what the core reads by the same names', () => {
    expect(rustConstant('MENTION_NODE')).toBe(stored.MENTION_NODE)
    expect(rustConstant('MENTION_USER_ATTR')).toBe(stored.MENTION_USER_ATTR)
    expect(rustConstant('BODY_ROOT')).toBe(richTextRoot(stored.PAGE_BODY_ROOT))
    expect(rustConstant('LABELS_ROOT')).toBe(LABELS_ROOT)
  })
})
