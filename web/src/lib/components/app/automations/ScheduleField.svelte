<script module lang="ts">
  import type { ScheduleMode } from "@/lib/models/automations/automations";

  const PREVIEW_DELAY_MS = 300;

  const MODE_OPTIONS: Array<{ value: ScheduleMode; label: string }> = [
    { value: "interval", label: "Every…" },
    { value: "daily", label: "Every day" },
    { value: "weekly", label: "Every week" },
    { value: "monthly", label: "Every month" },
    { value: "once", label: "Once" },
    { value: "cron", label: "Cron pattern" },
  ];

  const UNIT_OPTIONS = [
    { value: "minutes", label: "minutes" },
    { value: "hours", label: "hours" },
    { value: "days", label: "days" },
  ];

  const DAY_OPTIONS = [
    ...Array.from({ length: 31 }, (_, index) => ({
      value: String(index + 1),
      label: `day ${index + 1}`,
    })),
    { value: "L", label: "the last day" },
  ];

  const FALLBACK_ZONES = [
    "America/Chicago",
    "America/Denver",
    "America/Los_Angeles",
    "America/New_York",
    "America/Sao_Paulo",
    "Asia/Kolkata",
    "Asia/Shanghai",
    "Asia/Tokyo",
    "Australia/Sydney",
    "Europe/Berlin",
    "Europe/London",
    "Europe/Paris",
  ];

  const ZONES: string[] = (() => {
    let zones: string[] = [];
    try {
      if (typeof Intl.supportedValuesOf === "function")
        zones = Intl.supportedValuesOf("timeZone");
    } catch {}
    if (zones.length === 0) zones = FALLBACK_ZONES;
    return ["UTC", ...zones.filter((zone) => zone !== "UTC")];
  })();
</script>

<script lang="ts">
  import "@/styles/automations.css";
  import Select from "@/lib/components/forms/Select.svelte";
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
  } from "@/lib/models/automations/automations";

  interface Props {
    schedule: ScheduleBlock;

    index: number;

    invalid?: boolean;

    describedby?: string;

    preview?: (
      trigger: ScheduleTrigger,
    ) => SchedulePreview | Promise<SchedulePreview>;
    onchange: (next: ScheduleBlock) => void;
  }

  let {
    schedule,
    index,
    invalid = false,
    describedby,
    preview,
    onchange,
  }: Props = $props();
  const uid = $props.id();

  const label = (what: string): string => `When ${index + 1}: ${what}`;

  type Fields = Partial<{
    every: string;
    unit: ScheduleUnit;
    time: string;
    days: number[];
    day: string;
    date: string;
    cron: string;
    time_zone: string;
  }>;

  function patch(fields: Fields): void {
    onchange({ ...schedule, ...fields } as ScheduleBlock);
  }

  function toggleDay(day: number, days: readonly number[]): void {
    patch({
      days: days.includes(day)
        ? days.filter((held) => held !== day)
        : [...days, day],
    });
  }

  const zoneOptions = $derived.by(() => {
    const current = schedule.mode === "interval" ? "" : schedule.time_zone;
    const zones =
      current === "" || ZONES.includes(current) ? ZONES : [current, ...ZONES];
    return [
      ...(current === ""
        ? [{ value: "", label: "Choose a time zone…", disabled: true }]
        : []),
      ...zones.map((zone) => ({
        value: zone,
        label: zone.replaceAll("_", " "),
      })),
    ];
  });
  const request = $derived(JSON.stringify(scheduleTrigger(schedule)));
  const askable = $derived(scheduleProblem(schedule) === null);

  let requestGen = 0;
  let answer = $state<{ result: SchedulePreview; zone: string | undefined } | null>(null);
  let answered = "";

  $effect(() => {
    const asked = request;
    const ask = preview;
    const canAsk = askable;
    if (!ask || !canAsk) {
      requestGen += 1;
      answer = null;
      answered = "";
      return;
    }
    if (asked === answered) return;
    requestGen += 1;
    const gen = requestGen;
    answer = null;
    answered = "";
    const timer = setTimeout(() => {
      if (gen !== requestGen) return;
      const trigger = JSON.parse(asked) as ScheduleTrigger;
      let outcome: SchedulePreview | Promise<SchedulePreview>;
      try {
        outcome = ask(trigger);
      } catch {
        return;
      }
      const commit = (result: SchedulePreview): void => {
        if (gen !== requestGen) return;
        answered = asked;
        if (
          answer &&
          answer.zone === trigger.time_zone &&
          JSON.stringify(answer.result) === JSON.stringify(result)
        ) {
          return;
        }
        answer = { result, zone: trigger.time_zone };
      };
      if (outcome instanceof Promise) {
        void outcome.then(commit, () => {});
        return;
      }
      commit(outcome);
    }, PREVIEW_DELAY_MS);
    return () => {
      requestGen += 1;
      clearTimeout(timer);
    };
  });
  const runError = $derived(
    !invalid && answer?.result && "error" in answer.result
      ? answer.result.error
      : null,
  );
  const fieldInvalid = $derived(invalid || runError !== null);
  const descriptions = $derived(
    [describedby, runError ? `${uid}-run-problem` : undefined]
      .filter(Boolean)
      .join(" ") || undefined,
  );
</script>

