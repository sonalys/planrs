<script lang="ts" module>
  export type MapTool = 'select' | 'pin' | 'link'
</script>

<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'

  /**
   * FR-MAP-027: floating canvas-matched writer toolbar for map blocks,
   * implementing `role="toolbar"` with `focusgroup="toolbar wrap"` and a
   * roving-tabindex keyboard fallback when native `focusgroup` is absent.
   */

  interface Props {
    uid: string
    canWrite: boolean
    tool: MapTool
    nextPanelOpen: boolean
    onChooseTool: (tool: MapTool) => void
    onAddFromPage: () => void
  }

  let {
    uid,
    canWrite,
    tool,
    nextPanelOpen,
    onChooseTool,
    onAddFromPage,
  }: Props = $props()

  const anchorPrefix = $derived(
    `--map-tool-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
  )

  // FR-MAP-047: visible corner keycaps already show the shortcut on each tool
  // button, so keep hover tooltips free of redundant shortcut suffixes.
  function toolTitle(entry: (typeof TOOLS)[number]): string {
    const base = entry.label
    if (entry.tool === 'select' || tool !== entry.tool) return base
    return `${base} · Click again ${nextPanelOpen ? 'to close style' : 'for style'}`
  }

  const TOOLS: ReadonlyArray<{
    tool: MapTool
    label: string
    icon: IconName
    key: string
    digit: string
  }> = [
    { tool: 'select', label: 'Select', icon: 'pointer', key: 'V', digit: '1' },
    { tool: 'pin', label: 'Place pin', icon: 'map-pin', key: 'P', digit: '2' },
    {
      tool: 'link',
      label: 'Link pins',
      icon: 'arrow-straight',
      key: 'L',
      digit: '3',
    },
  ]

  let toolbarEl = $state<HTMLDivElement | null>(null)
  const hasNativeFocusgroup =
    typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype

  // Roving-tabindex fallback when native `focusgroup` is unsupported.
  $effect(() => {
    const bar = toolbarEl
    if (!bar || hasNativeFocusgroup) return
    const items = () =>
      [...bar.querySelectorAll<HTMLButtonElement>('button')].filter(
        (button) => !button.disabled,
      )
    const syncInitial = () => {
      const list = items()
      const hasTabStop = list.some((button) => button.tabIndex === 0)
      if (!hasTabStop) {
        list.forEach((button, index) => {
          button.tabIndex = index === 0 ? 0 : -1
        })
      }
    }
    syncInitial()

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLButtonElement)) return
      const list = items()
      if (!list.includes(target)) return
      for (const button of list) {
        button.tabIndex = button === target ? 0 : -1
      }
    }

    const handleKeydown = (event: KeyboardEvent) => {
      const list = items()
      if (list.length === 0) return
      const current = list.indexOf(document.activeElement as HTMLButtonElement)
      if (current < 0) return
      const rtl =
        typeof getComputedStyle === 'function' &&
        getComputedStyle(bar).direction === 'rtl'
      let next = -1
      if (event.key === 'ArrowRight') {
        next = (current + (rtl ? -1 : 1) + list.length) % list.length
      } else if (event.key === 'ArrowLeft') {
        next = (current + (rtl ? 1 : -1) + list.length) % list.length
      } else if (event.key === 'Home') {
        next = 0
      } else if (event.key === 'End') {
        next = list.length - 1
      }
      if (next < 0) return
      event.preventDefault()
      event.stopPropagation()
      const target = list[next]
      if (!target) return
      for (const button of list) {
        button.tabIndex = button === target ? 0 : -1
      }
      target.focus({ preventScroll: true })
    }

    bar.addEventListener('focusin', handleFocusIn)
    bar.addEventListener('keydown', handleKeydown)
    return () => {
      bar.removeEventListener('focusin', handleFocusIn)
      bar.removeEventListener('keydown', handleKeydown)
    }
  })
</script>

{#if canWrite}
  <div
    bind:this={toolbarEl}
    class="map-toolbar"
    role="toolbar"
    aria-label="Map tools"
    {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
  >
    <div class="map-toolbar-group" role="group" aria-label="Drawing tools">
      {#each TOOLS as entry (entry.tool)}
        {@const supportsPreset = entry.tool !== 'select'}
        {@const isActive = tool === entry.tool}
        <button
          type="button"
          class="map-tool"
          aria-pressed={isActive}
          aria-expanded={supportsPreset && isActive ? nextPanelOpen : undefined}
          aria-label={entry.label}
          aria-keyshortcuts={`${entry.key.toLowerCase()} ${entry.digit}`}
          title={toolTitle(entry)}
          data-map-tool={entry.tool}
          style:anchor-name={supportsPreset
            ? `${anchorPrefix}-${entry.tool}`
            : undefined}
          onclick={() => onChooseTool(entry.tool)}
        >
          <Icon name={entry.icon} size={16} />
          <span class="map-tool-key" aria-hidden="true">{entry.digit}</span>
        </button>
      {/each}
    </div>
    <span
      class="map-toolbar-divider"
      role="separator"
      aria-orientation="vertical"
    ></span>
    <div class="map-toolbar-group" role="group" aria-label="Page actions">
      <button
        type="button"
        class="map-tool"
        aria-label="Add pin from page"
        aria-keyshortcuts="4"
        title="Add pin from page"
        data-map-add-page
        onclick={onAddFromPage}
      >
        <Icon name="page" size={16} />
        <span class="map-tool-key" aria-hidden="true">4</span>
      </button>
    </div>
  </div>
{/if}
