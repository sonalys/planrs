<script lang="ts">
  import type {
    PageSectionHostContext,
    PageSectionHostRole,
  } from './pageSectionHostContext'

  interface Props {
    ctx: PageSectionHostContext
    sectionId: string
    role: PageSectionHostRole
  }

  let { ctx, sectionId, role }: Props = $props()
</script>

{#if !ctx.disposed}
  {#if role === 'widget'}
    {@render ctx.widget(sectionId)}
  {:else}
    {@render ctx.draft(sectionId)}
  {/if}
{/if}
