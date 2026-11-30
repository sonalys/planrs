<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import PresenceAvatars from '@/lib/components/common/PresenceAvatars.svelte'

  type PresenceUser = ComponentProps<typeof PresenceAvatars>['users'][number]

  interface Props {
    users: PresenceUser[]
    width?: number
  }

  let { users, width = 480 }: Props = $props()
</script>

<div
  class="presence-harness"
  style={`display:flex; align-items:center; gap:8px; width:${width}px`}
>
  <div
    class="breadcrumb"
    style="position:relative; flex:1 1 auto; min-width:0; overflow:hidden"
  >
    <span>Workspace / Resources / All features</span>
    <div
      class="breadcrumb-measure"
      style="position:absolute; width:max-content; visibility:hidden"
    >
      Workspace / Resources / All features
    </div>
  </div>
  <PresenceAvatars {users} />
</div>
