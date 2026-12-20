<script lang="ts">
  import { tick } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import type { DslType } from "@/lib/models/automations/automations";
  import {
    compactTypeLabel,
    flowTypeLabel,
    recordShapeOf,
    type SlotValue,
  } from "@/lib/models/automations/flowGraph";
  import { isImeEnter } from "@/lib/utils/keyboard";
  import FlowObjectFieldsEditor from "./FlowObjectFieldsEditor.svelte";
  import FlowRefText from "./FlowRefText.svelte";
  import {
    isInvalidNumericLiteral,
    parseNumericLiteralInput,
  } from "./numericLiteralInput";

  export type ObjectFieldKind =
    | "string"
    | "url"
    | "integer"
    | "float"
    | "boolean"
    | "date"
    | "user"
    | "record";

  export interface WiredObjectField {
    edgeId: string;
    fromNodeId: string;
    label: string;
    type: DslType;
  }

  interface Props {
    fields: Record<string, SlotValue>;
    fieldKeys?: readonly string[];
    recordType?: DslType;
    lockedKeys?: ReadonlySet<string>;
    depth?: number;
    disabled?: boolean;
    personOptions: Array<{ value: string; label: string }>;
    wiredField?: (
      key: string,
    ) => WiredObjectField | readonly WiredObjectField[] | null;
    onchange: (
      nextFields: Record<string, SlotValue>,
      unlockSchema?: boolean,
    ) => void;
    onselectnode?: (nodeId: string) => void;
    ondisconnect?: (edgeId: string) => void;
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void;
  }

  let {
    fields,
    fieldKeys,
    recordType,
    lockedKeys = new Set<string>(),
    depth = 0,
    disabled = false,
    personOptions,
    wiredField,
    onchange,
    onselectnode,
    ondisconnect,
    onrequestvalue,
  }: Props = $props();

  const uid = $props.id();
  const MAX_NESTING_DEPTH = 3;

  const keys = $derived(fieldKeys ?? Object.keys(fields));
  const canModifyShape = $derived(!disabled && lockedKeys.size === 0);

  const fieldKindOptions = $derived([
    { value: "string", label: "string" },
    { value: "url", label: "url" },
    { value: "integer", label: "int" },
    { value: "float", label: "float" },
    { value: "boolean", label: "bool" },
    { value: "date", label: "date" },
    { value: "user", label: "user" },
    ...(depth < MAX_NESTING_DEPTH
      ? [{ value: "record", label: "object" }]
      : []),
  ]);

  let root = $state<HTMLDivElement | null>(null);
  let newKeyInput = $state<HTMLInputElement | null>(null);
  let newKey = $state("");
  let newKind = $state<ObjectFieldKind>("string");
  let error = $state("");
  let invalidField = $state<string | null>(null);
  let pendingFocusKey = $state<string | null>(null);
  let lastRename: { input: HTMLInputElement; raw: string } | null = null;

  $effect.pre(() => {
    void fields;
    lastRename = null;
  });
  let nextRowId = 0;
  const rowIds = new Map<string, number>();
  function rowId(key: string): number {
    let id = rowIds.get(key);
    if (id === undefined) {
      id = nextRowId++;
      rowIds.set(key, id);
    }
    return id;
  }

  $effect(() => {
    const key = pendingFocusKey;
    if (key === null || !Object.hasOwn(fields, key)) return;
    pendingFocusKey = null;
    void tick().then(() => {
      const active = document.activeElement;
      if (active !== newKeyInput && active !== document.body) return;
      const added = [...(root?.children ?? [])].find(
        (child) => (child as HTMLElement).dataset.fieldKey === key,
      );
      added
        ?.querySelector<HTMLElement>(
          ".flow-object-field-value input, .flow-object-field-value select, .flow-object-field-value button",
        )
        ?.focus();
    });
  });

  function clearError(): void {
    error = "";
    invalidField = null;
  }

  function defaultSlotForKind(kind: ObjectFieldKind): SlotValue {
    switch (kind) {
      case "url":
        return { kind: "literal", valueType: "url", value: "" };
      case "integer":
        return { kind: "literal", valueType: "integer", value: 0 };
      case "float":
        return { kind: "literal", valueType: "float", value: 0 };
      case "boolean":
        return { kind: "literal", valueType: "boolean", value: false };
      case "date":
        return { kind: "literal", valueType: "date", value: "" };
      case "user":
        return { kind: "literal", valueType: "user", value: "" };
      case "record":
        return { kind: "record", fields: {} };
      default:
        return { kind: "literal", valueType: "string", value: "" };
    }
  }

  function convertSlotToKind(
    slot: SlotValue,
    kind: ObjectFieldKind,
  ): SlotValue {
    if (kind === "record") {
      return slot.kind === "record" ? slot : { kind: "record", fields: {} };
    }
    if (slot.kind === "literal") {
      if (slot.valueType === kind) return slot;
      if (kind === "string" || kind === "url") {
        return { kind: "literal", valueType: kind, value: String(slot.value) };
      }
      if (kind === "integer") {
        const parsed =
          typeof slot.value === "number"
            ? Math.trunc(slot.value)
            : Number.parseInt(String(slot.value), 10);
        return {
          kind: "literal",
          valueType: "integer",
          value: Number.isFinite(parsed) ? parsed : 0,
        };
      }
      if (kind === "float") {
        const parsed =
          typeof slot.value === "number"
            ? slot.value
            : Number.parseFloat(String(slot.value));
        return {
          kind: "literal",
          valueType: "float",
          value: Number.isFinite(parsed) ? parsed : 0,
        };
      }
      if (kind === "boolean") {
        const val =
          typeof slot.value === "boolean"
            ? slot.value
            : String(slot.value).trim().toLowerCase() === "true";
        return { kind: "literal", valueType: "boolean", value: val };
      }
    }
    return defaultSlotForKind(kind);
  }

  function effectiveFieldKind(
    slot: SlotValue,
    expectedField?: DslType,
  ): ObjectFieldKind {
    if (expectedField) {
      if (expectedField.type === "url") return "url";
      if (expectedField.type === "integer") return "integer";
      if (expectedField.type === "float") return "float";
      if (expectedField.type === "boolean") return "boolean";
      if (expectedField.type === "time") return "date";
      if (expectedField.type === "user") return "user";
      if (
        expectedField.type === "record" ||
        expectedField.type === "coordinates" ||
        expectedField.type === "dict"
      ) {
        return "record";
      }
      return "string";
    }
    if (slot.kind === "record") return "record";
    if (slot.kind === "literal") {
      return slot.valueType === "group" ? "string" : slot.valueType;
    }
    return "string";
  }

  function fieldKeyProblem(raw: string, currentKey?: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return "Enter a field name";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      return "Field names must start with a letter or _ and use letters, numbers, or _";
    }
    if (trimmed !== currentKey && Object.hasOwn(fields, trimmed)) {
      return `Field "${trimmed}" already exists`;
    }
    return null;
  }

  function updateField(key: string, nextSlot: SlotValue): void {
    onchange({ ...fields, [key]: nextSlot }, false);
  }

  function removeField(key: string): void {
    clearError();
    newKeyInput?.focus();
    const next: Record<string, SlotValue> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (k !== key) next[k] = v;
    }
    rowIds.delete(key);
    onchange(next, true);
  }

  function commitKey(oldKey: string, input: HTMLInputElement): boolean {
    if (lastRename?.input === input && lastRename.raw === input.value) {
      return true;
    }
    const nextKey = input.value.trim();
    if (nextKey === oldKey) {
      input.value = oldKey;
      if (invalidField === `key-${oldKey}`) clearError();
      return true;
    }
    const problem = fieldKeyProblem(nextKey, oldKey);
    if (problem) {
      error = problem;
      invalidField = `key-${oldKey}`;
      return false;
    }
    if (invalidField === `key-${oldKey}`) clearError();
    lastRename = { input, raw: input.value };
    const id = rowIds.get(oldKey);
    rowIds.delete(oldKey);
    if (id !== undefined) rowIds.set(nextKey, id);
    const nextFields: Record<string, SlotValue> = {};
    for (const [k, v] of Object.entries(fields)) {
      nextFields[k === oldKey ? nextKey : k] = v;
    }
    onchange(nextFields, true);
    return true;
  }

  function handleKeyKeydown(event: KeyboardEvent, key: string): void {
    const input = event.currentTarget as HTMLInputElement;
    if (event.key === "Escape") {
      input.value = key;
      if (invalidField === `key-${key}`) clearError();
      return;
    }
    if (event.key !== "Enter" || isImeEnter(event)) return;
    event.preventDefault();
    if (!commitKey(key, input)) return;
    input
      .closest(".flow-object-field-card")
      ?.querySelector<HTMLElement>(
        ".flow-object-field-value input, .flow-object-field-value select, .flow-object-field-value button",
      )
      ?.focus();
  }

  function addField(): void {
    const key = newKey.trim();
    if (!key) return;
    const problem = fieldKeyProblem(key);
    if (problem) {
      error = problem;
      invalidField = "new-key";
      return;
    }
    clearError();
    newKeyInput?.focus();
    onchange({ ...fields, [key]: defaultSlotForKind(newKind) }, true);
    newKey = "";
    pendingFocusKey = key;
  }
