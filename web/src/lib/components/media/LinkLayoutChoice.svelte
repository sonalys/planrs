<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { LinkShownAs } from "@/lib/models/page/link";

  interface Props {
    current: LinkShownAs;

    choices?: readonly LinkShownAs[];

    label: string;

    disabled?: boolean;

    onchoose: (choice: LinkShownAs) => void;
  }

  let {
    current,
    choices = ["link", "side", "stacked"],
    label,
    disabled = false,
    onchoose,
  }: Props = $props();

  const OPTIONS: Record<
    LinkShownAs,
    { icon: "link" | "layout-side" | "layout-stacked"; label: string }
  > = {
    link: { icon: "link", label: "Show as link" },
    side: { icon: "layout-side", label: "Image beside text" },
    stacked: { icon: "layout-stacked", label: "Image on top" },
  };
</script>

<div class="link-layout-choice" role="group" aria-label={label}>
  {#each choices as choice (choice)}
    <button
      type="button"
      aria-label={OPTIONS[choice].label}
      aria-pressed={current === choice}
      title={OPTIONS[choice].label}
      {disabled}
      onclick={() => {
        if (!disabled && choice !== current) onchoose(choice);
      }}
    >
      <Icon name={OPTIONS[choice].icon} size={16} />
    </button>
  {/each}
</div>
