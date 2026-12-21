<script lang="ts">
  import { tick } from "svelte";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { dueDateTimePartsInZone } from "@/lib/models/page/recurring";
  import {
    buildMonthGrid,
    buildYearGrid,
    formatCalendarDate,
    formatClockTime,
    formatTriggerDateTime,
    HOUR_GRID_VALUES,
    MINUTE_GRID_VALUES,
    MONTH_LONG_NAMES,
    MONTH_SHORT_NAMES,
    pad2,
    parseCalendarDate,
    parseClockTime,
    shiftCalendarDate,
    shiftCalendarMonth,
    WEEKDAY_HEADERS,
    yearPageStart,
  } from "./dateTimeCalendar";

  type PickerView = "day" | "month" | "year" | "time";

  interface Props {
    id?: string;
    date: string;
    time: string;
    timeZone?: string;
    placeholder?: string;
    ariaLabel?: string;
    ariaDescribedby?: string;
    invalid?: boolean;
    disabled?: boolean;
    triggerEl?: HTMLButtonElement | null;
    onchange: (next: { date: string; time: string }) => void;
  }

  let {
    id,
    date,
    time,
    timeZone,
    placeholder = "Choose date & time…",
    ariaLabel,
    ariaDescribedby,
    invalid = false,
    disabled = false,
    triggerEl = $bindable<HTMLButtonElement | null>(null),
    onchange,
  }: Props = $props();

  const uid = $props.id();

  let open = $state(false);
  let view = $state<PickerView>("day");
  let panelEl = $state<HTMLDivElement | null>(null);
  let viewYear = $state(2026);
  let viewMonth = $state(1);
  let yearStart = $state(2025);
  let hourText = $state("09");
  let minuteText = $state("00");

  const parsedDate = $derived(parseCalendarDate(date));
  const parsedTime = $derived(parseClockTime(time));

  const todayParts = $derived.by(() => {
    const parts = dueDateTimePartsInZone(Date.now(), timeZone);
    return (
      parseCalendarDate(parts.date) ?? {
        year: new Date().getFullYear(),
        month: new Date().getMonth() + 1,
        day: new Date().getDate(),
      }
    );
  });
  const todayIso = $derived(
    formatCalendarDate(todayParts.year, todayParts.month, todayParts.day),
  );

  const displayLabel = $derived(formatTriggerDateTime(date, time));
  const dayCells = $derived(buildMonthGrid(viewYear, viewMonth));
  const yearCells = $derived(buildYearGrid(yearStart));
  const selectedHour = $derived(parsedTime?.hour ?? 9);
  const selectedMinute = $derived(parsedTime?.minute ?? 0);

  $effect(() => {
    const nextTime = parsedTime;
    if (nextTime) {
      hourText = pad2(nextTime.hour);
      minuteText = pad2(nextTime.minute);
    }
  });

  function syncCalendarToSelection(): void {
    const base = parsedDate ?? todayParts;
    viewYear = base.year;
    viewMonth = base.month;
    yearStart = yearPageStart(base.year);
    const baseTime = parsedTime ?? { hour: 9, minute: 0 };
    hourText = pad2(baseTime.hour);
    minuteText = pad2(baseTime.minute);
  }

  function openPicker(): void {
    if (disabled) return;
    if (open) {
      open = false;
      return;
    }
    syncCalendarToSelection();
    view = "day";
    open = true;
  }

  function closePicker(restoreTriggerFocus = false): void {
    commitPendingTimeText();
    open = false;
    if (restoreTriggerFocus) {
      void tick().then(() => {
        triggerEl?.focus({ preventScroll: true });
      });
    }
  }

  function effectiveTimeString(): string {
    return parsedTime
      ? formatClockTime(parsedTime.hour, parsedTime.minute)
      : "09:00";
  }

  function emitDateAndTime(nextDate: string, nextTime: string): void {
    onchange({ date: nextDate, time: nextTime });
  }

  function focusGridSelection(selector: string): void {
    void tick().then(() => {
      const target =
        panelEl?.querySelector<HTMLElement>(selector) ??
        panelEl?.querySelector<HTMLElement>(".dtp-body button");
      target?.focus({ preventScroll: true });
    });
  }

  function switchView(nextView: PickerView): void {
    if (nextView === "year") {
      yearStart = yearPageStart(viewYear);
    }
    view = nextView;
    if (nextView === "year") {
      focusGridSelection(`button[data-year="${viewYear}"]`);
    } else if (nextView === "month") {
      focusGridSelection(`button[data-month="${viewMonth}"]`);
    } else if (nextView === "day") {
      const targetIso =
        parsedDate &&
        parsedDate.year === viewYear &&
        parsedDate.month === viewMonth
          ? formatCalendarDate(parsedDate.year, parsedDate.month, parsedDate.day)
          : formatCalendarDate(viewYear, viewMonth, 1);
      focusGridSelection(`button[data-date="${targetIso}"]`);
    } else {
      focusGridSelection(`button[data-hour="${selectedHour}"]`);
    }
  }

  function stepHeader(delta: -1 | 1): void {
    if (view === "year") {
      yearStart = Math.max(1, Math.min(9988, yearStart + delta * 12));
      return;
    }
    if (view === "month") {
      viewYear = Math.max(1, Math.min(9999, viewYear + delta));
      yearStart = yearPageStart(viewYear);
      return;
    }
    const shifted = shiftCalendarMonth(viewYear, viewMonth, delta);
    viewYear = shifted.year;
    viewMonth = shifted.month;
    yearStart = yearPageStart(viewYear);
  }

  function selectYear(year: number): void {
    viewYear = year;
    yearStart = yearPageStart(year);
    if (parsedDate) {
      const nextDate = formatCalendarDate(year, parsedDate.month, parsedDate.day);
      emitDateAndTime(nextDate, effectiveTimeString());
    }
    switchView("month");
  }

  function selectMonth(month: number): void {
    viewMonth = month;
    if (parsedDate) {
      const nextDate = formatCalendarDate(viewYear, month, parsedDate.day);
      emitDateAndTime(nextDate, effectiveTimeString());
    }
    switchView("day");
  }

  function selectDay(iso: string, year: number, month: number): void {
    viewYear = year;
    viewMonth = month;
    yearStart = yearPageStart(year);
    emitDateAndTime(iso, effectiveTimeString());
  }

  function selectToday(): void {
    const nextDate = formatCalendarDate(
      todayParts.year,
      todayParts.month,
      todayParts.day,
    );
    viewYear = todayParts.year;
    viewMonth = todayParts.month;
    yearStart = yearPageStart(todayParts.year);
    emitDateAndTime(nextDate, effectiveTimeString());
    switchView("day");
  }

  function commitHourMinute(nextHour: number, nextMinute: number): void {
    const formattedTime = formatClockTime(nextHour, nextMinute);
    const nextDate = parsedDate
      ? formatCalendarDate(parsedDate.year, parsedDate.month, parsedDate.day)
      : todayIso;
    hourText = formattedTime.slice(0, 2);
    minuteText = formattedTime.slice(3, 5);
    emitDateAndTime(nextDate, formattedTime);
  }

  function commitPendingTimeText(): void {
    const rawHour = hourText.trim();
    const rawMinute = minuteText.trim();
    const parsedH = rawHour === "" ? selectedHour : Number.parseInt(rawHour, 10);
    const parsedM =
      rawMinute === "" ? selectedMinute : Number.parseInt(rawMinute, 10);
    const clampedH = Number.isFinite(parsedH)
      ? Math.max(0, Math.min(23, parsedH))
      : selectedHour;
    const clampedM = Number.isFinite(parsedM)
      ? Math.max(0, Math.min(59, parsedM))
      : selectedMinute;
    const nextTime = formatClockTime(clampedH, clampedM);
    hourText = nextTime.slice(0, 2);
    minuteText = nextTime.slice(3, 5);
    if (
      parsedTime &&
      parsedTime.hour === clampedH &&
      parsedTime.minute === clampedM
    ) {
      return;
    }
    const nextDate = parsedDate
      ? formatCalendarDate(parsedDate.year, parsedDate.month, parsedDate.day)
      : todayIso;
    emitDateAndTime(nextDate, nextTime);
  }

  function handleHourInput(event: Event): void {
    const digits = (event.currentTarget as HTMLInputElement).value
      .replace(/\D/g, "")
      .slice(0, 2);
    hourText = digits;
    if (digits.length === 2) {
      const value = Math.max(0, Math.min(23, Number.parseInt(digits, 10)));
      commitHourMinute(value, selectedMinute);
    }
  }

  function handleMinuteInput(event: Event): void {
    const digits = (event.currentTarget as HTMLInputElement).value
      .replace(/\D/g, "")
      .slice(0, 2);
    minuteText = digits;
    if (digits.length === 2) {
      const value = Math.max(0, Math.min(59, Number.parseInt(digits, 10)));
      commitHourMinute(selectedHour, value);
    }
  }

  function handleTimeKeydown(
    part: "hour" | "minute",
    event: KeyboardEvent,
  ): void {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const delta = event.key === "ArrowUp" ? 1 : -1;
      if (part === "hour") {
        commitHourMinute(selectedHour + delta, selectedMinute);
      } else {
        const step = event.shiftKey ? 5 : 1;
        commitHourMinute(selectedHour, selectedMinute + delta * step);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      closePicker(true);
    }
  }

  function handleDayKeydown(
    cell: { year: number; month: number; day: number },
    event: KeyboardEvent,
  ): void {
    let deltaDays = 0;
    if (event.key === "ArrowLeft") deltaDays = -1;
    else if (event.key === "ArrowRight") deltaDays = 1;
    else if (event.key === "ArrowUp") deltaDays = -7;
    else if (event.key === "ArrowDown") deltaDays = 7;
    else if (event.key === "Home") {
      const dow =
        (new Date(Date.UTC(cell.year, cell.month - 1, cell.day)).getUTCDay() +
          6) %
        7;
      deltaDays = -dow;
    } else if (event.key === "End") {
      const dow =
        (new Date(Date.UTC(cell.year, cell.month - 1, cell.day)).getUTCDay() +
          6) %
        7;
      deltaDays = 6 - dow;
    } else if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      const shifted = shiftCalendarMonth(
        cell.year,
        cell.month,
        event.key === "PageUp" ? -1 : 1,
      );
      const nextIso = formatCalendarDate(shifted.year, shifted.month, cell.day);
      viewYear = shifted.year;
      viewMonth = shifted.month;
      yearStart = yearPageStart(shifted.year);
      focusGridSelection(`button[data-date="${nextIso}"]`);
      return;
    } else {
      return;
    }
    event.preventDefault();
    const target = shiftCalendarDate(cell, deltaDays);
    const nextIso = formatCalendarDate(target.year, target.month, target.day);
    viewYear = target.year;
    viewMonth = target.month;
    yearStart = yearPageStart(target.year);
    focusGridSelection(`button[data-date="${nextIso}"]`);
  }

  const prevStepLabel = $derived(
    view === "year"
      ? "Previous 12 years"
      : view === "month"
        ? "Previous year"
        : "Previous month",
  );
  const nextStepLabel = $derived(
    view === "year"
      ? "Next 12 years"
      : view === "month"
        ? "Next year"
        : "Next month",
  );
