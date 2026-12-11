<script lang="ts" module>
  import type { AvailableUpdate, Installation, StorePlugin } from '@/lib/api/plugins'

  /** What the screen sets up: a store version to install, or an available update to review. */
  export type PluginInstallTarget =
    | { kind: 'install'; indexId: string; plugin: StorePlugin; version: string }
    | { kind: 'update'; installation: Installation; update: AvailableUpdate }
</script>

<script lang="ts">
  /*
   * Full-page plugin install and update review screen (DR-0072, DR-0084,
   * DR-0093, FR-PLUGIN-010, FR-PLUGIN-016, FR-PLUGIN-030, FR-PLUGIN-031,
   * FR-PLUGIN-048, FR-PLUGIN-080, FR-PLUGIN-083, FR-PLUGIN-084, FR-PLUGIN-092,
   * FR-PLUGIN-100):
   * mirrors `PluginDetailView` with a Hero card (identity, Turn-on switch,
   * inspection status, compatibility diff, and anchored floating popover for
   * developer signature verification), inline Configuration card, Permissions &
   * sandbox card (with collapsible resource limits), and the unified
   * `PluginApiExplorer` below.
   */
  import { onMount, tick } from 'svelte'
  import Chip, { type ChipTone } from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import PluginApiExplorer from './PluginApiExplorer.svelte'
  import PluginIcon from './PluginIcon.svelte'
  import PluginSettingsFields from './PluginSettingsFields.svelte'
  import { FieldErrors } from './fieldErrors.svelte'
  import {
    type CompatibilityChange,
    type FieldProblem,
    type Grant,
    type Inspection,
    LIMIT_DEFAULTS,
    LIMIT_MAXIMA,
    LIMIT_MINIMA,
    type Limits,
    type NumericLimitKey,
    type PluginFunction,
    type PluginTrigger,
    type SettingValue,
    type UpdateInspection,
  } from '@/lib/api/plugins'
  import {
    MAX_PLUGIN_NAME_CHARS,
    type SaveOutcome,
    capabilityLabel,
    grantFromUrl,
    grantLabel,
    initialSettingValue,
    inspectUpdateVersion,
    inspectVersion,
    installPlugin,
    isBroadWildcardGrant,
    requestedDestinations,
    requestedLimits,
    sameGrant,
    settingsPayload,
    upgradePlugin,
    validatePluginName,
  } from '@/lib/app/plugins/plugins.svelte'
  import { positionFloatingPanel } from '@/lib/utils/floatingPanel'
  import { formatBytes } from '@/lib/utils/format'

  const SCHEME_OPTIONS: SelectOption[] = [
    { value: 'https', label: 'https' },
    { value: 'http', label: 'http' },
  ]

  const RESOURCE_LIMIT_FIELDS: Array<{
    key: NumericLimitKey
    label: string
    min: number
    hint: string
  }> = [
    {
      key: 'memory_mib',
      label: 'Memory per call (MiB)',
      min: LIMIT_MINIMA.memory_mib,
      hint: `${LIMIT_MINIMA.memory_mib}–${LIMIT_MAXIMA.memory_mib} MiB.`,
    },
    {
      key: 'call_timeout_ms',
      label: 'Time per call (milliseconds)',
      min: LIMIT_MINIMA.call_timeout_ms,
      hint: `${LIMIT_MINIMA.call_timeout_ms}–${LIMIT_MAXIMA.call_timeout_ms.toLocaleString()} ms.`,
    },
    {
      key: 'request_timeout_ms',
      label: 'HTTP request timeout (milliseconds)',
      min: LIMIT_MINIMA.request_timeout_ms,
      hint: `Max duration per outbound HTTP request (${LIMIT_MINIMA.request_timeout_ms}–${LIMIT_MAXIMA.request_timeout_ms.toLocaleString()} ms).`,
    },
    {
      key: 'requests_per_call',
      label: 'Web requests per call',
      min: LIMIT_MINIMA.requests_per_call,
      hint: `At most ${LIMIT_MAXIMA.requests_per_call}.`,
    },
    {
      key: 'storage_bytes',
      label: 'Storage (bytes)',
      min: LIMIT_MINIMA.storage_bytes,
      hint: `At most ${formatBytes(LIMIT_MAXIMA.storage_bytes)} (${LIMIT_MAXIMA.storage_bytes.toLocaleString()} bytes).`,
    },
  ]

  const BACKGROUND_LIMIT_FIELDS: Array<{
    key: 'background_requests_per_minute' | 'background_events_per_minute'
    label: string
    min: number
    hint: string
  }> = [
    {
      key: 'background_requests_per_minute',
      label: 'Background web requests per minute',
      min: LIMIT_MINIMA.background_requests_per_minute,
      hint: `Rolling 60-second budget for background HTTP requests. At most ${LIMIT_MAXIMA.background_requests_per_minute}.`,
    },
    {
      key: 'background_events_per_minute',
      label: 'Background trigger events per minute',
      min: LIMIT_MINIMA.background_events_per_minute,
      hint: `Rolling 60-second budget for emitted automation triggers. At most ${LIMIT_MAXIMA.background_events_per_minute}.`,
    },
  ]

  interface Props {
    target: PluginInstallTarget
    online?: boolean
    /** Whether the server can store secrets (FR-PLUGIN-032). */
    secretKey: boolean
    /** Renders an inline back button only when no outer Settings back button is wired. */
    showBackButton?: boolean
    backLabel?: string
    onSelectVersion?: (version: string) => void
    oncancel: () => void
    ondone: (installation: Installation) => void
  }

  let {
    target,
    online = true,
    secretKey,
    showBackButton = true,
    backLabel,
    onSelectVersion,
    oncancel,
    ondone,
  }: Props = $props()

  const uid = $props.id()
  const titleId = `${uid}-title`
  const discardNoteId = `${uid}-discard-note`
  const grantHelpId = `${uid}-grant-help`
  const signaturePanelId = `${uid}-sig-panel`
  const signatureHeadingId = `${uid}-sig-heading`
  const signatureAnchorName = `--sig-${uid.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  const limitsPanelId = `${uid}-limits-panel`

  /** Native `switch` attribute paired with accessible pill-switch styling (`switch` guide). */
  const switchAttribute: Record<string, string> = { switch: '' }

  /** Feature-detect native Popover API (`viewport-aware-dropdowns` guide). */
  const nativePopover =
    typeof HTMLElement !== 'undefined' &&
    Object.hasOwn(HTMLElement.prototype, 'popover') &&
    typeof HTMLElement.prototype.showPopover === 'function' &&
    typeof HTMLElement.prototype.hidePopover === 'function'

  /** Where CSS cannot anchor the popover to its badge, script positions it instead. */
  const anchoredByCss =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area: block-end')

  let form = $state<HTMLFormElement | null>(null)
  let headingEl = $state<HTMLHeadingElement | null>(null)
  let discardButton = $state<HTMLButtonElement | null>(null)
  let signatureTriggerEl = $state<HTMLButtonElement | null>(null)
  let signaturePanelEl = $state<HTMLDivElement | null>(null)
  let signaturePlacement: { destroy(): void } | null = null
  let limitsPanelEl = $state<HTMLDivElement | null>(null)

  let inspection = $state<Inspection | null>(null)
  let updateInspection = $state<UpdateInspection | null>(null)
  let inspectError = $state('')
  let ready = $state(false)

  /** Secondary controls start collapsed (`content-first-noise-reduction` guide). */
  let signatureOpen = $state(false)
  let limitsOpen = $state(false)

  const installing = $derived(target.kind === 'install')
  const updating = $derived(target.kind === 'update')
  const activeInspection = $derived<Inspection | null>(updating ? updateInspection : inspection)
  const compatibility = $derived(updating ? (updateInspection?.compatibility ?? null) : null)

  /** The version is being downloaded and inspected. */
  const loading = $derived(!activeInspection && !inspectError)
  const manifest = $derived(activeInspection?.manifest ?? null)
  const functions = $derived<PluginFunction[]>(activeInspection?.functions ?? [])
  const triggers = $derived<PluginTrigger[]>(activeInspection?.triggers ?? [])
  const backgroundRequest = $derived(manifest?.sandbox?.background ?? null)
  const settings = $derived(manifest?.config ?? [])

  const pluginName = $derived(
    manifest?.plugin.name ??
      (target.kind === 'install' ? target.plugin.name : target.installation.name),
  )
  const pluginId = $derived(
    manifest?.plugin.id ??
      (target.kind === 'install' ? target.plugin.id : target.installation.plugin_id),
  )
  const summary = $derived(
    manifest?.plugin.summary ??
      (target.kind === 'install' ? (target.plugin.summary ?? '') : target.installation.summary),
  )
  const publisher = $derived(
    manifest?.plugin.publisher ?? (target.kind === 'install' ? target.plugin.publisher : undefined),
  )
  const license = $derived(
    manifest?.plugin.license ?? (target.kind === 'install' ? target.plugin.license : undefined),
  )

  const capabilities = $derived.by(() => {
    if (activeInspection?.capabilities && activeInspection.capabilities.length > 0) {
      return activeInspection.capabilities
    }
    if (manifest?.plugin.capabilities && manifest.plugin.capabilities.length > 0) {
      return manifest.plugin.capabilities
    }
    if (target.kind === 'install' && target.plugin.capabilities?.length) {
      return target.plugin.capabilities
    }
    if (target.kind === 'update' && target.installation.capabilities?.length) {
      return target.installation.capabilities
    }
    const inferred: string[] = []
    if (functions.length > 0 || triggers.length > 0) inferred.push('automations')
    if (backgroundRequest) inferred.push('background')
    if (triggers.length > 0) inferred.push('triggers')
    return inferred
  })

  const icon = $derived(
    manifest?.plugin.icon ??
      (target.kind === 'install'
        ? (target.plugin.icon ?? null)
        : (target.installation.icon ?? null)),
  )

  const title = $derived(
    target.kind === 'update'
      ? `Update ${target.installation.name}`
      : `Install ${pluginName}`,
  )

  const resolvedBackLabel = $derived(
    backLabel ??
      (target.kind === 'update' ? `Back to ${target.installation.name}` : 'Back to store'),
  )

  const versionOptions = $derived<SelectOption[]>(
    target.kind === 'install'
      ? target.plugin.versions.map((ver) => ({
          value: ver.version,
          label: `v${ver.version} (${formatBytes(ver.size)})`,
        }))
      : [],
  )

  const developerKey = $derived(
    activeInspection?.public_key ||
      (target.kind === 'install'
        ? (target.plugin.public_key ?? '')
        : (target.installation.public_key ?? '')),
  )
  const developerFingerprint = $derived(
    activeInspection?.public_key_fingerprint ||
      (target.kind === 'install'
        ? (target.plugin.public_key_fingerprint ?? '')
        : (target.installation.public_key_fingerprint ?? '')),
  )

  const breakingChanges = $derived<CompatibilityChange[]>(
    compatibility?.changes.filter((change) => change.severity === 'breaking') ?? [],
  )
  const warningChanges = $derived<CompatibilityChange[]>(
    compatibility?.changes.filter((change) => change.severity === 'warning') ?? [],
  )
  const infoChanges = $derived<CompatibilityChange[]>(
    compatibility?.changes.filter((change) => change.severity === 'info') ?? [],
  )

  const updateChipTone = $derived<ChipTone>(
    compatibility?.has_breaking
      ? 'bad'
      : target.kind === 'update' &&
          (target.update.key_mismatch || target.update.host_unsupported)
        ? 'bad'
        : target.kind === 'update' && (target.update.major_bump || target.update.host_changed)
          ? 'warn'
          : 'accent',
  )

  let displayName = $state('')
  let nameInput = $state<HTMLInputElement | null>(null)
  let enabled = $state(true)
  let expectedPublicKey = $state('')
  let acknowledgeBreaking = $state(false)
  let keyCopied = $state(false)
  let values = $state<Record<string, SettingValue>>({})
  let secretEdits = $state<Record<string, string | null>>({})
  /** Whether each destination the manifest asks for is granted, by its place. */
  let granted = $state<boolean[]>([])
  interface ExtraGrant {
    scheme: string
    host: string
    port: number | ''
    allow_private: boolean
  }
  let extras = $state<ExtraGrant[]>([])

  let backgroundAllowed = $state(false)
  let limits = $state<Record<NumericLimitKey, number | ''>>({
    memory_mib: '',
    call_timeout_ms: '',
    request_timeout_ms: '',
    requests_per_call: '',
    storage_bytes: '',
    background_requests_per_minute: '',
    background_events_per_minute: '',
  })

  const fieldErrors = new FieldErrors()
  let problems = $state<FieldProblem[]>([])
  let saveError = $state('')
  let saving = $state(false)
  let confirmingDiscard = $state(false)
  let initial = ''

  const destinations = $derived(requestedDestinations(manifest, values))
  const expectedKeyState = $derived.by<'empty' | 'match' | 'mismatch'>(() => {
    const trimmed = expectedPublicKey.trim()
    if (!trimmed) return 'empty'
    if (!developerKey) return 'mismatch'
    return trimmed === developerKey.trim() ? 'match' : 'mismatch'
  })

  const resourceLimitsSummary = $derived.by(() => {
    const fallback = requestedLimits(manifest?.sandbox)
    const mem = limits.memory_mib === '' ? fallback.memory_mib : Number(limits.memory_mib)
    const timeout =
      limits.call_timeout_ms === '' ? fallback.call_timeout_ms : Number(limits.call_timeout_ms)
    const reqTimeout =
      limits.request_timeout_ms === ''
        ? fallback.request_timeout_ms
        : Number(limits.request_timeout_ms)
    const reqs =
      limits.requests_per_call === ''
        ? fallback.requests_per_call
        : Number(limits.requests_per_call)
    const storage =
      limits.storage_bytes === '' ? fallback.storage_bytes : Number(limits.storage_bytes)
    const fmtMs = (ms: number) => (ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`)
    return `${mem} MiB · ${fmtMs(timeout)} call · ${fmtMs(reqTimeout)} HTTP · ${reqs} req/call · ${formatBytes(storage)}`
  })

  function snapshot(): string {
    return JSON.stringify({
      displayName,
      enabled,
      expectedPublicKey,
      acknowledgeBreaking,
      values,
      secretEdits,
      granted,
      extras,
      backgroundAllowed,
      limits,
    })
  }
  const dirty = $derived(ready && snapshot() !== initial)

  function isNewDestination(grant: Grant | null): boolean {
    if (target.kind !== 'update' || !grant) return false
    return !target.installation.grants.some((existing) => sameGrant(existing, grant))
  }

  function fill(): void {
    const current = target.kind === 'update' ? target.installation : null
    values = {}
    for (const setting of settings) {
      if (setting.kind === 'secret') continue
      values[setting.key] = initialSettingValue(setting, current?.settings[setting.key])
    }
    const asked = requestedDestinations(manifest, values)
    const askedLimits = requestedLimits(manifest?.sandbox)
    if (current) {
      const hadBackground = Boolean(current.manifest.sandbox?.background)
      const hasBackground = Boolean(manifest?.sandbox?.background)
      granted = asked.map(({ grant }) =>
        grant ? current.grants.some((entry) => sameGrant(entry, grant)) : false,
      )
      extras = current.grants
        .filter((entry) => !asked.some(({ grant }) => grant && sameGrant(entry, grant)))
        .map((entry) => ({ ...entry, port: entry.port ?? '' }))
      backgroundAllowed = hasBackground ? current.limits.background_allowed : false
      limits = {
        memory_mib: current.limits.memory_mib,
        call_timeout_ms: current.limits.call_timeout_ms,
        request_timeout_ms:
          current.limits.request_timeout_ms ?? LIMIT_DEFAULTS.request_timeout_ms,
        requests_per_call: current.limits.requests_per_call,
        storage_bytes: current.limits.storage_bytes,
        background_requests_per_minute:
          !hadBackground && hasBackground
            ? askedLimits.background_requests_per_minute
            : current.limits.background_requests_per_minute,
        background_events_per_minute:
          !hadBackground && hasBackground
            ? askedLimits.background_events_per_minute
            : current.limits.background_events_per_minute,
      }
      displayName = current.name
      enabled = current.enabled
    } else {
      granted = asked.map(() => true)
      backgroundAllowed = askedLimits.background_allowed
      limits = {
        memory_mib: askedLimits.memory_mib,
        call_timeout_ms: askedLimits.call_timeout_ms,
        request_timeout_ms: askedLimits.request_timeout_ms,
        requests_per_call: askedLimits.requests_per_call,
        storage_bytes: askedLimits.storage_bytes,
        background_requests_per_minute: askedLimits.background_requests_per_minute,
        background_events_per_minute: askedLimits.background_events_per_minute,
      }
      displayName =
        manifest?.plugin.name ?? (target.kind === 'install' ? target.plugin.name : '')
    }
    acknowledgeBreaking = false
    expectedPublicKey = ''
    initial = snapshot()
    ready = true
  }

  function syncNameValidity(input?: HTMLInputElement | null): void {
    const targetInput = input ?? nameInput
    if (!targetInput) return
    targetInput.setCustomValidity(validatePluginName(displayName) ?? '')
  }

  /**
   * Move focus to the Display name input on install, or to the heading on update
   * so breaking-change alerts are read before jumping down (`forms` guide).
   */
  function focusInitialTarget(): void {
    if (installing) {
      form?.querySelector<HTMLElement>('input[name="name"]')?.focus()
    } else {
      headingEl?.focus()
    }
  }

  onMount(() => {
    let active = true
    if (target.kind === 'install') {
      const { indexId, plugin, version } = target
      inspectVersion(indexId, plugin.id, version)
        .then(async (answer) => {
          if (!active) return
          inspection = answer
          if (answer.problems.length === 0 && answer.manifest) {
            fill()
            await tick()
            focusInitialTarget()
          }
        })
        .catch((error: unknown) => {
          if (!active) return
          inspectError = error instanceof Error ? error.message : String(error)
        })
    } else {
      const { installation, update } = target
      inspectUpdateVersion(installation.id, update.index_id, update.latest_version)
        .then(async (answer) => {
          if (!active) return
          updateInspection = answer
          if (answer.problems.length === 0 && answer.manifest) {
            fill()
            await tick()
            focusInitialTarget()
          }
        })
        .catch((error: unknown) => {
          if (!active) return
          inspectError = error instanceof Error ? error.message : String(error)
        })
    }
    return () => {
      active = false
    }
  })

  /** Leaves immediately when clean, or reveals inline discard confirmation when dirty. */
  export async function requestClose(): Promise<void> {
    if (!dirty) {
      oncancel()
      return
    }
    confirmingDiscard = true
    await tick()
    discardButton?.scrollIntoView?.({ block: 'nearest' })
    discardButton?.focus()
  }

  function clearSignaturePlacement(): void {
    signaturePlacement?.destroy()
    signaturePlacement = null
    if (!signaturePanelEl) return
    signaturePanelEl.style.removeProperty('position-area')
    signaturePanelEl.style.removeProperty('inset')
    signaturePanelEl.style.removeProperty('margin')
    signaturePanelEl.style.removeProperty('left')
    signaturePanelEl.style.removeProperty('top')
    signaturePanelEl.style.removeProperty('width')
    signaturePanelEl.style.removeProperty('visibility')
  }

  function applyFallbackSignaturePlacement(): void {
    if (!signaturePanelEl || anchoredByCss || typeof ResizeObserver === 'undefined') return
    signaturePanelEl.style.setProperty('position-area', 'none')
    signaturePanelEl.style.inset = 'auto'
    signaturePanelEl.style.margin = '0'
    signaturePlacement = positionFloatingPanel(signaturePanelEl, () => signatureTriggerEl, {
      width: 'panel',
      minWidth: 320,
    })
  }

  /** Sync `aria-expanded` from the popover `toggle` event (`tooltip` guide). */
  function handleSignatureToggle(event: ToggleEvent): void {
    const isOpen = event.newState === 'open'
    signatureOpen = isOpen
    clearSignaturePlacement()
    if (isOpen) applyFallbackSignaturePlacement()
  }

  function handleSignatureTriggerClick(): void {
    if (nativePopover) return
    signatureOpen = !signatureOpen
  }

  function handleSignatureCloseClick(): void {
    if (nativePopover) return
    signatureOpen = false
    signatureTriggerEl?.focus()
  }

  function isSignaturePopoverOpen(): boolean {
    if (!signaturePanelEl || typeof signaturePanelEl.matches !== 'function') return false
    try {
      return signaturePanelEl.matches(':popover-open')
    } catch {
      return false
    }
  }

  async function openSignaturePopover(): Promise<void> {
    if (nativePopover && signaturePanelEl && typeof signaturePanelEl.showPopover === 'function') {
      try {
        if (!isSignaturePopoverOpen()) {
          signaturePanelEl.showPopover()
        }
      } catch {
        // Already open or detached from the document.
      }
    }
    signatureOpen = true
    await tick()
    if (signaturePlacement) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    }
  }

  $effect(() => () => clearSignaturePlacement())

  // Keep Escape scoped to the open Verified popover so WindowEvents does not
  // also close Settings behind it. Do not call preventDefault() when native
  // popover is active so native `popover="auto"` light-dismiss still closes it.
  $effect(() => {
    if (!signatureOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (!nativePopover) {
        signatureOpen = false
        signatureTriggerEl?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  })

  // Fallback light-dismiss and placement when the native Popover API is unavailable (e.g. jsdom).
  $effect(() => {
    if (nativePopover || !signatureOpen) return
    applyFallbackSignaturePlacement()
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (signaturePanelEl?.contains(target) || signatureTriggerEl?.contains(target)) return
      signatureOpen = false
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      clearSignaturePlacement()
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  })

  async function copyDeveloperKey(): Promise<void> {
    if (!developerKey || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(developerKey)
      keyCopied = true
      setTimeout(() => {
        keyCopied = false
      }, 2000)
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  const problemsByField = $derived.by(() => {
    const settingsProblems: Record<string, string> = {}
    const others: Record<string, string> = {}
    const general: string[] = []
    const keys = new Set(settings.map((setting) => setting.key))
    for (const { field, message } of problems) {
      const key = field.replace(/^(settings|secrets)\./, '')
      if (keys.has(key)) settingsProblems[key] = message
      else if (
        field === 'name' ||
        field === 'expected_public_key' ||
        field === 'acknowledge_breaking' ||
        field.startsWith('limits.')
      ) {
        others[field] = message
      } else {
        general.push(field ? `${field}: ${message}` : message)
      }
    }
    return { settings: settingsProblems, others, general }
  })

  /** Whether the server's problem at `field` is about the control named `name`. */
  function problemAt(field: string, name: string): boolean {
    if (name === 'name' || name === 'expected_public_key' || name === 'acknowledge_breaking') {
      return field === name
    }
    if (name.startsWith('setting:')) {
      return field.replace(/^(settings|secrets)\./, '') === name.slice('setting:'.length)
    }
    if (name.startsWith('limit:')) return field === `limits.${name.slice('limit:'.length)}`
    return false
  }

  /**
   * `forms` guide: a field the server refused stops saying so once it is edited;
   * the next save checks it again.
   */
  function clearServerProblem(event: Event): void {
    const name = (event.target as HTMLInputElement | null)?.name
    if (!name || problems.length === 0) return
    if (problems.some(({ field }) => problemAt(field, name))) {
      problems = problems.filter(({ field }) => !problemAt(field, name))
    }
  }

  function normalizeExtraHostInput(extra: ExtraGrant): void {
    const trimmed = extra.host.trim()
    if (!/^https?:\/\//i.test(trimmed)) return
    const parsed = grantFromUrl(trimmed)
    if (!parsed) return
    extra.scheme = parsed.scheme
    extra.host = parsed.host
    extra.port = parsed.port === null ? '' : parsed.port
  }

  function grants(): Grant[] {
    const chosen: Grant[] = []
    destinations.forEach(({ grant }, index) => {
      if (grant && granted[index]) chosen.push(grant)
    })
    for (const extra of extras) {
      const raw = extra.host.trim()
      if (raw === '') continue
      const fromUrl = /^https?:\/\//i.test(raw) ? grantFromUrl(raw) : null
      if (fromUrl) {
        chosen.push({
          ...fromUrl,
          port: extra.port === '' ? fromUrl.port : Number(extra.port),
          allow_private: extra.allow_private,
        })
        continue
      }
      chosen.push({
        scheme: extra.scheme,
        host: raw.toLowerCase(),
        port: extra.port === '' ? null : Number(extra.port),
        allow_private: extra.allow_private,
      })
    }
    return chosen.filter(
      (grant, index) => chosen.findIndex((other) => sameGrant(other, grant)) === index,
    )
  }

  function limitsPayload(): Limits {
    const fallback = requestedLimits(manifest?.sandbox)
    const pick = (key: NumericLimitKey): number => {
      const value = limits[key]
      return value === ''
        ? fallback[key]
        : Math.max(LIMIT_MINIMA[key], Math.min(Number(value), LIMIT_MAXIMA[key]))
    }
    return {
      memory_mib: pick('memory_mib'),
      call_timeout_ms: pick('call_timeout_ms'),
      request_timeout_ms: pick('request_timeout_ms'),
      requests_per_call: pick('requests_per_call'),
      storage_bytes: pick('storage_bytes'),
      background_allowed: backgroundRequest ? backgroundAllowed : false,
      background_requests_per_minute: pick('background_requests_per_minute'),
      background_events_per_minute: pick('background_events_per_minute'),
    }
  }

  function secretsPayload(): Record<string, string | null> {
    const payload: Record<string, string | null> = {}
    for (const [key, value] of Object.entries(secretEdits)) {
      if (value === null || value !== '') payload[key] = value
    }
    return payload
  }

  function hasInvalidHiddenLimit(): boolean {
    if (!limitsPanelEl) return false
    return [...limitsPanelEl.querySelectorAll<HTMLInputElement>('input')].some(
      (input) => !input.validity.valid,
    )
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!form || saving || !online || !ready) return
    saveError = ''
    problems = []
    if (installing && expectedKeyState === 'mismatch') {
      problems = [
        {
          field: 'expected_public_key',
          message: 'The entered developer public key does not match this plugin’s signing key.',
        },
      ]
      await openSignaturePopover()
      form.querySelector<HTMLElement>('[name="expected_public_key"]')?.focus()
      return
    }
    if (installing) syncNameValidity()
    if (!limitsOpen && hasInvalidHiddenLimit()) {
      limitsOpen = true
      await tick()
    }
    if (!fieldErrors.check(form)) return
    saving = true
    let outcome: SaveOutcome
    if (target.kind === 'install') {
      const secrets: Record<string, string> = {}
      for (const [key, value] of Object.entries(secretsPayload())) {
        if (value !== null) secrets[key] = value
      }
      const trimmedExpected = expectedPublicKey.trim()
      outcome = await installPlugin({
        index_id: target.indexId,
        plugin_id: target.plugin.id,
        version: target.version,
        name: displayName.trim(),
        ...(trimmedExpected ? { expected_public_key: trimmedExpected } : {}),
        settings: settingsPayload(settings, values),
        secrets,
        grants: grants(),
        limits: limitsPayload(),
        enabled,
      })
    } else {
      outcome = await upgradePlugin(target.installation.id, {
        index_id: target.update.index_id,
        version: target.update.latest_version,
        settings: settingsPayload(settings, values),
        secrets: secretsPayload(),
        grants: grants(),
        limits: limitsPayload(),
        acknowledge_breaking: acknowledgeBreaking,
      })
    }
    saving = false
    if (outcome.ok) {
      initial = snapshot()
      confirmingDiscard = false
      ondone(outcome.installation)
      return
    }
    problems = outcome.problems
    saveError = outcome.problems.length > 0 ? '' : outcome.message
    const hasExpectedKeyProblem = outcome.problems.some(
      ({ field }) => field === 'expected_public_key',
    )
    if (
      outcome.problems.some(
        ({ field }) =>
          field === 'limits.memory_mib' ||
          field === 'limits.call_timeout_ms' ||
          field === 'limits.request_timeout_ms' ||
          field === 'limits.requests_per_call' ||
          field === 'limits.storage_bytes',
      )
    ) {
      limitsOpen = true
    }
    // `forms` guide: focus the first field the server refused, else the summary.
    if (hasExpectedKeyProblem) {
      await openSignaturePopover()
    } else {
      await tick()
    }
    const first = form?.querySelector<HTMLElement>('[aria-invalid="true"]')
    if (first) first.focus()
    else form?.querySelector<HTMLElement>('.plugin-save-error')?.focus()
  }

  function categoryBadge(category: CompatibilityChange['category']): string {
    switch (category) {
      case 'api':
        return 'API'
      case 'host':
        return 'Host'
      case 'capability':
        return 'Capability'
      case 'config':
        return 'Settings'
      case 'sandbox':
        return 'Permissions'
      case 'version':
        return 'Version'
    }
  }

  function limitInvalid(key: NumericLimitKey): 'true' | 'false' {
    return fieldErrors.shown[`limit:${key}`] || problemsByField.others[`limits.${key}`]
      ? 'true'
      : 'false'
  }
</script>

{#snippet fieldError(name: string, id: string, server?: string)}
  {#if fieldErrors.shown[name] || server}
    <p {id} class="error small inline-field-error">
      <span class="visually-hidden">Error:</span>{' '}{fieldErrors.shown[name] ?? server}
    </p>
  {/if}
{/snippet}

<div class="plugin-detail">
  {#if showBackButton}
    <div class="detail-nav">
      <button type="button" class="secondary small back-btn" onclick={() => void requestClose()}>
        <Icon name="arrow-left" size={14} />
        <span>{resolvedBackLabel}</span>
      </button>
    </div>
  {/if}

  <form
    bind:this={form}
    class="plugin-install-form"
    aria-labelledby={titleId}
    novalidate
    onsubmit={(event) => void submit(event)}
    oninput={clearServerProblem}
    onchange={clearServerProblem}
    {@attach fieldErrors.attach}
  >
    <section
      class="card detail-hero"
      data-risk={compatibility?.has_breaking ? 'blocked' : undefined}
      aria-label={pluginName}
    >
      <div class="detail-hero-top">
        <div class="detail-hero-identity">
          <PluginIcon {icon} size="lg" />
          <div class="detail-hero-copy">
            <div class="detail-title-row">
              <h4 bind:this={headingEl} id={titleId} tabindex="-1">{title}</h4>
              {#if target.kind === 'update'}
                <Chip
                  tone={updateChipTone}
                  icon={compatibility?.has_breaking ||
                  target.update.major_bump ||
                  target.update.host_changed
                    ? 'alert-triangle'
                    : 'arrow-up-circle'}
                >
                  v{target.installation.version} → v{target.update.latest_version}
                </Chip>
              {:else}
                <Chip>v{target.version}</Chip>
              {/if}
              {#if ready && developerKey}
                <button
                  bind:this={signatureTriggerEl}
                  type="button"
                  class="verified-chip-btn"
                  popovertarget={signaturePanelId}
                  style:--sig-anchor={signatureAnchorName}
                  aria-expanded={signatureOpen}
                  aria-controls={signaturePanelId}
                  title={developerFingerprint
                    ? `Developer signature verified (${developerFingerprint}). Click to inspect signing key.`
                    : 'Developer signature verified. Click to inspect signing key.'}
                  onclick={handleSignatureTriggerClick}
                >
                  <Chip tone="good" icon="shield-filled">
                    {updating ? 'Key verified' : 'Verified'}
                  </Chip>
                </button>

                <!-- FR-PLUGIN-080: Anchored floating popover for developer signing key & optional expected-key check -->
                <div
                  bind:this={signaturePanelEl}
                  id={signaturePanelId}
                  class="sig-popover"
                  popover="auto"
                  role="region"
                  aria-labelledby={signatureHeadingId}
                  style:--sig-anchor={signatureAnchorName}
                  style:display={!nativePopover && signatureOpen ? 'block' : undefined}
                  hidden={!nativePopover && !signatureOpen}
                  ontoggle={handleSignatureToggle}
                >
                  <div class="sig-popover-body">
                    <div class="sig-popover-header">
                      <span id={signatureHeadingId} class="sig-label muted small">
                        Developer signing key (ed25519)
                      </span>
                      <button
                        type="button"
                        class="sig-popover-close"
                        popovertarget={signaturePanelId}
                        popovertargetaction="hide"
                        aria-label="Close developer signing key"
                        onclick={handleSignatureCloseClick}
                      >
                        <Icon name="close" size={13} />
                      </button>
                    </div>
                    <div class="sig-panel-head">
                      {#if developerFingerprint}
                        <code class="sig-fp">{developerFingerprint}</code>
                      {/if}
                      <button
                        type="button"
                        class="secondary small nowrap-btn"
                        onclick={() => void copyDeveloperKey()}
                      >
                        <Icon name={keyCopied ? 'check' : 'copy'} size={13} />
                        <span>{keyCopied ? 'Copied' : 'Copy key'}</span>
                      </button>
                    </div>
                    <code class="sig-full-key">{developerKey}</code>

                    {#if installing}
                      <div class="inline-field sig-verify-field">
                        <label for={`${uid}-expected-key`}>
                          Verify developer public key (optional)
                        </label>
                        <span id={`${uid}-expected-key-help`} class="muted small">
                          Paste the key published by the plugin developer to confirm it matches
                          before pinning it for future updates.
                        </span>
                        <input
                          id={`${uid}-expected-key`}
                          name="expected_public_key"
                          data-label="the expected developer public key"
                          autocomplete="off"
                          autocapitalize="none"
                          autocorrect="off"
                          spellcheck="false"
                          placeholder="Optional base64 ed25519 public key"
                          bind:value={expectedPublicKey}
                          aria-invalid={expectedKeyState === 'mismatch' ||
                          problemsByField.others.expected_public_key
                            ? 'true'
                            : 'false'}
                          aria-describedby={[
                            `${uid}-expected-key-help`,
                            expectedKeyState === 'mismatch' ||
                            problemsByField.others.expected_public_key
                              ? `${uid}-expected-key-error`
                              : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                        />
                        {#if problemsByField.others.expected_public_key}
                          {@render fieldError(
                            'expected_public_key',
                            `${uid}-expected-key-error`,
                            problemsByField.others.expected_public_key,
                          )}
                        {:else if expectedKeyState === 'mismatch'}
                          <p id={`${uid}-expected-key-error`} class="error small inline-field-error">
                            <span class="visually-hidden">Error:</span> Does not match this
                            plugin's signing key.
                          </p>
                        {:else if expectedKeyState === 'match'}
                          <p class="small key-match-ok">
                            <Icon name="check" size={14} /> Matches the developer's signing key.
                          </p>
                        {/if}
                      </div>
                    {/if}
                  </div>
                </div>
              {/if}
            </div>

            <div class="detail-meta-line muted small">
              {#if target.kind === 'update' && target.installation.name !== target.installation.plugin_name}
                <span>{target.installation.plugin_name}</span>
                <span class="meta-dot" aria-hidden="true">·</span>
              {/if}
              <code class="detail-plugin-id">{pluginId}</code>
              {#if publisher}
                <span class="meta-dot" aria-hidden="true">·</span>
                <span>by {publisher}</span>
              {/if}
              {#if license}
                <span class="meta-dot" aria-hidden="true">·</span>
                <span>{license}</span>
              {/if}
            </div>

            {#if summary}
              <p class="small detail-summary">{summary}</p>
            {/if}

            {#if capabilities.length > 0}
              <div class="detail-caps-row" aria-label="Capabilities">
                {#each capabilities as cap (cap)}
                  <Chip size="sm">{capabilityLabel(cap)}</Chip>
                {/each}
              </div>
            {/if}
          </div>
        </div>

        <div class="detail-hero-actions">
          {#if target.kind === 'install' && onSelectVersion && versionOptions.length > 1}
            <div class="hero-version-picker">
              <label for={`${uid}-version`} class="visually-hidden">Plugin version</label>
              <Select
                id={`${uid}-version`}
                value={target.version}
                ariaLabel="Plugin version"
                options={versionOptions}
                disabled={saving}
                onchange={(next) => {
                  if (next !== target.version) onSelectVersion(next)
                }}
              />
            </div>
          {/if}
          {#if installing && ready}
            <div class="plugin-switch">
              <input
                id={`${uid}-enabled`}
                type="checkbox"
                {...switchAttribute}
                bind:checked={enabled}
              />
              <label for={`${uid}-enabled`}>
                Turn on{' '}<span class="visually-hidden">once installed</span>
              </label>
            </div>
          {/if}
        </div>
      </div>

      {#if loading}
        <div class="inspect-status-strip" role="status">
          <Icon name="refresh" size={14} />
          <span class="small">
            {updating
              ? 'Downloading update, verifying developer signature, and checking API compatibility'
              : 'Downloading and checking the plugin'}
          </span>
        </div>
      {:else if inspectError}
        <div class="inspect-alert" data-tone="bad" role="alert">
          <div class="inspect-alert-head">
            <Icon name="alert-circle" size={16} />
            <p class="small">
              {updating
                ? `This update could not be inspected: ${inspectError}`
                : `This version could not be inspected: ${inspectError}`}
            </p>
          </div>
        </div>
      {:else if activeInspection && (activeInspection.problems.length > 0 || !activeInspection.manifest)}
        <div class="inspect-alert" data-tone="bad" role="alert">
          <div class="inspect-alert-head">
            <Icon name="alert-circle" size={16} />
            <strong>
              {updating ? 'This update cannot be applied:' : 'This version cannot be installed:'}
            </strong>
          </div>
          <ul class="inspect-problem-list small">
            {#each activeInspection.problems as problem, index (index)}
              <li>{problem}</li>
            {/each}
            {#if activeInspection.problems.length === 0}
              <li>It has no readable manifest.</li>
            {/if}
          </ul>
        </div>
      {/if}

      <!-- FR-PLUGIN-083: Pre-update API & manifest compatibility diff & breaking changes alert -->
      {#if ready && updating && compatibility}
        {#if compatibility.has_breaking}
          <section class="compat-callout" data-risk="blocked" role="alert">
            <div class="compat-head">
              <Icon name="alert-triangle" size={16} />
              <div>
                <strong>Breaking changes detected</strong>
                <p class="small">
                  Updating from v{compatibility.from_version} to v{compatibility.to_version} has
                  breaking API or manifest changes that may affect existing automations or settings.
                </p>
              </div>
            </div>
            <ul class="compat-list">
              {#each breakingChanges as change, idx (idx)}
                <li>
                  <Chip size="sm">{categoryBadge(change.category)}</Chip>
                  <span>{change.message}</span>
                </li>
              {/each}
            </ul>
          </section>
        {:else}
          <section class="compat-callout" data-risk="good" role="status">
            <div class="compat-head">
              <Icon name="check" size={16} />
              <strong class="small">
                No breaking API or manifest changes detected (v{compatibility.from_version} → v{compatibility.to_version}).
              </strong>
            </div>
          </section>
        {/if}

        {#if warningChanges.length > 0}
          <section class="compat-callout" data-risk="caution">
            <div class="compat-head">
              <Icon name="alert-circle" size={16} />
              <strong class="small">
                Permissions and behavior notices ({warningChanges.length})
              </strong>
            </div>
            <ul class="compat-list">
              {#each warningChanges as change, idx (idx)}
                <li>
                  <Chip size="sm">{categoryBadge(change.category)}</Chip>
                  <span>{change.message}</span>
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if infoChanges.length > 0}
          <details class="compat-info">
            <summary class="small">
              What's new in v{compatibility.to_version} ({infoChanges.length})
            </summary>
            <ul class="compat-list">
              {#each infoChanges as change, idx (idx)}
                <li>
                  <Chip size="sm">{categoryBadge(change.category)}</Chip>
                  <span>{change.message}</span>
                </li>
              {/each}
            </ul>
          </details>
        {/if}
      {/if}

      {#if ready}
        <div class="detail-hero-footer" role="group" aria-label="Confirm action">
          {#if updating && compatibility?.has_breaking}
            <div class="breaking-ack-box">
              <div class="inline-checkbox-row">
                <input
                  id={`${uid}-ack-breaking`}
                  name="acknowledge_breaking"
                  data-label="breaking changes confirmation"
                  type="checkbox"
                  required
                  bind:checked={acknowledgeBreaking}
                  aria-invalid={fieldErrors.shown.acknowledge_breaking ||
                  problemsByField.others.acknowledge_breaking
                    ? 'true'
                    : 'false'}
                  aria-describedby={fieldErrors.shown.acknowledge_breaking ||
                  problemsByField.others.acknowledge_breaking
                    ? `${uid}-ack-breaking-error`
                    : undefined}
                />
                <label for={`${uid}-ack-breaking`}>
                  I have reviewed these breaking changes and want to update
                  <strong>{target.kind === 'update' ? target.installation.name : ''}</strong> to
                  v{target.kind === 'update' ? target.update.latest_version : ''}
                </label>
              </div>
              {@render fieldError(
                'acknowledge_breaking',
                `${uid}-ack-breaking-error`,
                problemsByField.others.acknowledge_breaking,
              )}
            </div>
          {/if}

          {#if problemsByField.general.length > 0 || saveError}
            <div class="error small plugin-save-error" role="alert" tabindex="-1">
              {#if saveError}<p>{saveError}</p>{/if}
              {#if problemsByField.general.length > 0}
                <ul>
                  {#each problemsByField.general as problem, index (index)}
                    <li>{problem}</li>
                  {/each}
                </ul>
              {/if}
            </div>
          {/if}

          <!-- One polite live region for errors that appear on leaving a field (`accessible-error-announcement`). -->
          <p class="visually-hidden" aria-live="polite">{fieldErrors.announcement}</p>

          {#if confirmingDiscard}
            <p id={discardNoteId} class="small plugin-discard-note">
              You have changes that are not saved. Discard them, or keep editing.
            </p>
          {/if}

          <div class="install-actions">
            <button type="submit" disabled={saving || !online}>
              {saving
                ? updating
                  ? 'Updating'
                  : 'Installing'
                : installing
                  ? 'Install'
                  : compatibility?.has_breaking
                    ? 'Update with breaking changes'
                    : 'Update plugin'}
            </button>
            <button
              type="button"
              class="secondary"
              disabled={saving}
              onclick={() =>
                confirmingDiscard ? (confirmingDiscard = false) : void requestClose()}
            >
              {confirmingDiscard ? 'Keep editing' : 'Cancel'}
            </button>
            {#if confirmingDiscard}
              <button
                bind:this={discardButton}
                type="button"
                class="danger"
                aria-describedby={discardNoteId}
                onclick={oncancel}
              >
                Discard changes
              </button>
            {/if}
          </div>
        </div>
      {:else if !loading && showBackButton}
        <div class="install-actions">
          <button type="button" class="secondary small" onclick={oncancel}>
            {resolvedBackLabel}
          </button>
        </div>
      {/if}
    </section>

    {#if ready}
      {#if installing || settings.length > 0}
        <section class="card detail-card" aria-labelledby={`${uid}-config-heading`}>
          <div class="detail-card-head">
            <h5 id={`${uid}-config-heading`}>{installing ? 'Configuration' : 'Settings'}</h5>
          </div>

          {#if installing}
            <div class="inline-field name-field">
              <label for={`${uid}-name`}>
                Display name <span aria-hidden="true">*</span>
              </label>
              <span id={`${uid}-name-help`} class="muted small">
                Shown in Settings and automations. You can rename it anytime without breaking
                existing automations.
              </span>
              <input
                bind:this={nameInput}
                id={`${uid}-name`}
                name="name"
                data-label="the display name"
                required
                maxlength={MAX_PLUGIN_NAME_CHARS}
                autocomplete="off"
                bind:value={displayName}
                oninput={(event) => syncNameValidity(event.currentTarget)}
                aria-invalid={fieldErrors.shown.name || problemsByField.others.name
                  ? 'true'
                  : 'false'}
                aria-describedby={[
                  `${uid}-name-help`,
                  fieldErrors.shown.name || problemsByField.others.name
                    ? `${uid}-name-error`
                    : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              />
              {@render fieldError('name', `${uid}-name-error`, problemsByField.others.name)}
            </div>
          {/if}

          {#if settings.length > 0}
            <div class:settings-divider={installing}>
              <PluginSettingsFields
                {settings}
                bind:values
                bind:secretEdits
                secretsSet={target.kind === 'update' ? target.installation.secrets : {}}
                errors={fieldErrors.shown}
                problems={problemsByField.settings}
                {secretKey}
                inline
              />
            </div>
          {/if}
        </section>
      {/if}

      <section class="card detail-card sandbox-card" aria-labelledby={`${uid}-sandbox-heading`}>
        <div class="detail-card-head">
          <h5 id={`${uid}-sandbox-heading`}>Permissions & sandbox</h5>
        </div>

        {#if backgroundRequest}
          <!-- FR-PLUGIN-092: Transparent disclosure, explicit toggle, and rolling rate budgets -->
          <fieldset class="inline-panel">
            <legend class="visually-hidden">Persistent background activity</legend>
            <div class="inline-panel-head">
              <div class="inline-panel-title-group">
                <Icon name="bolt" size={14} />
                <h6>Background activity</h6>
              </div>
              <div class="plugin-switch">
                <input
                  id={`${uid}-bg-allowed`}
                  name="limit:background_allowed"
                  type="checkbox"
                  {...switchAttribute}
                  bind:checked={backgroundAllowed}
                  aria-describedby={`${uid}-bg-allowed-help`}
                />
                <label for={`${uid}-bg-allowed`}>
                  Allow{' '}<span class="visually-hidden">persistent background activity</span>
                </label>
              </div>
            </div>

            <div class="inline-panel-body">
              <p class="small background-summary">{backgroundRequest.summary}</p>
              <p id={`${uid}-bg-allowed-help`} class="muted small inline-panel-note">
                Runs at most one supervised background worker on the server. Turning this off stops
                background execution and hides this plugin's triggers from automations while
                keeping on-demand functions available.
              </p>
              <div class="inline-limits-grid">
                {#each BACKGROUND_LIMIT_FIELDS as field (field.key)}
                  {@const name = `limit:${field.key}`}
                  <div class="inline-field">
                    <label for={`${uid}-${field.key}`}>{field.label}</label>
                    <span id={`${uid}-${field.key}-help`} class="muted small">{field.hint}</span>
                    <input
                      id={`${uid}-${field.key}`}
                      {name}
                      data-label={field.label.toLowerCase()}
                      type="number"
                      inputmode="numeric"
                      step="1"
                      min={field.min}
                      max={LIMIT_MAXIMA[field.key]}
                      required
                      bind:value={limits[field.key]}
                      aria-invalid={limitInvalid(field.key)}
                      aria-describedby={[
                        `${uid}-${field.key}-help`,
                        limitInvalid(field.key) === 'true' ? `${uid}-${field.key}-error` : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    />
                    {@render fieldError(
                      name,
                      `${uid}-${field.key}-error`,
                      problemsByField.others[`limits.${field.key}`],
                    )}
                  </div>
                {/each}
              </div>
            </div>
          </fieldset>
        {/if}

        <!-- FR-PLUGIN-016, FR-PLUGIN-048: Network access grants with wildcard disclosure -->
        <fieldset class="inline-panel">
          <legend class="visually-hidden">Network</legend>
          <div class="inline-panel-head">
            <h6>Network access</h6>
          </div>

          <div class="inline-panel-body">
            {#if destinations.length === 0 && extras.length === 0}
              <p class="muted small inline-panel-note">It asks for no web destination.</p>
            {/if}
            {#each destinations as destination, index (index)}
              <div class="inline-checkbox-row">
                <input
                  id={`${uid}-dest-${index}`}
                  type="checkbox"
                  bind:checked={granted[index]}
                  disabled={!destination.grant}
                />
                <label for={`${uid}-dest-${index}`}>
                  <code>{destination.grant ? grantLabel(destination.grant) : destination.source}</code>
                  {#if isNewDestination(destination.grant)}
                    <Chip tone="warn" size="sm">New</Chip>
                  {/if}
                  {#if !destination.grant}<span class="muted small">(set it first)</span>{/if}
                </label>
              </div>
              {#if isBroadWildcardGrant(destination.grant)}
                <p class="muted small wildcard-grant-note">
                  Matches any public domain and subdomain over {destination.grant?.scheme}.
                  Private, loopback, link-local, and cloud metadata addresses stay refused. You can
                  uncheck this and add narrower grants (such as <code>*.example.com</code>) below.
                </p>
              {/if}
            {/each}

            {#if extras.length > 0}
              <!-- Hints above the controls so autofill popovers do not cover them (`forms` guide). -->
              <p id={grantHelpId} class="muted small inline-panel-note">
                Enter a lower-case host such as <code>api.example.com</code>,
                <code>*.example.com</code> (matches the domain and all its subdomains), or
                <code>*</code> (any domain), or paste a full <code>http(s)://</code> URL. Without a
                port, the scheme's default is used: 443 for https, 80 for http.
              </p>
            {/if}

            {#each extras as extra, index (index)}
              <fieldset class="inline-grant-row">
                <legend class="visually-hidden">Added destination {index + 1}</legend>
                <div class="inline-grant-fields">
                  <div class="inline-field inline-grant-scheme">
                    <label for={`${uid}-grant-${index}-scheme`}>Scheme</label>
                    <Select
                      id={`${uid}-grant-${index}-scheme`}
                      value={extra.scheme}
                      ariaLabel="Scheme"
                      options={SCHEME_OPTIONS}
                      onchange={(next) => (extra.scheme = next)}
                    />
                  </div>
                  <div class="inline-field inline-grant-host">
                    <label for={`${uid}-grant-${index}-host`}>Host</label>
                    <input
                      id={`${uid}-grant-${index}-host`}
                      name={`grant:${index}:host`}
                      data-label="the host"
                      data-hint="Enter a lower-case host (api.example.com), a domain wildcard (*.example.com), * for any domain, or paste an http(s):// URL."
                      required
                      pattern={'(\\*|(\\*\\.)?[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?|https?:\\/\\/(\\*|(\\*\\.)?[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?)(:\\d{1,5})?\\/?)'}
                      autocomplete="off"
                      autocapitalize="none"
                      autocorrect="off"
                      spellcheck="false"
                      placeholder="api.example.com, *.example.com, or *"
                      bind:value={extra.host}
                      onblur={() => normalizeExtraHostInput(extra)}
                      aria-invalid={fieldErrors.shown[`grant:${index}:host`] ? 'true' : 'false'}
                      aria-describedby={[
                        grantHelpId,
                        fieldErrors.shown[`grant:${index}:host`]
                          ? `${uid}-grant-${index}-host-error`
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    />
                  </div>
                  <div class="inline-field inline-grant-port">
                    <label for={`${uid}-grant-${index}-port`}>Port</label>
                    <input
                      id={`${uid}-grant-${index}-port`}
                      name={`grant:${index}:port`}
                      data-label="the port"
                      type="number"
                      inputmode="numeric"
                      min="1"
                      max="65535"
                      step="1"
                      placeholder="default"
                      bind:value={extra.port}
                      aria-invalid={fieldErrors.shown[`grant:${index}:port`] ? 'true' : 'false'}
                      aria-describedby={[
                        grantHelpId,
                        fieldErrors.shown[`grant:${index}:port`]
                          ? `${uid}-grant-${index}-port-error`
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    />
                  </div>
                </div>
                <div class="inline-grant-controls">
                  <div class="inline-checkbox-row">
                    <input
                      id={`${uid}-grant-${index}-private`}
                      type="checkbox"
                      bind:checked={extra.allow_private}
                    />
                    <label for={`${uid}-grant-${index}-private`}>Allow private addresses</label>
                  </div>
                  <button
                    type="button"
                    class="secondary small"
                    onclick={() => extras.splice(index, 1)}
                  >
                    Remove destination {index + 1}
                  </button>
                </div>
                {@render fieldError(`grant:${index}:host`, `${uid}-grant-${index}-host-error`)}
                {@render fieldError(`grant:${index}:port`, `${uid}-grant-${index}-port-error`)}
              </fieldset>
            {/each}

            <div>
              <button
                type="button"
                class="secondary small"
                onclick={() =>
                  extras.push({ scheme: 'https', host: '', port: '', allow_private: false })}
              >
                Add destination
              </button>
            </div>
          </div>
        </fieldset>

        <!-- Resource limits collapsed by default with live summary (`content-first-noise-reduction`) -->
        <div class="card-disclosure-section has-divider">
          <button
            type="button"
            class="card-disclosure-btn"
            aria-expanded={limitsOpen}
            aria-controls={limitsPanelId}
            onclick={() => (limitsOpen = !limitsOpen)}
          >
            <span class="card-disclosure-copy">
              <Icon name={limitsOpen ? 'chevron-down' : 'chevron-right'} size={15} />
              <span class="card-disclosure-title">Resource limits</span>
            </span>
            <span class="muted small tabular-num limits-summary">{resourceLimitsSummary}</span>
          </button>

          <div
            bind:this={limitsPanelEl}
            id={limitsPanelId}
            class="card-disclosure-body"
            hidden={!limitsOpen}
          >
            <fieldset class="limits-inline-group">
              <legend class="visually-hidden">Resource limits</legend>
              <div class="inline-limits-grid">
                {#each RESOURCE_LIMIT_FIELDS as field (field.key)}
                  {@const name = `limit:${field.key}`}
                  <div class="inline-field">
                    <label for={`${uid}-${field.key}`}>{field.label}</label>
                    <span id={`${uid}-${field.key}-help`} class="muted small">{field.hint}</span>
                    <input
                      id={`${uid}-${field.key}`}
                      {name}
                      data-label={field.label.toLowerCase()}
                      type="number"
                      inputmode="numeric"
                      step="1"
                      min={field.min}
                      max={LIMIT_MAXIMA[field.key]}
                      required
                      bind:value={limits[field.key]}
                      aria-invalid={limitInvalid(field.key)}
                      aria-describedby={[
                        `${uid}-${field.key}-help`,
                        limitInvalid(field.key) === 'true' ? `${uid}-${field.key}-error` : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    />
                    {@render fieldError(
                      name,
                      `${uid}-${field.key}-error`,
                      problemsByField.others[`limits.${field.key}`],
                    )}
                  </div>
                {/each}
              </div>
            </fieldset>
          </div>
        </div>
      </section>
    {/if}
  </form>

  {#if ready && (triggers.length > 0 || functions.length > 0)}
    <PluginApiExplorer
      pluginName={displayName.trim() || pluginName}
      {triggers}
      {functions}
      backgroundAllowed={backgroundRequest ? backgroundAllowed : false}
    />
  {/if}
</div>

<style>
  .plugin-detail,
  .plugin-install-form {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .detail-nav {
    display: flex;
    align-items: center;
  }

  .back-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }

  .detail-hero {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding: 1.05rem 1.15rem;
  }

  .detail-hero[data-risk='blocked'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
  }

  .detail-hero-top {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  @container (min-width: 36rem) {
    .detail-hero-top {
      flex-direction: row;
      justify-content: space-between;
      align-items: flex-start;
    }
  }

  .detail-hero-identity {
    display: flex;
    align-items: flex-start;
    gap: 0.9rem;
    min-inline-size: 0;
    flex: 1;
  }

  .detail-hero-copy {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    min-inline-size: 0;
  }

  .detail-title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .detail-title-row h4 {
    margin: 0;
    font-size: 1.08rem;
    line-height: 1.25;
  }

  .detail-title-row h4:focus {
    outline: none;
  }

  .detail-title-row h4:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: 4px;
  }

  .detail-meta-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    line-height: 1.4;
  }

  .detail-plugin-id {
    font-size: 0.76rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--muted);
  }

  .meta-dot {
    opacity: 0.55;
  }

  .detail-summary {
    margin: 0.15rem 0 0;
    color: var(--text);
    line-height: 1.48;
  }

  .detail-caps-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    margin-block-start: 0.2rem;
  }

  .detail-hero-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.65rem;
    flex-shrink: 0;
  }

  .hero-version-picker :global(.select-control) {
    min-inline-size: 9rem;
  }

  .plugin-switch {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
  }

  .plugin-switch input[type='checkbox'] {
    position: relative;
    appearance: none;
    inline-size: 34px;
    block-size: 20px;
    padding: 0;
    margin: 0;
    border-radius: var(--radius-pill, 999px);
    border: 1px solid color-mix(in oklab, var(--muted) 55%, var(--border-strong));
    background: var(--bg);
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background-color 140ms ease,
      border-color 140ms ease;
  }

  .plugin-switch input[type='checkbox']::before {
    content: '';
    position: absolute;
    inset-block-start: 2px;
    inset-inline-start: 2px;
    inline-size: 14px;
    block-size: 14px;
    border-radius: 50%;
    background: var(--muted);
    transition:
      transform 140ms ease,
      background-color 140ms ease;
  }

  .plugin-switch input[type='checkbox']:checked {
    background: var(--accent);
    border-color: var(--accent);
  }

  .plugin-switch input[type='checkbox']:checked::before {
    background: var(--on-accent);
    transform: translateX(14px);
  }

  .plugin-switch input[type='checkbox']:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .plugin-switch input[type='checkbox']:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .plugin-switch label {
    display: inline-flex;
    flex-direction: row;
    align-items: center;
    font-size: var(--text-sm, 0.875rem);
    font-weight: 500;
    color: var(--text);
    cursor: pointer;
    user-select: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .plugin-switch input[type='checkbox'],
    .plugin-switch input[type='checkbox']::before {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .plugin-switch input[type='checkbox'] {
      border-color: ButtonText;
      background: Canvas;
    }

    .plugin-switch input[type='checkbox']::before {
      background: ButtonText;
    }

    .plugin-switch input[type='checkbox']:checked {
      background: Highlight;
      border-color: Highlight;
    }

    .plugin-switch input[type='checkbox']:checked::before {
      background: HighlightText;
    }
  }

  .inspect-status-strip {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 0.8rem;
    border-radius: var(--radius-md, 8px);
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--muted);
  }

  .inspect-alert {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding: 0.75rem 0.9rem;
    border-radius: var(--radius-md, 8px);
    border: 1px solid color-mix(in oklab, var(--bad) 50%, var(--border));
    background: var(--bad-bg);
    color: var(--bad);
  }

  .inspect-alert-head {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
  }

  .inspect-alert-head p {
    margin: 0;
  }

  .inspect-problem-list {
    margin: 0;
    padding-inline-start: 1.4rem;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    color: var(--text);
  }

  .compat-callout {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    padding: 0.75rem 0.9rem;
    border-radius: var(--radius-md, 8px);
    border: 1px solid var(--border);
  }

  .compat-callout[data-risk='blocked'] {
    border-color: color-mix(in oklab, var(--bad) 55%, var(--border));
    background: var(--bad-bg);
  }

  .compat-callout[data-risk='blocked'] .compat-head strong {
    color: var(--bad);
  }

  .compat-callout[data-risk='caution'] {
    border-color: color-mix(in oklab, var(--warn) 50%, var(--border));
    background: var(--warn-bg);
  }

  .compat-callout[data-risk='good'] {
    border-color: color-mix(in oklab, var(--good) 40%, var(--border));
    background: var(--good-bg);
    color: var(--good);
  }

  .compat-head {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
  }

  .compat-head p {
    margin: 0.2rem 0 0;
  }

  .compat-list {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 0.85rem;
  }

  .compat-list li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.45rem;
    line-height: 1.45;
  }

  .compat-info summary {
    cursor: pointer;
    font-weight: 500;
    color: var(--text);
  }

  .compat-info .compat-list {
    margin-block-start: 0.5rem;
  }

  .detail-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.95rem 1.1rem;
  }

  .sandbox-card {
    container-type: inline-size;
  }

  .detail-card h5 {
    margin: 0;
    font-size: 0.9rem;
    line-height: 1.3;
  }

  .detail-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 0.75rem;
  }

  .settings-divider {
    padding-block-start: 0.75rem;
    border-block-start: 1px solid var(--border);
  }

  .verified-chip-btn {
    anchor-name: var(--sig-anchor);
    display: inline-flex;
    align-items: center;
    padding: 0;
    border: 0;
    border-radius: var(--radius-pill, 999px);
    background: transparent;
    cursor: pointer;
    font: inherit;
  }

  .verified-chip-btn:hover,
  .verified-chip-btn[aria-expanded='true'] {
    background: transparent;
    filter: brightness(1.08);
  }

  .verified-chip-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  /* FR-PLUGIN-080: Top-layer floating popover anchored to the Verified badge.
     Keep `inset: auto` / `margin` gated inside `@supports (position-area: ...)`
     so browsers without CSS Anchor Positioning retain viewport centering until
     `positionFloatingPanel` anchors it (`viewport-aware-dropdowns` guide). */
  .sig-popover {
    z-index: var(--z-popover, 50);
    inline-size: min(27rem, calc(100vw - 1.5rem));
    max-block-size: calc(100dvh - 1.5rem);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0.9rem 1rem;
    border: 1px solid var(--border-strong, var(--border));
    border-radius: var(--radius-lg, 8px);
    background: var(--page, var(--bg));
    color: var(--text);
    box-shadow: var(--shadow);
    text-align: start;
  }

  .sig-popover:is(:popover-open, .\:popover-open) {
    display: block;
  }

  .sig-popover::backdrop {
    background: transparent;
  }

  @supports (position-area: block-end) {
    .sig-popover {
      position-anchor: var(--sig-anchor);
      inset: auto;
      margin-block: 0.4rem;
      margin-inline: 0;
      position-area: block-end span-inline-end;
      position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
    }

    @media (max-width: 32rem) {
      .sig-popover {
        margin-inline: auto;
        position-area: block-end span-all;
        position-try-fallbacks: flip-block;
      }
    }
  }

  @supports not selector(:popover-open) {
    .sig-popover {
      position: fixed;
    }

    .sig-popover:not(.\:popover-open)[hidden] {
      display: none;
    }
  }

  @media (prefers-reduced-motion: no-preference) {
    .sig-popover:popover-open {
      animation: sig-popover-in 120ms ease-out;
    }
  }

  @keyframes sig-popover-in {
    from {
      opacity: 0;
      translate: 0 -4px;
    }
  }

  .sig-popover-body {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .sig-popover-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .sig-verify-field {
    padding-block-start: 0.65rem;
    border-block-start: 1px solid var(--border);
  }

  .sig-popover-close {
    display: inline-grid;
    place-items: center;
    inline-size: 24px;
    block-size: 24px;
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm, 4px);
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    flex-shrink: 0;
  }

  .sig-popover-close:hover {
    background: var(--hover);
    color: var(--text);
    filter: none;
  }

  .sig-popover-close:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .card-disclosure-section {
    display: flex;
    flex-direction: column;
    margin-inline: -0.35rem;
  }

  .card-disclosure-section.has-divider {
    padding-block-start: 0.65rem;
    border-block-start: 1px solid var(--border);
  }

  .card-disclosure-btn {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.45rem 0.75rem;
    inline-size: 100%;
    padding: 0.5rem 0.35rem;
    border: 0;
    border-radius: var(--radius-md, 6px);
    background: transparent;
    color: var(--text);
    text-align: start;
    cursor: pointer;
    font: inherit;
  }

  .card-disclosure-btn:hover {
    background: transparent;
    filter: none;
    color: var(--accent);
  }

  .card-disclosure-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .card-disclosure-copy {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
    min-inline-size: 0;
  }

  .card-disclosure-title {
    font-weight: 600;
    font-size: 0.86rem;
  }

  .sig-panel-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .sig-fp {
    font-size: 0.76rem;
    padding: 0.06rem 0.35rem;
    border-radius: 4px;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
  }

  .card-disclosure-body {
    padding: 0.65rem 0.35rem 0.15rem;
  }

  .card-disclosure-body[hidden] {
    display: none;
  }

  .sig-label {
    font-weight: 500;
  }

  .sig-full-key {
    font-size: 0.76rem;
    padding: 0.4rem 0.55rem;
    border-radius: var(--radius-sm, 4px);
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .key-match-ok {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    margin: 0;
    color: var(--good);
  }

  .inline-panel {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 8px);
    background: var(--page);
    min-inline-size: 0;
  }

  .inline-panel-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem 0.75rem;
    padding: 0.65rem 0.85rem;
    border-block-end: 1px solid var(--border);
  }

  .inline-panel-title-group {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    color: var(--accent);
  }

  .inline-panel-head h6 {
    margin: 0;
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text);
    line-height: 1.3;
  }

  .inline-panel-body {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.85rem;
  }

  .background-summary,
  .inline-panel-note {
    margin: 0;
    line-height: 1.45;
  }

  .inline-checkbox-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }

  .inline-checkbox-row input[type='checkbox'] {
    margin: 0;
    padding: 0;
    accent-color: var(--accent);
    cursor: pointer;
    flex-shrink: 0;
  }

  .inline-checkbox-row label {
    display: inline-flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    color: var(--text);
    cursor: pointer;
  }

  .wildcard-grant-note {
    margin: -0.2rem 0 0.15rem 1.45rem;
  }

  .inline-grant-row {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0.65rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 6px);
    background: var(--surface);
  }

  .inline-grant-fields {
    display: flex;
    flex-wrap: wrap;
    gap: 0.55rem;
  }

  .inline-grant-scheme {
    flex: 0 0 6rem;
  }

  .inline-grant-host {
    flex: 1 1 13rem;
  }

  .inline-grant-port {
    flex: 0 0 6.5rem;
  }

  .inline-grant-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .limits-inline-group {
    margin: 0;
    padding: 0;
    border: 0;
    min-inline-size: 0;
  }

  .limits-summary {
    text-align: end;
  }

  .inline-limits-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
    gap: 0.75rem 0.9rem;
  }

  .inline-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-inline-size: 0;
  }

  /* Keep required mark inline beside its label text. */
  .inline-field > label {
    display: inline-flex;
    flex-direction: row;
    align-items: baseline;
    gap: 0.25rem;
    font-size: var(--text-sm, 0.875rem);
    font-weight: 500;
  }

  .name-field {
    max-inline-size: 28rem;
  }

  .inline-field input:user-invalid,
  .inline-field input[aria-invalid='true'] {
    border-color: var(--bad);
  }

  .inline-field-error {
    margin: 0;
  }

  .breaking-ack-box {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0.7rem 0.85rem;
    border-radius: var(--radius-md, 7px);
    border: 1px solid color-mix(in oklab, var(--bad) 55%, var(--border));
    background: var(--bad-bg);
  }

  .plugin-save-error {
    margin: 0;
  }

  .plugin-save-error p,
  .plugin-save-error ul {
    margin: 0;
  }

  .plugin-discard-note {
    margin: 0;
    color: var(--warn);
  }

  .detail-hero-footer {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    padding-block-start: 0.8rem;
    border-block-start: 1px solid var(--border);
  }

  .install-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .nowrap-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .tabular-num {
    font-variant-numeric: tabular-nums;
  }
</style>
