<script module lang="ts">
  import type { RecurringIntervalUnit } from "@/lib/models/page/recurring";

  type RecurringSchedulePreset =
    | "interval"
    | "daily"
    | "weekly"
    | "monthly"
    | "cron";

  const PRESET_OPTIONS: Array<{
    value: RecurringSchedulePreset;
    label: string;
  }> = [
    { value: "weekly", label: "Every week" },
    { value: "daily", label: "Every day" },
    { value: "monthly", label: "Every month" },
    { value: "interval", label: "Every…" },
    { value: "cron", label: "Cron pattern" },
  ];

  const INTERVAL_UNIT_OPTIONS: Array<{
    value: RecurringIntervalUnit;
    label: string;
  }> = [
    { value: "minutes", label: "minutes" },
    { value: "hours", label: "hours" },
    { value: "days", label: "days" },
    { value: "weeks", label: "weeks" },
  ];

  const MONTH_DAY_OPTIONS = [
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
      if (typeof Intl.supportedValuesOf === "function") {
        zones = Intl.supportedValuesOf("timeZone");
      }
    } catch {}
    if (zones.length === 0) zones = FALLBACK_ZONES;
    return ["UTC", ...zones.filter((zone) => zone !== "UTC")];
  })();
</script>

<script lang="ts">
  import { onMount, untrack } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import {
    formatRunTime,
    type SchedulePreview,
    type ScheduleTrigger,
    scheduleFromTrigger,
    scheduleTrigger,
    WEEK_ORDER,
    WORKING_DAYS,
    weekdayName,
  } from "@/lib/models/automations/automations";
  import type { UserId } from "@/lib/models/ids";
  import {
    defaultTimeZone,
    intervalMinutesFromParts,
    intervalPartsFromMinutes,
    MAX_RECURRING_TASK_TITLE_LENGTH,
    MAX_ROTATE_AFTER,
    type RecurringPoolMode,
    type RecurringRotationMode,
    type RecurringSchedule,
    type RecurringScheduleMode,
    type RecurringTaskInput,
    type RecurringTaskState,
  } from "@/lib/models/page/recurring";
  import type { UserDirectoryEntry } from "@/lib/models/types";
  import { memberDisplayName } from "@/lib/models/workspace/users";
  import { avatarColor } from "@/lib/utils/avatar";

  const SCHEDULE_MODE_OPTIONS: readonly SegmentedOption<RecurringScheduleMode>[] =
    [
      { value: "fixed", label: "On schedule" },
      { value: "after_completion", label: "After completion" },
    ];

  const ROTATION_MODE_OPTIONS: readonly SegmentedOption<RecurringRotationMode>[] =
    [
      { value: "unassigned", label: "Unassigned" },
      { value: "rotate", label: "Rotate" },
      { value: "random", label: "Random" },
    ];

  const POOL_MODE_OPTIONS: readonly SegmentedOption<RecurringPoolMode>[] = [
    { value: "include", label: "Include" },
    { value: "exclude", label: "Exclude" },
  ];

  interface Props {
    initial?: RecurringTaskState | null;
    users?: readonly UserDirectoryEntry[];
    writableUserIds?: readonly UserId[] | null;
    previewSchedule?: (trigger: ScheduleTrigger) => SchedulePreview;
    onsubmit: (input: RecurringTaskInput) => void;
    oncancel: () => void;
  }

  let {
    initial = null,
    users = [],
    writableUserIds = null,
    previewSchedule,
    onsubmit,
    oncancel,
  }: Props = $props();

  const uid = $props.id();
  const isEditing = $derived(initial !== null);

  interface DraftState {
    title: string;
    preset: RecurringSchedulePreset;
    every: string;
    unit: RecurringIntervalUnit;
    time: string;
    days: number[];
    day: string;
    cron: string;
    timeZone: string;
    scheduleMode: RecurringScheduleMode;
    rotationMode: RecurringRotationMode;
    poolMode: RecurringPoolMode;
    assignees: UserId[];
    rotateAfter: string;
  }

  function buildInitialDraft(source: RecurringTaskState | null): DraftState {
    const localZone = defaultTimeZone();
    if (!source) {
      return {
        title: "",
        preset: "weekly",
        every: "1",
        unit: "weeks",
        time: "09:00",
        days: [1, 4],
        day: "1",
        cron: "0 9 * * 1,4",
        timeZone: localZone,
        scheduleMode: "fixed",
        rotationMode: "unassigned",
        poolMode: "include",
        assignees: [],
        rotateAfter: "1",
      };
    }
    const base = {
      title: source.title,
      every: "1",
      unit: "weeks" as RecurringIntervalUnit,
      time: "09:00",
      days: [1, 4],
      day: "1",
      cron: "0 9 * * 1,4",
      timeZone: source.schedule.time_zone || localZone,
      scheduleMode: source.scheduleMode,
      rotationMode: source.rotationMode,
      poolMode: source.poolMode,
      assignees: [...source.assignees],
      rotateAfter: String(source.rotateAfter),
    };
    if (typeof source.schedule.every_minutes === "number") {
      const parts = intervalPartsFromMinutes(source.schedule.every_minutes);
      return {
        ...base,
        preset: "interval",
        every: parts.every,
        unit: parts.unit,
      };
    }
    const parsed = scheduleFromTrigger({
      kind: "schedule",
      cron: source.schedule.cron ?? "0 9 * * 1,4",
      time_zone: source.schedule.time_zone ?? localZone,
    });
    if (parsed.mode === "daily") {
      return {
        ...base,
        preset: "daily",
        time: parsed.time,
        timeZone: parsed.time_zone || localZone,
      };
    }
    if (parsed.mode === "weekly") {
      return {
        ...base,
        preset: "weekly",
        days: [...parsed.days],
        time: parsed.time,
        timeZone: parsed.time_zone || localZone,
      };
    }
    if (parsed.mode === "monthly") {
      return {
        ...base,
        preset: "monthly",
        day: parsed.day,
        time: parsed.time,
        timeZone: parsed.time_zone || localZone,
      };
    }
    return {
      ...base,
      preset: "cron",
      cron: source.schedule.cron ?? "0 9 * * 1,4",
      timeZone: source.schedule.time_zone || localZone,
    };
  }

  const init = untrack(() => buildInitialDraft(initial));
  let title = $state(init.title);
  let preset = $state<RecurringSchedulePreset>(init.preset);
  let every = $state(init.every);
  let unit = $state<RecurringIntervalUnit>(init.unit);
  let time = $state(init.time);
  let days = $state<number[]>(init.days);
  let day = $state(init.day);
  let cron = $state(init.cron);
  let timeZone = $state(init.timeZone);
  let scheduleMode = $state<RecurringScheduleMode>(init.scheduleMode);
  let rotationMode = $state<RecurringRotationMode>(init.rotationMode);
  let poolMode = $state<RecurringPoolMode>(init.poolMode);
  let assignees = $state<UserId[]>(init.assignees);
  let rotateAfter = $state(init.rotateAfter);
  let addMemberValue = $state("");
  let formError = $state("");
  let formEl = $state<HTMLFormElement | null>(null);
  let titleInputEl = $state<HTMLInputElement | null>(null);
  let interacted = false;

  onMount(() => {
    titleInputEl?.focus();
    if (initial) titleInputEl?.select();
  });

  const userById = $derived(new Map(users.map((entry) => [entry.id, entry])));

  const writableSet = $derived(
    writableUserIds != null ? new Set(writableUserIds) : null,
  );

  const eligibleUsers = $derived(
    writableSet
      ? users.filter((member) => writableSet.has(member.id))
      : users,
  );

  const remainingExcludedCount = $derived(
    eligibleUsers.filter((member) => !assignees.includes(member.id)).length,
  );

  const zoneOptions = $derived.by(() => {
    const zones =
      timeZone === "" || ZONES.includes(timeZone)
        ? ZONES
        : [timeZone, ...ZONES];
    return zones.map((zone) => ({
      value: zone,
      label: zone.replaceAll("_", " "),
    }));
  });

  const availableMembers = $derived(
    eligibleUsers.filter((member) => !assignees.includes(member.id)),
  );

  const memberSelectOptions = $derived([
    {
      value: "",
      label:
        poolMode === "exclude"
          ? "Exclude an editor…"
          : assignees.length === 0
            ? "Limit to specific editors…"
            : "Add editor to rotation…",
      disabled: true,
    },
    ...availableMembers.map((member) => ({
      value: member.id,
      label: memberDisplayName(member) || member.username,
    })),
  ]);

  function buildSchedule(): RecurringSchedule | null {
    if (preset === "interval") {
      const minutes = intervalMinutesFromParts(every, unit);
      return minutes > 0 ? { every_minutes: minutes } : null;
    }
    if (preset === "cron") {
      const trimmed = cron.trim();
      if (trimmed === "" || trimmed.split(/\s+/).length !== 5) return null;
      return { cron: trimmed, time_zone: timeZone || "UTC" };
    }
    const trigger = scheduleTrigger(
      preset === "daily"
        ? { kind: "schedule", mode: "daily", time, time_zone: timeZone }
        : preset === "weekly"
          ? {
              kind: "schedule",
              mode: "weekly",
              days,
              time,
              time_zone: timeZone,
            }
          : {
              kind: "schedule",
              mode: "monthly",
              day,
              time,
              time_zone: timeZone,
            },
    );
    if (!trigger.cron || (preset === "weekly" && days.length === 0)) {
      return null;
    }
    return { cron: trigger.cron, time_zone: trigger.time_zone || "UTC" };
  }

  function changePreset(next: RecurringSchedulePreset): void {
    if (next === preset) return;
    if (next === "cron") {
      const current = buildSchedule();
      if (current?.cron) cron = current.cron;
    }
    preset = next;
    formError = "";
  }

  function toggleDay(targetDay: number): void {
    days = days.includes(targetDay)
      ? days.filter((held) => held !== targetDay)
      : [...days, targetDay];
    formError = "";
  }

  function addMember(rawId: string): void {
    const found = eligibleUsers.find((entry) => entry.id === rawId);
    if (!found || assignees.includes(found.id)) return;
    assignees = [...assignees, found.id];
    addMemberValue = "";
  }

  function removeMember(userId: UserId): void {
    assignees = assignees.filter((id) => id !== userId);
  }

  function moveMember(index: number, delta: -1 | 1): void {
    const target = index + delta;
    if (target < 0 || target >= assignees.length) return;
    const next = [...assignees];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    assignees = next;
  }

  function memberInfo(userId: UserId): {
    name: string;
    avatarUrl: string | null;
  } {
    const user = userById.get(userId);
    return {
      name:
        (user ? memberDisplayName(user) || user.username : "") ||
        `Member ${userId.slice(0, 6)}`,
      avatarUrl: user?.avatar_url ?? null,
    };
  }

  const builtSchedule = $derived.by(() => buildSchedule());

  const previewAnswer = $derived.by(() => {
    if (!previewSchedule || !builtSchedule) return null;
    const trigger: ScheduleTrigger =
      builtSchedule.every_minutes !== undefined
        ? { kind: "schedule", every_minutes: builtSchedule.every_minutes }
        : {
            kind: "schedule",
            cron: builtSchedule.cron ?? "",
            time_zone: builtSchedule.time_zone || "UTC",
          };
    return { result: previewSchedule(trigger), zone: trigger.time_zone };
  });

  const previewError = $derived(
    previewAnswer?.result && "error" in previewAnswer.result
      ? previewAnswer.result.error
      : null,
  );

  function shouldIgnoreUntouchedEmptySubmit(): boolean {
    return !isEditing && title.trim() === "" && !interacted;
  }

  function handleSubmit(event: SubmitEvent): void {
    event.preventDefault();
    if (shouldIgnoreUntouchedEmptySubmit()) return;
    const trimmedTitle = title.trim();
    if (trimmedTitle === "") {
      formError = "Enter a task name.";
      titleInputEl?.focus();
      return;
    }
    if (trimmedTitle.length > MAX_RECURRING_TASK_TITLE_LENGTH) {
      formError = `Task name must be ${MAX_RECURRING_TASK_TITLE_LENGTH} characters or fewer.`;
      titleInputEl?.focus();
      return;
    }
    const schedule = buildSchedule();
    if (!schedule) {
      formError =
        preset === "weekly" && days.length === 0
          ? "Choose at least one day of the week."
          : preset === "interval"
            ? "Enter a valid interval between 1 minute and 365 days."
            : "Enter a valid 5-field cron schedule.";
      return;
    }
    if (previewError) {
      formError = `Invalid schedule: ${previewError}`;
      return;
    }
    const parsedRotateAfter = Number(rotateAfter);
    if (
      rotationMode !== "unassigned" &&
      (!Number.isInteger(parsedRotateAfter) ||
        parsedRotateAfter < 1 ||
        parsedRotateAfter > MAX_ROTATE_AFTER)
    ) {
      formError = `Rotate every must be a whole number from 1 to ${MAX_ROTATE_AFTER}.`;
      return;
    }
    formError = "";
    onsubmit({
      title: trimmedTitle,
      schedule,
      scheduleMode,
      rotationMode,
      poolMode: rotationMode === "unassigned" ? "include" : poolMode,
      assignees: rotationMode === "unassigned" ? [] : [...assignees],
      rotateAfter: rotationMode === "unassigned" ? 1 : parsedRotateAfter,
    });
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.key !== "Escape") return;
    if (event.isComposing || event.keyCode === 229) return;
    if (!(event.target instanceof Node) || !formEl?.contains(event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    oncancel();
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<form
  bind:this={formEl}
  class="recurring-form"
  aria-label={isEditing ? "Edit recurring task" : "Add recurring task"}
  novalidate
  onsubmit={handleSubmit}
>
  <div class="recurring-form-header">
    <h4 class="recurring-form-heading">
      {isEditing ? "Edit task" : "New recurring task"}
    </h4>
    <button
      type="button"
      class="icon-button borderless recurring-icon-btn"
      aria-label="Cancel task form"
      onclick={oncancel}
    >
      <Icon name="close" size={14} />
    </button>
  </div>

  {#if formError}
    <p class="recurring-form-error" role="alert" id={`${uid}-error`}>
      {formError}
    </p>
  {/if}

  <div class="recurring-form-field">
    <label class="recurring-form-label" for={`${uid}-title`}>Task name</label>
    <input
      bind:this={titleInputEl}
      id={`${uid}-title`}
      name="taskTitle"
      type="text"
      required
      maxlength={MAX_RECURRING_TASK_TITLE_LENGTH}
      placeholder="e.g. Clean cat bowl"
      aria-invalid={formError ? "true" : "false"}
      aria-describedby={formError ? `${uid}-error` : undefined}
      bind:value={title}
      oninput={() => {
        interacted = true;
        if (formError) formError = "";
      }}
      onkeydown={(event) => {
        if (event.key !== "Enter") return;
        if (event.isComposing || event.keyCode === 229) return;
        if (shouldIgnoreUntouchedEmptySubmit()) {
          event.preventDefault();
        }
      }}
      onkeypress={(event) => {
        if (event.key !== "Enter") return;
        if (event.isComposing || event.keyCode === 229) return;
        if (shouldIgnoreUntouchedEmptySubmit()) {
          event.preventDefault();
        }
      }}
    />
  </div>

  <div class="recurring-form-section">
    <div class="recurring-form-grid">
      <label class="recurring-form-label" for={`${uid}-preset`}>Repeats</label>
      <div class="recurring-form-control">
        <Select
          id={`${uid}-preset`}
          ariaLabel="Repeats"
          value={preset}
          options={PRESET_OPTIONS}
          onchange={(next) => changePreset(next as RecurringSchedulePreset)}
        />
      </div>

      {#if preset === "interval"}
        <label class="recurring-form-label" for={`${uid}-every`}>Every</label>
        <div class="recurring-form-control recurring-form-inline">
          <input
            id={`${uid}-every`}
            class="recurring-number-input"
            type="number"
            inputmode="numeric"
            min="1"
            step="1"
            aria-label="Interval count"
            bind:value={every}
          />
          <Select
            ariaLabel="Interval unit"
            value={unit}
            options={INTERVAL_UNIT_OPTIONS}
            onchange={(next) => (unit = next as RecurringIntervalUnit)}
          />
        </div>
      {:else if preset === "cron"}
        <label class="recurring-form-label" for={`${uid}-cron`}>Pattern</label>
        <div class="recurring-form-control recurring-form-stack">
          <span class="recurring-field-hint" id={`${uid}-cron-hint`}>
            minute hour day month weekday; L is the last day, 1#2 the second
            Monday
          </span>
          <input
            id={`${uid}-cron`}
            class="recurring-cron-input"
            type="text"
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            placeholder="0 9 * * 1,4"
            aria-describedby={`${uid}-cron-hint`}
            bind:value={cron}
          />
        </div>
      {:else}
        {#if preset === "weekly"}
          <span class="recurring-form-label" aria-hidden="true">On</span>
          <div class="recurring-form-control recurring-form-inline">
            <div
              class="recurring-weekdays"
              role="group"
              aria-label="Days of the week"
            >
              {#each WEEK_ORDER as weekday (weekday)}
                <button
                  type="button"
                  class="secondary recurring-day-btn"
                  aria-pressed={days.includes(weekday) ? "true" : "false"}
                  onclick={() => toggleDay(weekday)}
                >
                  {weekdayName(weekday)}
                </button>
              {/each}
            </div>
            <button
              type="button"
              class="secondary small"
              onclick={() => (days = [...WORKING_DAYS])}
            >
              Weekdays
            </button>
          </div>
        {:else if preset === "monthly"}
          <label class="recurring-form-label" for={`${uid}-day`}>On</label>
          <div class="recurring-form-control">
            <Select
              id={`${uid}-day`}
              ariaLabel="Day of the month"
              value={day}
              options={MONTH_DAY_OPTIONS}
              onchange={(next) => (day = next)}
            />
          </div>
        {/if}

        <label class="recurring-form-label" for={`${uid}-time`}>At</label>
        <div class="recurring-form-control recurring-form-inline">
          <input
            id={`${uid}-time`}
            class="recurring-time-input"
            type="time"
            bind:value={time}
          />
          <Select
            id={`${uid}-zone`}
            ariaLabel="Time zone"
            value={timeZone}
            options={zoneOptions}
            onchange={(next) => (timeZone = next)}
          />
        </div>
      {/if}

      {#if preset === "cron"}
        <label class="recurring-form-label" for={`${uid}-zone`}>
          Time zone
        </label>
        <div class="recurring-form-control">
          <Select
            id={`${uid}-zone`}
            ariaLabel="Time zone"
            value={timeZone}
            options={zoneOptions}
            onchange={(next) => (timeZone = next)}
          />
        </div>
      {/if}

      <span class="recurring-form-label" aria-hidden="true">Schedule</span>
      <div class="recurring-form-control recurring-form-stack">
        <SegmentedControl
          value={scheduleMode}
          options={SCHEDULE_MODE_OPTIONS}
          ariaLabel="When next occurrence is scheduled"
          onchange={(next) => (scheduleMode = next)}
        />
        <span class="recurring-field-hint">
          {#if scheduleMode === "after_completion"}
            Next due date is only scheduled after completing the previous one.
          {:else}
            Follows the schedule continuously, even before completion.
          {/if}
        </span>
      </div>

      {#if previewSchedule}
        <span class="recurring-form-label" aria-hidden="true">
          {scheduleMode === "after_completion" ? "If done now" : "Next due"}
        </span>
        <div class="recurring-form-control" aria-live="polite">
          {#if previewError}
            <p class="recurring-form-error">{previewError}</p>
          {:else if previewAnswer && "next" in previewAnswer.result && previewAnswer.result.next.length > 0}
            <ol class="recurring-preview-times">
              {#each previewAnswer.result.next as instant (instant)}
                <li>
                  <time datetime={instant}>
                    {formatRunTime(instant, previewAnswer.zone)}
                  </time>
                </li>
              {/each}
            </ol>
          {:else}
            <span class="recurring-field-hint">—</span>
          {/if}
        </div>
      {/if}
    </div>
  </div>

  <div class="recurring-form-section">
    <div class="recurring-form-grid">
      <span class="recurring-form-label" aria-hidden="true">Assignee</span>
      <div class="recurring-form-control recurring-form-stack">
        <SegmentedControl
          value={rotationMode}
          options={ROTATION_MODE_OPTIONS}
          ariaLabel="Assignee rotation mode"
          onchange={(next) => (rotationMode = next)}
        />
      </div>

      {#if rotationMode !== "unassigned"}
        <label class="recurring-form-label" for={`${uid}-rotate-after`}>
          {rotationMode === "rotate" ? "Rotate after" : "Re-pick after"}
        </label>
        <div class="recurring-form-control recurring-form-inline">
          <input
            id={`${uid}-rotate-after`}
            class="recurring-number-input"
            type="number"
            inputmode="numeric"
            min="1"
            max={MAX_ROTATE_AFTER}
            step="1"
            bind:value={rotateAfter}
          />
          <span class="recurring-field-hint">
            {Number(rotateAfter) === 1 ? "completion" : "completions"}
          </span>
        </div>

        <span class="recurring-form-label" aria-hidden="true">Pool</span>
        <div class="recurring-form-control recurring-form-stack">
          <SegmentedControl
            value={poolMode}
            options={POOL_MODE_OPTIONS}
            ariaLabel="Editor rotation pool mode"
            onchange={(next) => (poolMode = next)}
          />

          {#if assignees.length > 0}
            <div
              class="recurring-member-chips"
              role="list"
              aria-label={poolMode === "exclude"
                ? "Excluded editors"
                : "Selected members"}
            >
              {#each assignees as userId, idx (userId)}
                {@const member = memberInfo(userId)}
                {@const lacksWrite =
                  poolMode === "include" &&
                  writableSet !== null &&
                  !writableSet.has(userId)}
                <div
                  class="recurring-member-chip"
                  class:is-ineligible={lacksWrite}
                  class:is-excluded={poolMode === "exclude"}
                  role="listitem"
                >
                  <span
                    class="recurring-chip-avatar"
                    aria-hidden="true"
                    style:background={avatarColor(userId)}
                    style:color="#fff"
                  >
                    <MemberAvatar
                      name={member.name}
                      avatarUrl={member.avatarUrl}
                    />
                  </span>
                  <span class="recurring-chip-name">{member.name}</span>
                  {#if lacksWrite}
                    <span
                      class="recurring-chip-warning"
                      title="Skipped in rotation until granted write access to this page"
                    >
                      No write access
                    </span>
                  {/if}
                  {#if rotationMode === "rotate" && poolMode === "include" && assignees.length > 1}
                    <button
                      type="button"
                      class="recurring-chip-btn"
                      aria-label={`Move ${member.name} earlier in rotation`}
                      disabled={idx === 0}
                      onclick={() => moveMember(idx, -1)}
                    >
                      <Icon name="chevron-left" size={11} />
                    </button>
                    <button
                      type="button"
                      class="recurring-chip-btn"
                      aria-label={`Move ${member.name} later in rotation`}
                      disabled={idx === assignees.length - 1}
                      onclick={() => moveMember(idx, 1)}
                    >
                      <Icon name="chevron-right" size={11} />
                    </button>
                  {/if}
                  <button
                    type="button"
                    class="recurring-chip-btn"
                    aria-label={poolMode === "exclude"
                      ? `Re-include ${member.name} in rotation`
                      : `Remove ${member.name} from rotation`}
                    onclick={() => removeMember(userId)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              {/each}
            </div>
            {#if poolMode === "exclude"}
              <span class="recurring-field-hint">
                {#if remainingExcludedCount === 0}
                  All editors with write access are excluded.
                {:else}
                  Rotates across {remainingExcludedCount} remaining {remainingExcludedCount === 1 ? "editor" : "editors"} with write access.
                {/if}
              </span>
            {/if}
          {:else if eligibleUsers.length > 0}
            <span class="recurring-field-hint">
              {#if poolMode === "exclude"}
                All {eligibleUsers.length} {eligibleUsers.length === 1 ? "editor" : "editors"} with write access rotate. Pick editors to exclude.
              {:else}
                Empty uses all {eligibleUsers.length} {eligibleUsers.length === 1 ? "editor" : "editors"} with write access.
              {/if}
            </span>
          {/if}

          {#if eligibleUsers.length === 0}
            <span class="recurring-field-hint">
              {writableSet !== null
                ? "No members currently have write access to this page."
                : "No workspace members available yet."}
            </span>
          {:else if availableMembers.length > 0}
            <Select
              ariaLabel={poolMode === "exclude"
                ? "Exclude editor from rotation"
                : "Add member to rotation"}
              value={addMemberValue}
              options={memberSelectOptions}
              onchange={(next) => addMember(next)}
            />
          {:else}
            <span class="recurring-field-hint">
              {poolMode === "exclude"
                ? "All editors with write access are excluded."
                : "All editors with write access are selected."}
            </span>
          {/if}
        </div>
      {/if}
    </div>
  </div>

  <div class="recurring-form-actions">
    <button type="button" class="secondary small" onclick={oncancel}>
      Cancel
    </button>
    <button
      type="submit"
      class="primary small"
      onpointerdown={() => {
        interacted = true;
      }}
      onclick={(event) => {
        if (
          event.detail > 0 ||
          !event.isTrusted ||
          document.activeElement === event.currentTarget
        ) {
          interacted = true;
        }
      }}
    >
      {isEditing ? "Save task" : "Add task"}
    </button>
  </div>
</form>
