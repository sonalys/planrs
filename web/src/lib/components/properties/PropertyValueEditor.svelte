<script lang="ts">
  import DictValueEditor from "./DictValueEditor.svelte";
  import ListValueEditor from "./ListValueEditor.svelte";
  import ReferenceValuePicker from "./ReferenceValuePicker.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ColorField from "@/lib/components/forms/ColorField.svelte";
  import ColorPicker from "@/lib/components/forms/ColorPicker.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import LinkLayoutChoice from "@/lib/components/media/LinkLayoutChoice.svelte";
  import {
    type ReferencePropertyOption,
    type ReferenceTargetDetails,
  } from "@/lib/models/page/referencePicker";
  import {
    linkShownAs,
    parseLinkLabelInput,
    type LinkShownAs,
    type LinkValue,
    withLinkLabel,
    withLinkShownAs,
  } from "@/lib/models/page/link";
  import {
    editedLink,
    parsePropertyValue,
    PROPERTY_TYPE_OPTIONS,
    propertyEntry,
    propertyInputValue,
    type PropertyType,
    urlPropertyLink,
  } from "@/lib/models/page/properties";
  import { preserveTextSelection } from "@/lib/collab/textSelection";
  import { isImeEnter } from "@/lib/utils/keyboard";

  interface DocumentOption {
    id: string;
    title: string;
    properties?: ReferencePropertyOption[];
  }

  interface UserOption {
    id: string;
    username: string;
    deleted_at?: string | null;
  }

  interface Props {
    value: unknown;
    documents: DocumentOption[];
    users?: UserOption[];
    readOnly?: boolean;
    showType?: boolean;
    multiline?: boolean;
    onNavigate?: (direction: -1 | 1) => void;

    commitInPlace?: boolean;

    ondone?: () => void;

    oninvalid?: (field: HTMLElement, message: string) => void;

    colorInline?: boolean;

    linkDisplayToggle?: boolean;
    lockedItemType?: boolean;
    enumOptions?: readonly string[];
    placeholder?: string;
    loadReferenceTarget?: (id: string) => Promise<ReferenceTargetDetails>;
    onchange: (value: unknown) => void;
  }

  let {
    value,
    documents,
    users = [],
    readOnly = false,
    showType = true,
    multiline = false,
    onNavigate,
    commitInPlace = false,
    ondone,
    oninvalid,
    colorInline = false,
    linkDisplayToggle = false,
    lockedItemType = false,
    enumOptions,
    placeholder,
    loadReferenceTarget,
    onchange,
  }: Props = $props();

  type TextField = HTMLInputElement | HTMLTextAreaElement;

  let error = $state("");
  let invalidField = $state<string | null>(null);
  let enterCommit: { input: TextField; raw: string } | null = null;

  const fieldId = $props.id();
  const linkUrlId = `${fieldId}-url`;
  const linkLabelId = `${fieldId}-label`;
  const errorId = `${fieldId}-error`;

  let entry = $derived(propertyEntry(value));
  let link = $derived(entry.type === "url" ? urlPropertyLink(value) : null);
  let draftShownAs = $state<LinkShownAs | undefined>(undefined);
  let draftLabel = $state<string | undefined>(undefined);
  let shownAs = $derived<LinkShownAs>(
    link ? linkShownAs(link) : (draftShownAs ?? "link"),
  );

  function rootText(): string {
    return propertyInputValue(value);
  }

  function linkLabelText(): string {
    return link ? (link.label ?? "") : (draftLabel ?? "");
  }

  function datePickerValue(): string {
    const raw = rootText();
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "";
  }

  function handleTextKeydown(event: KeyboardEvent): void {
    const target = event.currentTarget as
      | HTMLInputElement
      | HTMLTextAreaElement;
    if (event.key === "Escape") {
      revertText("value", target, rootText());
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      if (isImeEnter(event)) return;
      event.preventDefault();
      if (!commitInPlace) {
        target.blur();
        return;
      }
      if (commitRoot(target, true)) ondone?.();
      return;
    }
    if (
      !onNavigate ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (event.key !== "ArrowUp" && event.key !== "ArrowDown")
    ) {
      return;
    }
    if (
      target instanceof HTMLInputElement &&
      target.type !== "text" &&
      target.type !== "url"
    ) {
      return;
    }
    const position = target.selectionStart ?? 0;
    const text = target.value;
    const atFirstLine =
      text.lastIndexOf("\n", Math.max(0, position - 1)) === -1;
    const atLastLine = text.indexOf("\n", position) === -1;
    if (event.key === "ArrowUp" && atFirstLine) {
      event.preventDefault();
      onNavigate(-1);
      return;
    }
    if (event.key === "ArrowDown" && atLastLine) {
      event.preventDefault();
      onNavigate(1);
    }
  }

  function defaultValue(type: PropertyType): unknown {
    if (type === "list") return { type, item_type: "string", value: [] };
    if (type === "dict") return { type, value: {} };
    if (type === "reference" || type === "user") {
      return { type, value: null };
    }
    if (type === "coordinates") return { type, value: null };
    if (type === "boolean") return { type, value: false };
    if (type === "date" || type === "string" || type === "color") {
      return { type, value: "" };
    }
    return { type, value: null };
  }

  function emit(type: PropertyType, next: unknown): void {
    onchange({ type, value: next });
  }

  function changeRootType(type: PropertyType): void {
    if (type === "list") {
      onchange({ type: "list", item_type: "string", value: [] });
    } else if (type === "dict") {
      onchange({ type: "dict", value: {} });
    } else {
      onchange(defaultValue(type));
    }
  }

  function listValues(input: unknown): unknown[] {
    return Array.isArray(input) ? input : [];
  }

  function dictValues(input: unknown): Record<string, unknown> {
    return input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  }

  function clearError(): void {
    error = "";
    invalidField = null;
  }

  function commitText(
    field: string,
    input: TextField,
    committed: () => string,
    apply: (raw: string) => void,
    viaEnter = false,
  ): boolean {
    const raw = input.value;
    if (enterCommit?.input === input && enterCommit.raw === raw) return true;
    if (raw === committed()) {
      if (invalidField === field) clearError();
      return true;
    }
    try {
      apply(raw);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      invalidField = field;
      oninvalid?.(input, error);
      return false;
    }
    clearError();
    if (viaEnter) enterCommit = { input, raw };
    return true;
  }

  function revertText(
    field: string,
    input: TextField,
    committed: string,
  ): void {
    input.value = committed;
    if (invalidField === field) clearError();
  }

  function commitRoot(input: TextField, viaEnter = false): boolean {
    return commitText(
      "value",
      input,
      rootText,
      (raw) => emit(entry.type, parsedRoot(raw)),
      viaEnter,
    );
  }

  function parsedRoot(raw: string): unknown {
    const next = parsePropertyValue(entry.type, raw);
    if (entry.type !== "url") return next;
    const chosen = link ? linkShownAs(link) : draftShownAs;
    const display =
      chosen === undefined
        ? undefined
        : chosen === "link"
          ? link?.display
          : "preview";
    const layout = chosen === "stacked" ? "stacked" : undefined;
    const label = link ? link.label : draftLabel;
    const saved = editedLink(
      link,
      next as LinkValue | null,
      display,
      layout,
      label,
    );
    if (saved) {
      draftShownAs = undefined;
      draftLabel = undefined;
    }
    return saved;
  }

  function commitLinkLabel(
    input: HTMLInputElement,
    viaEnter = false,
  ): boolean {
    return commitText(
      "label",
      input,
      linkLabelText,
      (raw) => {
        if (!link) {
          draftLabel = parseLinkLabelInput(raw);
          return;
        }
        emit("url", withLinkLabel(link, raw));
      },
      viaEnter,
    );
  }

  function handleLinkLabelKeydown(event: KeyboardEvent): void {
    const target = event.currentTarget as HTMLInputElement;
    if (event.key === "Escape") {
      revertText("label", target, linkLabelText());
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      if (isImeEnter(event)) return;
      event.preventDefault();
      if (!commitInPlace) {
        target.blur();
        return;
      }
      if (commitLinkLabel(target, true)) ondone?.();
      return;
    }
    if (
      !onNavigate ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onNavigate(-1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      onNavigate(1);
    }
  }

  function chooseLinkDisplay(choice: LinkShownAs): void {
    if (!link) {
      draftShownAs = choice;
      return;
    }
    emit("url", withLinkShownAs(link, choice));
  }

  function setScalar(raw: string): void {
    try {
      clearError();
      emit(entry.type, parsePropertyValue(entry.type, raw));
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
  }

  function checkColorText(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLInputElement) || target.type !== "text") {
      return true;
    }
    try {
      parsePropertyValue("color", target.value);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      invalidField = "value";
      oninvalid?.(target, error);
      return false;
    }
    clearError();
    return true;
  }

  function handleColorKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      clearError();
      return;
    }
    if (
      event.key !== "Enter" ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      isImeEnter(event)
    ) {
      return;
    }
    if (!(event.target instanceof HTMLInputElement)) return;
    if (event.target.type !== "text") return;
    if (checkColorText(event.target) && commitInPlace) ondone?.();
  }

  function setBoolean(next: boolean): void {
    clearError();
    emit("boolean", next);
  }

  $effect.pre(() => {
    void value;
    enterCommit = null;
  });

  function userOptions(current: unknown): UserOption[] {
    const user = current as { $user?: unknown } | null;
    const id = typeof user?.$user === "string" ? user.$user : "";
    const active = users.filter((option) => !option.deleted_at);
    if (id !== "" && !active.some((option) => option.id === id)) {
      const existing = users.find((option) => option.id === id);
      return [existing ?? { id, username: id }, ...active];
    }
    return active;
  }

  function userSelectOptions(current: unknown) {
    return [
      { value: "", label: "Choose a user…" },
      ...userOptions(current).map((option) => ({
        value: option.id,
        label: `@${option.username}`,
      })),
    ];
  }

  function enumSelectOptions(current: unknown) {
    const currentText = typeof current === "string" ? current : "";
    const base = [...(enumOptions ?? [])];
    if (currentText !== "" && !base.includes(currentText)) {
      base.unshift(currentText);
    }
    return base.map((option) => ({ value: option, label: option }));
  }
