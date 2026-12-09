<!--
  @component
  Renders flow display text with `#` value references styled as inline planrs
  reference chips (matching `.expression-chip` in `editor.css`), replacing
  verbose `#Checklist: ` / `#Table: ` prefixes visually with crisp `checklist`
  / `table` icons while keeping full DOM text accessible (`FR-AUTO-250`,
  `FR-EDITOR-065`).
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'

  interface Props {
    text: string
  }

  let { text }: Props = $props()

  type Segment =
    | { kind: 'text'; text: string }
    | {
        kind: 'ref'
        refKind: 'checklist' | 'table' | 'property'
        prefix: string
        name: string
      }

  /**
   * Splits `text` into plain text runs and inline `#Reference` chips.
   * Handles multi-word names (`#Checklist: Checklist 1`, `#Table: Budget › #Amount`,
   * `old(#Status)`, `#Checklist: Tasks.checked`) while stopping cleanly before
   * operators, event suffixes, and punctuation.
   */
  const REF_STOP_RE =
    /\s+(?:(?:==|!=|>=|<=|[=><+→])(?=\s|$)|(?:changed|changes|added|removed|equals|does not equal|contains|does not contain|greater than|greater or equal|less than|less or equal|after|on or after|before|on or before|is empty|is not empty|is set|starts with|ends with|matches|any item|every item)\b)|\s*[›()[\]{},"#]|\.(?:checked|label|changed|added|removed|trim|lower|upper|length|count|sum|first|last|nth|map|filter)\b/i

  const segments = $derived.by<Segment[]>(() => {
    if (!text.includes('#')) return [{ kind: 'text', text }]
    const out: Segment[] = []
    let cursor = 0
    while (cursor < text.length) {
      const hashIdx = text.indexOf('#', cursor)
      if (hashIdx === -1) {
        out.push({ kind: 'text', text: text.slice(cursor) })
        break
      }
      // Don't treat Rhai map literals `#{ ... }` as references.
      if (text[hashIdx + 1] === '{') {
        out.push({ kind: 'text', text: text.slice(cursor, hashIdx + 2) })
        cursor = hashIdx + 2
        continue
      }
      if (hashIdx > cursor) {
        out.push({ kind: 'text', text: text.slice(cursor, hashIdx) })
      }
      const rest = text.slice(hashIdx + 1)
      const stopMatch = REF_STOP_RE.exec(rest)
      const rawToken = (stopMatch ? rest.slice(0, stopMatch.index) : rest).trimEnd()
      if (!rawToken) {
        out.push({ kind: 'text', text: '#' })
        cursor = hashIdx + 1
        continue
      }
      let refKind: 'checklist' | 'table' | 'property' = 'property'
      let prefix = '#'
      let name = rawToken
      if (/^Checklist:\s*/i.test(rawToken)) {
        refKind = 'checklist'
        const m = /^Checklist:\s*/i.exec(rawToken)
        prefix = `#${m?.[0] ?? 'Checklist: '}`
        name = rawToken.slice(m?.[0].length ?? 0) || 'Checklist'
      } else if (/^Table:\s*/i.test(rawToken)) {
        refKind = 'table'
        const m = /^Table:\s*/i.exec(rawToken)
        prefix = `#${m?.[0] ?? 'Table: '}`
        name = rawToken.slice(m?.[0].length ?? 0) || 'Table'
      }
      out.push({ kind: 'ref', refKind, prefix, name })
      cursor = hashIdx + 1 + rawToken.length
    }
    return out
  })
</script>

<span class="flow-ref-text"
  >{#each segments as seg, idx (idx)}{#if seg.kind === 'ref'}<span
        class="flow-ref-chip"
        data-ref-kind={seg.refKind}
        >{#if seg.refKind === 'checklist'}<Icon
            name="checklist"
            size={11}
            class="flow-ref-icon"
          /><span class="visually-hidden">{seg.prefix}</span>{:else if seg.refKind === 'table'}<Icon
            name="table"
            size={11}
            class="flow-ref-icon"
          /><span class="visually-hidden">{seg.prefix}</span>{:else}<span class="flow-ref-hash"
            >#</span
          >{/if}<span class="flow-ref-name">{seg.name}</span></span
      >{:else}<span class="flow-ref-plain">{seg.text}</span>{/if}{/each}</span
>
