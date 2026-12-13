<script lang="ts">
  import Chip from '@/lib/components/common/Chip.svelte'
  import type { GroupSummary } from '@/lib/models/types'
  import type { GroupAction } from '@/lib/models/workspace/users'

  /*
   * The settings members tab's group list (FR-MEMBER-011): built-in (`admin`,
   * `member`) and custom groups with member counts, creating a group inline,
   * and deleting an unused custom group. Built-in and in-use delete blockers
   * are exposed as accessible tooltips on the disabled Delete button.
   */
  interface Props {
    groups: GroupSummary[]
    /** How many members belong to each group. */
    memberCounts: ReadonlyMap<string, number>
    /** Groups included in any active invitation. */
    invitedGroups: ReadonlySet<string>
    online: boolean
    busy: GroupAction | null
    error: string
    notice: string
    /** Resolves to whether the group was created. */
    onCreate: (name: string) => Promise<boolean>
    onDelete: (group: GroupSummary) => void
  }

  let {
    groups,
    memberCounts,
    invitedGroups,
    online,
    busy,
    error,
    notice,
    onCreate,
    onDelete,
  }: Props = $props()

  const uid = $props.id()
  let nameDraft = $state('')
  let openTooltipId = $state<string | null>(null)

  const disabled = $derived(!online || busy !== null)

  const sortedGroups = $derived(
    groups.toSorted((left, right) => {
      if (left.builtin !== right.builtin) return left.builtin ? -1 : 1
      if (left.name === 'admin') return -1
      if (right.name === 'admin') return 1
      return left.name.localeCompare(right.name)
    }),
  )

  function memberCountLabel(count: number): string {
    return count === 1 ? '1 user' : `${count} users`
  }

  /** Why a group cannot be deleted, or `null` when it can. */
  function deleteBlocker(group: GroupSummary, count: number): string | null {
    if (group.builtin) return 'Built-in groups cannot be deleted.'
    if (count > 0) {
      return `Held by ${memberCountLabel(count)}; remove them from this group first.`
    }
    if (invitedGroups.has(group.name)) {
      return 'An active invitation includes this group; cancel it first.'
    }
    return null
  }

  function busyWith(kind: GroupAction['kind'], name: string): boolean {
    return busy?.kind === kind && busy.name === name
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (disabled) return
    if (await onCreate(nameDraft)) {
      nameDraft = ''
    }
  }

  function handleDeleteClick(group: GroupSummary, blocker: string | null): void {
    if (blocker !== null || disabled) return
    onDelete(group)
  }

  interface TooltipParams {
    tooltipId: string
    active: boolean
  }

  /**
   * Accessible hover + focus + Escape tooltip (WCAG 1.4.13) backed by
   * `popover="hint"` and `interestfor` where supported, with a clean fallback
   * for browsers and jsdom that lack native Interest Invokers.
   */
  function deleteTooltip(
    button: HTMLButtonElement,
    initial: TooltipParams,
  ): { update: (next: TooltipParams) => void; destroy: () => void } {
    let params = initial
    let hideTimer: ReturnType<typeof setTimeout> | null = null
    let isOpen = false
    let hoveredButton = false
    let hoveredTooltip = false
    let focusedButton = false
    let boundTooltip: HTMLElement | null = null

    const nativeInterest =
      typeof HTMLButtonElement !== 'undefined' &&
      'interestForElement' in HTMLButtonElement.prototype

    const supportsAnchor = (): boolean =>
      typeof CSS !== 'undefined' && CSS.supports('position-area: block-start')

    const clearHideTimer = (): void => {
      if (hideTimer !== null) {
        clearTimeout(hideTimer)
        hideTimer = null
      }
    }

    const syncInterestAttr = (): void => {
      if (params.active) {
        button.setAttribute('interestfor', params.tooltipId)
      } else {
        button.removeAttribute('interestfor')
      }
    }

    const getTooltip = (): HTMLElement | null =>
      document.getElementById(params.tooltipId)

    const positionFallback = (tooltip: HTMLElement): void => {
      if (supportsAnchor()) return
      const rect = button.getBoundingClientRect()
      const margin = 6
      tooltip.style.position = 'fixed'
      tooltip.style.top = `${Math.max(8, rect.top - tooltip.offsetHeight - margin)}px`
      tooltip.style.left = `${Math.max(8, Math.min(window.innerWidth - tooltip.offsetWidth - 8, rect.right - tooltip.offsetWidth))}px`
    }

    const show = (): void => {
      if (!params.active) return
      clearHideTimer()
      const tooltip = getTooltip()
      if (!tooltip) return
      bindTooltipEvents(tooltip)
      const hasPopoverApi = typeof tooltip.showPopover === 'function'
      if (hasPopoverApi) {
        if (!tooltip.matches(':popover-open')) {
          try {
            tooltip.showPopover()
          } catch {
            // Ignore when detached or unsupported in test environments.
          }
        }
      } else {
        tooltip.hidden = false
        tooltip.style.display = 'block'
      }
      tooltip.setAttribute('data-open', 'true')
      openTooltipId = params.tooltipId
      positionFallback(tooltip)
      isOpen = true
    }

    const hide = (): void => {
      clearHideTimer()
      const tooltip = boundTooltip ?? getTooltip()
      if (tooltip) {
        const hasPopoverApi = typeof tooltip.hidePopover === 'function'
        if (hasPopoverApi) {
          if (tooltip.matches(':popover-open')) {
            try {
              tooltip.hidePopover()
            } catch {
              // Ignore when already closed or detached.
            }
          }
        } else {
          tooltip.hidden = true
          tooltip.style.display = ''
        }
        tooltip.removeAttribute('data-open')
      }
      if (openTooltipId === params.tooltipId) {
        openTooltipId = null
      }
      isOpen = false
    }

    const scheduleHide = (): void => {
      clearHideTimer()
      hideTimer = setTimeout(() => {
        if (!hoveredButton && !hoveredTooltip && !focusedButton) {
          hide()
        }
      }, 120)
    }

    const onTooltipEnter = (): void => {
      hoveredTooltip = true
      clearHideTimer()
    }

    const onTooltipLeave = (): void => {
      hoveredTooltip = false
      scheduleHide()
    }

    const unbindTooltipEvents = (): void => {
      if (!boundTooltip) return
      boundTooltip.removeEventListener('mouseenter', onTooltipEnter)
      boundTooltip.removeEventListener('mouseleave', onTooltipLeave)
      boundTooltip = null
    }

    const bindTooltipEvents = (tooltip: HTMLElement): void => {
      if (boundTooltip === tooltip) return
      unbindTooltipEvents()
      boundTooltip = tooltip
      tooltip.addEventListener('mouseenter', onTooltipEnter)
      tooltip.addEventListener('mouseleave', onTooltipLeave)
    }

    const onEnter = (): void => {
      if (nativeInterest || !params.active) return
      hoveredButton = true
      show()
    }

    const onLeave = (): void => {
      if (nativeInterest) return
      hoveredButton = false
      scheduleHide()
    }

    const onFocus = (): void => {
      if (nativeInterest || !params.active) return
      focusedButton = true
      show()
    }

    const onBlur = (): void => {
      if (nativeInterest) return
      focusedButton = false
      scheduleHide()
    }

    const isTooltipOpen = (): boolean => {
      if (isOpen) return true
      const tooltip = boundTooltip ?? getTooltip()
      return Boolean(
        tooltip &&
          typeof tooltip.showPopover === 'function' &&
          tooltip.matches(':popover-open'),
      )
    }

    const onWindowKeydown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !isTooltipOpen()) return
      event.preventDefault()
      event.stopPropagation()
      hoveredButton = false
      hoveredTooltip = false
      focusedButton = false
      hide()
    }

    const initHidden = (): void => {
      const tooltip = getTooltip()
      if (tooltip && typeof tooltip.showPopover !== 'function') {
        tooltip.hidden = true
      }
    }

    syncInterestAttr()
    initHidden()
    button.addEventListener('mouseenter', onEnter)
    button.addEventListener('mouseleave', onLeave)
    button.addEventListener('focus', onFocus)
    button.addEventListener('blur', onBlur)
    window.addEventListener('keydown', onWindowKeydown, true)

    return {
      update(next: TooltipParams): void {
        const wasActive = params.active
        params = next
        syncInterestAttr()
        if (!params.active && wasActive) {
          hoveredButton = false
          hoveredTooltip = false
          focusedButton = false
          hide()
        } else if (params.active && !wasActive) {
          initHidden()
        }
      },
      destroy(): void {
        clearHideTimer()
        unbindTooltipEvents()
        button.removeEventListener('mouseenter', onEnter)
        button.removeEventListener('mouseleave', onLeave)
        button.removeEventListener('focus', onFocus)
        button.removeEventListener('blur', onBlur)
        window.removeEventListener('keydown', onWindowKeydown, true)
      },
    }
  }
