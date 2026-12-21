<script lang="ts">
  import { tick, type ComponentProps } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import PropertyValueDisplay from "./PropertyValueDisplay.svelte";
  import PropertyValueEditor from "./PropertyValueEditor.svelte";
  import ColorField from "@/lib/components/forms/ColorField.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import type { DocumentId, UserId } from "@/lib/models/ids";
  import { WORKSPACE_FOLDER_KEY } from "@/lib/models/ids";
  import {
    newPropertyProblem,
    PROPERTY_TYPE_OPTIONS,
    propertyEntry,
    propertyRowLabels,
    propertyTypeLabel,
    type NewPropertyProblem,
    type PropertyType,
  } from "@/lib/models/page/properties";
  import type { EffectivePropertySchemaEntry } from "@/lib/models/types";
  import { formatSchemaEntryType } from "@/lib/models/workspace/propertySchemas";
  import type { ReferenceTargetDetails } from "@/lib/models/page/referencePicker";
  import { isImeEnter } from "@/lib/utils/keyboard";

  interface PanelProperty {
    key: string;
    name: string;
    displayName?: string;
    value: unknown;

    unnamed?: boolean;
    projected?: boolean;
    locked?: boolean;
    lockTitle?: string;
    typeLabel?: string;
    enumOptions?: readonly string[];
    editable?: boolean;
  }

  const PROPERTY_TYPE_RESERVE = PROPERTY_TYPE_OPTIONS.reduce(
    (widest, option) =>
      option.label.length > widest.length ? option.label : widest,
    "",
  );
  const NEW_PROPERTY_PLACEHOLDERS: Partial<Record<PropertyType, string>> = {
    string: "Value",
    url: "https://…",
    integer: "0",
    float: "0.0",
    coordinates: "lat, lng",
  };

  interface Props {
    properties: PanelProperty[];
    schemaByName?: ReadonlyMap<string, EffectivePropertySchemaEntry>;
    folderNameByKey?: (key: string) => string | null;
    pageCanWrite: boolean;
    propertiesOpen: boolean;
    editingProperty: string | null;
    propertyNameDraft: string;
    newPropertyName: string;
    newPropertyType: PropertyType;
    newPropertyValue: string;
    newPropertyReference: unknown;
    linkOptions: ComponentProps<typeof PropertyValueEditor>["documents"];
    propertyUserOptions: Array<{
      id: UserId;
      username: string;
      deleted_at?: string | null;
    }>;
    propertyDocumentOptions: ComponentProps<
      typeof PropertyValueDisplay
    >["documents"];
    referenceValues: ComponentProps<
      typeof PropertyValueDisplay
    >["referenceValues"];
    referenceAccess?: ComponentProps<
      typeof PropertyValueDisplay
    >["referenceAccess"];
    onOpenDocument: ComponentProps<
      typeof PropertyValueDisplay
    >["onOpenDocument"];
    onOpenUser: ComponentProps<typeof PropertyValueDisplay>["onOpenUser"];
    loadReferenceTarget: (id: DocumentId) => Promise<ReferenceTargetDetails>;
    toggleProperties: () => void;
    beginPropertyRowEdit: (event: MouseEvent, key: string) => void;
    handlePropertyRowFocusOut: (event: FocusEvent, key: string) => void;
    finishPropertyEdit: () => void;
    renamePageProperty: (
      key: string,
      rawName: string,
      keepEditing: boolean,
    ) => Promise<void>;
    changePropertyType: (key: string, type: PropertyType) => Promise<void>;

    savePropertyValue: (key: string, value: unknown) => Promise<boolean>;
    confirmRemovePageProperty: (key: string) => void;
    startPropertyEdit: (key: string, focusName?: boolean) => Promise<void>;
    addPageProperty: (options?: {
      suppressValidationNotice?: boolean;
    }) => Promise<void>;

    linkPreviewPending?: (key: string) => boolean;

    onarrow?: (from: HTMLElement, direction: -1 | 1) => boolean;
  }

  let {
    properties,
    schemaByName,
    folderNameByKey,
    pageCanWrite,
    propertiesOpen,
    editingProperty,
    propertyNameDraft = $bindable(),
    newPropertyName = $bindable(),
    newPropertyType = $bindable(),
    newPropertyValue = $bindable(),
    newPropertyReference = $bindable(),
    linkOptions,
    propertyUserOptions,
    propertyDocumentOptions,
    referenceValues,
    referenceAccess,
    onOpenDocument,
    onOpenUser,
    loadReferenceTarget,
    toggleProperties,
    beginPropertyRowEdit,
    handlePropertyRowFocusOut,
    finishPropertyEdit,
    renamePageProperty,
    changePropertyType,
    savePropertyValue,
    confirmRemovePageProperty,
    startPropertyEdit,
    addPageProperty,
    linkPreviewPending,
    onarrow,
  }: Props = $props();

  const rowLabels = $derived(propertyRowLabels(properties));

  function schemaSourceLabel(entry: EffectivePropertySchemaEntry): string {
    if (entry.structural) return "Workspace (structural)";
    if (entry.source_folder_key === WORKSPACE_FOLDER_KEY) {
      return folderNameByKey?.(WORKSPACE_FOLDER_KEY) ?? "Workspace";
    }
    return folderNameByKey?.(entry.source_folder_key) ?? entry.source_folder_key;
  }

  let section = $state<HTMLElement | null>(null);
  let newNameInput = $state<HTMLInputElement | null>(null);
  let draftProblem = $state<NewPropertyProblem | null>(null);
  let invalidValueField: HTMLElement | null = null;

  async function addDraftProperty(viaKeyboard: boolean): Promise<void> {
    draftProblem = newPropertyProblem(
      newPropertyName,
      newPropertyType,
      newPropertyValue,
      properties
        .filter((property) => !property.projected)
        .map((property) => property.name),
    );
    await addPageProperty(
      draftProblem ? { suppressValidationNotice: true } : undefined,
    );
    if (viaKeyboard && newPropertyName === "") newNameInput?.focus();
  }

  const NEW_PROPERTY_POPUP_SELECTOR =
    ".floating-menu, .color-picker-popover, .reference-picker, [popover]:popover-open";

  function isInsideNewPropertyPopup(node: Node | null): boolean {
    if (!node) return false;
    const el = node instanceof Element ? node : node.parentElement;
    return Boolean(el?.closest(NEW_PROPERTY_POPUP_SELECTOR));
  }

  function handleNewPropertyFocusOut(event: FocusEvent): void {
    const row = event.currentTarget as HTMLElement;
    const related = event.relatedTarget as Node | null;
    if (related !== null) {
      if (
        !row.contains(related) &&
        !isInsideNewPropertyPopup(related) &&
        newPropertyName.trim() !== ""
      ) {
        void addDraftProperty(false);
      }
      return;
    }
    setTimeout(() => {
      if (!row.isConnected || newPropertyName.trim() === "") return;
      const active = document.activeElement;
      if (
        active instanceof Node &&
        (row.contains(active) || isInsideNewPropertyPopup(active))
      ) {
        return;
      }
      if (
        row.querySelector(".reference-picker") ||
        document.querySelector(
          ".color-picker-popover, .floating-menu[popover]:popover-open, .reference-picker",
        )
      ) {
        return;
      }
      void addDraftProperty(false);
    }, 0);
  }

  function propertyRow(key: string): HTMLElement | undefined {
    return [
      ...(section?.querySelectorAll<HTMLElement>("tr[data-property-row]") ??
        []),
    ].find((row) => row.dataset.propertyRow === key);
  }

  async function closePropertyEdit(key: string): Promise<void> {
    invalidValueField = null;
    finishPropertyEdit();
    await tick();
    propertyRow(key)?.querySelector<HTMLElement>(".property-row-edit")?.focus();
  }

  function handleRowFocusOut(event: FocusEvent, key: string): void {
    const row = event.currentTarget as HTMLElement;
    const related = event.relatedTarget as Node | null;
    const field = invalidValueField;
    if (field && !(related !== null && row.contains(related))) {
      if (field.isConnected && field.getAttribute("aria-invalid") === "true") {
        return;
      }
      invalidValueField = null;
    }
    handlePropertyRowFocusOut(event, key);
  }

  function arrowDirection(event: KeyboardEvent): -1 | 1 | null {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return null;
    }
    if (event.key === "ArrowUp") return -1;
    if (event.key === "ArrowDown") return 1;
    return null;
  }

  function leaveNewRow(event: KeyboardEvent): void {
    const direction = arrowDirection(event);
    if (direction === null) return;
    const field = event.currentTarget as HTMLInputElement;
    if (field.type === "text" && field.selectionStart !== field.selectionEnd) {
      return;
    }
    if (onarrow?.(field, direction)) {
      event.preventDefault();
    }
  }

  function handleRowKeydown(
    event: KeyboardEvent,
    key: string,
    rowCanEdit: boolean,
  ): void {
    if (editingProperty === key && event.key === "Escape") {
      event.preventDefault();
      void closePropertyEdit(key);
      return;
    }
    const row = event.currentTarget as HTMLElement;
    const target = event.target;
    const onRow = target === row;
    const onEditControl =
      target instanceof Element &&
      target.matches(".property-row-edit") &&
      row.contains(target);
    if (!onRow && !onEditControl) return;
    const direction = arrowDirection(event);
    if (direction !== null) {
      if (onarrow?.(row, direction)) event.preventDefault();
      return;
    }
    if (
      onRow &&
      event.key === "Enter" &&
      !event.repeat &&
      !event.isComposing &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      rowCanEdit &&
      editingProperty !== key
    ) {
      event.preventDefault();
      void startPropertyEdit(key);
    }
  }
