<script module lang="ts">
  import type { ScheduleMode } from '@/lib/models/automations/automations'

  /**
   * How long a schedule rests unchanged before its next runs are shown, so
   * a screen reader is not told them at every key.
   */
  const PREVIEW_DELAY_MS = 300

  const MODE_OPTIONS: Array<{ value: ScheduleMode; label: string }> = [
    { value: 'interval', label: 'Every…' },
    { value: 'daily', label: 'Every day' },
    { value: 'weekly', label: 'Every week' },
    { value: 'monthly', label: 'Every month' },
    { value: 'once', label: 'Once' },
    { value: 'cron', label: 'Cron pattern' },
  ]

  const UNIT_OPTIONS = [
    { value: 'minutes', label: 'minutes' },
    { value: 'hours', label: 'hours' },
    { value: 'days', label: 'days' },
  ]

  const DAY_OPTIONS = [
    ...Array.from({ length: 31 }, (_, index) => ({
      value: String(index + 1),
      label: `day ${index + 1}`,
    })),
    { value: 'L', label: 'the last day' },
  ]

  /** Where a browser cannot list its time zones. */
  const FALLBACK_ZONES = [
    'America/Chicago',
    'America/Denver',
    'America/Los_Angeles',
    'America/New_York',
    'America/Sao_Paulo',
    'Asia/Kolkata',
    'Asia/Shanghai',
    'Asia/Tokyo',
    'Australia/Sydney',
    'Europe/Berlin',
    'Europe/London',
    'Europe/Paris',
  ]

  /** The IANA time zones this browser knows, UTC first. */
  const ZONES: string[] = (() => {
    let zones: string[] = []
    try {
      if (typeof Intl.supportedValuesOf === 'function') zones = Intl.supportedValuesOf('timeZone')
    } catch {
      // An engine that cannot list them.
    }
    if (zones.length === 0) zones = FALLBACK_ZONES
    return ['UTC', ...zones.filter((zone) => zone !== 'UTC')]
  })()
</script>

<script lang="ts">
  import { untrack } from 'svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    type ScheduleBlock,
    type SchedulePreview,
    type ScheduleTrigger,
    type ScheduleUnit,
    WEEK_ORDER,
    WORKING_DAYS,
    formatRunTime,
    scheduleInMode,
    scheduleProblem,
    scheduleTrigger,
    weekdayName,
  } from '@/lib/models/automations/automations'

  interface Props {
    schedule: ScheduleBlock
    /** The trigger's place in the list, from 0: its controls are named by it. */
    index: number
    /** Whether a problem of the trigger is shown. */
    invalid?: boolean
    /** The id of the trigger's problem, which describes its fields. */
    describedby?: string
    /**
     * FR-AUTO-070: the schedule's next runs, or why it cannot run, as the
     * core computes them (the server runs it by the same function).
     */
    preview?: (trigger: ScheduleTrigger) => SchedulePreview
    onchange: (next: ScheduleBlock) => void
  }

  let { schedule, index, invalid = false, describedby, preview, onchange }: Props = $props()
  const uid = $props.id()

  const label = (what: string): string => `When ${index + 1}: ${what}`

  type Fields = Partial<{
    every: string
    unit: ScheduleUnit
    time: string
    days: number[]
    day: string
    date: string
    cron: string
    time_zone: string
  }>

  /** The schedule with some of its mode's fields changed. */
  function patch(fields: Fields): void {
    onchange({ ...schedule, ...fields } as ScheduleBlock)
  }

  function toggleDay(day: number, days: readonly number[]): void {
    patch({ days: days.includes(day) ? days.filter((held) => held !== day) : [...days, day] })
  }

  const zoneOptions = $derived.by(() => {
    const current = schedule.mode === 'interval' ? '' : schedule.time_zone
    const zones = current === '' || ZONES.includes(current) ? ZONES : [current, ...ZONES]
    return [
      ...(current === '' ? [{ value: '', label: 'Choose a time zone…', disabled: true }] : []),
      ...zones.map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') })),
    ]
  })

  // FR-AUTO-070: the next runs the core computes, shown once the schedule
  // rests; a change while typing starts the wait again.
  const request = $derived(JSON.stringify(scheduleTrigger(schedule)))
  const askable = $derived(scheduleProblem(schedule) === null)
  /** The answer for `asked`, with the time zone its times are read in. */
  function answerFor(asked: string): { result: SchedulePreview; zone: string | undefined } | null {
    if (!preview || scheduleProblem(schedule) !== null) return null
    const trigger = JSON.parse(asked) as ScheduleTrigger
    return { result: preview(trigger), zone: trigger.time_zone }
  }

  // Known when the editor opens, so the region holds it from the start and
  // says nothing then; a change is said once the schedule rests.
  let answer = $state(untrack(() => answerFor(request)))
  let answered = untrack(() => request)

  $effect(() => {
    const asked = request
    const ask = preview
    if (!ask || !askable) {
      answer = null
      answered = ''
      return
    }
    if (asked === answered) return
    const timer = setTimeout(() => {
      answered = asked
      const trigger = JSON.parse(asked) as ScheduleTrigger
      const result = ask(trigger)
      // The same answer again changes nothing, so nothing is said again.
      if (answer && JSON.stringify(answer.result) === JSON.stringify(result)) return
      answer = { result, zone: trigger.time_zone }
    }, PREVIEW_DELAY_MS)
    return () => clearTimeout(timer)
  })

  // Not said twice: a problem the trigger shows already is its own.
  const runError = $derived(
    !invalid && answer?.result && 'error' in answer.result ? answer.result.error : null,
  )
  const descriptions = $derived(
    [describedby, runError ? `${uid}-run-problem` : undefined].filter(Boolean).join(' ') ||
      undefined,
  )
