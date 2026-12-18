<script lang="ts">
  import { untrack } from "svelte";
  import PopupForm from "@/lib/components/forms/PopupForm.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import { floatAnchoredPanel, focusOnMount } from "@/lib/utils/actions";
  import {
    isTextualColumnType,
    PROPERTY_TYPE_OPTIONS,
    type PropertyType,
    tableColumnType,
  } from "@/lib/models/page/properties";
  import {
    type TableColumnTypeChange,
    type TableColumnTypeChangeChoice,
    tableColumnTypeChangeChosen,
  } from "@/lib/table/tableCells";
  import type { TableColumnEditorState } from "@/lib/table/tableEditors";

  interface Props {
    editor: TableColumnEditorState;
    unpublished: boolean;

    choices?: TableColumnTypeChangeChoice[];
    onclose: () => void;

    onchange: (draft: {
      name?: string;
      type?: PropertyType;
      wrap?: boolean;
      change?: TableColumnTypeChange;
    }) => void;
    onSave: () => void;
    onRemove: () => void;
  }

  let {
    editor,
    unpublished,
    choices = [],
    onclose,
    onchange,
    onSave,
    onRemove,
  }: Props = $props();

  const id = $props.id();

  const LABELS: Record<TableColumnTypeChange, string> = {
    convert: "Convert values",
    empty: "Start empty",
  };

  const chosen = $derived(tableColumnTypeChangeChosen(choices, editor.change));

  function hint(change: TableColumnTypeChange): string {
    if (change === "convert") {
      return `Values that cannot be read as ${editor.type} become empty.`;
    }
    return `Existing values in this column are cleared so every row starts empty as ${editor.type}.`;
  }
  const anchorSelector = untrack(() => editor.anchor);
  const position = (node: HTMLElement) =>
    floatAnchoredPanel(node, anchorSelector);
</script>

<PopupForm
  class="table-column-editor"
  ariaLabel={editor.mode === "edit" ? "Edit table column" : "New table column"}
  {position}
  keepFocus={[anchorSelector]}
  {unpublished}
  {onclose}
>
    <form
    onsubmit={(event) => {
      event.preventDefault();
      onSave();
    }}
  >
    <label class="checklist-page-field">
      <span>Column name</span>
      <input
        value={editor.name}
        placeholder="Status"
        aria-label="Column name"
        aria-invalid={editor.error ? "true" : undefined}
        aria-describedby={editor.error
          ? "table-column-editor-error"
          : undefined}
        use:focusOnMount
        oninput={(event) => onchange({ name: event.currentTarget.value })}
      />
    </label>
    <label class="checklist-page-field">
      <span>Type</span>
      <Select
        ariaLabel="Column type"
        value={editor.type}
        options={PROPERTY_TYPE_OPTIONS}
        onchange={(value) => onchange({ type: tableColumnType(value) })}
      />
    </label>
    {#if isTextualColumnType(editor.type)}
      <label class="table-column-wrap-field">
        <input
          type="checkbox"
          checked={editor.wrap}
          onchange={(event) => onchange({ wrap: event.currentTarget.checked })}
        />
        <span>Wrap text</span>
      </label>
    {/if}
    {#if choices.length > 0}
      <fieldset class="table-column-values">
        <legend>Existing values</legend>
        {#each choices as choice (choice.value)}
          <div class="table-column-value-choice">
            <input
              type="radio"
              id="{id}-{choice.value}"
              name="{id}-values"
              value={choice.value}
              checked={chosen === choice.value}
              disabled={choice.unavailable !== ""}
              aria-describedby="{id}-{choice.value}-hint"
              onchange={() => onchange({ change: choice.value })}
            />
            <label for="{id}-{choice.value}">{LABELS[choice.value]}</label>
            <p id="{id}-{choice.value}-hint" class="small muted">
              {choice.unavailable || hint(choice.value)}
            </p>
          </div>
        {/each}
      </fieldset>
    {/if}
    {#if editor.error}
      <p id="table-column-editor-error" class="error small" role="alert">
        {editor.error}
      </p>
    {/if}
    <div class="checklist-page-actions">
      {#if editor.mode === "edit"}
        <button type="button" class="secondary small" onclick={onRemove}>
          Delete column
        </button>
      {/if}
      <button type="button" class="secondary small" onclick={onclose}>
        Cancel
      </button>
      <button type="submit" class="small" disabled={editor.name.trim() === ""}>
        {editor.mode === "edit" ? "Save" : "Add column"}
      </button>
    </div>
  </form>
</PopupForm>