<div class="automation-schedule">
  <label
    class="automation-schedule-label"
    for={`${uid}-mode`}
    aria-hidden="true"
  >
    Repeats
  </label>
  <div class="automation-schedule-value">
    <Select
      id={`${uid}-mode`}
      ariaLabel={label("repeats")}
      value={schedule.mode}
      options={MODE_OPTIONS}
      onchange={(mode) =>
        onchange(scheduleInMode(schedule, mode as ScheduleMode))}
    />
  </div>

  {#if schedule.mode === "interval"}
    <label
      class="automation-schedule-label"
      for={`${uid}-every`}
      aria-hidden="true"
    >
      Every
    </label>
    <div class="automation-schedule-value">
      <input
        id={`${uid}-every`}
        class="automation-number"
        type="number"
        inputmode="numeric"
        min="1"
        step="1"
        aria-label={label("every")}
        aria-invalid={fieldInvalid ? "true" : "false"}
        aria-describedby={descriptions}
        value={schedule.every}
        oninput={(event) => patch({ every: event.currentTarget.value })}
      />
      <Select
        ariaLabel={label("unit")}
        value={schedule.unit}
        options={UNIT_OPTIONS}
        onchange={(unit) => patch({ unit: unit as ScheduleUnit })}
      />
    </div>
  {:else if schedule.mode === "cron"}
    <label
      class="automation-schedule-label"
      for={`${uid}-cron`}
      aria-hidden="true"
    >
      Pattern
    </label>
    <div class="automation-schedule-value automation-schedule-stack">
      <input
        id={`${uid}-cron`}
        class="automation-code automation-cron"
        aria-label={label("pattern")}
        aria-invalid={fieldInvalid ? "true" : "false"}
        aria-describedby={[`${uid}-cron-hint`, descriptions]
          .filter(Boolean)
          .join(" ")}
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
    {#if schedule.mode === "weekly"}
      {@const days = schedule.days}
      <span class="automation-schedule-label" aria-hidden="true">On</span>
      <div class="automation-schedule-value">
        <div
          class="automation-weekdays"
          role="group"
          aria-label={label("on, days of the week")}
        >
          {#each WEEK_ORDER as day (day)}
            <button
              type="button"
              class="secondary automation-day"
              aria-label={label(weekdayName(day))}
              aria-pressed={days.includes(day) ? "true" : "false"}
              onclick={() => toggleDay(day, days)}
            >
              {weekdayName(day)}
            </button>
          {/each}
        </div>
        <button
          type="button"
          class="secondary small automation-weekdays-preset"
          aria-label={label("weekdays, Monday to Friday")}
          onclick={() => patch({ days: [...WORKING_DAYS] })}
        >
          Weekdays
        </button>
      </div>
    {:else if schedule.mode === "monthly"}
      <label
        class="automation-schedule-label"
        for={`${uid}-day`}
        aria-hidden="true"
      >
        On
      </label>
      <div class="automation-schedule-value">
        <Select
          id={`${uid}-day`}
          ariaLabel={label("on, day of the month")}
          value={schedule.day}
          options={DAY_OPTIONS}
          onchange={(day) => patch({ day })}
        />
      </div>
    {:else if schedule.mode === "once"}
      <label
        class="automation-schedule-label"
        for={`${uid}-date`}
        aria-hidden="true"
      >
        On
      </label>
      <div class="automation-schedule-value">
        <input
          id={`${uid}-date`}
          class="automation-date"
          type="date"
          aria-label={label("on, date")}
          aria-invalid={fieldInvalid ? "true" : "false"}
          aria-describedby={descriptions}
          value={schedule.date}
          oninput={(event) => patch({ date: event.currentTarget.value })}
        />
      </div>
    {/if}
    <label
      class="automation-schedule-label"
      for={`${uid}-time`}
      aria-hidden="true"
    >
      At
    </label>
    <div class="automation-schedule-value">
      <input
        id={`${uid}-time`}
        class="automation-time"
        type="time"
        aria-label={label("at, time")}
        aria-invalid={fieldInvalid ? "true" : "false"}
        aria-describedby={descriptions}
        value={schedule.time}
        oninput={(event) => patch({ time: event.currentTarget.value })}
      />
    </div>
  {/if}

  {#if schedule.mode !== "interval"}
    <label
      class="automation-schedule-label"
      for={`${uid}-zone`}
      aria-hidden="true"
    >
      Time zone
    </label>
    <div class="automation-schedule-value">
      <Select
        id={`${uid}-zone`}
        ariaLabel={label("time zone")}
        value={schedule.time_zone}
        options={zoneOptions}
        onchange={(zone) => patch({ time_zone: zone })}
      />
    </div>
  {/if}

  {#if preview}
    <span class="automation-schedule-label" aria-hidden="true">Next runs</span>
        <div
      class="automation-schedule-value automation-schedule-runs"
      aria-live="polite"
    >
      {#if runError}
        <p class="automation-problem" id={`${uid}-run-problem`}>
          It cannot run: {runError}
        </p>
      {:else if answer && "next" in answer.result && answer.result.next.length === 0}
        <p class="muted small">No more runs.</p>
      {:else if answer && "next" in answer.result}
        <span class="visually-hidden" id={`${uid}-runs`}>
          Next runs, on the server:
        </span>
        <ol class="automation-schedule-times" aria-labelledby={`${uid}-runs`}>
          {#each answer.result.next as instant (instant)}
            <li>
              <time datetime={instant}>
                {formatRunTime(instant, answer.zone)}
              </time>
            </li>
          {/each}
        </ol>
      {:else}
        <span class="muted small" aria-hidden="true">—</span>
      {/if}
    </div>
  {/if}
</div>
