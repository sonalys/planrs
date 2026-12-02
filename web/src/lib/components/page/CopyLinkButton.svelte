<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import { ClipboardContent, copyContent } from '@/lib/editor/clipboardCommands'

  interface Props {
    /** The link's address: the plain text, and the target of the HTML link. */
    href: string
    /**
     * The app's own formats copied with it, such as a link block with its
     * preview and layout (FR-LINK-031, FR-LINK-049).
     */
    formats?: Record<string, string>
  }

  let { href, formats = {} }: Props = $props()

  let outcome = $state<'copied' | 'failed' | null>(null)
  let timer: ReturnType<typeof setTimeout> | null = null

  /**
   * FR-LINK-047, FR-LINK-049: copy the link, then say how it went for a
   * moment. The copy starts within the click: a browser that refuses the
   * page the clipboard copies it itself (FR-SECTION-088).
   */
  async function copy(): Promise<void> {
    const link = document.createElement('a')
    link.href = href
    link.textContent = href
    const content = new ClipboardContent()
    content.setData('text/plain', href)
    content.setData('text/html', link.outerHTML)
    for (const [type, value] of Object.entries(formats)) {
      content.setData(type, value)
    }
    const copied = await copyContent(content)
    if (timer) clearTimeout(timer)
    outcome = null
    requestAnimationFrame(() => {
      outcome = copied ? 'copied' : 'failed'
    })
    timer = setTimeout(() => {
      outcome = null
      timer = null
    }, 1600)
  }
</script>

<button
  type="button"
  class="link-copy-button"
  aria-label="Copy link"
  title="Copy link"
  data-copied={outcome === 'copied' ? '' : undefined}
  data-failed={outcome === 'failed' ? '' : undefined}
  onclick={copy}
>
  <Icon name={outcome === 'copied' ? 'check' : 'copy'} size={16} />
</button>
<!-- The copy's outcome, seen and announced alike; outside the button, where
     a live region is read out. -->
<span class="link-copy-status" role="status"
  >{outcome === 'copied' ? 'Copied' : outcome === 'failed' ? 'Copy failed' : ''}</span
>
