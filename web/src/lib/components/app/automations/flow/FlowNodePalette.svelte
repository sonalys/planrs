<script module lang="ts">
  import type { PluginCatalog } from "@/lib/api/plugins";
  import { newScheduleBlock } from "@/lib/models/automations/automations";
  import type { ExpressionValues } from "@/lib/models/automations/expressionValues";
  import {
    type AddableNodeKind,
    canAddNodeKind,
    compactTypeLabel,
    type DroppableStep,
    exprValueDisplayName,
    type FlowGraph,
    type FlowPaletteGroup,
    flowTypeLabel,
    type InsertableStep,
    type SlotValue,
    type TransformConfig,
    type TriggerEvent,
    type ValueRef,
    valueRefToRuleTarget,
  } from "@/lib/models/automations/flowGraph";
  import type { FlowIconName } from "./FlowIcon.svelte";

  export const PALETTE_GROUP_ORDER: readonly FlowPaletteGroup[] = [
    "Triggers",
    "Values",
    "Inputs & Logic",
    "Lists & Tables",
    "Objects & Composition",
    "Math & Branching",
    "Text & Dates",
    "Write Page Value",
    "Plugin Triggers",
    "Plugin Queries",
    "Plugin Calls",
  ];

  export interface FlowPaletteOption {
    id: string;
    kind: AddableNodeKind;
    group: FlowPaletteGroup;

    section?: string;
    category:
      | "trigger"
      | "value_source"
      | "condition"
      | "logic_gate"
      | "transform"
      | "action"
      | "plugin";
    icon: FlowIconName;
    title: string;
    description: string;
    disabledReason: string | null;

    preset?: {
      ref?: ValueRef;
      value?: SlotValue;
      transformConfig?: TransformConfig;
      connectGate?: boolean;
      pluginInstallationId?: string;
      functionName?: string;
      triggerName?: string;
      events?: TriggerEvent[];
    };
  }

  function pluginSectionTitle(
    plugin: { id: string; name: string },
    catalog: PluginCatalog | null,
  ): string {
    const dup =
      (catalog?.plugins.filter((p) => p.name === plugin.name).length ?? 0) > 1;
    return dup ? `${plugin.name} (${plugin.id.slice(0, 8)})` : plugin.name;
  }

  function groupItemsIntoSections<
    T extends { group: FlowPaletteGroup; section?: string },
  >(items: readonly T[]): Array<{ key: string; label: string; items: T[] }> {
    const pluginGroupsPresent = new Set<FlowPaletteGroup>();
    for (const item of items) {
      if (
        item.group === "Plugin Triggers" ||
        item.group === "Plugin Queries" ||
        item.group === "Plugin Calls"
      ) {
        pluginGroupsPresent.add(item.group);
      }
    }
    const disambiguatePluginKinds = pluginGroupsPresent.size > 1;
    const kindSuffix = (group: FlowPaletteGroup): string =>
      group === "Plugin Triggers"
        ? "Triggers"
        : group === "Plugin Queries"
          ? "Queries"
          : "Actions";

    const sections: Array<{ key: string; label: string; items: T[] }> = [];
    for (const group of PALETTE_GROUP_ORDER) {
      const groupItems = items.filter((item) => item.group === group);
      if (groupItems.length === 0) continue;
      const hasCustomSections = groupItems.some((item) =>
        Boolean(item.section),
      );
      if (!hasCustomSections) {
        sections.push({ key: group, label: group, items: groupItems });
        continue;
      }
      const bySection = new Map<string, T[]>();
      for (const item of groupItems) {
        const sec = item.section ?? group;
        const bucket = bySection.get(sec);
        if (bucket) bucket.push(item);
        else bySection.set(sec, [item]);
      }
      for (const [sec, secItems] of bySection.entries()) {
        const label = disambiguatePluginKinds
          ? `${sec} · ${kindSuffix(group)}`
          : sec;
        sections.push({ key: `${group}::${sec}`, label, items: secItems });
      }
    }
    return sections;
  }

  const CATALOG_SPECS: ReadonlyArray<
    Omit<FlowPaletteOption, "id" | "disabledReason"> & { id?: string }
  > = [
    {
      kind: "condition",
      group: "Inputs & Logic",
      category: "condition",
      icon: "condition",
      title: "Condition",
      description: "Atomic single comparison outputting a bool.",
    },
    {
      kind: "logic_gate",
      group: "Inputs & Logic",
      category: "logic_gate",
      icon: "gate",
      title: "Logic Gate (AND / OR / NOT)",
      description: "Combine or invert bool checks with AND, OR, or NOT.",
    },
    {
      kind: "value_source",
      group: "Values",
      category: "value_source",
      icon: "value",
      title: "Page Value",
      description:
        "Read a page property, checklist, table, or clock value on the canvas.",
    },
    {
      id: "value_constant",
      kind: "value_source",
      group: "Values",
      category: "value_source",
      icon: "value",
      title: "Constant",
      description:
        "Place a literal text, URL, number, boolean, date, or user value block.",
      preset: {
        value: { kind: "literal", valueType: "string", value: "" },
      },
    },
    {
      id: "value_record",
      kind: "value_source",
      group: "Values",
      category: "value_source",
      icon: "value",
      title: "Object",
      description:
        "Build a structured object value block with typed or wired fields.",
      preset: {
        value: { kind: "record", fields: {} },
      },
    },
    {
      id: "value_clear",
      kind: "value_source",
      group: "Values",
      category: "value_source",
      icon: "value",
      title: "Clear ()",
      description:
        "Output empty () to clear a page property or cell when wired to Set.",
      preset: {
        value: { kind: "clear" },
      },
    },
    {
      kind: "column_aggregate",
      group: "Lists & Tables",
      category: "transform",
      icon: "transform",
      title: "Column Aggregate",
      description:
        "Sum, average, min, max, count, unique, join, sort, first/last, and more (based on column type).",
    },
    {
      kind: "filter_list",
      group: "Lists & Tables",
      category: "transform",
      icon: "transform",
      title: "Filter List",
      description:
        "Keep or discard items in a list inside an expandable sub-canvas.",
    },
    {
      kind: "list_item",
      group: "Lists & Tables",
      category: "transform",
      icon: "transform",
      title: "Get List Item",
      description:
        "Read the first, last, or 0-based indexed item/object from any list.",
    },
    {
      kind: "map_list",
      group: "Lists & Tables",
      category: "transform",
      icon: "transform",
      title: "Map List",
      description:
        "Transform every item in a list inside an expandable sub-canvas.",
    },
    {
      kind: "compose",
      group: "Objects & Composition",
      category: "transform",
      icon: "transform",
      title: "Compose Object",
      description:
        "Drop values into the top input to add named fields and output one object.",
    },
    {
      id: "compose_list",
      kind: "compose",
      group: "Objects & Composition",
      category: "transform",
      icon: "transform",
      title: "Compose List",
      description: "Combine wired values into a single list output.",
      preset: {
        transformConfig: {
          kind: "object_transform",
          source: null,
          itemName: "entry",
          mode: "list",
          fields: [],
        },
      },
    },
    {
      id: "compose_merge",
      kind: "compose",
      group: "Objects & Composition",
      category: "transform",
      icon: "transform",
      title: "Update Object",
      description:
        "Copy an existing object or table row and override specific fields.",
      preset: {
        transformConfig: {
          kind: "object_transform",
          source: null,
          itemName: "entry",
          mode: "merge",
          fields: [],
        },
      },
    },
    {
      kind: "object_transform",
      group: "Objects & Composition",
      category: "transform",
      icon: "transform",
      title: "Unpack Fields",
      description:
        "Expose an output port for each field or column of an object or list.",
    },
    {
      kind: "conditional",
      group: "Math & Branching",
      category: "transform",
      icon: "condition",
      title: "If / Else",
      description: "Return Then when a condition holds, or Else otherwise.",
    },
    {
      kind: "math",
      group: "Math & Branching",
      category: "transform",
      icon: "transform",
      title: "Math",
      description:
        "Add, subtract, multiply, divide, round, floor, ceil, abs, or clamp.",
    },
    {
      kind: "date_calc",
      group: "Text & Dates",
      category: "transform",
      icon: "schedule",
      title: "Date / Time",
      description:
        "Offset a date by days or hours, measure elapsed time, or format.",
    },
    {
      id: "text_template",
      kind: "value_source",
      group: "Text & Dates",
      category: "value_source",
      icon: "text",
      title: "Text Template",
      description:
        "Build formatted text by dropping wired values into a rich-text template.",
      preset: {
        value: {
          kind: "template",
          segments: [{ kind: "text", text: "" }],
          inputs: [],
        },
      },
    },
    {
      kind: "string_op",
      group: "Text & Dates",
      category: "transform",
      icon: "text",
      title: "Text Transform",
      description:
        "Trim whitespace, lowercase, uppercase, or measure text length.",
    },
  ];

  export function buildPaletteOptions(
    graph: FlowGraph,
    opts: {
      parentLoopId?: string;
      afterNodeId?: string;
      values?: ExpressionValues;
      catalog: PluginCatalog | null;
      filterGroups?: readonly FlowPaletteGroup[];
      filterKinds?: readonly AddableNodeKind[];
    },
  ): FlowPaletteOption[] {
    const allowGroup = (group: FlowPaletteGroup): boolean =>
      !opts.filterGroups || opts.filterGroups.includes(group);
    const allowKind = (kind: AddableNodeKind): boolean =>
      !opts.filterKinds || opts.filterKinds.includes(kind);

    const out: FlowPaletteOption[] = [];
    if (allowGroup("Triggers") && allowKind("trigger") && !opts.parentLoopId) {
      const triggerCheck = canAddNodeKind(graph, "trigger", {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      });
      const disabledReason = triggerCheck.allowed ? null : triggerCheck.reason;
      out.push(
        {
          id: "trigger:value",
          kind: "trigger",
          group: "Triggers",
          category: "trigger",
          icon: "trigger",
          title: "Watch a value",
          description:
            "Run when a page property, checklist, or table value changes.",
          disabledReason,
        },
        {
          id: "trigger:schedule",
          kind: "trigger",
          group: "Triggers",
          category: "trigger",
          icon: "schedule",
          title: "Schedule",
          description:
            "Run on a recurring interval, cron schedule, or specific date.",
          disabledReason,
          preset: {
            events: [{ kind: "schedule", schedule: newScheduleBlock() }],
          },
        },
      );
    }

    for (const spec of CATALOG_SPECS) {
      const effectiveGroup: FlowPaletteGroup =
        spec.id === "text_template" &&
        allowGroup("Values") &&
        !allowGroup("Text & Dates")
          ? "Values"
          : spec.group;
      if (!allowGroup(effectiveGroup) || !allowKind(spec.kind)) continue;
      const result = canAddNodeKind(graph, spec.kind, {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      });
      out.push({
        ...spec,
        group: effectiveGroup,
        id: spec.id ?? spec.kind,
        disabledReason: result.allowed ? null : result.reason,
      });
    }
    if (
      allowGroup("Write Page Value") &&
      allowKind("value_source") &&
      !opts.parentLoopId
    ) {
      const valCheck = canAddNodeKind(graph, "value_source", {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      });
      const writableRefs = (opts.values?.values ?? [])
        .filter((v) => v.node === "value")
        .filter((v) => {
          const ref: ValueRef = { kind: "page_value", attrs: { ...v.attrs } };
          return (
            valueRefToRuleTarget(ref, "set", opts.values) !== null ||
            (graph.mode === "rules" &&
              valueRefToRuleTarget(ref, "append", opts.values) !== null)
          );
        })
        .sort((a, b) =>
          exprValueDisplayName(a).localeCompare(exprValueDisplayName(b)),
        );
      if (writableRefs.length > 0) {
        const nameCounts = new Map<string, number>();
        const namePathCounts = new Map<string, number>();
        for (const v of writableRefs) {
          const name = exprValueDisplayName(v);
          const parent = v.path.join(" › ");
          nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
          const key = `${name}\0${parent}`;
          namePathCounts.set(key, (namePathCounts.get(key) ?? 0) + 1);
        }
        for (const v of writableRefs) {
          const ref: ValueRef = { kind: "page_value", attrs: { ...v.attrs } };
          const canSet = valueRefToRuleTarget(ref, "set", opts.values) !== null;
          const canAppend =
            graph.mode === "rules" &&
            valueRefToRuleTarget(ref, "append", opts.values) !== null;
          const name = exprValueDisplayName(v);
          const parent = v.path.join(" › ");
          const needsDisambiguation = (nameCounts.get(name) ?? 0) > 1;
          const needsIdSuffix =
            (namePathCounts.get(`${name}\0${parent}`) ?? 0) > 1;
          const idSuffix =
            v.attrs.column?.slice(-6) ??
            v.attrs.block?.slice(-6) ??
            v.attrs.property?.slice(-6) ??
            v.key?.slice(-6) ??
            "";
          const contextLabel = needsDisambiguation
            ? parent && needsIdSuffix && idSuffix
              ? ` (${parent} · ${idSuffix})`
              : parent
                ? ` (${parent})`
                : idSuffix
                  ? ` (${idSuffix})`
                  : ""
            : "";
          const parentNote = parent ? `From ${parent}. ` : "";
          out.push({
            id: `write-ref:${v.key}`,
            kind: "value_source",
            group: "Write Page Value",
            category: "action",
            icon: canSet ? "set" : "append",
            title: canSet
              ? `Write #${name}${contextLabel}`
              : `Add to #${name}${contextLabel}`,
            description: !canSet
              ? `${parentNote}Append reference gate for #${name} (When, Add item, Then).`
              : canAppend
                ? `${parentNote}Writable reference gate for #${name} (When, Set, Add item, Then).`
                : `${parentNote}Writable reference gate for #${name} (When, Set, Then).`,
            disabledReason: valCheck.allowed ? null : valCheck.reason,
            preset: { ref, connectGate: true },
          });
        }
      } else if (opts.filterGroups?.includes("Write Page Value")) {
        out.push({
          id: "write-ref:empty",
          kind: "value_source",
          group: "Write Page Value",
          category: "action",
          icon: "set",
          title: "Write Page Value",
          description:
            "Add a writable property, checklist, or table column on this page first.",
          disabledReason: "No writable page values on this page yet",
        });
      }
    }
    if (
      allowGroup("Write Page Value") &&
      allowKind("notify") &&
      !opts.parentLoopId &&
      graph.mode === "rules"
    ) {
      const notifyCheck = canAddNodeKind(graph, "notify", {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      });
      out.push({
        id: "action:notify",
        kind: "notify",
        group: "Write Page Value",
        category: "action",
        icon: "bell",
        title: "Send Notification",
        description:
          "Send a notification card (works offline on this device or on server).",
        disabledReason: notifyCheck.allowed ? null : notifyCheck.reason,
        preset: { connectGate: true },
      });
    }
    if (
      allowGroup("Plugin Triggers") &&
      allowKind("trigger") &&
      !opts.parentLoopId
    ) {
      const triggerCheck = canAddNodeKind(graph, "trigger", {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      });
      const triggers = (opts.catalog?.plugins ?? [])
        .flatMap((plugin) =>
          plugin.triggers.map((trigger) => ({ plugin, trigger })),
        )
        .sort(
          (a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.trigger.name.localeCompare(b.trigger.name),
        );
      for (const { plugin, trigger } of triggers) {
        const paramList = trigger.params.map((p) => p.name).join(", ");
        out.push({
          id: `plugin-trigger:${plugin.id}:${trigger.name}`,
          kind: "trigger",
          group: "Plugin Triggers",
          section: pluginSectionTitle(plugin, opts.catalog),
          category: "trigger",
          icon: "plugin",
          title: paramList
            ? `${plugin.name}.${trigger.name}(${paramList})`
            : `${plugin.name}.${trigger.name}`,
          description:
            trigger.about?.trim() ||
            `Trigger when ${plugin.name} emits ${trigger.name}`,
          disabledReason: triggerCheck.allowed ? null : triggerCheck.reason,
          preset: {
            pluginInstallationId: plugin.id,
            triggerName: trigger.name,
          },
        });
      }
    }
    if (allowGroup("Plugin Queries") && allowKind("plugin_query")) {
      const queryCheck = canAddNodeKind(graph, "plugin_query", {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      });
      const queries = (opts.catalog?.plugins ?? [])
        .flatMap((plugin) =>
          plugin.functions
            .filter((fn) => fn.kind === "query")
            .map((fn) => ({ plugin, fn })),
        )
        .sort(
          (a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.fn.name.localeCompare(b.fn.name),
        );
      for (const { plugin, fn } of queries) {
        out.push({
          id: `plugin-query:${plugin.id}:${fn.name}`,
          kind: "plugin_query",
          group: "Plugin Queries",
          section: pluginSectionTitle(plugin, opts.catalog),
          category: "plugin",
          icon: "plugin",
          title: `${plugin.name}.${fn.name}`,
          description:
            fn.about?.trim() ||
            `Query ${plugin.name} → ${flowTypeLabel(fn.returns)}`,
          disabledReason: queryCheck.allowed ? null : queryCheck.reason,
          preset: { pluginInstallationId: plugin.id, functionName: fn.name },
        });
      }
    }
    if (allowGroup("Plugin Calls") && allowKind("call")) {
      const callCheck = canAddNodeKind(graph, "call", {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      });
      const commands = (opts.catalog?.plugins ?? [])
        .flatMap((plugin) =>
          plugin.functions
            .filter((fn) => fn.kind === "command")
            .map((fn) => ({ plugin, fn })),
        )
        .sort(
          (a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.fn.name.localeCompare(b.fn.name),
        );
      for (const { plugin, fn } of commands) {
        out.push({
          id: `plugin-call:${plugin.id}:${fn.name}`,
          kind: "call",
          group: "Plugin Calls",
          section: pluginSectionTitle(plugin, opts.catalog),
          category: "plugin",
          icon: "plugin",
          title: `${plugin.name}.${fn.name}`,
          description:
            fn.about?.trim() ||
            `Run ${plugin.name} command → ${flowTypeLabel(fn.returns)}`,
          disabledReason: callCheck.allowed ? null : callCheck.reason,
          preset: { pluginInstallationId: plugin.id, functionName: fn.name },
        });
      }
    }

    return out;
  }

  function iconForSpliceStep(step: InsertableStep): FlowIconName {
    switch (step.kind) {
      case "value_source":
        return step.preset?.writeOp === "append" ? "append" : "set";
      case "condition":
      case "conditional":
        return "condition";
      case "logic_gate":
        return "gate";
      case "string_op":
        return "text";
      case "date_calc":
        return "schedule";
      case "map_list":
      case "filter_list":
      case "filter_rows":
      case "column_aggregate":
      case "list_item":
      case "object_transform":
      case "compose":
      case "math":
        return "transform";
      case "set":
        return "set";
      case "append":
        return "append";
      case "notify":
        return "bell";
      case "plugin_query":
      case "call":
        return "plugin";
    }
  }

  function iconForDropStep(step: DroppableStep): FlowIconName {
    switch (step.kind) {
      case "trigger":
        return "trigger";
      case "value_source":
        return step.category === "action"
          ? step.connectPortId === "append"
            ? "append"
            : "set"
          : "value";
      case "condition":
      case "conditional":
        return "condition";
      case "logic_gate":
        return "gate";
      case "string_op":
        return "text";
      case "date_calc":
        return "schedule";
      case "map_list":
      case "filter_list":
      case "filter_rows":
      case "column_aggregate":
      case "list_item":
      case "object_transform":
      case "compose":
      case "math":
        return "transform";
      case "set":
        return "set";
      case "append":
        return "append";
      case "notify":
        return "bell";
      case "plugin_query":
      case "call":
        return "plugin";
    }
  }

  function categoryVarForSpliceStep(step: InsertableStep): string {
    return step.category;
  }
</script>

<script lang="ts">
  import { tick } from "svelte";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ReferencePicker from "@/lib/components/properties/ReferencePicker.svelte";
  import {
    buildWritableValuesReferenceModel,
    type WritablePageTarget,
  } from "@/lib/models/automations/automationReferencePicker";
  import {
    filterReferencePickerPrefixGroups,
    filterReferencePickerRows,
    filterReferenceTable,
    initialTableCellPosition,
    referencePickerRowTypes,
    type ReferencePickerPrefixGroup,
    type ReferencePickerPrefixItem,
    type ReferencePickerRow,
    type ReferenceTableCellPosition,
    type ReferenceTableOption,
  } from "@/lib/models/page/referencePicker";
  import { handleReferencePickerSectionKeydown } from "@/lib/models/page/referencePickerKeyboard";
  import FlowIcon from "./FlowIcon.svelte";

  interface Props {
    open: boolean;
    openedByKey?: string | null;
    options: readonly FlowPaletteOption[];
    values?: ExpressionValues;
    graphMode?: FlowGraph["mode"];

    spliceSteps?: readonly InsertableStep[] | null;

    dropSteps?: readonly DroppableStep[] | null;
    anchorRect: {
      left: number;
      top: number;
      bottom: number;
      right: number;
    } | null;

    boundsRect?: {
      left: number;
      top: number;
      bottom: number;
      right: number;
    } | null;
    onselect: (option: FlowPaletteOption) => void;
    onselectstep?: (step: InsertableStep) => void;
    onselectdrop?: (step: DroppableStep) => void;
    onclose: () => void;
  }

  let {
    open,
    openedByKey = null,
    options,
    values,
    graphMode = "rules",
    spliceSteps = null,
    dropSteps = null,
    anchorRect,
    boundsRect = null,
    onselect,
    onselectstep,
    onselectdrop,
    onclose,
  }: Props = $props();

  const uid = $props.id();
  let query = $state("");
  let panel = $state<HTMLDivElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let refPickerComponent = $state<{
    focusSearch: (suppressSlash?: boolean) => boolean;
    isSearchFocused: () => boolean;
  } | null>(null);
  let suppressedOpeningKey = $state<string | null>(null);

  let browseWriteValues = $state(false);
  let refStage = $state<"section" | "table">("section");
  let refSectionQuery = $state("");
  let refSectionType = $state<string | null>(null);
  let refActiveIndex = $state(0);
  let refTableId = $state<string | null>(null);
  let refTableQuery = $state("");
  let refActiveCell = $state<ReferenceTableCellPosition>({ row: 0, col: 0 });

  const isSpliceMode = $derived(spliceSteps !== null);
  const isDropMode = $derived(!isSpliceMode && dropSteps !== null);

  const writeRefOptions = $derived(
    options.filter((opt) => opt.id.startsWith("write-ref:")),
  );
  const nonWriteRefOptions = $derived(
    options.filter((opt) => !opt.id.startsWith("write-ref:")),
  );
  const hasWriteSection = $derived(
    Boolean(values && !isSpliceMode && !isDropMode && writeRefOptions.length > 0),
  );
  const writeDisabledReason = $derived.by((): string | null => {
    const firstConcrete = writeRefOptions.find(
      (opt) => opt.id !== "write-ref:empty",
    );
    if (firstConcrete) return firstConcrete.disabledReason;
    return writeRefOptions[0]?.disabledReason ?? null;
  });
  const isActionOnlyMode = $derived(
    hasWriteSection &&
      nonWriteRefOptions.every(
        (opt) =>
          opt.group === "Write Page Value" || opt.group === "Plugin Calls",
      ),
  );
  const showWriteReferencePicker = $derived(
    isActionOnlyMode || (hasWriteSection && browseWriteValues),
  );

  const writeModel = $derived(
    showWriteReferencePicker && values
      ? buildWritableValuesReferenceModel(values, graphMode, writeDisabledReason)
      : null,
  );
  const notifyOption = $derived(
    isActionOnlyMode
      ? (nonWriteRefOptions.find((opt) => opt.group === "Write Page Value") ??
        null)
      : null,
  );
  const allWriteRows = $derived.by((): ReferencePickerRow[] => {
    const rows = [...(writeModel?.rows ?? [])];
    if (notifyOption) {
      rows.push({
        key: notifyOption.id,
        type: "action",
        name: notifyOption.title,
        value: "Notification",
        section: notifyOption.id,
        property: null,
        depth: 0,
        disabled: Boolean(notifyOption.disabledReason) || undefined,
        disabledReason: notifyOption.disabledReason ?? undefined,
        searchText: `${notifyOption.title} ${notifyOption.description}`,
      });
    }
    return rows;
  });
  const availableWriteTypes = $derived(referencePickerRowTypes(allWriteRows));
  const pluginCallOptions = $derived(
    isActionOnlyMode
      ? nonWriteRefOptions.filter((opt) => opt.group === "Plugin Calls")
      : [],
  );
  const pluginOptionById = $derived(
    new Map(pluginCallOptions.map((opt) => [opt.id, opt])),
  );
  const rawPluginSuffixGroups = $derived.by((): ReferencePickerPrefixGroup[] => {
    if (!isActionOnlyMode || pluginCallOptions.length === 0) return [];
    return groupItemsIntoSections(pluginCallOptions).map((section) => ({
      key: section.key,
      label: section.label,
      items: section.items.map((opt) => ({
        id: opt.id,
        title: opt.title,
        subtitle: opt.description,
        icon: "plugin",
        disabled: Boolean(opt.disabledReason) || undefined,
        disabledReason: opt.disabledReason ?? undefined,
        titleAttr: opt.title,
        searchText: `${opt.title} ${opt.description} ${opt.section ?? ""}`,
      })),
    }));
  });
  const filteredWriteRows = $derived(
    filterReferencePickerRows(
      allWriteRows,
      refSectionQuery,
      writeModel?.tables ?? [],
      refSectionType,
    ),
  );
  const filteredPluginSuffixGroups = $derived(
    refSectionType !== null
      ? []
      : filterReferencePickerPrefixGroups(
          rawPluginSuffixGroups,
          refSectionQuery,
        ),
  );
  const flatPluginSuffixItems = $derived(
    filteredPluginSuffixGroups.flatMap((group) => group.items),
  );
  const activeWriteTable = $derived<ReferenceTableOption | null>(
    refTableId
      ? (writeModel?.tables.find((table) => table.id === refTableId) ?? null)
      : null,
  );
  const canCloseOnEscape = $derived(
    !showWriteReferencePicker ||
      (refStage === "section" &&
        refSectionQuery.trim() === "" &&
        refSectionType === null &&
        !browseWriteValues),
  );

  const displayOptions = $derived.by((): readonly FlowPaletteOption[] => {
    if (!hasWriteSection || isActionOnlyMode) return options;
    const browseOption: FlowPaletteOption = {
      id: "write-ref:browse",
      kind: "value_source",
      group: "Write Page Value",
      category: "action",
      icon: "set",
      title: "Write Page Value",
      description:
        "Pick a property, 2D table cell, checklist, or writable block…",
      disabledReason: writeDisabledReason,
    };
    const out: FlowPaletteOption[] = [];
    let insertedBrowse = false;
    for (const opt of options) {
      if (opt.id.startsWith("write-ref:")) {
        if (!insertedBrowse) {
          out.push(browseOption);
          insertedBrowse = true;
        }
        continue;
      }
      out.push(opt);
    }
    return out;
  });

  const filteredSplice = $derived.by(() => {
    if (!spliceSteps) return [];
    const q = query.trim().toLowerCase();
    if (!q) return spliceSteps;
    return spliceSteps.filter(
      (step) =>
        step.label.toLowerCase().includes(q) ||
        step.detail.toLowerCase().includes(q) ||
        step.kind.toLowerCase().includes(q),
    );
  });

  const filteredDrop = $derived.by(() => {
    if (!dropSteps) return [];
    const q = query.trim().toLowerCase();
    if (!q) return dropSteps;
    return dropSteps.filter(
      (step) =>
        step.title.toLowerCase().includes(q) ||
        step.description.toLowerCase().includes(q) ||
        step.group.toLowerCase().includes(q) ||
        (step.section ?? "").toLowerCase().includes(q) ||
        step.kind.toLowerCase().includes(q),
    );
  });

  const groupedDrop = $derived.by(() => groupItemsIntoSections(filteredDrop));

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return displayOptions;
    return displayOptions.filter(
      (opt) =>
        opt.title.toLowerCase().includes(q) ||
        opt.description.toLowerCase().includes(q) ||
        opt.group.toLowerCase().includes(q) ||
        (opt.section ?? "").toLowerCase().includes(q),
    );
  });

  const grouped = $derived.by(() => groupItemsIntoSections(filtered));

  function resetRefState(): void {
    browseWriteValues = false;
    refStage = "section";
    refSectionQuery = "";
    refSectionType = null;
    refActiveIndex = 0;
    refTableId = null;
    refTableQuery = "";
    refActiveCell = { row: 0, col: 0 };
  }

  $effect(() => {
    if (!open) {
      query = "";
      suppressedOpeningKey = null;
      resetRefState();
      return;
    }
    const openingKey =
      openedByKey && openedByKey.length === 1 ? openedByKey.toLowerCase() : null;
    suppressedOpeningKey = openingKey;
    let frame = 0;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const clearSuppressedKey = () => {
      suppressedOpeningKey = null;
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
    };
    const onWindowKeyUp = (event: KeyboardEvent) => {
      if (
        suppressedOpeningKey !== null &&
        event.key.toLowerCase() === suppressedOpeningKey
      ) {
        clearSuppressedKey();
      }
    };
    if (openingKey && typeof window !== "undefined") {
      window.addEventListener("keyup", onWindowKeyUp, true);
      releaseTimer = setTimeout(clearSuppressedKey, 200);
    }
    void tick().then(() => {
      if (cancelled) return;
      frame = requestAnimationFrame(() => {
        if (cancelled) return;
        if (suppressedOpeningKey !== null) {
          if (query.toLowerCase() === suppressedOpeningKey) {
            query = "";
          }
          if (refSectionQuery.toLowerCase() === suppressedOpeningKey) {
            refSectionQuery = "";
          }
        }
        if (showWriteReferencePicker) {
          refPickerComponent?.focusSearch(false);
        } else {
          searchInput?.focus({ preventScroll: true });
        }
      });
    });
    return () => {
      cancelled = true;
      clearSuppressedKey();
      if (openingKey && typeof window !== "undefined") {
        window.removeEventListener("keyup", onWindowKeyUp, true);
      }
      if (frame) cancelAnimationFrame(frame);
    };
  });

  function optionForWritableTarget(
    target: WritablePageTarget,
  ): FlowPaletteOption {
    const parentNote = target.parentPath ? `From ${target.parentPath}. ` : "";
    return {
      id: `write-ref:${target.key}`,
      kind: "value_source",
      group: "Write Page Value",
      category: "action",
      icon: target.canSet ? "set" : "append",
      title: target.canSet
        ? `Write #${target.label}`
        : `Add to #${target.label}`,
      description: !target.canSet
        ? `${parentNote}Append reference gate for #${target.label} (When, Add item, Then).`
        : target.canAppend
          ? `${parentNote}Writable reference gate for #${target.label} (When, Set, Add item, Then).`
          : `${parentNote}Writable reference gate for #${target.label} (When, Set, Then).`,
      disabledReason: writeDisabledReason,
      preset: { ref: target.ref, connectGate: true },
    };
  }

  function openWriteTable(id: string): void {
    const table = writeModel?.tables.find((entry) => entry.id === id);
    if (!table) return;
    refTableId = table.id;
    refTableQuery = "";
    refActiveCell = initialTableCellPosition(table);
    refStage = "table";
  }

  function backFromWritePicker(): void {
    if (refStage === "table") {
      const prevId = refTableId;
      refStage = "section";
      refTableId = null;
      refTableQuery = "";
      refActiveCell = { row: 0, col: 0 };
      if (prevId) {
        const idx = filteredWriteRows.findIndex((row) => row.tableId === prevId);
        if (idx >= 0) refActiveIndex = idx;
      }
      return;
    }
    if (browseWriteValues) {
      browseWriteValues = false;
      refSectionQuery = "";
      refSectionType = null;
      refActiveIndex = 0;
      void tick().then(() => searchInput?.focus({ preventScroll: true }));
    }
  }

  function handleSelectWriteRow(row: ReferencePickerRow): void {
    if (row.tableId) {
      openWriteTable(row.tableId);
      return;
    }
    if (!row.section) return;
    if (notifyOption && row.section === notifyOption.id) {
      choose(notifyOption);
      return;
    }
    const target =
      refStage === "table"
        ? writeModel?.cellValues.get(row.section)
        : writeModel?.rowValues.get(row.section);
    if (target) choose(optionForWritableTarget(target));
  }

  function handleSelectWholeWriteTable(table: ReferenceTableOption): void {
    const target = writeModel?.wholeTableValues.get(table.id);
    if (target) choose(optionForWritableTarget(target));
  }

  function handleSelectPluginItem(item: ReferencePickerPrefixItem): void {
    const opt = pluginOptionById.get(item.id);
    if (opt) choose(opt);
  }

  function handleWriteKeydown(event: KeyboardEvent): void {
    handleReferencePickerSectionKeydown(
      event,
      {
        stage: refStage,
        sectionQuery: refSectionQuery,
        sectionType: refSectionType,
        tableQuery: refTableQuery,
        activeIndex: refActiveIndex,
        prefixItems: [],
        rows: filteredWriteRows,
        suffixItems: flatPluginSuffixItems,
        activeTable: activeWriteTable,
        activeCell: refActiveCell,
        allowColumnHeaders: false,
        allowRowHeaders: false,
        canGoBackFromSection: browseWriteValues,
        acceptOnTab: false,
      },
      {
        focusSearch: () => refPickerComponent?.focusSearch() ?? false,
        setSectionQuery: (next) => {
          refSectionQuery = next;
          refActiveIndex = 0;
        },
        setSectionType: (next) => {
          refSectionType = next;
          refActiveIndex = 0;
        },
        setTableQuery: (next) => {
          refTableQuery = next;
        },
        setActiveIndex: (next) => {
          refActiveIndex = next;
        },
        setActiveCell: (next) => {
          refActiveCell = next;
        },
        openTable: openWriteTable,
        selectPrefixItem: handleSelectPluginItem,
        selectRow: handleSelectWriteRow,
        selectWholeTable: handleSelectWholeWriteTable,
        backFromTable: backFromWritePicker,
        backFromSection: backFromWritePicker,
        close: () => onclose(),
      },
    );
  }

  function choose(option: FlowPaletteOption): void {
    if (option.disabledReason) return;
    if (option.id === "write-ref:browse") {
      browseWriteValues = true;
      refStage = "section";
      refSectionQuery = "";
      refSectionType = null;
      refActiveIndex = 0;
      void tick().then(() => refPickerComponent?.focusSearch(false));
      return;
    }
    onselect(option);
  }

  function chooseSplice(step: InsertableStep): void {
    onselectstep?.(step);
  }

  function chooseDrop(step: DroppableStep): void {
    if (step.disabledReason) return;
    onselectdrop?.(step);
  }

  function handleSearchBeforeInput(event: InputEvent): void {
    if (
      suppressedOpeningKey !== null &&
      event.data &&
      event.data.toLowerCase() === suppressedOpeningKey
    ) {
      event.preventDefault();
      suppressedOpeningKey = null;
    }
  }

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (suppressedOpeningKey !== null) {
      if (event.key.toLowerCase() === suppressedOpeningKey && event.repeat) {
        event.preventDefault();
        return;
      }
      if (event.key.toLowerCase() !== suppressedOpeningKey) {
        suppressedOpeningKey = null;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.isComposing || event.keyCode === 229) return;
      if (isSpliceMode) {
        const first = filteredSplice[0];
        if (first) chooseSplice(first);
        return;
      }
      if (isDropMode) {
        const firstEnabled = filteredDrop.find((step) => !step.disabledReason);
        if (firstEnabled) chooseDrop(firstEnabled);
        return;
      }
      const firstEnabled = filtered.find((opt) => !opt.disabledReason);
      if (firstEnabled) choose(firstEnabled);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      panel?.querySelector<HTMLButtonElement>(".flow-palette-item")?.focus();
    }
  }

  function handleListKeydown(event: KeyboardEvent): void {
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const buttons = [
      ...(panel?.querySelectorAll<HTMLButtonElement>(".flow-palette-item") ??
        []),
    ];
    if (buttons.length === 0) return;
    const current = buttons.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    if (current === -1) return;
    event.preventDefault();
    if (event.key === "Home") {
      buttons[0]?.focus();
    } else if (event.key === "End") {
      buttons[buttons.length - 1]?.focus();
    } else if (event.key === "ArrowDown") {
      buttons[(current + 1) % buttons.length]?.focus();
    } else if (current === 0) {
      searchInput?.focus();
    } else {
      buttons[current - 1]?.focus();
    }
  }
