<script lang="ts">
  import { bindMainScrollbarProxy } from "@/lib/navigation/mainScrollbarSync";

  interface Props {
    target: HTMLElement | null;
  }

  let { target }: Props = $props();

  let proxyElement = $state<HTMLElement | null>(null);
  let spacerElement = $state<HTMLElement | null>(null);
  let touchTrackElement = $state<HTMLElement | null>(null);
  let touchThumbElement = $state<HTMLElement | null>(null);

  $effect(() => {
    const main = target;
    const proxy = proxyElement;
    const spacer = spacerElement;
    if (!main || !proxy || !spacer) return;
    const binding = bindMainScrollbarProxy(main, proxy, spacer, {
      deferInitialSync: true,
      touchTrack: touchTrackElement,
      touchThumb: touchThumbElement,
    });
    return () => {
      binding.destroy();
    };
  });
</script>

<div
  class="main-scrollbar-proxy inactive"
  aria-hidden="true"
  tabindex="-1"
  bind:this={proxyElement}
>
  <div class="main-scrollbar-proxy-spacer" bind:this={spacerElement}></div>
  <div class="main-scrollbar-touch-track" bind:this={touchTrackElement}>
    <div class="main-scrollbar-touch-thumb" bind:this={touchThumbElement}></div>
  </div>
</div>
