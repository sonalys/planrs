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

  const DEFAULT_ZONE_OPTIONS = ZONES.map((zone) => ({
    value: zone,
    label: zone.replaceAll("_", " "),
  }));
</script>

<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import {
    isFallbackSchedulePreview,
    recurringWasmVersion,
    waitForRecurringWasm,
  } from "@/lib/api/recurringWasm.svelte";
  import { isWasmLoaded } from "@/lib/api/wasm";
  import {
    evaluateRecurringTask,
    nextRecurringScheduleOccurrence,
  } from "@/lib/api/wasmRecurring";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import DateTimePicker from "@/lib/components/forms/DateTimePicker.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import Select, { type SelectOption } from "@/lib/components/forms/Select.svelte";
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
    dueDateTimePartsInZone,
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
    resolveDueDateTimeInZone,
    type ScheduleNextOccurrenceFn,
  } from "@/lib/models/page/recurring";
  import type { UserDirectoryEntry } from "@/lib/models/types";
  import {
    ADMIN_GROUP,
    groupLabel,
    isDeletedUser,
    MEMBER_GROUP,
    memberDisplayName,
    type MentionGroup,
    sortGroups,
  } from "@/lib/models/workspace/users";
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

  const PREVIEW_DELAY_MS = 300;

  interface Props {
    initial?: RecurringTaskState | null;
    initialDueAtMs?: number | null;
    users?: readonly UserDirectoryEntry[];
    groups?: readonly MentionGroup[];
    writableUserIds?: readonly UserId[] | null;
    busy?: boolean;
    nextOccurrence?: ScheduleNextOccurrenceFn;
    previewSchedule?: (
      trigger: ScheduleTrigger,
    ) => SchedulePreview | Promise<SchedulePreview>;
    onsubmit: (input: RecurringTaskInput) => void;
    oncancel: () => void;
  }

  let {
    initial = null,
    initialDueAtMs = null,
    users = [],
    groups = [],
    writableUserIds = null,
    busy = false,
    nextOccurrence = nextRecurringScheduleOccurrence,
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
    assigneeGroups: string[];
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
        assigneeGroups: [],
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
      assigneeGroups: [...(source.assigneeGroups ?? [])],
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

  function activeCustomDueMs(source: RecurringTaskState | null): number | null {
    if (!source || source.nextDueAtMs == null) return null;
    const nextCount = (source.completions.at(-1)?.count ?? 0) + 1;
    const targetCount = source.nextDueCount ?? 1;
    return targetCount === nextCount ? source.nextDueAtMs : null;
  }

  function activeCustomNextAssignee(
    source: RecurringTaskState | null,
  ): UserId | null {
    if (!source || !source.nextAssignee) return null;
    const nextCount = (source.completions.at(-1)?.count ?? 0) + 1;
    const targetCount = source.nextAssigneeCount ?? 1;
    return targetCount === nextCount ? source.nextAssignee : null;
  }

  const formNowMs = Date.now();
  const init = untrack(() => buildInitialDraft(initial));
  const initialCustomDueAtMs = untrack(() => activeCustomDueMs(initial));
  const initialHasCustomNextDue = initialCustomDueAtMs !== null;
  const initialCustomNextAssignee = untrack(() =>
    activeCustomNextAssignee(initial),
  );
  const initialHasCustomNextAssignee = initialCustomNextAssignee !== null;
  const initialNextDueZone =
    init.preset === "interval"
      ? defaultTimeZone()
      : init.timeZone.trim() || "UTC";
  const initialSeedDueMs = untrack(() => {
    if (initialCustomDueAtMs !== null) return initialCustomDueAtMs;
    if (initialDueAtMs !== null) return initialDueAtMs;
    const seedSchedule: RecurringSchedule =
      init.preset === "interval"
        ? { every_minutes: intervalMinutesFromParts(init.every, init.unit) || 10_080 }
        : { cron: init.cron, time_zone: init.timeZone.trim() || "UTC" };
    return nextOccurrence(seedSchedule, formNowMs, formNowMs);
  });
  const initNextDue =
    initialSeedDueMs !== null
      ? dueDateTimePartsInZone(initialSeedDueMs, initialNextDueZone)
      : { date: "", time: "" };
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
  let nextDueDate = $state(initNextDue.date);
  let nextDueTime = $state(initNextDue.time);
  let customNextDue = $state(initialHasCustomNextDue);
  let nextDueEditedInSession = $state(false);
  let clearedNextDue = $state(false);
  let rotationMode = $state<RecurringRotationMode>(init.rotationMode);
  let poolMode = $state<RecurringPoolMode>(init.poolMode);
  let assignees = $state<UserId[]>(init.assignees);
  let assigneeGroups = $state<string[]>(init.assigneeGroups);
  let rotateAfter = $state(init.rotateAfter);
  let nextAssigneeId = $state<UserId | "">(initialCustomNextAssignee ?? "");
  let customNextAssignee = $state(initialHasCustomNextAssignee);
  let nextAssigneeEditedInSession = $state(false);
  let clearedNextAssignee = $state(false);
  let addTargetValue = $state("");
  type FormErrorField =
    | "title"
    | "interval"
    | "days"
    | "cron"
    | "time"
    | "nextDue"
    | "rotateAfter"
    | null;

  let formError = $state("");
  let formErrorField = $state<FormErrorField>(null);
  let formEl = $state<HTMLFormElement | null>(null);
  let titleInputEl = $state<HTMLInputElement | null>(null);
  let everyInputEl = $state<HTMLInputElement | null>(null);
  let cronInputEl = $state<HTMLInputElement | null>(null);
  let timeInputEl = $state<HTMLInputElement | null>(null);
  let nextDueTriggerEl = $state<HTMLButtonElement | null>(null);
  let daysGroupEl = $state<HTMLDivElement | null>(null);
  let rotateAfterInputEl = $state<HTMLInputElement | null>(null);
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
    users.filter(
      (member) =>
        !isDeletedUser(member) &&
        (writableSet === null || writableSet.has(member.id)),
    ),
  );

  function userInGroup(member: UserDirectoryEntry, groupName: string): boolean {
    if (groupName === MEMBER_GROUP) return true;
    return (member.groups ?? []).some(
      (group) => group.trim().toLowerCase() === groupName,
    );
  }

  function groupEligibleCount(groupName: string): number {
    let count = 0;
    for (const member of eligibleUsers) {
      if (userInGroup(member, groupName)) count += 1;
    }
    return count;
  }

  const knownGroupNames = $derived(
    sortGroups([
      ADMIN_GROUP,
      MEMBER_GROUP,
      ...groups.map((entry) => entry.name.trim().toLowerCase()),
      ...users.flatMap((member) =>
        isDeletedUser(member)
          ? []
          : (member.groups ?? []).map((group) => group.trim().toLowerCase()),
      ),
      ...assigneeGroups,
    ]),
  );

  const availableGroups = $derived(
    knownGroupNames.filter((name) => !assigneeGroups.includes(name)),
  );

  const targetedGroupEligibleCount = $derived(
    eligibleUsers.filter((member) =>
      assigneeGroups.some((groupName) => userInGroup(member, groupName)),
    ).length,
  );

  const includedPoolCount = $derived(
    eligibleUsers.filter(
      (member) =>
        assignees.includes(member.id) ||
        assigneeGroups.some((groupName) => userInGroup(member, groupName)),
    ).length,
  );

  const remainingExcludedCount = $derived(
    eligibleUsers.filter(
      (member) =>
        !assignees.includes(member.id) &&
        !assigneeGroups.some((groupName) => userInGroup(member, groupName)),
    ).length,
  );

  const zoneOptions = $derived.by(() => {
    if (timeZone === "" || ZONES.includes(timeZone)) {
      return DEFAULT_ZONE_OPTIONS;
    }
    return [
      { value: timeZone, label: timeZone.replaceAll("_", " ") },
      ...DEFAULT_ZONE_OPTIONS,
    ];
  });

  const availableMembers = $derived(
    eligibleUsers.filter((member) => !assignees.includes(member.id)),
  );

  const unassignedGroupOptions = $derived<SelectOption[]>([
    {
      value: "",
      label:
        assigneeGroups.length === 0
          ? "Target a group (e.g. Admin, Member)…"
          : "Add another group…",
      disabled: true,
    },
    ...availableGroups.map((name) => ({
      value: `group:${name}`,
      label: groupLabel(name),
    })),
  ]);

  const memberSelectOptions = $derived<SelectOption[]>([
    {
      value: "",
      label:
        poolMode === "exclude"
          ? "Exclude a group or editor…"
          : assignees.length === 0 && assigneeGroups.length === 0
            ? "Limit to groups or editors…"
            : "Add group or editor…",
      disabled: true,
    },
    ...availableGroups.map((name) => ({
      value: `group:${name}`,
      label: groupLabel(name),
      group: "Groups",
    })),
    ...availableMembers.map((member) => ({
      value: member.id,
      label: memberDisplayName(member) || member.username,
      group: "Editors",
    })),
  ]);

  function normalizeTimeValue(raw: string): string {
    const trimmed = raw.trim();
    if (/^([01]\d|2[0-3]):([0-5]\d):[0-5]\d$/.test(trimmed)) {
      return trimmed.slice(0, 5);
    }
    return trimmed;
  }

  function buildSchedule(): RecurringSchedule | null {
    if (preset === "interval") {
      const minutes = intervalMinutesFromParts(every, unit);
      return minutes > 0 ? { every_minutes: minutes } : null;
    }
    const zone = timeZone.trim() || "UTC";
    if (preset === "cron") {
      const trimmed = cron.trim();
      if (trimmed === "" || trimmed.split(/\s+/).length !== 5) return null;
      return { cron: trimmed, time_zone: zone };
    }
    const normalizedTime = normalizeTimeValue(time);
    const trigger = scheduleTrigger(
      preset === "daily"
        ? {
            kind: "schedule",
            mode: "daily",
            time: normalizedTime,
            time_zone: zone,
          }
        : preset === "weekly"
          ? {
              kind: "schedule",
              mode: "weekly",
              days,
              time: normalizedTime,
              time_zone: zone,
            }
          : {
              kind: "schedule",
              mode: "monthly",
              day,
              time: normalizedTime,
              time_zone: zone,
            },
    );
    if (!trigger.cron || (preset === "weekly" && days.length === 0)) {
      return null;
    }
    return { cron: trigger.cron, time_zone: trigger.time_zone?.trim() || "UTC" };
  }

  function changePreset(next: RecurringSchedulePreset): void {
    if (next === preset) return;
    interacted = true;
    if (next === "cron") {
      const current = buildSchedule();
      if (current?.cron) cron = current.cron;
    }
    preset = next;
    formError = "";
    formErrorField = null;
  }

  function toggleDay(targetDay: number): void {
    interacted = true;
    days = days.includes(targetDay)
      ? days.filter((held) => held !== targetDay)
      : [...days, targetDay];
    if (formErrorField === "days") {
      formError = "";
      formErrorField = null;
    }
  }

  function addTarget(rawValue: string): void {
    if (rawValue.startsWith("group:")) {
      const normalized = rawValue.slice("group:".length).trim().toLowerCase();
      if (normalized !== "" && !assigneeGroups.includes(normalized)) {
        interacted = true;
        assigneeGroups = [...assigneeGroups, normalized];
      }
      addTargetValue = "";
      return;
    }
    const found = eligibleUsers.find((entry) => entry.id === rawValue);
    if (!found || assignees.includes(found.id)) return;
    interacted = true;
    assignees = [...assignees, found.id];
    addTargetValue = "";
  }

  function removeGroup(groupName: string): void {
    interacted = true;
    assigneeGroups = assigneeGroups.filter((name) => name !== groupName);
  }

  function removeMember(userId: UserId): void {
    interacted = true;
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
  const previewRequest = $derived.by(() => {
    if (!builtSchedule) return "";
    const trigger: ScheduleTrigger =
      builtSchedule.every_minutes !== undefined
        ? { kind: "schedule", every_minutes: builtSchedule.every_minutes }
        : {
            kind: "schedule",
            cron: builtSchedule.cron ?? "",
            time_zone: builtSchedule.time_zone || "UTC",
          };
    return JSON.stringify(trigger);
  });

  const MAX_PREVIEW_CACHE = 64;
  const PREVIEW_CACHE_TTL_MS = 30_000;
  let previewGen = 0;
  let previewAnswer = $state<{
    result: SchedulePreview;
    zone: string | undefined;
  } | null>(null);
  let previewAnswered = "";
  let cachedPreviewFn: Props["previewSchedule"] | undefined;
  const previewCache = new Map<
    string,
    { result: SchedulePreview; expiresAt: number }
  >();
  let validating = $state(false);
  let destroyed = false;

  function previewCacheKey(asked: string, nowMs = Date.now()): string {
    return `${Math.floor(nowMs / 60_000)}|${asked}`;
  }

  function readCachedPreview(asked: string): SchedulePreview | null {
    const nowMs = Date.now();
    const key = previewCacheKey(asked, nowMs);
    const entry = previewCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      previewCache.delete(key);
      return null;
    }
    return entry.result;
  }

  function cachePreviewResult(asked: string, result: SchedulePreview): void {
    const nowMs = Date.now();
    const key = previewCacheKey(asked, nowMs);
    if (!previewCache.has(key) && previewCache.size >= MAX_PREVIEW_CACHE) {
      const oldest = previewCache.keys().next().value;
      if (oldest !== undefined) previewCache.delete(oldest);
    }
    previewCache.set(key, {
      result,
      expiresAt: nowMs + PREVIEW_CACHE_TTL_MS,
    });
  }

  onDestroy(() => {
    destroyed = true;
    previewGen += 1;
  });

  let cachedWasmVersion = untrack(() => recurringWasmVersion());

  $effect(() => {
    const ask = previewSchedule;
    const asked = previewRequest;
    const wasmVer = recurringWasmVersion();
    if (ask !== cachedPreviewFn || wasmVer !== cachedWasmVersion) {
      previewCache.clear();
      cachedPreviewFn = ask;
      cachedWasmVersion = wasmVer;
      previewAnswered = "";
    }
    if (!ask || !asked) {
      previewGen += 1;
      previewAnswer = null;
      previewAnswered = "";
      return;
    }
    if (asked === previewAnswered) return;
    const cached = readCachedPreview(asked);
    if (cached) {
      const trigger = JSON.parse(asked) as ScheduleTrigger;
      previewGen += 1;
      previewAnswered = asked;
      previewAnswer = { result: cached, zone: trigger.time_zone };
      return;
    }
    previewGen += 1;
    const gen = previewGen;
    previewAnswer = null;
    previewAnswered = "";
    const timer = setTimeout(() => {
      if (gen !== previewGen) return;
      const trigger = JSON.parse(asked) as ScheduleTrigger;
      const commit = (result: SchedulePreview): void => {
        if (gen !== previewGen) return;
        const fallback = isFallbackSchedulePreview(result);
        if (!fallback) {
          cachePreviewResult(asked, result);
          previewAnswered = asked;
        } else {
          previewAnswered = "";
        }
        if (
          previewAnswer &&
          previewAnswer.zone === trigger.time_zone &&
          JSON.stringify(previewAnswer.result) === JSON.stringify(result)
        ) {
          return;
        }
        previewAnswer = { result, zone: trigger.time_zone };
      };
      let outcome: SchedulePreview | Promise<SchedulePreview>;
      try {
        outcome = ask(trigger);
      } catch (err) {
        commit({
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (outcome instanceof Promise) {
        void outcome.then(commit, (err) => {
          commit({
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      commit(outcome);
    }, PREVIEW_DELAY_MS);
    return () => {
      previewGen += 1;
      clearTimeout(timer);
    };
  });

  const previewError = $derived(
    previewAnswer?.result && "error" in previewAnswer.result
      ? previewAnswer.result.error
      : null,
  );
  const cronFieldCountError = $derived(
    preset === "cron" &&
      cron.trim() !== "" &&
      cron.trim().split(/\s+/).length !== 5
      ? "Enter a valid 5-field cron schedule."
      : null,
  );

  const effectiveNextDueZone = $derived(
    preset === "interval" ? defaultTimeZone() : timeZone.trim() || "UTC",
  );

  const autoDueAtMs = $derived.by<number | null>(() => {
    void recurringWasmVersion();
    if (!builtSchedule) return null;
    if (initial) {
      const evaluated = evaluateRecurringTask(
        {
          ...initial,
          schedule: builtSchedule,
          scheduleMode,
          ...(initialHasCustomNextDue
            ? { nextDueAt: undefined, nextDueAtMs: null, nextDueCount: null }
            : {}),
        },
        formNowMs,
      );
      if (evaluated.dueAtMs !== null) return evaluated.dueAtMs;
    } else {
      const computed = nextOccurrence(builtSchedule, formNowMs, formNowMs);
      if (computed !== null) return computed;
    }
    if (
      previewAnswer?.result &&
      "next" in previewAnswer.result &&
      previewAnswer.result.next.length > 0
    ) {
      const parsed = Date.parse(previewAnswer.result.next[0] ?? "");
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  });

  $effect(() => {
    const zone = effectiveNextDueZone;
    if (!customNextDue) {
      if (autoDueAtMs !== null) {
        const parts = dueDateTimePartsInZone(autoDueAtMs, zone);
        nextDueDate = parts.date;
        nextDueTime = parts.time;
      }
      return;
    }
    if (!nextDueEditedInSession && initialCustomDueAtMs !== null) {
      const parts = dueDateTimePartsInZone(initialCustomDueAtMs, zone);
      nextDueDate = parts.date;
      nextDueTime = parts.time;
    }
  });

  function handleNextDueChange(next: { date: string; time: string }): void {
    interacted = true;
    nextDueDate = next.date;
    nextDueTime =
      next.time.trim() !== ""
        ? next.time
        : preset !== "interval" && preset !== "cron"
          ? normalizeTimeValue(time) || "09:00"
          : "09:00";
    customNextDue = true;
    nextDueEditedInSession = true;
    clearedNextDue = false;
    if (formErrorField === "nextDue") {
      formError = "";
      formErrorField = null;
    }
  }

  function resetNextDueToSchedule(): void {
    interacted = true;
    customNextDue = false;
    nextDueEditedInSession = false;
    clearedNextDue = initialHasCustomNextDue;
    if (formErrorField === "nextDue") {
      formError = "";
      formErrorField = null;
    }
  }

  const autoAssigneeEval = $derived.by(() => {
    void recurringWasmVersion();
    if (rotationMode === "unassigned") return null;
    const parsedRotate = Number(rotateAfter);
    const validRotate =
      Number.isInteger(parsedRotate) &&
      parsedRotate >= 1 &&
      parsedRotate <= MAX_ROTATE_AFTER
        ? parsedRotate
        : 1;
    const previewTask: RecurringTaskState = initial
      ? {
          ...initial,
          rotationMode,
          poolMode,
          assignees: [...assignees],
          assigneeGroups: [...assigneeGroups],
          rotateAfter: validRotate,
          nextAssignee: undefined,
          nextAssigneeCount: null,
        }
      : {
          id: "01900000-0000-7000-8000-000000000000" as RecurringTaskState["id"],
          title: title.trim() || "Task",
          schedule: builtSchedule ?? { cron: "0 9 * * 1,4", time_zone: "UTC" },
          scheduleMode,
          rotationMode,
          poolMode,
          assignees: [...assignees],
          assigneeGroups: [...assigneeGroups],
          rotateAfter: validRotate,
          rotationSeed: 0,
          createdAt: new Date(formNowMs).toISOString(),
          createdAtMs: formNowMs,
          completions: [],
        };
    return evaluateRecurringTask(previewTask, formNowMs, writableUserIds, users);
  });

  const nextAssigneePool = $derived<UserId[]>(
    autoAssigneeEval?.eligibleAssignees ?? [],
  );

  const autoNextAssigneeId = $derived<UserId | "">(
    !isEditing && rotationMode === "random"
      ? ""
      : (autoAssigneeEval?.currentAssignee ?? ""),
  );

  const showNextAssigneeControl = $derived(
    rotationMode !== "unassigned" && nextAssigneePool.length > 1,
  );

  const nextAssigneeOptions = $derived.by<SelectOption[]>(() => {
    const opts: SelectOption[] = [];
    if (!isEditing && rotationMode === "random") {
      opts.push({ value: "", label: "Random (automatic)" });
    }
    for (const id of nextAssigneePool) {
      opts.push({ value: id, label: memberInfo(id).name });
    }
    return opts;
  });

  $effect(() => {
    void recurringWasmVersion();
    const pool = nextAssigneePool;
    const autoId = autoNextAssigneeId;
    if (rotationMode === "unassigned") {
      if (customNextAssignee) {
        customNextAssignee = false;
        nextAssigneeEditedInSession = false;
        clearedNextAssignee = initialHasCustomNextAssignee;
      }
      nextAssigneeId = "";
      return;
    }
    if (!isWasmLoaded()) return;
    if (
      customNextAssignee &&
      (pool.length <= 1 ||
        nextAssigneeId === "" ||
        !pool.includes(nextAssigneeId))
    ) {
      customNextAssignee = false;
      nextAssigneeEditedInSession = false;
      clearedNextAssignee = initialHasCustomNextAssignee;
      nextAssigneeId = autoId;
      return;
    }
    if (!customNextAssignee) {
      nextAssigneeId = autoId;
    }
  });

  function handleNextAssigneeChange(next: string): void {
    interacted = true;
    const autoId = autoNextAssigneeId;
    if (next === "" || next === autoId) {
      resetNextAssigneeToRotation();
      return;
    }
    nextAssigneeId = next as UserId;
    customNextAssignee = true;
    nextAssigneeEditedInSession = true;
    clearedNextAssignee = false;
  }

  function resetNextAssigneeToRotation(): void {
    interacted = true;
    customNextAssignee = false;
    nextAssigneeEditedInSession = false;
    clearedNextAssignee = initialHasCustomNextAssignee;
    nextAssigneeId = autoNextAssigneeId;
  }

  function shouldIgnoreUntouchedEmptySubmit(): boolean {
    return !isEditing && title.trim() === "" && !interacted;
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy || validating || shouldIgnoreUntouchedEmptySubmit()) return;
    const trimmedTitle = title.trim();
    if (trimmedTitle === "") {
      formError = "Enter a task name.";
      formErrorField = "title";
      titleInputEl?.focus();
      return;
    }
    if (trimmedTitle.length > MAX_RECURRING_TASK_TITLE_LENGTH) {
      formError = `Task name must be ${MAX_RECURRING_TASK_TITLE_LENGTH} characters or fewer.`;
      formErrorField = "title";
      titleInputEl?.focus();
      return;
    }
    const schedule = buildSchedule();
    if (!schedule) {
      if (preset === "weekly" && days.length === 0) {
        formError = "Choose at least one day of the week.";
        formErrorField = "days";
        daysGroupEl?.querySelector<HTMLButtonElement>("button")?.focus();
      } else if (preset === "interval") {
        formError = "Enter a valid interval between 1 minute and 365 days.";
        formErrorField = "interval";
        everyInputEl?.focus();
      } else if (preset !== "cron") {
        formError = "Enter a valid time.";
        formErrorField = "time";
        timeInputEl?.focus();
      } else {
        formError = "Enter a valid 5-field cron schedule.";
        formErrorField = "cron";
        cronInputEl?.focus();
      }
      return;
    }
    let effectivePreviewError = previewError;
    let effectivePreviewEmpty = Boolean(
      previewAnswer?.result &&
        "next" in previewAnswer.result &&
        previewAnswer.result.next.length === 0,
    );
    if (
      previewSchedule &&
      previewRequest &&
      previewRequest !== previewAnswered
    ) {
      const ask = previewSchedule;
      const asked = previewRequest;
      const trigger = JSON.parse(asked) as ScheduleTrigger;
      const cached = readCachedPreview(asked);
      if (cached) {
        previewAnswered = asked;
        previewAnswer = { result: cached, zone: trigger.time_zone };
        effectivePreviewError = "error" in cached ? cached.error : null;
        effectivePreviewEmpty = "next" in cached && cached.next.length === 0;
      } else {
        previewGen += 1;
        validating = true;
        let result: SchedulePreview | null = null;
        try {
          const outcome = ask(trigger);
          result = outcome instanceof Promise ? await outcome : outcome;
          if (result && isFallbackSchedulePreview(result)) {
            await waitForRecurringWasm();
            if (
              destroyed ||
              asked !== previewRequest ||
              previewSchedule !== ask
            ) {
              return;
            }
            previewGen += 1;
            const retry = ask(trigger);
            result = retry instanceof Promise ? await retry : retry;
          }
        } catch (err) {
          result = {
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          validating = false;
        }
        if (destroyed || asked !== previewRequest || previewSchedule !== ask) {
          return;
        }
        previewGen += 1;
        if (result) {
          const fallback = isFallbackSchedulePreview(result);
          if (!fallback) {
            cachePreviewResult(asked, result);
            previewAnswered = asked;
          } else {
            previewAnswered = "";
          }
          previewAnswer = { result, zone: trigger.time_zone };
          effectivePreviewError = "error" in result ? result.error : null;
          effectivePreviewEmpty = "next" in result && result.next.length === 0;
        }
      }
    }
    if (effectivePreviewError || effectivePreviewEmpty) {
      formError = effectivePreviewError
        ? `Invalid schedule: ${effectivePreviewError}`
        : "This schedule has no upcoming runs.";
      if (preset === "interval") {
        formErrorField = "interval";
        everyInputEl?.focus();
      } else if (preset === "cron") {
        formErrorField = "cron";
        cronInputEl?.focus();
      } else {
        formErrorField = "time";
        timeInputEl?.focus();
      }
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
      formErrorField = "rotateAfter";
      rotateAfterInputEl?.focus();
      return;
    }
    let nextDueAt: string | null | undefined;
    if (customNextDue && nextDueEditedInSession) {
      const trimmedDate = nextDueDate.trim();
      const normalizedNextTime = normalizeTimeValue(nextDueTime);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
        formError = "Enter a valid next due date.";
        formErrorField = "nextDue";
        nextDueTriggerEl?.focus();
        return;
      }
      if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(normalizedNextTime)) {
        formError = "Enter a valid next due time.";
        formErrorField = "nextDue";
        nextDueTriggerEl?.focus();
        return;
      }
      const resolved = resolveDueDateTimeInZone(
        trimmedDate,
        normalizedNextTime,
        effectiveNextDueZone,
      );
      if (!resolved) {
        formError = "Enter a valid next due date.";
        formErrorField = "nextDue";
        nextDueTriggerEl?.focus();
        return;
      }
      nextDueAt = resolved.iso;
    } else if (clearedNextDue) {
      nextDueAt = null;
    }
    let nextAssignee: UserId | null | undefined;
    if (rotationMode === "unassigned") {
      if (initialHasCustomNextAssignee) nextAssignee = null;
    } else if (
      customNextAssignee &&
      nextAssigneeEditedInSession &&
      nextAssigneeId !== ""
    ) {
      nextAssignee = nextAssigneeId;
    } else if (clearedNextAssignee) {
      nextAssignee = null;
    }
    formError = "";
    formErrorField = null;
    onsubmit({
      title: trimmedTitle,
      schedule,
      scheduleMode,
      rotationMode,
      poolMode: rotationMode === "unassigned" ? "include" : poolMode,
      assignees: rotationMode === "unassigned" ? [] : [...assignees],
      ...(assigneeGroups.length > 0
        ? { assigneeGroups: [...assigneeGroups] }
        : {}),
      rotateAfter: rotationMode === "unassigned" ? 1 : parsedRotateAfter,
      ...(nextDueAt !== undefined ? { nextDueAt } : {}),
      ...(nextAssignee !== undefined ? { nextAssignee } : {}),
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

  {#if formError && formErrorField !== "cron"}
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
      aria-invalid={formErrorField === "title" ? "true" : "false"}
      aria-describedby={formErrorField === "title" ? `${uid}-error` : undefined}
      bind:value={title}
      oninput={() => {
        interacted = true;
        if (formErrorField === "title") {
          formError = "";
          formErrorField = null;
        }
      }}
      onkeydown={(event) => {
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
            bind:this={everyInputEl}
            id={`${uid}-every`}
            class="recurring-number-input"
            type="number"
            inputmode="numeric"
            min="1"
            step="1"
            aria-label="Interval count"
            aria-invalid={formErrorField === "interval" ? "true" : "false"}
            aria-describedby={formErrorField === "interval"
              ? `${uid}-error`
              : undefined}
            bind:value={every}
            oninput={() => {
              interacted = true;
              if (formErrorField === "interval") {
                formError = "";
                formErrorField = null;
              }
            }}
          />
          <Select
            ariaLabel="Interval unit"
            value={unit}
            options={INTERVAL_UNIT_OPTIONS}
            onchange={(next) => {
              interacted = true;
              unit = next as RecurringIntervalUnit;
              if (formErrorField === "interval") {
                formError = "";
                formErrorField = null;
              }
            }}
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
            bind:this={cronInputEl}
            id={`${uid}-cron`}
            class="recurring-cron-input"
            type="text"
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            placeholder="0 9 * * 1,4"
            aria-invalid={formErrorField === "cron" ? "true" : "false"}
            aria-describedby={[
              `${uid}-cron-hint`,
              formErrorField === "cron" ? `${uid}-error` : undefined,
            ]
              .filter(Boolean)
              .join(" ")}
            bind:value={cron}
            oninput={() => {
              interacted = true;
              if (formErrorField === "cron") {
                formError = "";
                formErrorField = null;
              }
            }}
          />
          {#if formError && formErrorField === "cron"}
            <p class="recurring-form-error" role="alert" id={`${uid}-error`}>
              {formError}
            </p>
          {/if}
        </div>
      {:else}
        {#if preset === "weekly"}
          <span class="recurring-form-label" aria-hidden="true">On</span>
          <div class="recurring-form-control recurring-form-inline">
            <div
              bind:this={daysGroupEl}
              class="recurring-weekdays"
              role="group"
              aria-label="Days of the week"
              aria-describedby={formErrorField === "days"
                ? `${uid}-error`
                : undefined}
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
              onclick={() => {
                days = [...WORKING_DAYS];
                if (formErrorField === "days") {
                  formError = "";
                  formErrorField = null;
                }
              }}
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
              onchange={(next) => {
                interacted = true;
                day = next;
              }}
            />
          </div>
        {/if}

        <label class="recurring-form-label" for={`${uid}-time`}>At</label>
        <div class="recurring-form-control recurring-form-inline">
          <input
            bind:this={timeInputEl}
            id={`${uid}-time`}
            class="recurring-time-input"
            type="time"
            aria-invalid={formErrorField === "time" ? "true" : "false"}
            aria-describedby={formErrorField === "time"
              ? `${uid}-error`
              : undefined}
            bind:value={time}
            oninput={() => {
              interacted = true;
              if (formErrorField === "time") {
                formError = "";
                formErrorField = null;
              }
            }}
          />
          <Select
            id={`${uid}-zone`}
            ariaLabel="Time zone"
            value={timeZone}
            options={zoneOptions}
            onchange={(next) => {
              interacted = true;
              timeZone = next;
            }}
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
            onchange={(next) => {
              interacted = true;
              timeZone = next;
            }}
          />
        </div>
      {/if}

      <span class="recurring-form-label" aria-hidden="true">Schedule</span>
      <div class="recurring-form-control recurring-form-stack">
        <SegmentedControl
          value={scheduleMode}
          options={SCHEDULE_MODE_OPTIONS}
          ariaLabel="When next occurrence is scheduled"
          onchange={(next) => {
            interacted = true;
            scheduleMode = next;
          }}
        />
        <span class="recurring-field-hint">
          {#if scheduleMode === "after_completion"}
            Next due date is only scheduled after completing the previous one.
          {:else}
            Follows the schedule continuously, even before completion.
          {/if}
        </span>
      </div>

      <label class="recurring-form-label" for={`${uid}-next-due`}>
        Next due
      </label>
      <div class="recurring-form-control recurring-form-inline">
        <DateTimePicker
          bind:triggerEl={nextDueTriggerEl}
          id={`${uid}-next-due`}
          date={nextDueDate}
          time={nextDueTime}
          timeZone={effectiveNextDueZone}
          invalid={formErrorField === "nextDue"}
          ariaDescribedby={formErrorField === "nextDue"
            ? `${uid}-error`
            : undefined}
          onchange={handleNextDueChange}
        />
        {#if customNextDue}
          <button
            type="button"
            class="secondary small"
            aria-label="Reset next due date to schedule"
            onclick={resetNextDueToSchedule}
          >
            Reset
          </button>
        {/if}
      </div>

      {#if previewSchedule}
        <span class="recurring-form-label" aria-hidden="true">
          {scheduleMode === "after_completion" ? "If done now" : "Upcoming"}
        </span>
        <div
          class="recurring-form-control recurring-preview-control"
          aria-live="polite"
        >
          {#if previewError}
            <p class="recurring-preview-error">{previewError}</p>
          {:else if cronFieldCountError}
            <p class="recurring-preview-error">{cronFieldCountError}</p>
          {:else if previewAnswer && "next" in previewAnswer.result && previewAnswer.result.next.length === 0 && !isFallbackSchedulePreview(previewAnswer.result)}
            <span class="recurring-field-hint">No upcoming runs.</span>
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

      {#if rotationMode === "unassigned"}
        <label class="recurring-form-label" for={`${uid}-target-group`}>
          Groups
        </label>
        <div class="recurring-form-control recurring-form-stack">
          {#if assigneeGroups.length > 0}
            <div
              class="recurring-member-chips"
              role="list"
              aria-label="Target groups"
            >
              {#each assigneeGroups as groupName (groupName)}
                {@const groupCount = groupEligibleCount(groupName)}
                {@const lacksWriters =
                  (users.length > 0 || writableSet !== null) &&
                  groupCount === 0}
                <div
                  class="recurring-member-chip"
                  class:is-ineligible={lacksWriters}
                  role="listitem"
                >
                  <span class="recurring-chip-group-icon" aria-hidden="true">
                    <Icon name="users" size={11} />
                  </span>
                  <span class="recurring-chip-name">
                    {groupLabel(groupName)}
                  </span>
                  {#if lacksWriters}
                    <span
                      class="recurring-chip-warning"
                      title="No members of this group currently have write access to this page"
                    >
                      No editors
                    </span>
                  {/if}
                  <button
                    type="button"
                    class="recurring-chip-btn"
                    aria-label={`Remove ${groupLabel(groupName)} group`}
                    onclick={() => removeGroup(groupName)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              {/each}
            </div>
          {/if}

          <span class="recurring-field-hint" id={`${uid}-target-group-hint`}>
            {#if assigneeGroups.length === 0}
              Empty notifies all editors with write access.
            {:else if targetedGroupEligibleCount === 0 && (users.length > 0 || writableSet !== null)}
              No editors in the selected groups have write access.
            {:else}
              Notifies {targetedGroupEligibleCount} {targetedGroupEligibleCount === 1 ? "editor" : "editors"} with write access.
            {/if}
          </span>

          {#if availableGroups.length > 0}
            <Select
              id={`${uid}-target-group`}
              ariaDescribedby={`${uid}-target-group-hint`}
              value={addTargetValue}
              options={unassignedGroupOptions}
              onchange={(next) => addTarget(next)}
            />
          {/if}
        </div>
      {:else}
        <label class="recurring-form-label" for={`${uid}-rotate-after`}>
          {rotationMode === "rotate" ? "Rotate after" : "Re-pick after"}
        </label>
        <div class="recurring-form-control recurring-form-inline">
          <input
            bind:this={rotateAfterInputEl}
            id={`${uid}-rotate-after`}
            class="recurring-number-input"
            type="number"
            inputmode="numeric"
            min="1"
            max={MAX_ROTATE_AFTER}
            step="1"
            aria-invalid={formErrorField === "rotateAfter" ? "true" : "false"}
            aria-describedby={formErrorField === "rotateAfter"
              ? `${uid}-error`
              : undefined}
            bind:value={rotateAfter}
            oninput={() => {
              if (formErrorField === "rotateAfter") {
                formError = "";
                formErrorField = null;
              }
            }}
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

          {#if assigneeGroups.length > 0 || assignees.length > 0}
            <div
              class="recurring-member-chips"
              role="list"
              aria-label={poolMode === "exclude"
                ? "Excluded groups and editors"
                : "Selected groups and members"}
            >
              {#each assigneeGroups as groupName (groupName)}
                {@const groupCount = groupEligibleCount(groupName)}
                {@const lacksWriters =
                  poolMode === "include" &&
                  (users.length > 0 || writableSet !== null) &&
                  groupCount === 0}
                <div
                  class="recurring-member-chip"
                  class:is-ineligible={lacksWriters}
                  class:is-excluded={poolMode === "exclude"}
                  role="listitem"
                >
                  <span class="recurring-chip-group-icon" aria-hidden="true">
                    <Icon name="users" size={11} />
                  </span>
                  <span class="recurring-chip-name">
                    {groupLabel(groupName)}
                  </span>
                  {#if lacksWriters}
                    <span
                      class="recurring-chip-warning"
                      title="No members of this group currently have write access to this page"
                    >
                      No editors
                    </span>
                  {/if}
                  <button
                    type="button"
                    class="recurring-chip-btn"
                    aria-label={poolMode === "exclude"
                      ? `Re-include ${groupLabel(groupName)} group in rotation`
                      : `Remove ${groupLabel(groupName)} group from rotation`}
                    onclick={() => removeGroup(groupName)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              {/each}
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
            {:else if assigneeGroups.length > 0}
              <span class="recurring-field-hint">
                {#if includedPoolCount === 0 && (users.length > 0 || writableSet !== null)}
                  No editors in the selected targets have write access.
                {:else}
                  Rotates across {includedPoolCount} {includedPoolCount === 1 ? "editor" : "editors"} with write access.
                {/if}
              </span>
            {/if}
          {:else if eligibleUsers.length > 0}
            <span class="recurring-field-hint">
              {#if poolMode === "exclude"}
                All {eligibleUsers.length} {eligibleUsers.length === 1 ? "editor" : "editors"} with write access rotate. Pick groups or editors to exclude.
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
          {/if}

          {#if availableGroups.length > 0 || availableMembers.length > 0}
            <Select
              ariaLabel={poolMode === "exclude"
                ? "Exclude editor from rotation"
                : "Add member to rotation"}
              value={addTargetValue}
              options={memberSelectOptions}
              onchange={(next) => addTarget(next)}
            />
          {:else if poolMode !== "exclude" && eligibleUsers.length > 0}
            <span class="recurring-field-hint">
              All groups and editors with write access are selected.
            </span>
          {/if}
        </div>

        {#if showNextAssigneeControl}
          <label class="recurring-form-label" for={`${uid}-next-assignee`}>
            Next assignee
          </label>
          <div class="recurring-form-control recurring-form-stack">
            <div class="recurring-form-inline">
              <Select
                id={`${uid}-next-assignee`}
                name="nextAssignee"
                ariaDescribedby={`${uid}-next-assignee-hint`}
                value={nextAssigneeId}
                options={nextAssigneeOptions}
                onchange={handleNextAssigneeChange}
              />
              {#if customNextAssignee}
                <button
                  type="button"
                  class="secondary small"
                  aria-label="Reset next assignee to rotation"
                  onclick={resetNextAssigneeToRotation}
                >
                  Reset
                </button>
              {/if}
            </div>
            <span class="recurring-field-hint" id={`${uid}-next-assignee-hint`}>
              {#if customNextAssignee}
                Applies to the next completion, then resumes {rotationMode ===
                "random"
                  ? "random selection"
                  : "rotation"}.
              {:else if rotationMode === "random"}
                {isEditing
                  ? "Selected automatically for the next occurrence."
                  : "Picked automatically unless you choose who goes first."}
              {:else}
                Follows the rotation order unless changed for the next occurrence.
              {/if}
            </span>
          </div>
        {/if}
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
      disabled={busy || validating}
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
