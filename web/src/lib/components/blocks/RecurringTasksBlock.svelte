<script lang="ts">
  import "@/styles/recurring-block.css";
  import { tick, untrack } from "svelte";
  import {
    recurringFallbackOccurrenceCount,
    recurringWasmVersion,
  } from "@/lib/api/recurringWasm.svelte";
  import {
    evaluateRecurringTask,
    nextRecurringScheduleOccurrence,
    recurringScheduleSummary,
  } from "@/lib/api/wasmRecurring";
  import BlockLayoutFooter from "@/lib/components/common/BlockLayoutFooter.svelte";
  import BlockResizeHandle from "@/lib/components/common/BlockResizeHandle.svelte";
  import ColumnFilterMenu from "@/lib/components/common/ColumnFilterMenu.svelte";
  import ConfirmDialog from "@/lib/components/common/ConfirmDialog.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import SortIndicator from "@/lib/components/common/SortIndicator.svelte";
  import { syncTableHeaderWrap } from "@/lib/table/tableHeaderWrap";
  import type { CollectionFilterRule } from "@/lib/models/types";
  import {
    isCompleteFilterRule,
    matchesRawFilterRule,
  } from "@/lib/models/workspace/collectionRules";
  import {
    BLOCK_WIDTH_STEP,
    type BlockAlign,
    blockContainerMaxWidth,
    clampBlockWidth,
    onActiveResizeBlockChange,
    readBlockAlign,
    readBlockWidth,
    saveBlockAlign,
    saveBlockWidth,
    setActiveResizeBlock,
  } from "@/lib/table/blockLayout";
  import type {
    SchedulePreview,
    ScheduleTrigger,
  } from "@/lib/models/automations/automations";
  import type { SectionId, UserId } from "@/lib/models/ids";
  import {
    formatCompletionFull,
    formatCompletionRelative,
    formatDueDateTime,
    formatRelativeDue,
    type RecurringTaskEvaluation,
    type RecurringTaskInput,
    type RecurringTaskState,
    type ScheduleNextOccurrenceFn,
    sortEvaluatedRecurringTasks,
  } from "@/lib/models/page/recurring";
  import type { UserDirectoryEntry } from "@/lib/models/types";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import {
    groupLabel,
    memberDisplayName,
    type MentionGroup,
  } from "@/lib/models/workspace/users";
  import { avatarColor } from "@/lib/utils/avatar";
  import RecurringTaskForm from "./RecurringTaskForm.svelte";

  interface Props {
    blockId?: string;
    tasks: readonly RecurringTaskState[];
    canWrite?: boolean;
    currentUserId?: UserId | null;
    users?: readonly UserDirectoryEntry[];
    groups?: readonly MentionGroup[];
    writableUserIds?: readonly UserId[] | null;
    nextOccurrence?: ScheduleNextOccurrenceFn;
    previewSchedule?: (
      trigger: ScheduleTrigger,
    ) => SchedulePreview | Promise<SchedulePreview>;
    onAddTask?: (input: RecurringTaskInput) => unknown;
    onUpdateTask?: (taskId: SectionId, input: RecurringTaskInput) => unknown;
    onRemoveTask?: (taskId: SectionId) => unknown;
    onCompleteTask?: (taskId: SectionId) => unknown;
    onUndoCompletion?: (
      taskId: SectionId,
      completionId: SectionId,
    ) => unknown;
    onOpenUser?: (userId: UserId) => void;
    onNavigate?: (direction: -1 | 1, axis: ArrowAxis) => void;
  }

  let {
    blockId,
    tasks,
    canWrite = false,
    currentUserId = null,
    users = [],
    groups = [],
    writableUserIds = null,
    nextOccurrence = nextRecurringScheduleOccurrence,
    previewSchedule,
    onAddTask,
    onUpdateTask,
    onRemoveTask,
    onCompleteTask,
    onUndoCompletion,
    onOpenUser,
    onNavigate,
  }: Props = $props();

  const uid = $props.id();
  const MAX_LEDGER_ENTRIES = 10;
  const sortButtonAttrs: Record<string, string> = {
    "aria-description": "Sortable",
  };

  let now = $state(Date.now());
  let rootEl = $state<HTMLElement | null>(null);
  let tableWrapEl = $state<HTMLDivElement | null>(null);
  let tableEl = $state<HTMLTableElement | null>(null);
  let addBtnEl = $state<HTMLButtonElement | null>(null);
  let tableScrollable = $state(false);
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);

  function updateTableScrollIndicators(): void {
    const wrap = tableWrapEl;
    if (!wrap) {
      tableScrollable = false;
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }
    const maxScroll = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
    tableScrollable = maxScroll > 2;
    canScrollLeft = tableScrollable && wrap.scrollLeft > 2;
    canScrollRight = tableScrollable && wrap.scrollLeft < maxScroll - 2;
  }

  $effect(() => {
    const tableNode = tableEl;
    if (!tableNode) return;
    return syncTableHeaderWrap(tableNode);
  });

  $effect(() => {
    const wrap = tableWrapEl;
    const tableNode = tableEl;
    void visibleRows.length;
    void canWrite;
    void editingTaskId;
    if (!wrap) return;
    let frame = 0;
    const schedule = () => {
      if (typeof requestAnimationFrame === "undefined") {
        updateTableScrollIndicators();
        return;
      }
      if (frame !== 0) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateTableScrollIndicators();
      });
    };
    updateTableScrollIndicators();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(schedule);
    observer.observe(wrap);
    if (tableNode) observer.observe(tableNode);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  });

  let addingTask = $state(false);
  let editingTaskId = $state<SectionId | null>(null);
  let editingRowOrder = $state<SectionId[] | null>(null);
  let expandedTaskId = $state<SectionId | null>(null);
  let pendingDeleteTask = $state<RecurringTaskState | null>(null);
  let deleteBusy = $state(false);
  let submitBusy = $state(false);
  let actionError = $state("");
  let announcement = $state("");
  let align = $state<BlockAlign>(readBlockAlign(untrack(() => blockId)));
  let blockWidth = $state<number | "full" | null>(
    readBlockWidth(untrack(() => blockId)),
  );
  let resizeMode = $state(false);
  let lastLayoutBlockId = untrack(() => blockId);

  type RecurringSortColumn = "task" | "schedule" | "assignee" | "status";
  let sortState = $state<{
    column: RecurringSortColumn;
    direction: "asc" | "desc";
  } | null>(null);
  let filterRules = $state<CollectionFilterRule[]>([]);
  const activeFilterRules = $derived(filterRules.filter(isCompleteFilterRule));
  const filterUserOptions = $derived(
    users.map((entry) => ({
      id: entry.id,
      username: memberDisplayName(entry) || entry.username,
    })),
  );

  function toggleSort(column: RecurringSortColumn): void {
    editingRowOrder = null;
    if (!sortState || sortState.column !== column) {
      sortState = { column, direction: "asc" };
    } else if (sortState.direction === "asc") {
      sortState = { column, direction: "desc" };
    } else {
      sortState = null;
    }
  }

  function ariaSortFor(
    column: RecurringSortColumn,
  ): "ascending" | "descending" | undefined {
    if (sortState?.column !== column) return undefined;
    return sortState.direction === "asc" ? "ascending" : "descending";
  }

  $effect(() => {
    const unsubscribe = onActiveResizeBlockChange((active) => {
      resizeMode = active === uid;
    });
    return () => {
      unsubscribe();
      if (resizeMode) setActiveResizeBlock(null);
    };
  });

  $effect(() => {
    if (blockId === lastLayoutBlockId) return;
    lastLayoutBlockId = blockId;
    align = readBlockAlign(blockId);
    blockWidth = readBlockWidth(blockId);
    if (resizeMode) setActiveResizeBlock(null);
  });

  function setBlockAlign(next: BlockAlign): void {
    align = next;
    saveBlockAlign(blockId, next);
    if (blockWidth === "full") {
      blockWidth = null;
      saveBlockWidth(blockId, null);
    }
  }

  function commitBlockWidth(width: number | "full"): void {
    blockWidth = width;
    saveBlockWidth(blockId, width);
  }

  function resetBlockWidth(): void {
    blockWidth = null;
    saveBlockWidth(blockId, null);
  }

  function stepBlockWidth(direction: -1 | 1): void {
    if (!rootEl) return;
    const max = blockContainerMaxWidth(rootEl);
    const current = rootEl.getBoundingClientRect().width;
    const sign = align === "right" ? -direction : direction;
    commitBlockWidth(clampBlockWidth(current + sign * BLOCK_WIDTH_STEP, max));
  }

  const userById = $derived(new Map(users.map((entry) => [entry.id, entry])));

  const MAX_OCCURRENCE_CACHE = 256;
  let cachedOccurrenceSource: ScheduleNextOccurrenceFn | null = null;
  let cachedOccurrenceWasmVersion = untrack(() => recurringWasmVersion());
  const occurrenceCache = new Map<string, number | null>();

  const cachedNextOccurrence: ScheduleNextOccurrenceFn = (
    schedule,
    anchorMs,
    afterMs,
  ) => {
    const fn = nextOccurrence;
    const wasmVer = recurringWasmVersion();
    if (fn !== cachedOccurrenceSource || wasmVer !== cachedOccurrenceWasmVersion) {
      occurrenceCache.clear();
      cachedOccurrenceSource = fn;
      cachedOccurrenceWasmVersion = wasmVer;
    }
    const key = `${schedule.every_minutes ?? ""}|${schedule.cron ?? ""}|${schedule.time_zone ?? ""}|${anchorMs}|${afterMs}`;
    if (occurrenceCache.has(key)) {
      return occurrenceCache.get(key) ?? null;
    }
    const beforeFallback = recurringFallbackOccurrenceCount();
    const result = fn(schedule, anchorMs, afterMs);
    const usedFallback =
      recurringFallbackOccurrenceCount() !== beforeFallback;
    if (result === null || usedFallback) return result;
    if (occurrenceCache.size >= MAX_OCCURRENCE_CACHE) {
      const oldest = occurrenceCache.keys().next().value;
      if (oldest !== undefined) occurrenceCache.delete(oldest);
    }
    occurrenceCache.set(key, result);
    return result;
  };

  interface EvaluatedTaskRow {
    task: RecurringTaskState;
    evaluation: RecurringTaskEvaluation;
  }

  const evaluatedRows = $derived.by<EvaluatedTaskRow[]>(() => {
    void recurringWasmVersion();
    return tasks.map((task) => ({
      task,
      evaluation: evaluateRecurringTask(
        task,
        now,
        writableUserIds,
        users,
      ),
    }));
  });

  function formatGroupTargets(targetGroups?: readonly string[]): string {
    return (targetGroups ?? []).map(groupLabel).join(", ");
  }

  function displayedAssigneeName(row: EvaluatedTaskRow): string | null {
    if (row.evaluation.status === "done" && row.evaluation.lastCompletion) {
      return resolveMember(row.evaluation.lastCompletion.completedBy).name;
    }
    if (row.evaluation.currentAssignee) {
      return resolveMember(row.evaluation.currentAssignee).name;
    }
    if ((row.task.assigneeGroups?.length ?? 0) > 0) {
      return formatGroupTargets(row.task.assigneeGroups);
    }
    return null;
  }

  function assigneePoolWarning(
    task: RecurringTaskState,
    ev: RecurringTaskEvaluation,
    taskGroups: readonly string[],
  ): { text: string; title: string } | null {
    if (task.rotationMode === "unassigned") return null;
    if (ev.ineligibleAssignees.length > 0) {
      return {
        text: "No eligible editor",
        title: `Selected members lack write access: ${ev.ineligibleAssignees.map((id) => resolveMember(id).name).join(", ")}`,
      };
    }
    if (
      task.poolMode === "exclude" &&
      writableUserIds !== null &&
      writableUserIds.length > 0
    ) {
      return {
        text: "All editors excluded",
        title: "All editors with write access are excluded from rotation",
      };
    }
    if (
      task.poolMode === "include" &&
      taskGroups.length > 0 &&
      (writableUserIds !== null || users.length > 0)
    ) {
      return {
        text: "No eligible editor",
        title:
          "No members of the selected groups currently have write access to this page",
      };
    }
    if (writableUserIds !== null && writableUserIds.length === 0) {
      return {
        text: "No page editors",
        title: "No members currently have write access to this page",
      };
    }
    return null;
  }

  function matchesRecurringFilter(
    row: EvaluatedTaskRow,
    rule: CollectionFilterRule,
  ): boolean {
    if (rule.property === "task") {
      return matchesRawFilterRule(row.task.title, rule);
    }
    if (rule.property === "schedule") {
      return matchesRawFilterRule(
        recurringScheduleSummary(row.task.schedule),
        rule,
      );
    }
    if (rule.property === "assignee") {
      if (
        row.evaluation.currentAssignee === null &&
        row.task.rotationMode === "unassigned" &&
        (row.task.assigneeGroups?.length ?? 0) > 0 &&
        row.evaluation.eligibleAssignees.length > 0
      ) {
        return row.evaluation.eligibleAssignees.some((id) =>
          matchesRawFilterRule(id, rule),
        );
      }
      return matchesRawFilterRule(
        row.evaluation.currentAssignee ?? undefined,
        rule,
      );
    }
    if (rule.property === "status") {
      const iso =
        row.evaluation.dueAtMs !== null
          ? new Date(row.evaluation.dueAtMs).toISOString().slice(0, 10)
          : undefined;
      return matchesRawFilterRule(iso, rule);
    }
    return true;
  }

  const visibleRows = $derived.by<EvaluatedTaskRow[]>(() => {
    const base =
      activeFilterRules.length === 0
        ? evaluatedRows
        : evaluatedRows.filter((row) =>
            activeFilterRules.every((rule) =>
              matchesRecurringFilter(row, rule),
            ),
          );
    if (editingTaskId !== null && editingRowOrder !== null) {
      const orderIndex = new Map(
        editingRowOrder.map((id, index) => [id, index]),
      );
      return [...base].sort((left, right) => {
        const leftIdx = orderIndex.get(left.task.id);
        const rightIdx = orderIndex.get(right.task.id);
        if (leftIdx !== undefined && rightIdx !== undefined) {
          return leftIdx - rightIdx;
        }
        if (leftIdx !== undefined) return -1;
        if (rightIdx !== undefined) return 1;
        return 0;
      });
    }
    if (!sortState) {
      return sortEvaluatedRecurringTasks(base, currentUserId, now);
    }
    const { column, direction } = sortState;
    const factor = direction === "asc" ? 1 : -1;
    const sorted = [...base];
    sorted.sort((left, right) => {
      let cmp = 0;
      if (column === "task") {
        cmp = left.task.title.localeCompare(right.task.title, undefined, {
          sensitivity: "base",
        });
      } else if (column === "schedule") {
        cmp = recurringScheduleSummary(left.task.schedule).localeCompare(
          recurringScheduleSummary(right.task.schedule),
          undefined,
          { sensitivity: "base" },
        );
      } else if (column === "assignee") {
        const leftName = displayedAssigneeName(left);
        const rightName = displayedAssigneeName(right);
        if (leftName === null && rightName === null) cmp = 0;
        else if (leftName === null) return 1;
        else if (rightName === null) return -1;
        else {
          cmp = leftName.localeCompare(rightName, undefined, {
            sensitivity: "base",
          });
        }
      } else {
        const leftDue = left.evaluation.dueAtMs;
        const rightDue = right.evaluation.dueAtMs;
        if (leftDue === null && rightDue === null) cmp = 0;
        else if (leftDue === null) return 1;
        else if (rightDue === null) return -1;
        else cmp = leftDue - rightDue;
      }
      if (cmp !== 0) return cmp * factor;
      return (
        left.task.title.localeCompare(right.task.title, undefined, {
          sensitivity: "base",
        }) * factor
      );
    });
    return sorted;
  });

  const columnCount = $derived(canWrite ? 5 : 4);

  $effect(() => {
    if (!canWrite) {
      addingTask = false;
      editingTaskId = null;
      editingRowOrder = null;
    }
  });

  $effect(() => {
    if (
      editingTaskId !== null &&
      !tasks.some((task) => task.id === editingTaskId)
    ) {
      editingTaskId = null;
      editingRowOrder = null;
    }
  });

  $effect(() => {
    void now;
    let soonestDelay = 60_000;
    const currentNow = Date.now();
    for (const row of evaluatedRows) {
      const due = row.evaluation.dueAtMs;
      if (due !== null && due > currentNow) {
        const remaining = due - currentNow;
        if (remaining < soonestDelay) {
          soonestDelay = Math.max(1_000, remaining);
        }
      }
    }
    const timer = setTimeout(() => {
      now = Date.now();
    }, soonestDelay);
    return () => clearTimeout(timer);
  });

  function resolveMember(userId: UserId): {
    id: UserId;
    name: string;
    avatarUrl: string | null;
  } {
    const user = userById.get(userId);
    return {
      id: userId,
      name:
        (user ? memberDisplayName(user) || user.username : "") ||
        `Member ${userId.slice(0, 6)}`,
      avatarUrl: user?.avatar_url ?? null,
    };
  }

  function visibleNavRows(): HTMLElement[][] {
    if (!rootEl) return [];
    const rows: HTMLElement[][] = [];
    const collect = (container: Element) => {
      const stops = [
        ...container.querySelectorAll<HTMLElement>(
          ".recurring-nav-stop:not(:disabled)",
        ),
      ].filter((el) => el.getClientRects().length > 0);
      if (stops.length > 0) rows.push(stops);
    };
    for (const tr of rootEl.querySelectorAll(
      ".recurring-table > tbody > tr.recurring-row, .recurring-table > tbody > tr.recurring-empty-add-row, .recurring-ledger > tbody > tr",
    )) {
      collect(tr);
    }
    const addBtn = rootEl.querySelector<HTMLElement>(
      ".recurring-ghost-add.recurring-nav-stop:not(:disabled)",
    );
    if (addBtn && addBtn.getClientRects().length > 0) {
      rows.push([addBtn]);
    }
    return rows;
  }

  function focusTaskRow(taskId: SectionId): void {
    const row = rootEl?.querySelector<HTMLElement>(
      `tr[data-task-id="${CSS.escape(taskId)}"]`,
    );
    const target = row?.querySelector<HTMLElement>(
      ".recurring-nav-stop:not(:disabled)",
    );
    target?.focus();
  }

  function handleStopKeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    const current = event.currentTarget as HTMLElement | null;
    if (!current) return;
    const key = event.key;

    if ((key === "F2" || key === "e" || key === "E") && canWrite) {
      const taskId = current
        .closest<HTMLElement>("tr[data-task-id]")
        ?.dataset.taskId as SectionId | undefined;
      if (taskId) {
        event.preventDefault();
        event.stopPropagation();
        openEditForm(taskId);
        return;
      }
    }

    if (
      key !== "ArrowUp" &&
      key !== "ArrowDown" &&
      key !== "ArrowLeft" &&
      key !== "ArrowRight" &&
      key !== "Home" &&
      key !== "End"
    ) {
      return;
    }
    const rows = visibleNavRows();
    if (rows.length === 0) return;

    let rowIndex = -1;
    let colIndex = -1;
    for (let r = 0; r < rows.length; r += 1) {
      const c = rows[r]?.indexOf(current) ?? -1;
      if (c >= 0) {
        rowIndex = r;
        colIndex = c;
        break;
      }
    }
    if (rowIndex < 0) return;

    event.preventDefault();
    event.stopPropagation();

    if (key === "ArrowDown") {
      const nextRow = rows[rowIndex + 1];
      if (nextRow) {
        nextRow[Math.min(colIndex, nextRow.length - 1)]?.focus();
      } else {
        onNavigate?.(1, "line");
      }
      return;
    }
    if (key === "ArrowUp") {
      const prevRow = rows[rowIndex - 1];
      if (prevRow) {
        prevRow[Math.min(colIndex, prevRow.length - 1)]?.focus();
      } else {
        onNavigate?.(-1, "line");
      }
      return;
    }
    if (key === "ArrowRight") {
      const flat = rows.flat();
      const next = flat[flat.indexOf(current) + 1];
      if (next) {
        next.focus();
      } else {
        onNavigate?.(1, "character");
      }
      return;
    }
    if (key === "ArrowLeft") {
      const flat = rows.flat();
      const prev = flat[flat.indexOf(current) - 1];
      if (prev) {
        prev.focus();
      } else {
        onNavigate?.(-1, "character");
      }
      return;
    }
    if (key === "Home") {
      if (colIndex > 0) {
        rows[rowIndex]?.[0]?.focus();
      } else {
        rows[0]?.[0]?.focus();
      }
      return;
    }
    if (key === "End") {
      const row = rows[rowIndex];
      if (row && colIndex < row.length - 1) {
        row.at(-1)?.focus();
      } else {
        rows.at(-1)?.at(-1)?.focus();
      }
    }
  }

  function openAddForm(): void {
    if (!canWrite) return;
    actionError = "";
    editingTaskId = null;
    editingRowOrder = null;
    addingTask = true;
  }

  function openEditForm(taskId: SectionId): void {
    if (!canWrite) return;
    actionError = "";
    addingTask = false;
    if (editingTaskId === taskId) {
      editingTaskId = null;
      editingRowOrder = null;
      return;
    }
    if (editingTaskId === null) {
      editingRowOrder = visibleRows.map((row) => row.task.id);
    }
    if (expandedTaskId === taskId) {
      expandedTaskId = null;
    }
    editingTaskId = taskId;
  }

  async function closeForm(): Promise<void> {
    const wasAdding = addingTask;
    const editedId = editingTaskId;
    actionError = "";
    addingTask = false;
    editingTaskId = null;
    editingRowOrder = null;
    await tick();
    if (editedId) {
      focusTaskRow(editedId);
    } else if (wasAdding) {
      addBtnEl?.focus();
    }
  }

  function errorMessage(err: unknown, fallback: string): string {
    if (err instanceof Error && err.message.trim() !== "") return err.message;
    return fallback;
  }

  async function handleAddSubmit(input: RecurringTaskInput): Promise<void> {
    if (submitBusy) return;
    actionError = "";
    submitBusy = true;
    try {
      await onAddTask?.(input);
    } catch (err) {
      actionError = errorMessage(err, "Could not add recurring task.");
      return;
    } finally {
      submitBusy = false;
    }
    addingTask = false;
    now = Date.now();
    announcement = `Added recurring task ${input.title}.`;
    await tick();
    addBtnEl?.focus();
  }

  async function handleEditSubmit(
    taskId: SectionId,
    input: RecurringTaskInput,
  ): Promise<void> {
    if (submitBusy) return;
    actionError = "";
    submitBusy = true;
    try {
      await onUpdateTask?.(taskId, input);
    } catch (err) {
      actionError = errorMessage(err, "Could not update recurring task.");
      return;
    } finally {
      submitBusy = false;
    }
    editingTaskId = null;
    editingRowOrder = null;
    now = Date.now();
    announcement = `Updated recurring task ${input.title}.`;
    await tick();
    focusTaskRow(taskId);
  }

  async function handleComplete(row: EvaluatedTaskRow): Promise<void> {
    if (!canWrite || !onCompleteTask) return;
    actionError = "";
    try {
      await onCompleteTask(row.task.id);
    } catch (err) {
      actionError = errorMessage(err, "Could not complete recurring task.");
      return;
    }
    now = Date.now();
    const nextAssigneeName = row.evaluation.nextAssignee
      ? resolveMember(row.evaluation.nextAssignee).name
      : null;
    announcement = nextAssigneeName
      ? `Completed ${row.task.title} (#${row.evaluation.nextCount}). Next assigned to ${nextAssigneeName}.`
      : `Completed ${row.task.title} (#${row.evaluation.nextCount}).`;
  }

  async function handleUndo(
    task: RecurringTaskState,
    completionId: SectionId,
    count: number,
  ): Promise<void> {
    if (!canWrite || !onUndoCompletion) return;
    actionError = "";
    try {
      await onUndoCompletion(task.id, completionId);
    } catch (err) {
      actionError = errorMessage(err, "Could not undo completion.");
      return;
    }
    now = Date.now();
    announcement = `Undid completion #${count} of ${task.title}.`;
  }

  async function handleDelete(task: RecurringTaskState): Promise<void> {
    if (!canWrite || !onRemoveTask) return;
    actionError = "";
    deleteBusy = true;
    try {
      await onRemoveTask(task.id);
    } catch (err) {
      deleteBusy = false;
      pendingDeleteTask = null;
      actionError = errorMessage(err, "Could not delete recurring task.");
      return;
    }
    deleteBusy = false;
    pendingDeleteTask = null;
    if (editingTaskId === task.id) {
      editingTaskId = null;
      editingRowOrder = null;
    }
    if (expandedTaskId === task.id) expandedTaskId = null;
    announcement = `Removed recurring task ${task.title}.`;
  }

  function toggleExpanded(taskId: SectionId): void {
    expandedTaskId = expandedTaskId === taskId ? null : taskId;
  }
