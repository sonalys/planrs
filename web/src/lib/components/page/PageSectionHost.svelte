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

{#if role === 'widget'}
  {@render ctx.widget(sectionId)}
{:else if role === 'dropzone'}
  {@render ctx.dropzone(ctx.indexOf(sectionId))}
{:else if role === 'rail'}
  {@render ctx.rail(sectionId)}
{:else if role === 'caret'}
  {@render ctx.caret(sectionId)}
{:else}
  {@render ctx.draft(sectionId)}
{/if}