</script>

<div class="property-value-editor">
  {#if showType}
    <Select
      ariaLabel="Property value type"
      value={entry.type}
      options={PROPERTY_TYPE_OPTIONS}
      disabled={readOnly}
      onchange={(value) => changeRootType(value as PropertyType)}
    />
  {/if}

  {#if entry.type === "reference"}
    <ReferenceValuePicker
      value={entry.value}
      {documents}
      {loadReferenceTarget}
      {readOnly}
      ariaLabel="Reference target"
      onchange={(next) => emit("reference", next)}
    />
  {:else if entry.type === "user"}
    <Select
      ariaLabel="User"
      value={(entry.value as { $user?: string } | null)?.$user ?? ""}
      options={userSelectOptions(entry.value)}
      disabled={readOnly}
      onchange={(value) => emit("user", value === "" ? null : { $user: value })}
    />
  {:else if entry.type === "boolean"}
    <label class="property-boolean-field">
      <input
        type="checkbox"
        class="property-boolean"
        checked={entry.value === true}
        disabled={readOnly}
        aria-label="Property value"
        onchange={(event) => setBoolean(event.currentTarget.checked)}
      />
    </label>
  {:else if entry.type === "enum"}
    <Select
      ariaLabel="Enum value"
      value={typeof entry.value === "string" ? entry.value : (enumOptions?.[0] ?? "")}
      options={enumSelectOptions(entry.value)}
      disabled={readOnly}
      onchange={(next) => {
        clearError();
        emit("enum", next);
      }}
    />
  {:else if entry.type === "list"}
    <ListValueEditor
      items={listValues(entry.value)}
      itemType={entry.itemType}
      {documents}
      {users}
      {readOnly}
      {lockedItemType}
      {commitInPlace}
      {ondone}
      {oninvalid}
      {loadReferenceTarget}
      onchange={(items, itemType) =>
        onchange({ type: "list", item_type: itemType, value: items })}
    />
  {:else if entry.type === "dict"}
    <DictValueEditor
      entries={dictValues(entry.value)}
      {documents}
      {users}
      {readOnly}
      {commitInPlace}
      {ondone}
      {oninvalid}
      {loadReferenceTarget}
      onchange={(entries) => emit("dict", entries)}
    />
  {:else if entry.type === "coordinates"}
    <input
      value={rootText()}
      readonly={readOnly}
      placeholder="lat, lng"
      aria-label="Coordinates"
      aria-invalid={invalidField === "value" ? "true" : undefined}
      use:preserveTextSelection
      onblur={(event) => commitRoot(event.currentTarget)}
      onkeydown={handleTextKeydown}
    />
  {:else if entry.type === "color" && colorInline}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="property-color-editor"
      onkeydown={handleColorKeydown}
      onfocusout={(event) => checkColorText(event.target)}
    >
      <ColorPicker
        value={rootText()}
        ariaLabel="Property value"
        disabled={readOnly}
        expanded
        onchange={(next) => {
          clearError();
          emit("color", next);
        }}
      />
    </div>
  {:else if entry.type === "color"}
    <ColorField
      value={rootText()}
      ariaLabel="Property value"
      disabled={readOnly}
      onchange={(next) => {
        clearError();
        emit("color", next);
      }}
      ondone={commitInPlace ? ondone : undefined}
    />
  {:else if entry.type === "date"}
    <div class="property-date-editor">
      <input
        type="text"
        value={rootText()}
        readonly={readOnly}
        placeholder="YYYY-MM-DD"
        aria-label="Property value"
        aria-invalid={invalidField === "value" ? "true" : undefined}
        use:preserveTextSelection
        onblur={(event) => commitRoot(event.currentTarget)}
        onkeydown={handleTextKeydown}
      />
      <label class="property-date-picker" title="Pick a date">
        <input
          type="date"
          value={datePickerValue()}
          readonly={readOnly}
          aria-label="Pick a date"
          onchange={(event) => setScalar(event.currentTarget.value)}
        />
        <span aria-hidden="true">
          <Icon name="calendar" />
        </span>
      </label>
    </div>
  {:else if entry.type === "url" && linkDisplayToggle}
    <div class="property-link-editor">
      <label class="property-link-editor-label" for={linkUrlId}>URL</label>
      <input
        id={linkUrlId}
        type="url"
        inputmode="url"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        value={rootText()}
        readonly={readOnly}
        placeholder={placeholder ?? "https://..."}
        aria-invalid={invalidField === "value" ? "true" : undefined}
        aria-describedby={invalidField === "value" ? errorId : undefined}
        use:preserveTextSelection
        oninput={() => {
          if (invalidField === "value") clearError();
        }}
        onblur={(event) => commitRoot(event.currentTarget)}
        onkeydown={handleTextKeydown}
      />
      <label class="property-link-editor-label" for={linkLabelId}>Text</label>
      <input
        id={linkLabelId}
        type="text"
        value={linkLabelText()}
        readonly={readOnly}
        placeholder={link?.preview?.title || "Display text"}
        aria-invalid={invalidField === "label" ? "true" : undefined}
        aria-describedby={invalidField === "label" ? errorId : undefined}
        use:preserveTextSelection
        oninput={() => {
          if (invalidField === "label") clearError();
        }}
        onblur={(event) => commitLinkLabel(event.currentTarget)}
        onkeydown={handleLinkLabelKeydown}
      />
      <div class="property-link-editor-display">
        <span class="property-link-editor-label" aria-hidden="true">Show</span>
        <LinkLayoutChoice
          current={shownAs}
          label="Link display"
          disabled={readOnly}
          onchoose={chooseLinkDisplay}
        />
      </div>
    </div>
  {:else if multiline && entry.type === "string"}
    <textarea
      class="property-multiline"
      rows="1"
      value={rootText()}
      readonly={readOnly}
      {placeholder}
      aria-label="Property value"
      aria-invalid={invalidField === "value" ? "true" : undefined}
      use:preserveTextSelection
      onblur={(event) => commitRoot(event.currentTarget)}
      onkeydown={handleTextKeydown}></textarea>
  {:else}
    <input
      type="text"
      value={rootText()}
      readonly={readOnly}
      {placeholder}
      aria-label="Property value"
      aria-invalid={invalidField === "value" ? "true" : undefined}
      use:preserveTextSelection
      onblur={(event) => commitRoot(event.currentTarget)}
      onkeydown={handleTextKeydown}
    />
  {/if}
  {#if error}<p id={errorId} class="error small" role="alert">{error}</p>{/if}
</div>