</script>

<div
  bind:this={rootEl}
  class="recurring-card"
  role="group"
  aria-label="Recurring tasks"
  contenteditable="false"
  data-align={align}
  data-full-width={blockWidth === "full" ? "" : undefined}
  data-custom-width={typeof blockWidth === "number" ? "" : undefined}
  style:--recurring-frame-width={blockWidth === "full"
    ? "100%"
    : blockWidth === null
      ? undefined
      : `${blockWidth}px`}
  data-readonly={!canWrite ? "true" : undefined}
  data-editing={canWrite && (addingTask || editingTaskId !== null)
    ? "true"
    : undefined}
>
  {#if canWrite && resizeMode}
    <BlockResizeHandle
      {align}
      getHost={() => rootEl}
      onResize={(width) => {
        blockWidth = width;
      }}
      onCommit={commitBlockWidth}
      onReset={resetBlockWidth}
    />
  {/if}
  {#if actionError}
    <p class="recurring-form-error" role="alert">{actionError}</p>
  {/if}
  {#if activeFilterRules.length > 0}
    <div class="table-active-filter-bar" role="status">
      <Icon name="filter" size={12} />
      <span>
        Filtered ({activeFilterRules.length}
        {activeFilterRules.length === 1 ? "column" : "columns"}) · Showing
        {visibleRows.length} of {evaluatedRows.length}
      </span>
      <button
        type="button"
        class="table-active-filter-clear"
        onclick={() => {
          filterRules = [];
        }}
      >
        Clear
      </button>
    </div>
  {/if}
  <div
    class={[
      "recurring-table-shell",
      canScrollLeft && "can-scroll-left",
      canScrollRight && "can-scroll-right",
    ]}
  >
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      bind:this={tableWrapEl}
      class="recurring-table-wrap"
      role="region"
      aria-label="Recurring tasks"
      tabindex={tableScrollable ? 0 : undefined}
      onscroll={updateTableScrollIndicators}
    >
      <table class="recurring-table" bind:this={tableEl}>
      <caption class="visually-hidden">Recurring tasks</caption>
      <thead>
        <tr>
          {#each [
            { id: "task", label: "Task", className: "recurring-col-task", kind: "string" },
            { id: "schedule", label: "Schedule", className: "recurring-col-schedule", kind: "string" },
            { id: "assignee", label: "Assignee", className: "recurring-col-assignee", kind: "user" },
            { id: "status", label: "Next due", className: "recurring-col-status", kind: "date" },
          ] as const as col (col.id)}
            {@const headerLabelId = `${uid}-col-${col.id}`}
            <th
              scope="col"
              class={col.className}
              colspan={col.id === "status" && canWrite ? 2 : undefined}
              aria-labelledby={headerLabelId}
              aria-sort={ariaSortFor(col.id)}
            >
              <div class="table-column-cell">
                <div class="table-column-content" id={headerLabelId}>
                  <button
                    type="button"
                    class="table-column-button"
                    onclick={() => toggleSort(col.id)}
                  >
                    <span class="table-column-name">{col.label}</span>
                  </button>
                </div>
                <span class="table-column-actions">
                  <button
                    type="button"
                    class="table-column-sort"
                    aria-label={`Sort by ${col.label}`}
                    {...sortButtonAttrs}
                    onclick={() => toggleSort(col.id)}
                  >
                    <SortIndicator />
                  </button>
                  <ColumnFilterMenu
                    propertyKey={col.id}
                    label={col.label}
                    kind={col.kind}
                    rules={filterRules}
                    userOptions={col.id === "assignee" ? filterUserOptions : undefined}
                    onUpdateRules={(next) => {
                      filterRules = next;
                    }}
                  />
                </span>
              </div>
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#if visibleRows.length === 0 && !addingTask}
          <tr class="recurring-empty-row">
            <td colspan={columnCount} class="recurring-empty-cell">
              {#if activeFilterRules.length > 0 && evaluatedRows.length > 0}
                No recurring tasks match the active filters
                <button
                  type="button"
                  class="recurring-empty-filter-btn"
                  onclick={() => {
                    filterRules = [];
                  }}
                >
                  Clear filters
                </button>
              {:else}
                No recurring tasks yet
              {/if}
            </td>
          </tr>
        {/if}
        {#each visibleRows as row (row.task.id)}
            {@const { task, evaluation: ev } = row}
            {@const assignee = ev.currentAssignee
              ? resolveMember(ev.currentAssignee)
              : null}
            {@const nextAssignee = ev.nextAssignee
              ? resolveMember(ev.nextAssignee)
              : null}
            {@const taskGroups = task.assigneeGroups ?? []}
            {@const groupTargetLabel = formatGroupTargets(taskGroups)}
            {@const isDoneCycle = ev.status === "done"}
            {@const completedBy =
              isDoneCycle && ev.lastCompletion
                ? resolveMember(ev.lastCompletion.completedBy)
                : null}
            {@const primaryMember = completedBy ?? assignee}
            {@const poolWarning = assignee
              ? null
              : assigneePoolWarning(task, ev, taskGroups)}
            {@const isExpanded = expandedTaskId === task.id}
            {@const isEditingRow = editingTaskId === task.id}
            {@const orderedHistory = isExpanded
              ? task.completions.slice(-MAX_LEDGER_ENTRIES).reverse()
              : []}
            {@const expandId = `${uid}-details-${task.id}`}
            {@const editId = `${uid}-edit-${task.id}`}
            <tr
              class="recurring-row"
              class:is-expanded={isExpanded}
              class:is-editing-task={isEditingRow}
              data-status={ev.status}
              data-task-id={task.id}
            >
              <th scope="row" class="recurring-task-cell">
                <div class="recurring-task-main">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isDoneCycle}
                    class="recurring-check-btn recurring-nav-stop"
                    class:is-done={isDoneCycle}
                    data-status={ev.status}
                    disabled={!canWrite ||
                      (isDoneCycle ? !ev.lastCompletion : !currentUserId)}
                    aria-label={isDoneCycle && ev.lastCompletion
                      ? `Uncheck ${task.title} (undo #${ev.lastCompletion.count})`
                      : `Complete ${task.title} (#${ev.nextCount})`}
                    title={!canWrite
                      ? "Read-only"
                      : isDoneCycle && ev.lastCompletion
                        ? `Uncheck to undo #${ev.lastCompletion.count}`
                        : `Complete #${ev.nextCount}`}
                    onclick={() => {
                      if (isDoneCycle && ev.lastCompletion) {
                        void handleUndo(
                          task,
                          ev.lastCompletion.id,
                          ev.lastCompletion.count,
                        );
                      } else {
                        void handleComplete(row);
                      }
                    }}
                    onkeydown={handleStopKeydown}
                  >
                    {#if isDoneCycle}
                      <Icon name="check" size={13} />
                    {/if}
                  </button>
                  <button
                    type="button"
                    class="recurring-expand-trigger recurring-nav-stop"
                    aria-expanded={isExpanded}
                    aria-controls={expandId}
                    onclick={() => toggleExpanded(task.id)}
                    onkeydown={handleStopKeydown}
                  >
                    <span class="recurring-task-name">{task.title}</span>
                    <span
                      class="recurring-expand-chevron"
                      class:is-open={isExpanded}
                      aria-hidden="true"
                    >
                      <Icon name="chevron-right" size={12} />
                    </span>
                  </button>
                </div>
              </th>

              <td class="recurring-schedule-cell">
                <div class="recurring-cell-stack">
                  <span class="recurring-schedule-text">
                    {recurringScheduleSummary(task.schedule)}
                  </span>
                  <span class="recurring-mode-tag">
                    {task.scheduleMode === "after_completion"
                      ? "After completion"
                      : "On schedule"}
                  </span>
                </div>
              </td>

              <td class="recurring-assignee-cell">
                <div class="recurring-cell-stack">
                  {#if primaryMember}
                    <div
                      class="recurring-assignee-row"
                      title={completedBy
                        ? `Completed by ${completedBy.name}`
                        : undefined}
                    >
                      {#if completedBy}
                        <span class="visually-hidden">Completed by </span>
                      {/if}
                      <span
                        class="recurring-avatar"
                        aria-hidden="true"
                        style:background={avatarColor(primaryMember.id)}
                        style:color="#fff"
                      >
                        <MemberAvatar
                          name={primaryMember.name}
                          avatarUrl={primaryMember.avatarUrl}
                        />
                      </span>
                      {#if onOpenUser}
                        <button
                          type="button"
                          class="recurring-member-link recurring-nav-stop"
                          onclick={() => onOpenUser(primaryMember.id)}
                          onkeydown={handleStopKeydown}
                        >
                          {primaryMember.name}
                        </button>
                      {:else}
                        <span class="recurring-assignee-name">
                          {primaryMember.name}
                        </span>
                      {/if}
                    </div>
                    {#if completedBy}
                      {#if assignee}
                        <span class="recurring-rotation-meta">
                          Next: {assignee.name}{task.rotationMode === "random"
                            ? " · Random"
                            : ""}{ev.eligibleAssignees.length > 1 &&
                          ev.turnTotal > 1
                            ? ` · ${ev.turnIndex}/${ev.turnTotal}`
                            : ""}{taskGroups.length > 0 &&
                          task.poolMode === "include"
                            ? ` · ${groupTargetLabel}`
                            : ""}
                        </span>
                        {#if isEditingRow && ev.ineligibleAssignees.length > 0}
                          <span
                            class="recurring-ineligible-note"
                            title={`Skipped (no write access): ${ev.ineligibleAssignees.map((id) => resolveMember(id).name).join(", ")}`}
                          >
                            {ev.ineligibleAssignees.length} without write access
                          </span>
                        {/if}
                      {:else if task.rotationMode === "unassigned" && taskGroups.length > 0}
                        {#if ev.eligibleAssignees.length > 0 || (writableUserIds === null && users.length === 0)}
                          <span class="recurring-rotation-meta">
                            Next: {groupTargetLabel}
                          </span>
                        {:else}
                          <span
                            class="recurring-ineligible-note"
                            title="No members of the selected groups currently have write access to this page"
                          >
                            <Icon name="alert-triangle" size={11} />
                            No eligible editor
                          </span>
                        {/if}
                      {:else if task.rotationMode === "unassigned"}
                        <span class="recurring-rotation-meta">
                          Next: Unassigned
                        </span>
                      {:else if poolWarning}
                        <span
                          class="recurring-ineligible-note"
                          title={poolWarning.title}
                        >
                          <Icon name="alert-triangle" size={11} />
                          {poolWarning.text}
                        </span>
                      {/if}
                    {:else if assignee}
                      <span class="recurring-rotation-meta">
                        {#if task.rotationMode === "random"}
                          Random{ev.turnTotal > 1
                            ? ` · ${ev.turnIndex}/${ev.turnTotal}`
                            : ""}{taskGroups.length > 0 &&
                          task.poolMode === "include"
                            ? ` · ${groupTargetLabel}`
                            : ""}{ev.eligibleAssignees.length > 1
                            ? ` · ${ev.eligibleAssignees.length} editors`
                            : ""}
                        {:else if ev.eligibleAssignees.length > 1}
                          {#if ev.turnTotal > 1}
                            {ev.turnIndex}/{ev.turnTotal}
                            {#if nextAssignee && nextAssignee.id !== assignee.id}
                              · Next: {nextAssignee.name}
                            {/if}
                          {:else if nextAssignee}
                            Next: {nextAssignee.name}
                          {/if}
                          {#if taskGroups.length > 0 && task.poolMode === "include"}
                            · {groupTargetLabel}
                          {/if}
                        {:else if taskGroups.length > 0 && task.poolMode === "include"}
                          {groupTargetLabel} (1)
                        {:else if task.assignees.length === 0 || task.poolMode === "exclude"}
                          All editors (1)
                        {:else}
                          Fixed
                        {/if}
                      </span>
                      {#if isEditingRow && ev.ineligibleAssignees.length > 0}
                        <span
                          class="recurring-ineligible-note"
                          title={`Skipped (no write access): ${ev.ineligibleAssignees.map((id) => resolveMember(id).name).join(", ")}`}
                        >
                          {ev.ineligibleAssignees.length} without write access
                        </span>
                      {/if}
                    {/if}
                  {:else if task.rotationMode === "unassigned" && taskGroups.length > 0}
                    <div class="recurring-assignee-row recurring-group-target">
                      <span
                        class="recurring-group-badge-icon"
                        aria-hidden="true"
                      >
                        <Icon name="users" size={11} />
                      </span>
                      <span class="recurring-assignee-name">
                        {groupTargetLabel}
                      </span>
                    </div>
                    {#if ev.eligibleAssignees.length > 0}
                      <span class="recurring-rotation-meta">
                        Shared · {ev.eligibleAssignees.length} {ev.eligibleAssignees.length === 1 ? "editor" : "editors"}
                      </span>
                    {:else if writableUserIds !== null || users.length > 0}
                      <span
                        class="recurring-ineligible-note"
                        title="No members of the selected groups currently have write access to this page"
                      >
                        <Icon name="alert-triangle" size={11} />
                        No eligible editor
                      </span>
                    {/if}
                  {:else if poolWarning}
                    <span
                      class="recurring-ineligible-note"
                      title={poolWarning.title}
                    >
                      <Icon name="alert-triangle" size={11} />
                      {poolWarning.text}
                    </span>
                  {:else}
                    <span class="recurring-unassigned">Unassigned</span>
                  {/if}
                </div>
              </td>

              <td class="recurring-status-cell">
                <div class="recurring-cell-stack">
                  {#if ev.status === "overdue" || ev.status === "due"}
                    <div class="recurring-status-row">
                      <span
                        class="recurring-status-badge"
                        data-status={ev.status}
                      >
                        {ev.status === "overdue" ? "Overdue" : "Due now"}
                      </span>
                      {#if ev.dueAtMs !== null}
                        <span class="recurring-due-relative">
                          {formatRelativeDue(ev.dueAtMs, now)}
                        </span>
                      {/if}
                    </div>
                  {:else if ev.dueAtMs !== null}
                    <span class="recurring-due-primary">
                      {formatRelativeDue(ev.dueAtMs, now)}
                    </span>
                  {/if}

                  {#if ev.dueAtMs !== null}
                    <time
                      class="recurring-due-date"
                      datetime={new Date(ev.dueAtMs).toISOString()}
                    >
                      {formatDueDateTime(
                        ev.dueAtMs,
                        task.schedule.time_zone,
                        now,
                      )}
                    </time>
                  {:else if task.scheduleMode === "after_completion"}
                    <span class="recurring-due-date">
                      Scheduled after completion
                    </span>
                  {/if}
                </div>
              </td>

              {#if canWrite}
                <td class="recurring-tools-cell">
                  <div class="recurring-row-actions">
                    <button
                      type="button"
                      class="icon-button borderless recurring-icon-btn recurring-row-action recurring-nav-stop"
                      class:is-active={isEditingRow}
                      aria-expanded={isEditingRow}
                      aria-controls={isEditingRow ? editId : undefined}
                      aria-label={`Edit ${task.title}`}
                      title="Edit task (F2)"
                      onclick={() => openEditForm(task.id)}
                      onkeydown={handleStopKeydown}
                    >
                      <Icon name="pencil" size={14} />
                    </button>
                    <button
                      type="button"
                      class="icon-button borderless danger recurring-icon-btn recurring-row-action recurring-delete-btn recurring-nav-stop"
                      aria-label={`Delete ${task.title}`}
                      title="Delete task"
                      onclick={() => {
                        pendingDeleteTask = task;
                      }}
                      onkeydown={handleStopKeydown}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </td>
              {/if}
            </tr>

            {#if canWrite && isEditingRow}
              <tr class="recurring-edit-row" data-editing-task-id={task.id}>
                <td colspan={columnCount} class="recurring-edit-cell">
                  <div id={editId} class="recurring-edit-panel">
                    <RecurringTaskForm
                      initial={task}
                      initialDueAtMs={ev.dueAtMs}
                      {users}
                      {groups}
                      {writableUserIds}
                      busy={submitBusy}
                      nextOccurrence={cachedNextOccurrence}
                      {previewSchedule}
                      onsubmit={(input) => void handleEditSubmit(task.id, input)}
                      oncancel={() => void closeForm()}
                    />
                  </div>
                </td>
              </tr>
            {/if}

            {#if isExpanded}
              <tr class="recurring-expand-row">
                <td colspan={columnCount} class="recurring-expand-cell">
                  <div
                    id={expandId}
                    class="recurring-expand-panel"
                    role="region"
                    aria-label={`Completion history for ${task.title}`}
                  >
                    {#if orderedHistory.length === 0}
                      <p class="recurring-expand-empty">
                        No completions recorded yet
                      </p>
                    {:else}
                      <div class="recurring-ledger-wrap">
                        <table class="recurring-ledger">
                          <thead>
                            <tr>
                              <th scope="col" class="recurring-ledger-num-col">#</th>
                              <th scope="col" class="recurring-ledger-by-col">By</th>
                              <th scope="col" class="recurring-ledger-when-col">Completed</th>
                              {#if canWrite && onUndoCompletion}
                                <th scope="col" class="recurring-ledger-action-col">
                                  <span class="visually-hidden">Action</span>
                                </th>
                              {/if}
                            </tr>
                          </thead>
                          <tbody>
                            {#each orderedHistory as entry (entry.id)}
                              {@const member = resolveMember(entry.completedBy)}
                              <tr class="recurring-ledger-row">
                                <td class="recurring-ledger-num">#{entry.count}</td>
                                <td class="recurring-ledger-by">
                                  <span class="recurring-ledger-member">
                                    <span
                                      class="recurring-ledger-avatar"
                                      aria-hidden="true"
                                      style:background={avatarColor(entry.completedBy)}
                                      style:color="#fff"
                                    >
                                      <MemberAvatar
                                        name={member.name}
                                        avatarUrl={member.avatarUrl}
                                      />
                                    </span>
                                    {#if onOpenUser}
                                      <button
                                        type="button"
                                        class="recurring-member-link recurring-ledger-link recurring-nav-stop"
                                        onclick={() => onOpenUser(entry.completedBy)}
                                        onkeydown={handleStopKeydown}
                                      >
                                        {member.name}
                                      </button>
                                    {:else}
                                      <span class="recurring-ledger-name">
                                        {member.name}
                                      </span>
                                    {/if}
                                  </span>
                                </td>
                                <td class="recurring-ledger-when">
                                  <time
                                    class="recurring-ledger-time"
                                    datetime={entry.completedAt}
                                    title={formatCompletionFull(entry.completedAtMs)}
                                  >
                                    {formatCompletionRelative(
                                      entry.completedAtMs,
                                      now,
                                    )} · {formatCompletionFull(entry.completedAtMs)}
                                  </time>
                                  {#if entry.conflictCount > 0}
                                    <span
                                      class="recurring-fww-badge"
                                      title={`${entry.conflictCount + 1} concurrent completions recorded for #${entry.count}; earliest timestamp kept (FWW)`}
                                    >
                                      First recorded
                                    </span>
                                  {/if}
                                </td>
                                {#if canWrite && onUndoCompletion}
                                  <td class="recurring-ledger-action">
                                    {#if entry.id === ev.lastCompletion?.id}
                                      <button
                                        type="button"
                                        class="recurring-undo-btn recurring-nav-stop"
                                        aria-label={`Undo completion #${entry.count} of ${task.title}`}
                                        onclick={() =>
                                          void handleUndo(
                                            task,
                                            entry.id,
                                            entry.count,
                                          )}
                                        onkeydown={handleStopKeydown}
                                      >
                                        <Icon name="undo" size={11} />
                                        <span>Undo</span>
                                      </button>
                                    {/if}
                                  </td>
                                {/if}
                              </tr>
                            {/each}
                          </tbody>
                        </table>
                      </div>
                    {/if}
                  </div>
                </td>
              </tr>
            {/if}
          {/each}
      </tbody>
    </table>
    </div>
  </div>

  {#if canWrite && addingTask}
    <RecurringTaskForm
      {users}
      {groups}
      {writableUserIds}
      busy={submitBusy}
      nextOccurrence={cachedNextOccurrence}
      {previewSchedule}
      onsubmit={(input) => void handleAddSubmit(input)}
      oncancel={() => void closeForm()}
    />
  {/if}

  {#if canWrite}
    <div class="recurring-footer-actions">
      {#if onAddTask && !addingTask}
        <button
          bind:this={addBtnEl}
          type="button"
          class="recurring-ghost-add recurring-nav-stop"
          aria-expanded={addingTask}
          onclick={openAddForm}
          onkeydown={handleStopKeydown}
        >
          <Icon name="plus" size={13} />
          <span>Add task</span>
        </button>
      {/if}
      <BlockLayoutFooter
        {align}
        fullWidth={blockWidth === "full"}
        resizing={resizeMode}
        hasCustomWidth={blockWidth !== null}
        onAlignChange={setBlockAlign}
        onFullWidth={() => {
          commitBlockWidth("full");
          if (resizeMode) setActiveResizeBlock(null);
        }}
        onToggleResize={() => {
          setActiveResizeBlock(resizeMode ? null : uid);
        }}
        onExitResize={() => {
          if (resizeMode) setActiveResizeBlock(null);
        }}
        onStepWidth={stepBlockWidth}
        onResetWidth={resetBlockWidth}
      />
    </div>
  {/if}

  {#if pendingDeleteTask}
    {@const taskToDelete = pendingDeleteTask}
    <ConfirmDialog
      dialog={{
        title: "Delete recurring task?",
        message: `Delete “${taskToDelete.title}” and its completion history?`,
        confirmLabel: "Delete",
        action: () => {},
      }}
      busy={deleteBusy}
      onclose={() => {
        if (!deleteBusy) pendingDeleteTask = null;
      }}
      onconfirm={() => void handleDelete(taskToDelete)}
    />
  {/if}

  <p class="visually-hidden" aria-live="polite">{announcement}</p>
</div>
