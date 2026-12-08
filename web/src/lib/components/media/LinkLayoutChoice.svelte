<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { LinkShownAs } from '@/lib/models/page/link'

  interface Props {
    /** How the link is shown now; that choice is reported as pressed. */
    current: LinkShownAs
    /** The choices offered, in the order they are shown. */
    choices?: readonly LinkShownAs[]
    /** The group's accessible name, which says which link it changes. */
    label: string
    /** A choice other than `current` was made. */
    onchoose: (choice: LinkShownAs) => void
  }

  let {
    current,
    choices = ['link', 'side', 'stacked'],
    label,
    onchoose,
  }: Props = $props()

  const OPTIONS: Record<
    LinkShownAs,
    { icon: 'link' | 'layout-side' | 'layout-stacked'; label: string }
  > = {
    link: { icon: 'link', label: 'Show as link' },
    side: { icon: 'layout-side', label: 'Image beside text' },
    stacked: { icon: 'layout-stacked', label: 'Image on top' },
  }
</script>

<!-- FR-LINK-042: one control for the three ways a link is shown, the same
     on a link block's card and in the link editor of a link in the text. -->
<div class="link-layout-choice" role="group" aria-label={label}>
  {#each choices as choice (choice)}
    <button
      type="button"
      aria-label={OPTIONS[choice].label}
      aria-pressed={current === choice}
      title={OPTIONS[choice].label}
      onclick={() => {
        if (choice !== current) onchoose(choice)
      }}
    >
      <Icon name={OPTIONS[choice].icon} size={16} />
    </button>
  {/each}
</div>
