<script lang="ts">
  import { tick } from "svelte";
  import Select, {
    type SelectOption,
  } from "@/lib/components/forms/Select.svelte";
  import { FieldErrors } from "./fieldErrors.svelte";
  import {
    type FieldProblem,
    type Grant,
    type Installation,
    LIMIT_DEFAULTS,
    LIMIT_MAXIMA,
    LIMIT_MINIMA,
    type Limits,
    type NumericLimitKey,
    type SettingValue,
  } from "@/lib/api/plugins";
  import {
    grantFromUrl,
    grantLabel,
    initialSettingValue,
    isBroadWildcardGrant,
    requestedDestinations,
    requestedLimits,
    sameGrant,
    saveInstallation,
  } from "@/lib/app/plugins/plugins.svelte";
  import { formatBytes } from "@/lib/utils/format";

  interface Props {
    installation: Installation;
    online: boolean;
    onEmptyStorage: () => void;
    onSaved: (installation: Installation) => void;
    onClose: () => void;
  }

  let { installation, online, onEmptyStorage, onSaved, onClose }: Props =
    $props();

  interface ExtraGrant {
    scheme: string;
    host: string;
    port: string | number;
    allow_private: boolean;
  }

  const SCHEME_OPTIONS: SelectOption[] = [
    { value: "https", label: "https" },
    { value: "http", label: "http" },
  ];

  const SANDBOX_LIMIT_FIELDS: Array<{
    key: NumericLimitKey;
    label: string;
    hint: string;
    min: number;
  }> = [
    {
      key: "memory_mib",
      label: "Memory (MiB)",
      hint: `${LIMIT_MINIMA.memory_mib}–${LIMIT_MAXIMA.memory_mib} MiB`,
      min: LIMIT_MINIMA.memory_mib,
    },
    {
      key: "call_timeout_ms",
      label: "Call timeout (ms)",
      hint: `${LIMIT_MINIMA.call_timeout_ms}–${LIMIT_MAXIMA.call_timeout_ms.toLocaleString()} ms`,
      min: LIMIT_MINIMA.call_timeout_ms,
    },
    {
      key: "request_timeout_ms",
      label: "HTTP request timeout (ms)",
      hint: `${LIMIT_MINIMA.request_timeout_ms}–${LIMIT_MAXIMA.request_timeout_ms.toLocaleString()} ms`,
      min: LIMIT_MINIMA.request_timeout_ms,
    },
    {
      key: "requests_per_call",
      label: "Requests per call",
      hint: `${LIMIT_MINIMA.requests_per_call}–${LIMIT_MAXIMA.requests_per_call}`,
      min: LIMIT_MINIMA.requests_per_call,
    },
  ];

  const BACKGROUND_LIMIT_FIELDS: Array<{
    key: NumericLimitKey;
    label: string;
    hint: string;
    min: number;
  }> = [
    {
      key: "background_requests_per_minute",
      label: "Requests / minute",
      hint: `${LIMIT_MINIMA.background_requests_per_minute}–${LIMIT_MAXIMA.background_requests_per_minute}`,
      min: LIMIT_MINIMA.background_requests_per_minute,
    },
    {
      key: "background_events_per_minute",
      label: "Events / minute",
      hint: `${LIMIT_MINIMA.background_events_per_minute}–${LIMIT_MAXIMA.background_events_per_minute}`,
      min: LIMIT_MINIMA.background_events_per_minute,
    },
  ];

  const switchAttribute: Record<string, string> = { switch: "" };

  const uid = $props.id();
  const grantHelpId = `${uid}-grant-help`;

  let form = $state<HTMLFormElement | null>(null);
  let granted = $state<boolean[]>([]);
  let extras = $state<ExtraGrant[]>([]);
  let backgroundAllowed = $state(false);
  let limits = $state<Record<NumericLimitKey, number | "">>({
    memory_mib: LIMIT_DEFAULTS.memory_mib,
    call_timeout_ms: LIMIT_DEFAULTS.call_timeout_ms,
    request_timeout_ms: LIMIT_DEFAULTS.request_timeout_ms,
    requests_per_call: LIMIT_DEFAULTS.requests_per_call,
    storage_bytes: LIMIT_DEFAULTS.storage_bytes,
    background_requests_per_minute:
      LIMIT_DEFAULTS.background_requests_per_minute,
    background_events_per_minute: LIMIT_DEFAULTS.background_events_per_minute,
  });
  let saving = $state(false);
  let saveError = $state("");
  let problems = $state<FieldProblem[]>([]);
  const fieldErrors = new FieldErrors();

  const manifest = $derived(installation.manifest);
  const backgroundRequest = $derived(manifest.sandbox?.background ?? null);
  const currentSettingValues = $derived.by(() => {
    const map: Record<string, SettingValue> = {};
    for (const setting of manifest.config ?? []) {
      map[setting.key] = initialSettingValue(
        setting,
        installation.settings[setting.key],
      );
    }
    return map;
  });
  const destinations = $derived(
    requestedDestinations(manifest, currentSettingValues),
  );

  const storagePercent = $derived(
    installation.storage.limit > 0
      ? Math.min(
          100,
          Math.round(
            (installation.storage.used / installation.storage.limit) * 100,
          ),
        )
      : 0,
  );

  const problemsByLimit = $derived.by(() => {
    const byLimit: Record<string, string> = {};
    for (const problem of problems) {
      if (problem.field.startsWith("limits."))
        byLimit[problem.field] = problem.message;
    }
    return byLimit;
  });

  const unplacedProblems = $derived(
    problems.filter(({ field }) => !field.startsWith("limits.")),
  );

  function seedFromInstallation(inst: Installation): void {
    const currentValues: Record<string, SettingValue> = {};
    for (const setting of inst.manifest.config ?? []) {
      currentValues[setting.key] = initialSettingValue(
        setting,
        inst.settings[setting.key],
      );
    }
    const requested = requestedDestinations(inst.manifest, currentValues);
    granted = requested.map(({ grant }) =>
      grant ? inst.grants.some((held) => sameGrant(held, grant)) : false,
    );
    extras = inst.grants
      .filter(
        (held) =>
          !requested.some(({ grant }) => grant && sameGrant(held, grant)),
      )
      .map((held) => ({
        scheme: held.scheme,
        host: held.host,
        port: held.port ?? "",
        allow_private: held.allow_private,
      }));
    backgroundAllowed = inst.limits.background_allowed;
    limits = {
      memory_mib: inst.limits.memory_mib,
      call_timeout_ms: inst.limits.call_timeout_ms,
      request_timeout_ms:
        inst.limits.request_timeout_ms ?? LIMIT_DEFAULTS.request_timeout_ms,
      requests_per_call: inst.limits.requests_per_call,
      storage_bytes: inst.limits.storage_bytes,
      background_requests_per_minute:
        inst.limits.background_requests_per_minute,
      background_events_per_minute: inst.limits.background_events_per_minute,
    };
    saveError = "";
    problems = [];
    fieldErrors.clear();
  }

  let seededKey = "";
  $effect(() => {
    const nextKey = `${installation.id}:${installation.revision}`;
    if (nextKey === seededKey) return;
    seededKey = nextKey;
    seedFromInstallation(installation);
  });

  function normalizeExtraHostInput(extra: ExtraGrant): void {
    const trimmed = extra.host.trim();
    if (!/^https?:\/\//i.test(trimmed)) return;
    const parsed = grantFromUrl(trimmed);
    if (!parsed) return;
    extra.scheme = parsed.scheme;
    extra.host = parsed.host;
    if (parsed.port !== null) extra.port = parsed.port;
  }

  function grants(): Grant[] {
    const chosen: Grant[] = [];
    for (const [index, destination] of destinations.entries()) {
      if (granted[index] && destination.grant) chosen.push(destination.grant);
    }
    for (const extra of extras) {
      const raw = extra.host.trim();
      if (!raw) continue;
      const fromUrl = /^https?:\/\//i.test(raw) ? grantFromUrl(raw) : null;
      if (fromUrl) {
        chosen.push({
          ...fromUrl,
          port: extra.port === "" ? fromUrl.port : Number(extra.port),
          allow_private: extra.allow_private,
        });
        continue;
      }
      chosen.push({
        scheme: extra.scheme,
        host: raw.toLowerCase(),
        port: extra.port === "" ? null : Number(extra.port),
        allow_private: extra.allow_private,
      });
    }
    return chosen.filter(
      (grant, index) =>
        chosen.findIndex((other) => sameGrant(other, grant)) === index,
    );
  }

  function limitsPayload(): Limits {
    const fallback = requestedLimits(manifest.sandbox);
    const pick = (key: NumericLimitKey): number => {
      const value = limits[key];
      return value === ""
        ? fallback[key]
        : Math.max(
            LIMIT_MINIMA[key],
            Math.min(Number(value), LIMIT_MAXIMA[key]),
          );
    };
    return {
      memory_mib: pick("memory_mib"),
      call_timeout_ms: pick("call_timeout_ms"),
      request_timeout_ms: pick("request_timeout_ms"),
      requests_per_call: pick("requests_per_call"),
      storage_bytes: pick("storage_bytes"),
      background_allowed: backgroundRequest ? backgroundAllowed : false,
      background_requests_per_minute: pick("background_requests_per_minute"),
      background_events_per_minute: pick("background_events_per_minute"),
    };
  }

  function clearServerProblem(event: Event): void {
    const name = (event.target as HTMLInputElement | null)?.name;
    if (!name || problems.length === 0 || !name.startsWith("limit:")) return;
    const limitField = `limits.${name.slice("limit:".length)}`;
    if (problems.some(({ field }) => field === limitField)) {
      problems = problems.filter(({ field }) => field !== limitField);
    }
  }

  function limitInvalid(key: NumericLimitKey): "true" | "false" {
    return fieldErrors.shown[`limit:${key}`] || problemsByLimit[`limits.${key}`]
      ? "true"
      : "false";
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!form || saving || !online) return;
    saveError = "";
    problems = [];
    if (!fieldErrors.check(form)) return;
    saving = true;
    const outcome = await saveInstallation(installation.id, {
      grants: grants(),
      limits: limitsPayload(),
    });
    saving = false;
    if (outcome.ok) {
      seededKey = `${outcome.installation.id}:${outcome.installation.revision}`;
      seedFromInstallation(outcome.installation);
      onSaved(outcome.installation);
      return;
    }
    problems = outcome.problems;
    saveError = outcome.problems.length > 0 ? "" : outcome.message;
    await tick();
    const first = form?.querySelector<HTMLElement>('[aria-invalid="true"]');
    first?.focus();
  }
