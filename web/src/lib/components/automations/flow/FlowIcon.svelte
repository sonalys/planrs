<!--
  @component
  Decorative SVG icon glyphs for Visual Automation Flow Canvas node categories,
  canvas controls, and inspector widgets (`aria-hidden="true"`, `currentColor`).
-->
<script lang="ts">
  export type FlowIconName =
    | 'trigger'
    | 'schedule'
    | 'formula'
    | 'value'
    | 'condition'
    | 'gate'
    | 'transform'
    | 'text'
    | 'loop'
    | 'set'
    | 'append'
    | 'plugin'
    | 'expression'
    | 'tidy'
    | 'fit'
    | 'zoom-in'
    | 'zoom-out'
    | 'arrow-up'
    | 'arrow-down'
    | 'code'
    | 'pill'
    | 'info'
    | 'pause'
    | 'play'
    | 'undo'
    | 'redo'

  interface Props {
    name: FlowIconName
    size?: number
    class?: string
  }

  let { name, size = 15, class: className = '' }: Props = $props()
</script>

<svg
  class={className}
  viewBox="0 0 16 16"
  width={size}
  height={size}
  fill="none"
  stroke="currentColor"
  stroke-width="1.6"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === 'trigger'}
    <path d="M9 1.75 3.5 9h4l-.5 5.25L12.5 7h-4z" />
  {:else if name === 'schedule'}
    <circle cx="8" cy="8" r="6" />
    <path d="M8 4.5V8l2.5 1.5" />
  {:else if name === 'formula'}
    <path d="M11.5 3.25C10.5 2.5 9.1 2.75 8.6 4.2L6.9 11.8c-.4 1.4-1.6 1.8-2.6 1.2" />
    <path d="M5.25 7.25h5.25" />
  {:else if name === 'value'}
    <rect x="2.25" y="4" width="9.5" height="8" rx="4" />
    <circle cx="12.75" cy="8" r="1.5" fill="currentColor" stroke="none" />
  {:else if name === 'condition'}
    <path d="M2.25 3h11.5l-4.5 5.25v4.25l-2.5 1.25V8.25L2.25 3z" />
  {:else if name === 'gate'}
    <path d="M2.5 5h3.25M2.5 11h3.25M5.75 3.5h2.5a4.5 4.5 0 0 1 0 9h-2.5zM12.75 8h1" />
  {:else if name === 'text'}
    <path d="M3 4h10M8 4v8.5M5.75 12.5h4.5" />
  {:else if name === 'transform'}
    <path d="M8 2.25 9.2 5.6 12.5 6.8 9.2 8 8 11.25 6.8 8 3.5 6.8 6.8 5.6 8 2.25z" />
    <path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z" />
  {:else if name === 'loop'}
    <path d="M12.5 5.5A4.75 4.75 0 0 0 4 4.2" />
    <path d="M3.5 2.5v2.5H6" />
    <path d="M3.5 10.5A4.75 4.75 0 0 0 12 11.8" />
    <path d="M12.5 13.5V11H10" />
  {:else if name === 'set'}
    <path d="M11 2.5a1.8 1.8 0 0 1 2.5 2.5L6 12.5 2.75 13.25 3.5 10 11 2.5z" />
  {:else if name === 'append'}
    <path d="M3 4.5h10M3 8h6M3 11.5h5" />
    <path d="M11.5 8.5v5M9 11h5" />
  {:else if name === 'plugin'}
    <path d="M6 2.5v3M10 2.5v3" />
    <path d="M4.25 5.5h7.5v2a3.75 3.75 0 0 1-7.5 0v-2z" />
    <path d="M8 11.25v2.5" />
  {:else if name === 'expression' || name === 'code'}
    <path d="M5.5 4.5 2.25 8 5.5 11.5M10.5 4.5 13.75 8l-3.25 3.5M9 3.25 7 12.75" />
  {:else if name === 'tidy'}
    <rect x="2.25" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="9.25" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="2.25" y="9.25" width="4.5" height="4.5" rx="1" />
    <rect x="9.25" y="9.25" width="4.5" height="4.5" rx="1" />
  {:else if name === 'fit'}
    <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
    <rect x="5.75" y="5.75" width="4.5" height="4.5" rx="0.8" />
  {:else if name === 'zoom-in'}
    <circle cx="7.25" cy="7.25" r="4.75" />
    <path d="M10.75 10.75 13.75 13.75M7.25 5.25v4M5.25 7.25h4" />
  {:else if name === 'zoom-out'}
    <circle cx="7.25" cy="7.25" r="4.75" />
    <path d="M10.75 10.75 13.75 13.75M5.25 7.25h4" />
  {:else if name === 'arrow-up'}
    <path d="M8 13V3.5M4 7l4-4 4 4" />
  {:else if name === 'arrow-down'}
    <path d="M8 3v9.5M4 9l4 4 4-4" />
  {:else if name === 'pill'}
    <rect x="2" y="4.5" width="12" height="7" rx="3.5" />
    <circle cx="5.5" cy="8" r="1.2" fill="currentColor" stroke="none" />
  {:else if name === 'info'}
    <circle cx="8" cy="8" r="6" />
    <path d="M8 7.25v3.5M8 5h.01" />
  {:else if name === 'pause'}
    <path d="M5.5 3.75v8.5M10.5 3.75v8.5" />
  {:else if name === 'play'}
    <path d="M5 3.5 12.5 8 5 12.5z" fill="currentColor" />
  {:else if name === 'undo'}
    <path d="M5.5 4.25 2.5 7.25l3 3" />
    <path d="M3 7.25h6.25a4 4 0 1 1 0 8H6.5" />
  {:else if name === 'redo'}
    <path d="M10.5 4.25 13.5 7.25l-3 3" />
    <path d="M13 7.25H6.75a4 4 0 1 0 0 8H9.5" />
  {/if}
</svg>
