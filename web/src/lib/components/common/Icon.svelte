<script lang="ts">
  import { ICONS, type IconDefinition, type IconName } from '@/lib/components/common/icons'

  interface Props {
    name: IconName
    saved?: boolean
    size?: number
    class?: string
  }

  let { name, saved = false, size, class: className }: Props = $props()

  const icon = $derived<IconDefinition>(ICONS[name])
  const shapes = $derived(
    name === 'offline' && saved
      ? (icon.savedShapes ?? icon.shapes)
      : icon.shapes,
  )
  const resolvedClass = $derived(className ?? icon.className)
  const resolvedSize = $derived(size)
</script>

<svg
  class={resolvedClass}
  viewBox={icon.viewBox}
  width={resolvedSize ?? icon.width}
  height={resolvedSize ?? icon.height}
  fill={icon.fill ?? 'none'}
  stroke={icon.stroke ?? 'currentColor'}
  stroke-width={icon.strokeWidth ?? 1.8}
  stroke-linecap={icon.strokeLinecap ?? 'round'}
  stroke-linejoin={icon.strokeLinejoin ?? 'round'}
  aria-hidden="true"
>
  {#each shapes as shape}
    {#if shape.type === 'path'}
      <path
        d={shape.d}
        fill={shape.fill}
        stroke={shape.stroke}
        stroke-width={shape.strokeWidth}
      />
    {:else if shape.type === 'circle'}
      <circle
        cx={shape.cx}
        cy={shape.cy}
        r={shape.r}
        fill={shape.fill}
        stroke={shape.stroke}
        stroke-width={shape.strokeWidth}
      />
    {:else if shape.type === 'rect'}
      <rect
        x={shape.x}
        y={shape.y}
        width={shape.width}
        height={shape.height}
        rx={shape.rx}
        fill={shape.fill}
        stroke={shape.stroke}
        stroke-width={shape.strokeWidth}
      />
    {/if}
  {/each}
</svg>
