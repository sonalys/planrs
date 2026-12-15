<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";

  interface Props {
    text: string;
  }

  let { text }: Props = $props();

  type Segment =
    | { kind: "text"; text: string }
    | {
        kind: "ref";
        refKind:
          | "checklist"
          | "table"
          | "comments"
          | "poll"
          | "recurring"
          | "property";
        prefix: string;
        name: string;
      };

  const REF_STOP_RE =
    /\s+(?:(?:==|!=|>=|<=|[=><+→])(?=\s|$)|closed(?=\s+or\b|$)|(?:comment added|reply added|reaction added|reaction removed|like added|like removed|dislike added|dislike removed|vote added|vote removed|deadline reached|task completed|task due|changed|changes|added|removed|equals|does not equal|contains|does not contain|greater than|greater or equal|less than|less or equal|after|on or after|before|on or before|is empty|is not empty|is set|starts with|ends with|matches|any item|every item)\b)|\s*[›()[\]{},"#]|\.(?:checked|label|changed|added|removed|comment_added|reply_added|reaction_added|reaction_removed|like_added|like_removed|dislike_added|dislike_removed|vote_added|vote_removed|closed|deadline|task_completed|task_due|trim|lower|upper|length|count|sum|first|last|nth|map|filter)\b/i;

  const segments = $derived.by<Segment[]>(() => {
    if (!text.includes("#")) return [{ kind: "text", text }];
    const out: Segment[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      const hashIdx = text.indexOf("#", cursor);
      if (hashIdx === -1) {
        out.push({ kind: "text", text: text.slice(cursor) });
        break;
      }
      if (text[hashIdx + 1] === "{") {
        out.push({ kind: "text", text: text.slice(cursor, hashIdx + 2) });
        cursor = hashIdx + 2;
        continue;
      }
      if (hashIdx > cursor) {
        out.push({ kind: "text", text: text.slice(cursor, hashIdx) });
      }
      const rest = text.slice(hashIdx + 1);
      const stopMatch = REF_STOP_RE.exec(rest);
      const rawToken = (
        stopMatch ? rest.slice(0, stopMatch.index) : rest
      ).trimEnd();
      if (!rawToken) {
        out.push({ kind: "text", text: "#" });
        cursor = hashIdx + 1;
        continue;
      }
      let refKind:
        | "checklist"
        | "table"
        | "comments"
        | "poll"
        | "recurring"
        | "property" = "property";
      let prefix = "#";
      let name = rawToken;
      if (/^Checklist:\s*/i.test(rawToken)) {
        refKind = "checklist";
        const m = /^Checklist:\s*/i.exec(rawToken);
        prefix = `#${m?.[0] ?? "Checklist: "}`;
        name = rawToken.slice(m?.[0].length ?? 0) || "Checklist";
      } else if (/^Table:\s*/i.test(rawToken)) {
        refKind = "table";
        const m = /^Table:\s*/i.exec(rawToken);
        prefix = `#${m?.[0] ?? "Table: "}`;
        name = rawToken.slice(m?.[0].length ?? 0) || "Table";
      } else if (/^Comments:\s*/i.test(rawToken)) {
        refKind = "comments";
        const m = /^Comments:\s*/i.exec(rawToken);
        prefix = `#${m?.[0] ?? "Comments: "}`;
        name = rawToken.slice(m?.[0].length ?? 0) || "Comments";
      } else if (/^Poll:\s*/i.test(rawToken)) {
        refKind = "poll";
        const m = /^Poll:\s*/i.exec(rawToken);
        prefix = `#${m?.[0] ?? "Poll: "}`;
        name = rawToken.slice(m?.[0].length ?? 0) || "Poll";
      } else if (/^Recurring tasks:\s*/i.test(rawToken)) {
        refKind = "recurring";
        const m = /^Recurring tasks:\s*/i.exec(rawToken);
        prefix = `#${m?.[0] ?? "Recurring tasks: "}`;
        name = rawToken.slice(m?.[0].length ?? 0) || "Recurring tasks";
      }
      out.push({ kind: "ref", refKind, prefix, name });
      cursor = hashIdx + 1 + rawToken.length;
    }
    return out;
  });
</script>

<span class="flow-ref-text">
  {#each segments as seg, idx (idx)}{#if seg.kind === "ref"}<span
        class="flow-ref-chip"
        data-ref-kind={seg.refKind}
      >
        {#if seg.refKind === "checklist"}<Icon
            name="checklist"
            size={11}
            class="flow-ref-icon"
          /><span class="visually-hidden">
            {seg.prefix}
          </span>{:else if seg.refKind === "table"}<Icon
            name="table"
            size={11}
            class="flow-ref-icon"
          /><span class="visually-hidden">
            {seg.prefix}
          </span>{:else if seg.refKind === "comments"}<Icon
            name="comment"
            size={11}
            class="flow-ref-icon"
          /><span class="visually-hidden">
            {seg.prefix}
          </span>{:else if seg.refKind === "poll"}<Icon
            name="poll"
            size={11}
            class="flow-ref-icon"
          /><span class="visually-hidden">{seg.prefix}</span>{:else if seg.refKind === "recurring"}<Icon
            name="clock"
            size={11}
            class="flow-ref-icon"
          /><span class="visually-hidden">{seg.prefix}</span>{:else}<span
            class="flow-ref-hash"
          >#</span>{/if}<span class="flow-ref-name">{seg.name}</span>
      </span>{:else}<span class="flow-ref-plain">{seg.text}</span>{/if}{/each}
</span>
