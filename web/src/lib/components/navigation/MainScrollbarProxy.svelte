<script lang="ts">
  import { bindMainScrollbarProxy } from '@/lib/navigation/mainScrollbarSync'

  interface Props {
    /** The primary `.main` scrolling container to mirror 1:1. */
    target: HTMLElement | null
  }

  let { target }: Props = $props()

  let proxyElement = $state<HTMLElement | null>(null)
  let spacerElement = $state<HTMLElement | null>(null)

  $effect(() => {
    const main = target
    const proxy = proxyElement
    const spacer = spacerElement
    if (!main || !proxy || !spacer) return
    const binding = bindMainScrollbarProxy(main, proxy, spacer)
    return () => {
      binding.destroy()
    }
  })
</script>

<!-- FR-NAV-020: transparent native scroller positioned strictly below `.topbar`
     that mirrors `.main` 1:1 while `.main` hides its own scrollbar on
     fine-pointer viewports so content still blurs behind `.topbar` without any
     scrollbar bleeding behind the bar. -->
<div
  class="main-scrollbar-proxy inactive"
  aria-hidden="true"
  tabindex="-1"
  bind:this={proxyElement}
>
  <div class="main-scrollbar-proxy-spacer" bind:this={spacerElement}></div>
</div>