</script>

<div
  class="flow-object-fields"
  class:nested={depth > 0}
  role="group"
  aria-label={depth > 0 ? "Nested object fields" : "Object fields"}
  bind:this={root}
>
  {#each keys as key (rowId(key))}
    {@const rawWired = depth === 0 ? (wiredField?.(key) ?? null) : null}
    {@const wiredList = Array.isArray(rawWired)
      ? rawWired
      : rawWired
        ? [rawWired]
        : []}
    {@const expectedField =
      recordType?.type === "record" ? recordType.fields[key] : undefined}
    {@const fieldAllowsMultiple = Boolean(
      depth === 0 &&
        expectedField?.type === "list" &&
        expectedField.item &&
        expectedField.item.type !== "any",
    )}
    {@const slot = fields[key] ?? { kind: "empty" }}
    {@const fieldLocked = lockedKeys.has(key)}
    {@const fieldKind = effectiveFieldKind(slot, expectedField)}
    <div class="flow-object-field-card" data-field-key={key}>
      <div class="flow-object-field-head">
        {#if fieldLocked || disabled}
          <strong class="flow-object-field-key-static">{key}</strong>
        {:else}
          <label for={`${uid}-key-${key}`} class="visually-hidden">
            Field name
          </label>
          <input
            id={`${uid}-key-${key}`}
            type="text"
            class="flow-object-field-key"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            value={key}
            aria-label={`Field name ${key}`}
            aria-invalid={invalidField === `key-${key}` ? "true" : undefined}
            onblur={(e) => commitKey(key, e.currentTarget)}
            onkeydown={(e) => handleKeyKeydown(e, key)}
          />
        {/if}

        {#if expectedField}
          <span class="flow-type-badge" title={flowTypeLabel(expectedField)}>
            {compactTypeLabel(expectedField)}
          </span>
        {:else if wiredList.length === 0 && !disabled}
          <span class="flow-object-field-type">
            <Select
              ariaLabel={`Type of ${key}`}
              value={fieldKind}
              options={fieldKindOptions}
              onchange={(v) =>
                updateField(key, convertSlotToKind(slot, v as ObjectFieldKind))}
            />
          </span>
        {/if}

        {#if !disabled && !fieldLocked}
          <button
            type="button"
            class="flow-node-action-btn danger"
            aria-label={`Remove field ${key}`}
            title={`Remove field ${key}`}
            onclick={() => removeField(key)}
          >
            <Icon name="trash" size={12} />
          </button>
        {/if}
      </div>

      {#if wiredList.length > 0}
        {#each wiredList as wired (wired.edgeId)}
          <div class="flow-wired-pill-row">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wired.fromNodeId)}
            >
              <FlowRefText text={wired.label} />
              {#if wired.type.type !== "any"}
                <span class="flow-type-badge" title={flowTypeLabel(wired.type)}>
                  {compactTypeLabel(wired.type)}
                </span>
              {/if}
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wired.label} from ${key}`}
                title="Disconnect"
                onclick={() => ondisconnect(wired.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        {/each}
        {#if fieldAllowsMultiple && !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              aria-label={`Add another value to ${key}`}
              onclick={(event) =>
                onrequestvalue(`field:${key}`, event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Add another
            </button>
          </div>
        {/if}
      {:else}
        <div class="flow-object-field-value">
          {#if fieldKind === "boolean"}
            <div class="flow-checkbox-inline">
              <input
                id={`${uid}-val-${key}`}
                type="checkbox"
                class="property-boolean"
                {disabled}
                checked={slot.kind === "literal" ? Boolean(slot.value) : false}
                onchange={(e) =>
                  updateField(key, {
                    kind: "literal",
                    valueType: "boolean",
                    value: e.currentTarget.checked,
                  })}
              />
              <label for={`${uid}-val-${key}`}>
                {key} is true
              </label>
            </div>
          {:else if fieldKind === "date"}
            <label for={`${uid}-val-${key}`} class="visually-hidden">
              {key} date
            </label>
            <input
              id={`${uid}-val-${key}`}
              type="date"
              {disabled}
              value={slot.kind === "literal" ? String(slot.value) : ""}
              oninput={(e) =>
                updateField(key, {
                  kind: "literal",
                  valueType: "date",
                  value: e.currentTarget.value,
                })}
            />
          {:else if fieldKind === "user"}
            <label for={`${uid}-val-${key}`} class="visually-hidden">
              {key} user
            </label>
            <Select
              id={`${uid}-val-${key}`}
              ariaLabel={`${key} user`}
              {disabled}
              value={slot.kind === "literal" ? String(slot.value) : ""}
              options={personOptions}
              onchange={(v) =>
                updateField(key, {
                  kind: "literal",
                  valueType: "user",
                  value: v,
                })}
            />
          {:else if fieldKind === "record"}
            {@const nestedFields = slot.kind === "record" ? slot.fields : {}}
            {@const nestedRecordType =
              recordShapeOf(expectedField) ?? undefined}
            {@const nestedLockedKeys = nestedRecordType
              ? new Set(Object.keys(nestedRecordType.fields))
              : new Set<string>()}
            <FlowObjectFieldsEditor
              fields={nestedFields}
              recordType={nestedRecordType}
              lockedKeys={nestedLockedKeys}
              depth={depth + 1}
              {disabled}
              {personOptions}
              onchange={(nextNested) =>
                updateField(key, { kind: "record", fields: nextNested })}
            />
          {:else}
            <label for={`${uid}-val-${key}`} class="visually-hidden">
              {key} value
            </label>
            <input
              id={`${uid}-val-${key}`}
              type={fieldKind === "integer" || fieldKind === "float"
                ? "number"
                : fieldKind === "url"
                  ? "url"
                  : "text"}
              step={fieldKind === "float"
                ? "any"
                : fieldKind === "integer"
                  ? "1"
                  : undefined}
              inputmode={fieldKind === "float"
                ? "decimal"
                : fieldKind === "integer"
                  ? "numeric"
                  : fieldKind === "url"
                    ? "url"
                    : undefined}
              aria-invalid={(fieldKind === "integer" ||
                fieldKind === "float") &&
              slot.kind === "literal" &&
              isInvalidNumericLiteral(slot.value, fieldKind)
                ? "true"
                : undefined}
              {disabled}
              placeholder={fieldKind === "url"
                ? "https://example.com"
                : `Value for ${key}…`}
              value={slot.kind === "literal" ? String(slot.value) : ""}
              oninput={(e) => {
                const raw = e.currentTarget.value;
                if (fieldKind === "integer" || fieldKind === "float") {
                  updateField(key, {
                    kind: "literal",
                    valueType: fieldKind,
                    value: parseNumericLiteralInput(raw, fieldKind),
                  });
                } else if (fieldKind === "url") {
                  updateField(key, {
                    kind: "literal",
                    valueType: "url",
                    value: raw,
                  });
                } else {
                  updateField(key, {
                    kind: "literal",
                    valueType: "string",
                    value: raw,
                  });
                }
              }}
            />
          {/if}
        </div>
        {#if depth === 0 && !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              aria-label={`Connect a value to ${key}`}
              onclick={(event) =>
                onrequestvalue(`field:${key}`, event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect a value
            </button>
          </div>
        {/if}
      {/if}
    </div>
  {/each}

  {#if canModifyShape}
    <div class="flow-object-field-draft">
      <label for={`${uid}-new-key`} class="visually-hidden">
        New field name
      </label>
      <input
        id={`${uid}-new-key`}
        type="text"
        class="flow-object-field-key"
        bind:this={newKeyInput}
        bind:value={newKey}
        placeholder="New field name"
        aria-label="New field name"
        aria-invalid={invalidField === "new-key" ? "true" : undefined}
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        enterkeyhint="next"
        oninput={() => {
          if (invalidField === "new-key") clearError();
        }}
        onkeydown={(e) => {
          if (e.key !== "Enter" || isImeEnter(e)) return;
          e.preventDefault();
          addField();
        }}
      />
      <span class="flow-object-field-type">
        <Select
          ariaLabel="New field type"
          value={newKind}
          options={fieldKindOptions}
          onchange={(v) => (newKind = v as ObjectFieldKind)}
        />
      </span>
      <button
        type="button"
        class="secondary small"
        aria-label="Add field"
        title="Add field"
        disabled={newKey.trim() === ""}
        onclick={addField}
      >
        <Icon name="plus" size={12} />
      </button>
    </div>
  {/if}

  {#if error}
    <p class="error small" role="alert" style="margin: 0;">{error}</p>
  {/if}
</div>