</script>

{#snippet fieldError(name: string, id: string, server?: string)}
  {#if fieldErrors.shown[name] || server}
    <p {id} class="error small inline-field-error">
      <span class="visually-hidden">Error:</span>{" "}{fieldErrors.shown[
        name
      ] ?? server}
    </p>
  {/if}
{/snippet}

<form
  class="inline-sandbox-form"
  aria-label={`Sandbox of ${installation.name}`}
  novalidate
  bind:this={form}
  onsubmit={(event) => void submit(event)}
  oninput={clearServerProblem}
  onchange={clearServerProblem}
  {@attach fieldErrors.attach}
>
  {#if backgroundRequest}
    <section class="inline-panel" aria-labelledby={`${uid}-bg-heading`}>
      <div class="inline-panel-head">
        <h5 id={`${uid}-bg-heading`}>Background activity</h5>
        <div class="inline-switch-row">
          <input
            id={`${uid}-bg-allowed`}
            name="limit:background_allowed"
            type="checkbox"
            {...switchAttribute}
            bind:checked={backgroundAllowed}
            aria-describedby={`${uid}-bg-allowed-help`}
          />
          <label for={`${uid}-bg-allowed`}>
            Allow{" "}<span class="visually-hidden">
              persistent background activity
            </span>
          </label>
        </div>
      </div>

      <div class="inline-panel-body">
        <p id={`${uid}-bg-allowed-help`} class="muted small inline-panel-note">
          Runs at most one supervised background worker on the server. Turning
          this off stops background execution and hides this plugin's triggers
          from automations.
        </p>
        <div class="inline-limits-grid">
          {#each BACKGROUND_LIMIT_FIELDS as field (field.key)}
            {@const name = `limit:${field.key}`}
            <div class="inline-field">
              <label for={`${uid}-${field.key}`}>{field.label}</label>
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
                aria-describedby={limitInvalid(field.key) === "true"
                  ? `${uid}-${field.key}-error`
                  : `${uid}-${field.key}-help`}
              />
              <span id={`${uid}-${field.key}-help`} class="muted small">
                {field.hint}
              </span>
              {@render fieldError(
                name,
                `${uid}-${field.key}-error`,
                problemsByLimit[`limits.${field.key}`],
              )}
            </div>
          {/each}
        </div>
      </div>
    </section>
  {/if}

  <div class="inline-panels-grid">
    <section class="inline-panel" aria-labelledby={`${uid}-network-heading`}>
      <div class="inline-panel-head">
        <h5 id={`${uid}-network-heading`}>Network & limits</h5>
      </div>

      <div class="inline-panel-body">
        <div class="inline-subsection">
          <strong class="small">Network access</strong>
          {#if destinations.length === 0 && extras.length === 0}
            <p class="muted small">No web destinations granted.</p>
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
                <code>
                  {destination.grant
                    ? grantLabel(destination.grant)
                    : destination.source}
                </code>
                {#if !destination.grant}<span class="muted small">
                    (set it first)
                  </span>{/if}
              </label>
            </div>
            {#if isBroadWildcardGrant(destination.grant)}
              <p class="muted small wildcard-grant-note">
                Matches any public domain and subdomain over {destination.grant
                  ?.scheme}. Private, loopback, link-local, and cloud metadata
                addresses stay refused.
              </p>
            {/if}
          {/each}

          {#if extras.length > 0}
            <p id={grantHelpId} class="muted small">
              Enter a host like <code>api.example.com</code>,
              <code>*.example.com</code>, or
              <code>*</code>, or paste an <code>http(s)://</code> URL.
            </p>
          {/if}

          {#each extras as extra, index (index)}
            <fieldset class="inline-grant-row">
              <legend class="visually-hidden">
                Added destination {index + 1}
              </legend>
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
                    pattern={"(\\*|(\\*\\.)?[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?|https?:\\/\\/(\\*|(\\*\\.)?[a-z0-9]([a-z0-9.\\-]*[a-z0-9])?)(:\\d{1,5})?\\/?)"}
                    autocomplete="off"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    placeholder="api.example.com, *.example.com, or *"
                    bind:value={extra.host}
                    onblur={() => normalizeExtraHostInput(extra)}
                    aria-invalid={fieldErrors.shown[`grant:${index}:host`]
                      ? "true"
                      : "false"}
                    aria-describedby={[
                      grantHelpId,
                      fieldErrors.shown[`grant:${index}:host`]
                        ? `${uid}-grant-${index}-host-error`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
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
                    aria-invalid={fieldErrors.shown[`grant:${index}:port`]
                      ? "true"
                      : "false"}
                    aria-describedby={[
                      grantHelpId,
                      fieldErrors.shown[`grant:${index}:port`]
                        ? `${uid}-grant-${index}-port-error`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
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
                  <label for={`${uid}-grant-${index}-private`}>
                    Allow private addresses
                  </label>
                </div>
                <button
                  type="button"
                  class="secondary small"
                  onclick={() => extras.splice(index, 1)}
                >
                  Remove destination {index + 1}
                </button>
              </div>
              {@render fieldError(
                `grant:${index}:host`,
                `${uid}-grant-${index}-host-error`,
              )}
              {@render fieldError(
                `grant:${index}:port`,
                `${uid}-grant-${index}-port-error`,
              )}
            </fieldset>
          {/each}

          <div>
            <button
              type="button"
              class="secondary small"
              onclick={() =>
                extras.push({
                  scheme: "https",
                  host: "",
                  port: "",
                  allow_private: false,
                })}
            >
              Add destination
            </button>
          </div>
        </div>

        <div class="inline-subsection">
          <strong class="small">Execution limits</strong>
          <div class="inline-limits-grid">
            {#each SANDBOX_LIMIT_FIELDS as field (field.key)}
              {@const name = `limit:${field.key}`}
              <div class="inline-field">
                <label for={`${uid}-${field.key}`}>{field.label}</label>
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
                  aria-describedby={limitInvalid(field.key) === "true"
                    ? `${uid}-${field.key}-error`
                    : `${uid}-${field.key}-help`}
                />
                <span id={`${uid}-${field.key}-help`} class="muted small">
                  {field.hint}
                </span>
                {@render fieldError(
                  name,
                  `${uid}-${field.key}-error`,
                  problemsByLimit[`limits.${field.key}`],
                )}
              </div>
            {/each}
          </div>
        </div>
      </div>
    </section>

    <section class="inline-panel" aria-labelledby={`${uid}-storage-heading`}>
      <div class="inline-panel-head">
        <h5 id={`${uid}-storage-heading`}>Storage</h5>
        <button
          type="button"
          class="secondary small nowrap-btn"
          disabled={installation.storage.used === 0 || !online}
          onclick={onEmptyStorage}
        >
          Empty storage{" "}<span class="visually-hidden">
            of {installation.name}
          </span>
        </button>
      </div>

      <div class="inline-panel-body">
        <div class="storage-copy">
          <p class="small tabular-num storage-usage">
            {formatBytes(installation.storage.used)} of {formatBytes(
              installation.storage.limit,
            )}
            {#if installation.storage.limit > 0}
              <span class="muted">({storagePercent}%)</span>
            {/if}
          </p>
          <progress
            class="storage-meter"
            value={installation.storage.used}
            max={Math.max(1, installation.storage.limit)}
            aria-label={`Storage used by ${installation.name}`}
          ></progress>
        </div>

        <div class="inline-field storage-limit-field">
          <label for={`${uid}-storage-bytes`}>Storage limit (bytes)</label>
          <input
            id={`${uid}-storage-bytes`}
            name="limit:storage_bytes"
            data-label="storage limit"
            type="number"
            inputmode="numeric"
            step="1"
            min="0"
            max={LIMIT_MAXIMA.storage_bytes}
            required
            bind:value={limits.storage_bytes}
            aria-invalid={limitInvalid("storage_bytes")}
            aria-describedby={limitInvalid("storage_bytes") === "true"
              ? `${uid}-storage-bytes-error`
              : `${uid}-storage-bytes-help`}
          />
          <span id={`${uid}-storage-bytes-help`} class="muted small">
            Up to {formatBytes(LIMIT_MAXIMA.storage_bytes)}
          </span>
          {@render fieldError(
            "limit:storage_bytes",
            `${uid}-storage-bytes-error`,
            problemsByLimit["limits.storage_bytes"],
          )}
        </div>
      </div>
    </section>
  </div>

  {#if saveError}
    <p class="error small" role="alert">{saveError}</p>
  {/if}
  {#if unplacedProblems.length > 0}
    <div class="error small" role="alert">
      {#each unplacedProblems as problem, index (index)}
        <p>{problem.message}</p>
      {/each}
    </div>
  {/if}

  <div class="inline-sandbox-actions">
    <button type="submit" class="small" disabled={saving || !online}>
      {saving ? "Saving" : "Save sandbox"}
    </button>
    <button
      type="button"
      class="secondary small"
      disabled={saving}
      onclick={() => {
        seedFromInstallation(installation);
        onClose();
      }}
    >
      Close
    </button>
  </div>

  <p class="visually-hidden" aria-live="polite">{fieldErrors.announcement}</p>
</form>

<style>
  .inline-sandbox-form {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  .inline-switch-row {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  .inline-switch-row input[type="checkbox"] {
    position: relative;
    appearance: none;
    inline-size: 34px;
    block-size: 20px;
    padding: 0;
    margin: 0;
    border-radius: var(--radius-pill, 999px);
    border: 1px solid
      color-mix(in oklab, var(--muted) 55%, var(--border-strong));
    background: var(--bg);
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background-color 140ms ease,
      border-color 140ms ease;
  }

  .inline-switch-row input[type="checkbox"]::before {
    content: "";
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

  .inline-switch-row input[type="checkbox"]:checked {
    background: var(--accent);
    border-color: var(--accent);
  }

  .inline-switch-row input[type="checkbox"]:checked::before {
    background: var(--on-accent);
    transform: translateX(14px);
  }

  .inline-switch-row input[type="checkbox"]:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .inline-switch-row label {
    font-size: var(--text-sm, 0.875rem);
    font-weight: 500;
    color: var(--text);
    cursor: pointer;
  }

  @media (prefers-reduced-motion: reduce) {
    .inline-switch-row input[type="checkbox"],
    .inline-switch-row input[type="checkbox"]::before {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .inline-switch-row input[type="checkbox"] {
      border-color: ButtonText;
      background: Canvas;
    }

    .inline-switch-row input[type="checkbox"]::before {
      background: ButtonText;
    }

    .inline-switch-row input[type="checkbox"]:checked {
      background: Highlight;
      border-color: Highlight;
    }

    .inline-switch-row input[type="checkbox"]:checked::before {
      background: HighlightText;
    }
  }

  .inline-panels-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75rem;
  }

  @container (min-width: 40rem) {
    .inline-panels-grid {
      grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
      align-items: start;
    }
  }

  .inline-panel {
    display: flex;
    flex-direction: column;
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

  .inline-panel-head h5 {
    margin: 0;
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text);
    line-height: 1.3;
  }

  .inline-panel-body {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    padding: 0.85rem;
  }

  .inline-panel-note {
    margin: 0;
    line-height: 1.45;
  }

  .inline-subsection {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .inline-checkbox-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }

  .inline-checkbox-row input[type="checkbox"] {
    margin: 0;
    padding: 0;
    accent-color: var(--accent);
    cursor: pointer;
    flex-shrink: 0;
  }

  .inline-checkbox-row label {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    color: var(--text);
    cursor: pointer;
  }

  .wildcard-grant-note {
    margin: -0.2rem 0 0.2rem 1.45rem;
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

  .inline-limits-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
    gap: 0.65rem 0.85rem;
  }

  .inline-field {
    display: flex;
    flex-direction: column;
    gap: 0.22rem;
    min-inline-size: 0;
  }

  .inline-field label {
    font-size: 0.76rem;
    font-weight: 500;
    color: var(--muted);
  }

  .storage-copy {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    min-inline-size: 0;
  }

  .storage-usage {
    margin: 0;
  }

  .storage-meter {
    inline-size: 100%;
    block-size: 0.45rem;
    accent-color: var(--accent);
  }

  .storage-limit-field {
    max-inline-size: 100%;
  }

  .inline-field-error {
    margin: 0;
  }

  .inline-sandbox-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding-block-start: 0.2rem;
  }

  .nowrap-btn {
    white-space: nowrap;
    flex-shrink: 0;
  }

  .tabular-num {
    font-variant-numeric: tabular-nums;
  }
</style>
