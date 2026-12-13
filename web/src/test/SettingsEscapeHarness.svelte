<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import SettingsPage from '@/lib/components/app/SettingsPage.svelte'
  import WindowEvents from '@/lib/components/app/WindowEvents.svelte'
  import {
    createViewChrome,
    setViewChrome,
  } from '@/lib/components/navigation/viewChrome.svelte'

  type Props = ComponentProps<typeof SettingsPage>
  let props: Props = $props()

  setViewChrome(createViewChrome())
</script>

<WindowEvents />
<SettingsPage {...props} />
