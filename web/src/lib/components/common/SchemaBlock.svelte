<script lang="ts" module>
  import type { DslType } from "@/lib/models/automations/automations";
  import { flowTypeLabel } from "@/lib/models/automations/flowTypes";

  export interface SchemaLine {
    indent: number;
    prefix?: string;
    key?: string;
    type?: string;
    suffix?: string;
    doc?: string;
  }

  function appendRecordLines(
    lines: SchemaLine[],
    fields: Record<string, DslType>,
    indent: number,
    docs?: Record<string, string>,
  ): void {
    const entries = Object.entries(fields);
    for (const [index, [name, fieldType]] of entries.entries()) {
      const comma = index < entries.length - 1 ? "," : "";
      const doc = docs?.[name]?.trim();
      if (doc) {
        for (const docLine of doc.split("\n")) {
          lines.push({ indent, doc: docLine.trim() });
        }
      }
      if (
        fieldType.type === "record" &&
        Object.keys(fieldType.fields).length > 0
      ) {
        lines.push({ indent, key: name, suffix: "{" });
        appendRecordLines(lines, fieldType.fields, indent + 1);
        lines.push({ indent, suffix: `}${comma}` });
      } else if (
        fieldType.type === "list" &&
        fieldType.item?.type === "record" &&
        Object.keys(fieldType.item.fields).length > 0
      ) {
        lines.push({ indent, key: name, suffix: "[]{" });
        appendRecordLines(lines, fieldType.item.fields, indent + 1);
        lines.push({ indent, suffix: `}${comma}` });
      } else {
        lines.push({
          indent,
          key: name,
          type: flowTypeLabel(fieldType),
          suffix: comma,
        });
      }
    }
  }

  export function prettySchemaLines(
    type: DslType,
    docs?: Record<string, string>,
  ): SchemaLine[] {
    if (type.type === "record" && Object.keys(type.fields).length > 0) {
      const lines: SchemaLine[] = [{ indent: 0, prefix: "{" }];
      appendRecordLines(lines, type.fields, 1, docs);
      lines.push({ indent: 0, suffix: "}" });
      return lines;
    }
    if (
      type.type === "list" &&
      type.item?.type === "record" &&
      Object.keys(type.item.fields).length > 0
    ) {
      const lines: SchemaLine[] = [{ indent: 0, prefix: "[]{" }];
      appendRecordLines(lines, type.item.fields, 1, docs);
      lines.push({ indent: 0, suffix: "}" });
      return lines;
    }
    return [];
  }
</script>

<script lang="ts">
  interface Props {
    lines: readonly SchemaLine[];
    ariaLabel: string;
  }

  let { lines, ariaLabel }: Props = $props();
</script>

<pre class="schema-block" aria-label={ariaLabel}><code
    >{#each lines as line, index (index)}{"  ".repeat(
        line.indent,
      )}{#if line.doc}<span class="schema-doc">// {line.doc}</span
        >{:else}{#if line.prefix}<span class="schema-brace">{line.prefix}</span
          >{/if}{#if line.key}<span class="schema-key">{line.key}</span><span
            class="schema-brace"
            >: </span>{/if}{#if line.type}<span class="schema-type"
            >{line.type}</span
          >{/if}{#if line.suffix}<span class="schema-brace">{line.suffix}</span
          >{/if}{/if}{#if index < lines.length - 1}{"\n"}{/if}{/each}</code
  ></pre>

<style>
  .schema-block {
    margin: 0;
    padding: 0.55rem 0.75rem;
    border-radius: var(--radius-md, 6px);
    border: 1px solid var(--border);
    background: var(--bg);
    font-family: var(--mono);
    font-size: 0.78rem;
    line-height: 1.5;
    white-space: pre;
    overflow-x: auto;
  }

  .schema-block code {
    padding: 0;
    background: transparent;
    font-size: inherit;
    color: inherit;
    overflow-wrap: normal;
  }

  .schema-brace {
    color: var(--muted);
  }

  .schema-key {
    color: var(--text);
  }

  .schema-type {
    color: var(--accent);
  }

  .schema-doc {
    color: var(--muted);
    font-style: italic;
  }
</style>
