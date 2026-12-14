<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import { copyContent } from "@/lib/editor/clipboardCommands";
  import { linkCopyContent } from "./linkCopy";

  interface Props {
    href: string;

    formats?: Record<string, string>;
  }

  let { href, formats = {} }: Props = $props();

  let outcome = $state<"copied" | "failed" | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function copy(): Promise<void> {
    const copied = await copyContent(linkCopyContent(href, formats));
    if (timer) clearTimeout(timer);
    outcome = null;
    requestAnimationFrame(() => {
      outcome = copied ? "copied" : "failed";
    });
    timer = setTimeout(() => {
      outcome = null;
      timer = null;
    }, 1600);
  }
</script>

<button
  type="button"
  class="link-copy-button"
  aria-label="Copy link"
  title="Copy link"
  data-copied={outcome === "copied" ? "" : undefined}
  data-failed={outcome === "failed" ? "" : undefined}
  onclick={copy}
>
  <Icon name={outcome === "copied" ? "check" : "copy"} size={16} />
</button>
<span class="link-copy-status" role="status">
  {outcome === "copied" ? "Copied" : outcome === "failed" ? "Copy failed" : ""}
</span>