</script>

<section class="card settings-card" aria-labelledby={`${uid}-title`}>
  <div class="settings-card-head">
    <div>
      <h3 id={`${uid}-title`}>
        Groups
        <Chip size="sm" tabular>{groups.length}</Chip>
      </h3>
      <p class="muted small">
        Assign members to one or more groups. Built-in admin administers the
        workspace; single sign-on can add groups from claims.
      </p>
    </div>
  </div>
  {#if error}
    <p class="error small" role="alert">{error}</p>
  {/if}
  {#if notice}
    <p class="muted small" role="status">{notice}</p>
  {/if}
  {#if !online}
    <p class="muted small">Changing groups needs a connection.</p>
  {/if}
  <ul class="group-list" aria-label="Groups">
    {#each sortedGroups as group, index (group.name)}
      {@const count = memberCounts.get(group.name) ?? 0}
      {@const blocker = deleteBlocker(group, count)}
      {@const tooltipId = `${uid}-delete-tip-${index}`}
      {@const anchorName = `--group-delete-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}-${index}`}
      <li class="group-row">
        <div class="group-info">
          <div class="group-name-line">
            <strong class="group-name">{group.name}</strong>
            {#if group.builtin}
              <span class="group-builtin">Built in</span>
            {/if}
          </div>
          <span class="muted small">{memberCountLabel(count)}</span>
        </div>
        <div class="group-actions">
          <button
            type="button"
            class="secondary small danger-text"
            aria-label={`Delete the ${group.name} group`}
            aria-describedby={blocker ? tooltipId : undefined}
            aria-disabled={blocker !== null || disabled ? 'true' : undefined}
            style:anchor-name={blocker ? anchorName : undefined}
            use:deleteTooltip={{ tooltipId, active: blocker !== null }}
            onclick={() => handleDeleteClick(group, blocker)}
          >
            {busyWith('delete', group.name) ? 'Deleting…' : 'Delete'}
          </button>
          {#if blocker}
            <div
              id={tooltipId}
              role="tooltip"
              popover="hint"
              class="group-tooltip"
              data-open={openTooltipId === tooltipId ? 'true' : undefined}
              style:position-anchor={anchorName}
            >
              {blocker}
            </div>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
  <form class="group-create-form" onsubmit={(event) => void submit(event)}>
    <label class="group-create-label" for={`${uid}-new-group`}>
      New group
    </label>
    <div class="group-create-row">
      <input
        id={`${uid}-new-group`}
        bind:value={nameDraft}
        autocomplete="off"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        enterkeyhint="done"
        placeholder="e.g. engineering"
        aria-describedby={`${uid}-rule`}
      />
      <button type="submit" disabled={disabled}>
        {busy?.kind === 'create' ? 'Creating…' : 'Create group'}
      </button>
    </div>
    <p class="muted small group-rule" id={`${uid}-rule`}>
      Lowercase letters, numbers, hyphens, and underscores.
    </p>
  </form>
</section>

<style>
  .group-list {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .group-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    padding: 10px 0;
  }

  .group-row + .group-row {
    border-top: 1px solid var(--border);
  }

  .group-info {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .group-name-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .group-name {
    overflow: hidden;
    font-size: 13px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .group-builtin {
    color: var(--muted);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }

  .group-actions {
    position: relative;
    flex: none;
  }

  .group-tooltip {
    max-width: 240px;
    padding: 6px 9px;
    border: 1px solid var(--popover-border, var(--border));
    border-radius: var(--radius-md);
    background: var(--popover-bg, var(--page));
    color: var(--text);
    font-size: var(--text-xs);
    font-weight: 400;
    line-height: 1.4;
    box-shadow: var(--popover-shadow, var(--shadow));
    backdrop-filter: var(--popover-backdrop, none);
    -webkit-backdrop-filter: var(--popover-backdrop, none);
    text-align: left;
  }

  .group-tooltip::backdrop {
    background: transparent;
  }

  @supports (position-area: block-start) {
    .group-tooltip {
      inset: auto;
      margin: 6px 0;
      position-area: block-start span-inline-start;
      position-try-fallbacks:
        flip-block,
        flip-inline,
        flip-block flip-inline;
    }
  }

  @supports not selector(:popover-open) {
    .group-tooltip[popover] {
      display: none;
      position: fixed;
      z-index: var(--z-popover);
    }
  }

  .group-tooltip[popover][data-open='true'] {
    display: block;
  }

  .group-create-form {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 4px;
  }

  .group-create-label {
    color: var(--muted);
    font-size: var(--text-xs);
    font-weight: 600;
  }

  .group-create-row {
    display: flex;
    align-items: stretch;
    gap: 8px;
  }

  .group-create-row input {
    flex: 1;
    min-width: 0;
  }

  .group-create-row button {
    flex: none;
    white-space: nowrap;
  }

  .group-rule {
    margin: 0;
  }
</style>