</script>

{#if open}
  <FloatingMenu
    bind:element={panel}
    class={showWriteReferencePicker
      ? `flow-palette-popover flow-reference-popover${refStage === "table" ? " table-stage" : ""}`
      : "flow-palette-popover"}
    anchorRect={anchorRect
      ? {
          left: anchorRect.left,
          right: anchorRect.right,
          top: anchorRect.top,
          bottom: anchorRect.bottom,
          width: anchorRect.right - anchorRect.left,
          height: anchorRect.bottom - anchorRect.top,
        }
      : null}
    point={anchorRect ? null : { x: 24, y: 80 }}
    bounds={boundsRect
      ? () =>
          new DOMRect(
            boundsRect.left,
            boundsRect.top,
            boundsRect.right - boundsRect.left,
            boundsRect.bottom - boundsRect.top,
          )
      : undefined}
    placement="bottom-start"
    gap={6}
    margin={12}
    mode="dialog"
    initialFocus="none"
    restoreFocus="none"
    closeOnEscape={canCloseOnEscape}
    ariaLabel={isSpliceMode
      ? "Insert step on wire"
      : isDropMode
        ? "Connect new block"
        : "Add step"}
    onclose={() => onclose()}
  >
    {#if showWriteReferencePicker}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="flow-reference-popover-body"
        onpointerdown={(event) => event.stopPropagation()}
      >
        <ReferencePicker
          bind:this={refPickerComponent}
          embedded
          hideBackOnSection={!browseWriteValues}
          autofocus={browseWriteValues || !openedByKey}
          acceptOnTab={false}
          suppressKey={browseWriteValues ? null : suppressedOpeningKey}
          onclearSuppressKey={() => {
            suppressedOpeningKey = null;
          }}
          stage={refStage}
          documents={[]}
          kicker={refStage === "table" ? "Write Page Value" : "Add action"}
          heading="Write Page Value"
          closeLabel="Close step palette"
          backLabel={refStage === "table"
            ? "Back to writable values"
            : "Back to all steps"}
          rows={filteredWriteRows}
          availableTypes={availableWriteTypes}
          sectionSuffixGroups={filteredPluginSuffixGroups}
          sectionGroupLabel="Write Page Value"
          sectionQuery={refSectionQuery}
          sectionType={refSectionType}
          activeTable={activeWriteTable}
          activeCell={refActiveCell}
          tableQuery={refTableQuery}
          activeIndex={refActiveIndex}
          sectionSearchPlaceholder={isActionOnlyMode
            ? "Press / to search actions or writable values…"
            : "Press / to filter writable values…"}
          sectionSearchLabel="Search steps"
          sectionListLabel="Writable page values and actions"
          emptySectionMessage={refSectionQuery.trim()
            ? "No matching steps."
            : "Add a writable property, checklist, or table on this page first."}
          tableSearchPlaceholder="Press / to filter rows or columns…"
          tableSearchLabel="Filter table cells"
          emptyTableMessage="No matching cells"
          onsectionquery={(next) => {
            if (
              suppressedOpeningKey !== null &&
              next.toLowerCase() === suppressedOpeningKey
            ) {
              suppressedOpeningKey = null;
              refSectionQuery = "";
              return;
            }
            refSectionQuery = next;
            refActiveIndex = 0;
          }}
          onsectiontype={(next) => {
            refSectionType = next;
            refActiveIndex = 0;
          }}
          ontablequery={(next) => {
            refTableQuery = next;
            if (activeWriteTable) {
              refActiveCell = initialTableCellPosition(
                filterReferenceTable(activeWriteTable, next),
              );
            }
          }}
          onactive={(index) => {
            refActiveIndex = index;
          }}
          onactiveCell={(pos) => {
            refActiveCell = pos;
          }}
          onselectPrefixItem={handleSelectPluginItem}
          onselectRow={handleSelectWriteRow}
          onselectWholeTable={handleSelectWholeWriteTable}
          onback={backFromWritePicker}
          onclose={onclose}
          onkeydown={handleWriteKeydown}
        />
      </div>
    {:else}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="flow-palette-search"
        onpointerdown={(event) => event.stopPropagation()}
      >
      <Icon name="search" size={14} />
      <input
        type="search"
        bind:this={searchInput}
        bind:value={query}
        placeholder={isSpliceMode
          ? "Filter compatible steps…"
          : isDropMode
            ? "Search blocks to connect…"
            : "Search steps…"}
        aria-label={isSpliceMode
          ? "Filter compatible steps"
          : isDropMode
            ? "Search blocks to connect"
            : "Search steps"}
        autocomplete="off"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        onbeforeinput={handleSearchBeforeInput}
        onkeydown={handleSearchKeydown}
      />
      <button
        type="button"
        class="flow-node-action-btn"
        aria-label="Close step palette"
        onclick={onclose}
      >
        <Icon name="close" size={13} />
      </button>
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-palette-list"
      onpointerdown={(event) => event.stopPropagation()}
      onkeydown={handleListKeydown}
    >
      {#if isSpliceMode}
        {#if filteredSplice.length === 0}
          <p class="muted small" style="margin: 8px 10px;">
            No type-compatible steps can be inserted on this wire.
          </p>
        {:else}
          <div>
            <div class="flow-palette-group-label">Compatible Steps</div>
            <ul class="flow-palette-items">
              {#each filteredSplice as step, stepIdx (step.id)}
                {@const cat = categoryVarForSpliceStep(step)}
                {@const titleId = `${uid}-splice-title-${stepIdx}`}
                {@const descId = `${uid}-splice-desc-${stepIdx}`}
                <li>
                  <button
                    type="button"
                    class="flow-palette-item"
                    data-step-id={step.id}
                    aria-labelledby={titleId}
                    aria-describedby={descId}
                    onclick={() => chooseSplice(step)}
                  >
                    <span
                      class="flow-node-icon"
                      aria-hidden="true"
                      style:--node-accent={`var(--flow-cat-${cat})`}
                      style:--node-accent-bg={`var(--flow-cat-${cat}-bg)`}
                    >
                      <FlowIcon name={iconForSpliceStep(step)} size={15} />
                    </span>
                    <span class="flow-palette-item-body">
                      <span class="flow-palette-item-head">
                        <span
                          id={titleId}
                          class="flow-palette-item-title"
                          title={step.label}
                        >
                          {step.label}
                        </span>
                        {#if step.outputType}
                          <span
                            class="flow-type-badge"
                            title={flowTypeLabel(step.outputType)}
                          >
                            → {compactTypeLabel(step.outputType)}
                          </span>
                        {/if}
                      </span>
                      <span id={descId} class="flow-palette-item-desc">{step.detail}</span>
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      {:else if isDropMode}
        {#if groupedDrop.length === 0}
          <p class="muted small" style="margin: 8px 10px;">
            No compatible blocks to connect.
          </p>
        {:else}
          {#each groupedDrop as section, sectionIdx (section.key)}
            {#if sectionIdx > 0}
              <hr class="flow-palette-separator" aria-hidden="true" />
            {/if}
            <div role="group" aria-label={section.label}>
              <div class="flow-palette-group-label">{section.label}</div>
              <ul class="flow-palette-items">
                {#each section.items as step, stepIdx (step.id)}
                  {@const titleId = `${uid}-drop-title-${sectionIdx}-${stepIdx}`}
                  {@const descId = `${uid}-drop-desc-${sectionIdx}-${stepIdx}`}
                  <li>
                    <button
                      type="button"
                      class="flow-palette-item"
                      data-drop-step-id={step.id}
                      aria-labelledby={titleId}
                      aria-describedby={descId}
                      aria-disabled={step.disabledReason ? "true" : undefined}
                      onclick={() => chooseDrop(step)}
                    >
                      <span
                        class="flow-node-icon"
                        aria-hidden="true"
                        style:--node-accent={`var(--flow-cat-${step.category})`}
                        style:--node-accent-bg={`var(--flow-cat-${step.category}-bg)`}
                      >
                        <FlowIcon name={iconForDropStep(step)} size={15} />
                      </span>
                      <span class="flow-palette-item-body">
                        <span
                          id={titleId}
                          class="flow-palette-item-title"
                          title={step.title}
                        >
                          {step.title}
                        </span>
                        <span id={descId} class="flow-palette-item-desc">
                          {step.disabledReason ?? step.description}
                        </span>
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
            </div>
          {/each}
        {/if}
      {:else if grouped.length === 0}
        <p class="muted small" style="margin: 8px 10px;">No matching steps.</p>
      {:else}
        {#each grouped as section, sectionIdx (section.key)}
          {#if sectionIdx > 0}
            <hr class="flow-palette-separator" aria-hidden="true" />
          {/if}
          <div role="group" aria-label={section.label}>
            <div class="flow-palette-group-label">{section.label}</div>
            <ul class="flow-palette-items">
              {#each section.items as option, itemIdx (option.id)}
                {@const titleId = `${uid}-opt-title-${sectionIdx}-${itemIdx}`}
                {@const descId = `${uid}-opt-desc-${sectionIdx}-${itemIdx}`}
                <li>
                  <button
                    type="button"
                    class="flow-palette-item"
                    data-palette-id={option.id}
                    aria-labelledby={titleId}
                    aria-describedby={descId}
                    aria-disabled={option.disabledReason ? "true" : undefined}
                    onclick={() => choose(option)}
                  >
                    <span
                      class="flow-node-icon"
                      aria-hidden="true"
                      style:--node-accent={`var(--flow-cat-${option.category})`}
                      style:--node-accent-bg={`var(--flow-cat-${option.category}-bg)`}
                    >
                      <FlowIcon name={option.icon} size={15} />
                    </span>
                    <span class="flow-palette-item-body">
                      <span
                        id={titleId}
                        class="flow-palette-item-title"
                        title={option.title}
                      >
                        {option.title}
                      </span>
                      <span id={descId} class="flow-palette-item-desc">
                        {option.disabledReason ?? option.description}
                      </span>
                    </span>
                    {#if option.id === "write-ref:browse"}
                      <span class="flow-palette-drill" aria-hidden="true">
                        <Icon name="chevron-right" size={13} />
                      </span>
                    {/if}
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/each}
      {/if}
    </div>
    {/if}
  </FloatingMenu>
{/if}