</script>

<!-- FR-AUTO-070: a grid of what the schedule is, one detail a row, its
     names in one column and its controls lined up in the next; the names
     are for the eye, the controls carry their own. -->
<div class="automation-schedule">
  <!-- Each name is a label of its control, which it focuses, and starts the
       control's own name: what is seen is what is said (WCAG 2.5.3). -->
  <label class="automation-schedule-label" for={`${uid}-mode`} aria-hidden="true">Repeats</label>
  <div class="automation-schedule-value">
    <Select
      id={`${uid}-mode`}
      ariaLabel={label('repeats')}
      value={schedule.mode}
      options={MODE_OPTIONS}
      onchange={(mode) => onchange(scheduleInMode(schedule, mode as ScheduleMode))}
    />
  </div>

  {#if schedule.mode === 'interval'}
    <label class="automation-schedule-label" for={`${uid}-every`} aria-hidden="true">Every</label>
    <div class="automation-schedule-value">
      <input
        id={`${uid}-every`}
        class="automation-number"
        type="number"
        inputmode="numeric"
        min="1"
        step="1"
        aria-label={label('every')}
        aria-invalid={invalid ? 'true' : 'false'}
        aria-describedby={descriptions}
        value={schedule.every}
        oninput={(event) => patch({ every: event.currentTarget.value })}
      />
      <Select
        ariaLabel={label('unit')}
        value={schedule.unit}
        options={UNIT_OPTIONS}
        onchange={(unit) => patch({ unit: unit as ScheduleUnit })}
      />
    </div>
  {:else if schedule.mode === 'cron'}
    <label class="automation-schedule-label" for={`${uid}-cron`} aria-hidden="true">Pattern</label>
    <div class="automation-schedule-value automation-schedule-stack">
      <input
        id={`${uid}-cron`}
        class="automation-code automation-cron"
        aria-label={label('pattern')}
        aria-invalid={invalid ? 'true' : 'false'}
        aria-describedby={[`${uid}-cron-hint`, descriptions].filter(Boolean).join(' ')}
        autocomplete="off"
        autocapitalize="none"
        autocorrect="off"
        spellcheck="false"
        placeholder="0 9 * * 1-5"
        value={schedule.cron}
        oninput={(event) => patch({ cron: event.currentTarget.value })}
      />
      <span class="muted small" id={`${uid}-cron-hint`}>
        minute hour day month weekday; L is the last day, 1#2 the second Monday
      </span>
    </div>
  {:else}
    {#if schedule.mode === 'weekly'}
      {@const days = schedule.days}
      <span class="automation-schedule-label" aria-hidden="true">On</span>
      <div class="automation-schedule-value">
        <div class="automation-weekdays" role="group" aria-label={label('on, days of the week')}>
          {#each WEEK_ORDER as day (day)}
            <button
              type="button"
              class="secondary automation-day"
              aria-label={label(weekdayName(day))}
              aria-pressed={days.includes(day) ? 'true' : 'false'}
              onclick={() => toggleDay(day, days)}
            >
              {weekdayName(day)}
            </button>
          {/each}
        </div>
        <button
          type="button"
          class="secondary small automation-weekdays-preset"
          aria-label={label('weekdays, Monday to Friday')}
          onclick={() => patch({ days: [...WORKING_DAYS] })}
        >
          Weekdays
        </button>
      </div>
    {:else if schedule.mode === 'monthly'}
      <label class="automation-schedule-label" for={`${uid}-day`} aria-hidden="true">On</label>
      <div class="automation-schedule-value">
        <Select
          id={`${uid}-day`}
          ariaLabel={label('on, day of the month')}
          value={schedule.day}
          options={DAY_OPTIONS}
          onchange={(day) => patch({ day })}
        />
      </div>
    {:else if schedule.mode === 'once'}
      <label class="automation-schedule-label" for={`${uid}-date`} aria-hidden="true">On</label>
      <div class="automation-schedule-value">
        <input
          id={`${uid}-date`}
          class="automation-date"
          type="date"
          aria-label={label('on, date')}
          aria-invalid={invalid ? 'true' : 'false'}
          aria-describedby={descriptions}
          value={schedule.date}
          oninput={(event) => patch({ date: event.currentTarget.value })}
        />
      </div>
    {/if}
    <label class="automation-schedule-label" for={`${uid}-time`} aria-hidden="true">At</label>
    <div class="automation-schedule-value">
      <input
        id={`${uid}-time`}
        class="automation-time"
        type="time"
        aria-label={label('at, time')}
        aria-invalid={invalid ? 'true' : 'false'}
        aria-describedby={descriptions}
        value={schedule.time}
        oninput={(event) => patch({ time: event.currentTarget.value })}
      />
    </div>
  {/if}

  {#if schedule.mode !== 'interval'}
    <label class="automation-schedule-label" for={`${uid}-zone`} aria-hidden="true">Time zone</label>
    <div class="automation-schedule-value">
      <Select
        id={`${uid}-zone`}
        ariaLabel={label('time zone')}
        value={schedule.time_zone}
        options={zoneOptions}
        onchange={(zone) => patch({ time_zone: zone })}
      />
    </div>
  {/if}

  {#if preview}
    <span class="automation-schedule-label" aria-hidden="true">Next runs</span>
    <!-- FR-AUTO-070: said once the schedule rests. -->
    <div class="automation-schedule-value automation-schedule-runs" aria-live="polite">
      {#if runError}
        <p class="automation-problem" id={`${uid}-run-problem`}>It cannot run: {runError}</p>
      {:else if answer && 'next' in answer.result && answer.result.next.length === 0}
        <p class="muted small">No more runs.</p>
      {:else if answer && 'next' in answer.result}
        <span class="visually-hidden" id={`${uid}-runs`}>Next runs, on the server:</span>
        <ol class="automation-schedule-times" aria-labelledby={`${uid}-runs`}>
          {#each answer.result.next as instant (instant)}
            <li><time datetime={instant}>{formatRunTime(instant, answer.zone)}</time></li>
          {/each}
        </ol>
      {:else}
        <span class="muted small" aria-hidden="true">—</span>
      {/if}
    </div>
  {/if}
</div>