</script>

<div class="dtp-root">
  <button
    bind:this={triggerEl}
    {id}
    type="button"
    class="dtp-trigger"
    class:is-open={open}
    class:is-empty={!displayLabel}
    {disabled}
    aria-label={ariaLabel}
    aria-expanded={open}
    aria-controls={open ? `${uid}-panel` : undefined}
    data-invalid={invalid ? "true" : undefined}
    aria-describedby={ariaDescribedby}
    onclick={openPicker}
  >
    <span class="dtp-trigger-icon" aria-hidden="true">
      <Icon name="calendar" size={14} />
    </span>
    <span class="dtp-trigger-text">
      {displayLabel || placeholder}
    </span>
    <span class="dtp-trigger-chevron" aria-hidden="true">
      <Icon name="chevron-down" size={12} />
    </span>
  </button>

  {#if open}
    <FloatingMenu
      id={`${uid}-panel`}
      bind:element={panelEl}
      class="dtp-popover"
      anchor={triggerEl}
      placement="bottom-start"
      gap={6}
      mode="dialog"
      initialFocus="none"
      restoreFocus="escape"
      ariaLabel="Choose date and time"
      onclose={() => {
        commitPendingTimeText();
        open = false;
      }}
    >
      <div class="dtp-panel">
      <div class="dtp-header">
        <button
          type="button"
          class="dtp-nav-btn"
          aria-label={prevStepLabel}
          onclick={() => stepHeader(-1)}
        >
          <Icon name="chevron-left" size={14} />
        </button>

        <div class="dtp-period-controls">
          <button
            type="button"
            class="dtp-period-btn"
            class:is-active={view === "month"}
            aria-label="Choose month"
            aria-pressed={view === "month"}
            onclick={() => switchView(view === "month" ? "day" : "month")}
          >
            <span>{MONTH_LONG_NAMES[viewMonth - 1]}</span>
            <Icon name="chevron-down" size={11} />
          </button>
          <button
            type="button"
            class="dtp-period-btn"
            class:is-active={view === "year"}
            aria-label="Choose year"
            aria-pressed={view === "year"}
            onclick={() => switchView(view === "year" ? "day" : "year")}
          >
            <span>{viewYear}</span>
            <Icon name="chevron-down" size={11} />
          </button>
        </div>

        <button
          type="button"
          class="dtp-nav-btn"
          aria-label={nextStepLabel}
          onclick={() => stepHeader(1)}
        >
          <Icon name="chevron-right" size={14} />
        </button>
      </div>

      <div class="dtp-body">
        {#if view === "year"}
          <div class="dtp-choice-grid" role="group" aria-label="Years">
            {#each yearCells as year (year)}
              {@const isSelected = parsedDate?.year === year}
              {@const isCurrent = todayParts.year === year}
              <button
                type="button"
                class="dtp-choice-btn"
                class:is-selected={isSelected}
                class:is-current={isCurrent}
                data-year={year}
                aria-pressed={isSelected}
                onclick={() => selectYear(year)}
              >
                {year}
              </button>
            {/each}
          </div>
        {:else if view === "month"}
          <div class="dtp-choice-grid" role="group" aria-label="Months">
            {#each MONTH_SHORT_NAMES as label, idx (label)}
              {@const month = idx + 1}
              {@const isSelected =
                parsedDate?.year === viewYear && parsedDate?.month === month}
              {@const isCurrent =
                todayParts.year === viewYear && todayParts.month === month}
              <button
                type="button"
                class="dtp-choice-btn"
                class:is-selected={isSelected}
                class:is-current={isCurrent}
                data-month={month}
                aria-label={`${MONTH_LONG_NAMES[idx]} ${viewYear}`}
                aria-pressed={isSelected}
                onclick={() => selectMonth(month)}
              >
                {label}
              </button>
            {/each}
          </div>
        {:else if view === "time"}
          <div class="dtp-time-grids">
            <div class="dtp-time-section">
              <span class="dtp-time-section-label">Hour</span>
              <div class="dtp-time-grid" role="group" aria-label="Hours">
                {#each HOUR_GRID_VALUES as hour (hour)}
                  <button
                    type="button"
                    class="dtp-time-cell"
                    class:is-selected={selectedHour === hour}
                    data-hour={hour}
                    aria-label={`Hour ${pad2(hour)}`}
                    aria-pressed={selectedHour === hour}
                    onclick={() => commitHourMinute(hour, selectedMinute)}
                  >
                    {pad2(hour)}
                  </button>
                {/each}
              </div>
            </div>
            <div class="dtp-time-section">
              <span class="dtp-time-section-label">Minute</span>
              <div class="dtp-time-grid" role="group" aria-label="Minutes">
                {#each MINUTE_GRID_VALUES as minute (minute)}
                  <button
                    type="button"
                    class="dtp-time-cell"
                    class:is-selected={selectedMinute === minute}
                    data-minute={minute}
                    aria-label={`Minute ${pad2(minute)}`}
                    aria-pressed={selectedMinute === minute}
                    onclick={() => commitHourMinute(selectedHour, minute)}
                  >
                    :{pad2(minute)}
                  </button>
                {/each}
              </div>
            </div>
          </div>
        {:else}
          <div class="dtp-weekdays" aria-hidden="true">
            {#each WEEKDAY_HEADERS as weekday (weekday)}
              <span class="dtp-weekday">{weekday}</span>
            {/each}
          </div>
          <div
            class="dtp-day-grid"
            role="group"
            aria-label={`${MONTH_LONG_NAMES[viewMonth - 1]} ${viewYear}`}
          >
            {#each dayCells as cell (cell.iso)}
              {@const isSelected = date === cell.iso}
              {@const isToday = todayIso === cell.iso}
              <button
                type="button"
                class="dtp-day-btn"
                class:is-outside={!cell.inCurrentMonth}
                class:is-selected={isSelected}
                class:is-today={isToday}
                data-date={cell.iso}
                aria-label={`${MONTH_LONG_NAMES[cell.month - 1]} ${cell.day}, ${cell.year}`}
                aria-current={isToday ? "date" : undefined}
                aria-pressed={isSelected}
                onclick={() => selectDay(cell.iso, cell.year, cell.month)}
                onkeydown={(event) => handleDayKeydown(cell, event)}
              >
                {cell.day}
              </button>
            {/each}
          </div>
        {/if}
      </div>

      <div class="dtp-time-bar">
        <span class="dtp-time-label">
          <Icon name="clock" size={13} />
          <span>Time</span>
        </span>
        <div class="dtp-time-inputs">
          <input
            type="text"
            inputmode="numeric"
            autocomplete="off"
            maxlength="2"
            class="dtp-time-input"
            aria-label="Hour"
            value={hourText}
            oninput={handleHourInput}
            onblur={commitPendingTimeText}
            onkeydown={(event) => handleTimeKeydown("hour", event)}
          />
          <span class="dtp-time-colon" aria-hidden="true">:</span>
          <input
            type="text"
            inputmode="numeric"
            autocomplete="off"
            maxlength="2"
            class="dtp-time-input"
            aria-label="Minute"
            value={minuteText}
            oninput={handleMinuteInput}
            onblur={commitPendingTimeText}
            onkeydown={(event) => handleTimeKeydown("minute", event)}
          />
        </div>
        <button
          type="button"
          class="dtp-time-toggle"
          class:is-active={view === "time"}
          aria-pressed={view === "time"}
          onclick={() => switchView(view === "time" ? "day" : "time")}
        >
          {view === "time" ? "Calendar" : "Pick time"}
        </button>
      </div>

      <div class="dtp-footer">
        <button type="button" class="dtp-footer-btn" onclick={selectToday}>
          Today
        </button>
        <button
          type="button"
          class="dtp-done-btn"
          onclick={() => closePicker(true)}
        >
          Done
        </button>
      </div>
      </div>
    </FloatingMenu>
  {/if}
</div>

<style>
  .dtp-root {
    display: inline-flex;
    min-inline-size: 0;
    max-inline-size: 100%;
  }

  .dtp-trigger {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-inline-size: 0;
    max-inline-size: 100%;
    padding: 7px 9px;
    border: 1px solid var(--input-border);
    border-radius: var(--radius-control);
    background: var(--input-bg);
    backdrop-filter: var(--input-backdrop);
    color: var(--text);
    font: inherit;
    font-size: var(--text-base);
    line-height: 1.35;
    text-align: start;
    cursor: pointer;
    transition: border-color 120ms ease;
  }

  .dtp-trigger.is-empty {
    color: var(--muted);
  }

  .dtp-trigger[data-invalid="true"] {
    border-color: var(--bad);
  }

  .dtp-trigger:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  @media (hover: hover) {
    .dtp-trigger:hover:not(:disabled):not([data-invalid="true"]) {
      border-color: color-mix(in oklab, var(--muted) 60%, var(--border-strong));
    }
  }

  .dtp-trigger-icon,
  .dtp-trigger-chevron {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    color: var(--muted);
  }

  .dtp-trigger-chevron {
    margin-inline-start: auto;
    transition: transform 140ms ease;
  }

  .dtp-trigger.is-open .dtp-trigger-chevron {
    transform: rotate(180deg);
  }

  .dtp-trigger-text {
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  :global(.floating-menu.dtp-popover) {
    inline-size: min(304px, calc(100vw - 16px));
    padding: 10px;
  }

  .dtp-panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
    inline-size: 100%;
    color: var(--text);
  }

  .dtp-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
  }

  .dtp-period-controls {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-inline-size: 0;
  }

  .dtp-nav-btn,
  .dtp-period-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    min-block-size: 28px;
    padding: 4px 8px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--text-sm);
    font-weight: 600;
    cursor: pointer;
  }

  .dtp-nav-btn {
    inline-size: 28px;
    padding: 0;
    color: var(--muted);
  }

  .dtp-period-btn.is-active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
  }

  @media (hover: hover) {
    .dtp-nav-btn:hover,
    .dtp-period-btn:hover {
      background: var(--hover);
      color: var(--text);
    }
  }

  .dtp-body {
    display: flex;
    flex-direction: column;
    min-block-size: 212px;
  }

  .dtp-weekdays {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    margin-block-end: 4px;
  }

  .dtp-weekday {
    color: var(--muted);
    font-size: var(--text-2xs);
    font-weight: 600;
    text-align: center;
    line-height: 22px;
  }

  .dtp-day-grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 2px;
  }

  .dtp-day-btn {
    display: inline-grid;
    place-items: center;
    min-block-size: 30px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }

  .dtp-day-btn.is-outside {
    color: var(--muted);
    opacity: 0.55;
  }

  .dtp-day-btn.is-today:not(.is-selected) {
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--accent);
    font-weight: 600;
  }

  .dtp-day-btn.is-selected {
    background: var(--accent);
    color: #fff;
    font-weight: 600;
    opacity: 1;
  }

  @media (hover: hover) {
    .dtp-day-btn:hover:not(.is-selected) {
      background: var(--hover);
    }
  }

  .dtp-choice-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    margin-block: auto;
  }

  .dtp-choice-btn {
    display: inline-grid;
    place-items: center;
    min-block-size: 42px;
    padding: 4px 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--text-sm);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }

  .dtp-choice-btn.is-current:not(.is-selected) {
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--accent);
  }

  .dtp-choice-btn.is-selected {
    border-color: var(--accent);
    background: var(--accent);
    color: #fff;
    font-weight: 600;
  }

  @media (hover: hover) {
    .dtp-choice-btn:hover:not(.is-selected) {
      background: var(--hover);
    }
  }

  .dtp-time-grids {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .dtp-time-section {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .dtp-time-section-label {
    color: var(--muted);
    font-size: var(--text-2xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .dtp-time-grid {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 3px;
  }

  .dtp-time-cell {
    display: inline-grid;
    place-items: center;
    min-block-size: 26px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--radius-xs);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }

  .dtp-time-cell.is-selected {
    background: var(--accent);
    color: #fff;
    font-weight: 600;
  }

  @media (hover: hover) {
    .dtp-time-cell:hover:not(.is-selected) {
      background: var(--hover);
    }
  }

  .dtp-time-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-block-start: 8px;
    border-block-start: 1px solid var(--border);
  }

  .dtp-time-label {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    font-size: var(--text-xs);
    font-weight: 600;
  }

  .dtp-time-inputs {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }

  .dtp-time-input {
    inline-size: 2.5rem;
    padding: 4px 4px;
    text-align: center;
    font-size: var(--text-sm);
    font-variant-numeric: tabular-nums;
  }

  .dtp-time-colon {
    color: var(--muted);
    font-weight: 600;
  }

  .dtp-time-toggle {
    margin-inline-start: auto;
    padding: 4px 8px;
    min-block-size: 28px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: var(--text-xs);
    font-weight: 500;
    cursor: pointer;
  }

  .dtp-time-toggle.is-active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
  }

  @media (hover: hover) {
    .dtp-time-toggle:hover:not(.is-active) {
      background: var(--hover);
      color: var(--text);
    }
  }

  .dtp-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-block-start: 6px;
    border-block-start: 1px solid var(--border);
  }

  .dtp-footer-btn,
  .dtp-done-btn {
    min-block-size: 28px;
    padding: 4px 10px;
    border-radius: var(--radius-sm);
    font: inherit;
    font-size: var(--text-xs);
    font-weight: 600;
    cursor: pointer;
  }

  .dtp-footer-btn {
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
  }

  @media (hover: hover) {
    .dtp-footer-btn:hover {
      background: var(--hover);
      color: var(--text);
    }
  }

  .dtp-done-btn {
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #fff;
  }

  @media (prefers-reduced-motion: reduce) {
    .dtp-trigger,
    .dtp-trigger-chevron {
      transition: none;
    }
  }
</style>