</script>

<section
  bind:this={section}
  class="page-properties"
  class:collapsed={!propertiesOpen}
  data-focus-key="properties"
  aria-label="Page properties"
>
  <h2>
    <button
      type="button"
      class="page-properties-toggle"
      aria-expanded={propertiesOpen}
      aria-controls="page-properties-table"
      onclick={() => toggleProperties()}
    >
      <Icon name="chevron-right" class="properties-chevron" />
      <span>Properties</span>
    </button>
  </h2>
  {#if propertiesOpen}
    <table id="page-properties-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Type</th>
          <th>Value</th>
          <th aria-label="Actions"></th>
        </tr>
      </thead>
      <tbody>
        {#each properties as property (property.key)}
          {@const { key, name, value, unnamed } = property}
          {@const entry = propertyEntry(value)}
          {@const label = property.displayName ?? rowLabels.get(key) ?? name}
          {@const enforced = property.projected
            ? undefined
            : schemaByName?.get(name)}
          {@const locked = property.locked === true || enforced !== undefined}
          {@const rowCanEdit = property.editable ?? pageCanWrite}
          {@const lockTitle =
            property.lockTitle ??
            (enforced ? `Enforced by ${schemaSourceLabel(enforced)}` : undefined)}
          {@const lockedTypeLabel =
            property.typeLabel ??
            (enforced ? formatSchemaEntryType(enforced) : null)}
          {@const rowEnumOptions =
            property.enumOptions ?? enforced?.options ?? undefined}
          <tr
            data-property-row={key}
            data-property-stop
            tabindex="-1"
            aria-keyshortcuts={rowCanEdit && editingProperty !== key
              ? "Enter"
              : undefined}
            class:property-editing={editingProperty === key}
            class:property-row-editable={rowCanEdit &&
              editingProperty !== key}
            class:property-row-locked={locked}
            onclick={(event) => beginPropertyRowEdit(event, key)}
            onfocusout={(event) => handleRowFocusOut(event, key)}
            onkeydown={(event) => handleRowKeydown(event, key, rowCanEdit)}
          >
            <td data-property-name-cell>
              {#if editingProperty === key && rowCanEdit && !locked}
                <input
                  class="property-name-input"
                  data-property-name-input={key}
                  bind:value={propertyNameDraft}
                  size={Math.max(1, name.length)}
                  aria-label={`Property name ${label}`}
                  onfocusout={(event) => {
                    const related = event.relatedTarget as HTMLElement | null;
                    const keepEditing =
                      related !== null &&
                      event.currentTarget.closest("tr")?.contains(related) ===
                        true;
                    void renamePageProperty(
                      key,
                      event.currentTarget.value,
                      keepEditing,
                    );
                  }}
                  onkeydown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (isImeEnter(event)) return;
                      void renamePageProperty(
                        key,
                        event.currentTarget.value,
                        true,
                      );
                    } else if (event.key === "Escape") {
                      event.currentTarget.value = name;
                      propertyNameDraft = name;
                    }
                  }}
                />
              {:else}
                {#if unnamed}
                  <span class="property-unnamed muted">{label}</span>
                {:else if locked}
                  <span class="property-name-locked" title={lockTitle}>
                    <code title={label}>{label}</code>
                    <span class="property-schema-lock" aria-label={lockTitle}>
                      <Icon name="lock" size={11} />
                    </span>
                  </span>
                {:else}
                  <code title={label}>{label}</code>
                {/if}
              {/if}
            </td>
            <td>
              <span class="property-type-cell">
                <span class="property-type-reserve" aria-hidden="true">
                  {PROPERTY_TYPE_RESERVE}
                </span>
                {#if editingProperty === key && rowCanEdit && !locked}
                  <Select
                    ariaLabel={`Type of ${label}`}
                    value={entry.type}
                    options={PROPERTY_TYPE_OPTIONS}
                    onchange={(value) =>
                      void changePropertyType(key, value as PropertyType)}
                  />
                {:else if lockedTypeLabel}
                  <span
                    class="property-type-label property-type-locked"
                    title={lockedTypeLabel}
                  >
                    {lockedTypeLabel}
                  </span>
                {:else}
                  {@const typeLabel = propertyTypeLabel(entry.type)}
                  <span class="property-type-label" title={typeLabel}>
                    {typeLabel}
                  </span>
                {/if}
              </span>
            </td>
            <td class="property-value-cell">
              {#if editingProperty === key && rowCanEdit}
                <div class="property-editor-shell" data-property-editor={key}>
                  <PropertyValueEditor
                    {value}
                    documents={linkOptions}
                    users={propertyUserOptions}
                    readOnly={!rowCanEdit}
                    showType={false}
                    lockedItemType={enforced?.type === "list"}
                    enumOptions={rowEnumOptions}
                    commitInPlace
                    linkDisplayToggle
                    ondone={() => void closePropertyEdit(key)}
                    oninvalid={(field) => (invalidValueField = field)}
                    loadReferenceTarget={(id) =>
                      loadReferenceTarget(id as DocumentId)}
                    onchange={(next) => {
                      invalidValueField = null;
                      void savePropertyValue(key, next);
                    }}
                  />
                </div>
              {:else}
                <PropertyValueDisplay
                  {value}
                  documents={propertyDocumentOptions}
                  users={propertyUserOptions}
                  {referenceValues}
                  {referenceAccess}
                  {onOpenDocument}
                  {onOpenUser}
                  booleanLabel={label}
                  linkLoading={linkPreviewPending?.(key) ?? false}
                  onToggleBoolean={rowCanEdit
                    ? (next) =>
                        void savePropertyValue(key, {
                          type: "boolean",
                          value: next,
                        })
                    : undefined}
                />
              {/if}
            </td>
            <td>
              {#if editingProperty === key && rowCanEdit}
                {#if locked}
                  <span
                    class="row-action property-row-lock-indicator"
                    title={lockTitle}
                  >
                    <Icon name="lock" size={12} />
                  </span>
                {:else}
                  <button
                    type="button"
                    class="row-action property-row-delete"
                    title={`Delete property ${label}`}
                    aria-label={`Delete property ${label}`}
                    onclick={() => confirmRemovePageProperty(key)}
                  >
                    <Icon name="trash" />
                  </button>
                {/if}
              {:else if rowCanEdit}
                <button
                  type="button"
                  class="row-action property-row-edit"
                  title={`Edit ${label}`}
                  aria-label={`Edit ${label}`}
                  onclick={(event) => {
                    event.stopPropagation();
                    void startPropertyEdit(key);
                  }}
                >
                  <Icon name="pencil" />
                </button>
              {/if}
            </td>
          </tr>
        {/each}
        {#if pageCanWrite}
          <tr class="new-property-row" onfocusout={handleNewPropertyFocusOut}>
            <td>
                            <input
                bind:this={newNameInput}
                bind:value={newPropertyName}
                data-property-stop
                size="1"
                placeholder="Name"
                aria-label="New property name"
                aria-invalid={draftProblem?.field === "name"
                  ? "true"
                  : undefined}
                aria-describedby={draftProblem?.field === "name"
                  ? "new-property-problem"
                  : undefined}
                oninput={() => (draftProblem = null)}
                onkeydown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    if (!isImeEnter(event)) void addDraftProperty(true);
                    return;
                  }
                  leaveNewRow(event);
                }}
              />
              {#if draftProblem?.field === "name"}
                <p id="new-property-problem" class="error small">
                  {draftProblem.message}
                </p>
              {/if}
            </td>
            <td>
              <span class="property-type-cell">
                <span class="property-type-reserve" aria-hidden="true">
                  {PROPERTY_TYPE_RESERVE}
                </span>
                <Select
                  ariaLabel="New property type"
                  variant="inline"
                  value={newPropertyType}
                  options={PROPERTY_TYPE_OPTIONS}
                  onchange={(value) => {
                    draftProblem = null;
                    newPropertyType = value as PropertyType;
                  }}
                />
              </span>
            </td>
            <td class="property-value-cell">
              {#if newPropertyType === "reference"}
                <PropertyValueEditor
                  value={{
                    type: "reference",
                    value: newPropertyReference,
                  }}
                  documents={linkOptions}
                  users={propertyUserOptions}
                  showType={false}
                  loadReferenceTarget={(id) =>
                    loadReferenceTarget(id as DocumentId)}
                  onchange={(next) => {
                    const entry = propertyEntry(next);
                    newPropertyReference = entry.value;
                    const reference = entry.value as {
                      $ref?: unknown;
                    } | null;
                    newPropertyValue =
                      typeof reference?.$ref === "string" ? reference.$ref : "";
                  }}
                />
              {:else if newPropertyType === "user"}
                <Select
                  ariaLabel="New property value"
                  value={newPropertyValue}
                  options={[
                    { value: "", label: "Choose a user…" },
                    ...propertyUserOptions
                      .filter((option) => !option.deleted_at)
                      .map((option) => ({
                        value: option.id,
                        label: `@${option.username}`,
                      })),
                  ]}
                  onchange={(value) => {
                    draftProblem = null;
                    newPropertyValue = value;
                  }}
                />
              {:else if newPropertyType === "boolean"}
                <label class="property-boolean-field">
                  <input
                    type="checkbox"
                    class="property-boolean"
                    checked={newPropertyValue === "true"}
                    aria-label="New property value"
                    onchange={(event) => {
                      draftProblem = null;
                      newPropertyValue = event.currentTarget.checked
                        ? "true"
                        : "false";
                      event.currentTarget.focus();
                    }}
                    onkeydown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        if (!isImeEnter(event)) void addDraftProperty(true);
                        return;
                      }
                      leaveNewRow(event);
                    }}
                  />
                </label>
              {:else if newPropertyType === "list" || newPropertyType === "dict"}
                <span class="new-property-compound">
                  <button
                    type="button"
                    class="secondary small new-property-add"
                    onclick={() => {
                      if (newPropertyName.trim() === "") {
                        newNameInput?.focus();
                        return;
                      }
                      void addDraftProperty(true);
                    }}
                  >
                    Add
                  </button>
                  <span class="muted small">then fill it in.</span>
                </span>
              {:else if newPropertyType === "color"}
                <ColorField
                  value={newPropertyValue}
                  ariaLabel="New property value"
                  describedBy={draftProblem?.field === "value"
                    ? "new-property-problem"
                    : undefined}
                  onchange={(next) => {
                    draftProblem = null;
                    newPropertyValue = next;
                  }}
                  ondone={() => void addDraftProperty(true)}
                />
              {:else}
                <input
                  type={newPropertyType === "date" ? "date" : "text"}
                  bind:value={newPropertyValue}
                  placeholder={NEW_PROPERTY_PLACEHOLDERS[newPropertyType] ??
                    "Value"}
                  aria-label="New property value"
                  aria-invalid={draftProblem?.field === "value"
                    ? "true"
                    : undefined}
                  aria-describedby={draftProblem?.field === "value"
                    ? "new-property-problem"
                    : undefined}
                  oninput={() => (draftProblem = null)}
                  onkeydown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (!isImeEnter(event)) void addDraftProperty(true);
                      return;
                    }
                    if (newPropertyType !== "date") leaveNewRow(event);
                  }}
                />
              {/if}
              {#if draftProblem?.field === "value"}
                <p id="new-property-problem" class="error small">
                  {draftProblem.message}
                </p>
              {/if}
            </td>
            <td></td>
          </tr>
        {/if}
      </tbody>
    </table>
  {/if}
</section>
