//! WebAssembly bindings for [`planrs_crdt`].

use std::collections::BTreeMap;

use planrs_crdt::{
    AutomationRun, CrdtDocument, LocalChanges, MAX_AUTOMATIONS, NewBlock, PAGES_BY_ID,
    ReferenceNeed, SetSection,
};
use wasm_bindgen::prelude::*;

use crate::js_error;

#[wasm_bindgen]
pub struct WasmCrdtDocument {
    document: CrdtDocument,
    /// The automation runs since `takeAutomationRuns` was last called.
    automation_runs: Vec<AutomationRun>,
    /// What this copy's own writes changed since `takeLocalChanges` was
    /// last called, with the automations left to the device
    /// (FR-AUTO-044, FR-AUTO-087).
    local_changes: LocalChanges,
}

impl Default for WasmCrdtDocument {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl WasmCrdtDocument {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        let mut document = CrdtDocument::new();
        document.enable_update_recording();
        Self {
            document,
            automation_runs: Vec::new(),
            local_changes: LocalChanges::default(),
        }
    }

    /// The local edits since the last call: the items they added and
    /// only the deletions they made (NFR-RELIABILITY-015), with what the
    /// automations they triggered wrote and their execution traces, in the
    /// same update (FR-AUTO-010, FR-AUTO-014, FR-AUTO-286).
    fn take_update(&mut self) -> Result<Vec<u8>, JsValue> {
        let mut changes = self.document.take_local_changes();
        let clock = crate::monotonic_now_us;
        let runs = self.document.run_automations_for_with_clock(
            &mut changes,
            chrono::Utc::now().timestamp_millis(),
            Some(&clock),
        );
        self.automation_runs.extend(runs);
        self.local_changes.merge(changes);
        // A writer that never asks keeps only the latest runs.
        let excess = self.automation_runs.len().saturating_sub(MAX_AUTOMATIONS);
        self.automation_runs.drain(..excess);
        self.document.take_recorded_update().map_err(js_error)
    }

    /// The automations this document holds, as a JSON object from id to
    /// definition (DR-0062).
    #[wasm_bindgen(js_name = automations)]
    pub fn automations(&self) -> Result<String, JsValue> {
        let automations: serde_json::Map<String, serde_json::Value> =
            self.document.automations().into_iter().collect();
        serde_json::to_string(&automations).map_err(js_error)
    }

    /// Writes an automation under its id; one that cannot run is
    /// refused (FR-AUTO-007).
    #[wasm_bindgen(js_name = setAutomation)]
    pub fn set_automation(&mut self, id: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_automation(id, &serde_json::from_str(value_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    /// Moves the ids its automations stored with rules name, as a
    /// copy of its page holds them (`FR-AUTO-129`): `ids_json` maps
    /// each original's id to its copy's. Returns the update.
    #[wasm_bindgen(js_name = rewriteAutomationIds)]
    pub fn rewrite_automation_ids(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
        let ids: BTreeMap<String, String> = serde_json::from_str(ids_json).map_err(js_error)?;
        // Nothing moved writes nothing (NFR-RELIABILITY-021).
        if !self
            .document
            .rewrite_automation_ids(&ids)
            .map_err(js_error)?
        {
            return Ok(Vec::new());
        }
        self.take_update()
    }

    /// The names the app knows the values of its automations by, as
    /// JSON `{ <generated name>: <current name> }`: every message of a
    /// run names values so (DR-0074 decision 9).
    #[wasm_bindgen(js_name = setAutomationLabels)]
    pub fn set_automation_labels(&mut self, labels_json: &str) -> Result<(), JsValue> {
        self.document
            .set_automation_labels(serde_json::from_str(labels_json).map_err(js_error)?);
        Ok(())
    }

    /// The handles this document, the page `this`, resolves for the
    /// values an automation stored with rules of the page `page`
    /// names, as JSON `{ <generated name>: <handle> }` (DR-0074
    /// package E4a): what the device hands a run beside the write.
    #[wasm_bindgen(js_name = automationHandles)]
    pub fn automation_handles(
        &self,
        value_json: &str,
        this: &str,
        page: &str,
    ) -> Result<String, JsValue> {
        let value: serde_json::Value = serde_json::from_str(value_json).map_err(js_error)?;
        let handles = self
            .document
            .automation_handles(&value, this, page)
            .map_err(|error| JsValue::from_str(&error))?;
        serde_json::to_string(&handles).map_err(js_error)
    }

    /// Tells the document which page it is, so its automations stored
    /// with rules read their own page's values (DR-0074 package E4a).
    #[wasm_bindgen(js_name = setPageId)]
    pub fn set_page_id(&mut self, id: &str) {
        self.document.set_page_id(id);
    }

    /// Tells the document which signed-in user is running local automations,
    /// so comment actions attribute posted comments to that user (`DR-0102`,
    /// `FR-AUTO-300`). Pass `undefined` or an empty string to clear.
    #[wasm_bindgen(js_name = setActorId)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn set_actor_id(&mut self, actor_id: Option<String>) {
        self.document.set_actor_id(actor_id.as_deref());
    }

    /// FR-AUTO-064: the problems `{ part, index?, message }` that keep
    /// an automation from sitting beside the page's others, as JSON;
    /// none for a value that is no automation (its own analysis says why).
    #[wasm_bindgen(js_name = automationConflicts)]
    pub fn automation_conflicts(&self, id: &str, value_json: &str) -> Result<String, JsValue> {
        let value: serde_json::Value = serde_json::from_str(value_json).map_err(js_error)?;
        let problems = self
            .document
            .parse_automation(&value)
            .map_or_default(|automation| self.document.automation_conflicts(id, &automation));
        serde_json::to_string(&problems).map_err(js_error)
    }

    /// Removes an automation.
    #[wasm_bindgen(js_name = removeAutomation)]
    pub fn remove_automation(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_automation(id);
        self.take_update()
    }

    /// The automation runs since the last call, as a JSON array of
    /// `{ automation, name, result, ... }` (FR-AUTO-015).
    #[wasm_bindgen(js_name = takeAutomationRuns)]
    pub fn take_automation_runs(&mut self) -> Result<String, JsValue> {
        serde_json::to_string(&std::mem::take(&mut self.automation_runs)).map_err(js_error)
    }

    /// What this copy's own writes changed since the last call, as JSON
    /// (FR-AUTO-044, FR-AUTO-053, FR-AUTO-087): `{ properties?: { name:
    /// before }, fields?: { block: { field: before } }, inside?: {
    /// block: [{ id, page? }] }, automations?: [id] }`, each value before
    /// the first change (`null`: none), `inside` the entries a block held
    /// before its entries changed, `automations` those of this document
    /// the changes may fire that use another document, left to the
    /// device; `{}` when nothing changed. A value written back to what it
    /// was is not there.
    #[wasm_bindgen(js_name = takeLocalChanges)]
    pub fn take_local_changes(&mut self) -> Result<String, JsValue> {
        let mut changes = std::mem::take(&mut self.local_changes);
        self.document.prune_local_changes(&mut changes);
        serde_json::to_string(&changes).map_err(js_error)
    }

    /// Merges an update the page's editor made and already holds, its
    /// undo and redo included, as this copy's own change (DR-0066): the
    /// automations it fires run, and the update of what they wrote is
    /// returned for the caller to send after the editor's (the empty
    /// update when they wrote nothing). Their runs and the change are
    /// taken with `takeAutomationRuns` and `takeLocalChanges`.
    #[wasm_bindgen(js_name = mergeLocalUpdate)]
    pub fn merge_local_update(&mut self, update: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.document.merge_local_update(update).map_err(js_error)?;
        // The editor holds the update and sends it.
        self.document.clear_recorded_updates();
        self.take_update()
    }

    /// Writes what an automation run returned for this document
    /// (`[{ property, value }]`, `null` removing it; `{ block, property,
    /// value }` a field of a block of the page, DR-0066), all or
    /// nothing, running no automation (FR-AUTO-013, FR-AUTO-041,
    /// FR-AUTO-084).
    #[wasm_bindgen(js_name = applyAutomationWrites)]
    pub fn apply_automation_writes(&mut self, writes_json: &str) -> Result<Vec<u8>, JsValue> {
        let writes: Vec<planrs_automation::Write> =
            serde_json::from_str(writes_json).map_err(js_error)?;
        self.document
            .write_automation_properties(&writes, chrono::Utc::now().timestamp_millis())
            .map_err(js_error)?;
        self.document.take_recorded_update().map_err(js_error)
    }

    /// Writes `writes_json` and records `trace_json` for `automation_id`
    /// atomically in one CRDT update, running no automation (`DR-0096`,
    /// `FR-AUTO-286`). On write failure, content writes are rolled back and an
    /// error is returned without recording a trace so the caller may record a
    /// failed trace via [`Self::record_automation_trace`].
    #[wasm_bindgen(js_name = applyAutomationWritesWithTrace)]
    pub fn apply_automation_writes_with_trace(
        &mut self,
        writes_json: &str,
        automation_id: &str,
        trace_json: &str,
    ) -> Result<Vec<u8>, JsValue> {
        let writes: Vec<planrs_automation::Write> =
            serde_json::from_str(writes_json).map_err(js_error)?;
        let trace: planrs_automation::AutomationTrace =
            serde_json::from_str(trace_json).map_err(js_error)?;
        // Validate and prepare the trace BEFORE mutating document content so an
        // invalid automation_id or trace cannot leave half-applied writes or an
        // undrained update recorder (`NFR-AUTO-003`).
        let prepared =
            CrdtDocument::prepare_automation_trace(automation_id, &trace).map_err(js_error)?;
        self.document
            .write_automation_properties(&writes, chrono::Utc::now().timestamp_millis())
            .map_err(js_error)?;
        self.document.record_prepared_automation_trace(prepared);
        self.document.take_recorded_update().map_err(js_error)
    }

    /// Projected automation trace ledger per automation, as a JSON object
    /// `{ [automationId]: AutomationTraceSummary }` (`DR-0096`, `FR-AUTO-284`,
    /// `FR-AUTO-288`).
    #[wasm_bindgen(js_name = automationTraces)]
    pub fn automation_traces(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.automation_traces()).map_err(js_error)
    }

    /// Records one execution trace into `map:automation-traces` and prunes
    /// older entries beyond 10 for `automation_id`, returning the CRDT update
    /// without triggering automations (`DR-0096`, `FR-AUTO-284`, `FR-AUTO-286`,
    /// `NFR-AUTO-004`).
    #[wasm_bindgen(js_name = recordAutomationTrace)]
    pub fn record_automation_trace(
        &mut self,
        automation_id: &str,
        trace_json: &str,
    ) -> Result<Vec<u8>, JsValue> {
        let trace: planrs_automation::AutomationTrace =
            serde_json::from_str(trace_json).map_err(js_error)?;
        self.document
            .record_automation_trace(automation_id, &trace)
            .map_err(js_error)?;
        self.document.take_recorded_update().map_err(js_error)
    }

    /// Whether `map:automation-traces` changed since the last check (`DR-0096`,
    /// `NFR-AUTO-004`).
    #[wasm_bindgen(js_name = takeAutomationTracesChanged)]
    #[must_use]
    pub fn take_automation_traces_changed(&self) -> bool {
        self.document.take_traces_changed()
    }

    /// Clears all entries in `map:automation-traces` (for cloned pages;
    /// `FR-AUTO-285`), returning the CRDT update (or empty bytes if already
    /// empty).
    #[wasm_bindgen(js_name = clearAutomationTraces)]
    pub fn clear_automation_traces(&mut self) -> Result<Vec<u8>, JsValue> {
        if !self.document.clear_automation_traces() {
            return Ok(Vec::new());
        }
        self.document.take_recorded_update().map_err(js_error)
    }

    #[wasm_bindgen(js_name = defineShape)]
    pub fn define_shape(&mut self, name: &str, sections_json: &str) -> Result<Vec<u8>, JsValue> {
        let sections = serde_json::from_str(sections_json).map_err(js_error)?;
        self.document
            .define_shape(name.to_string(), sections)
            .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = setSection)]
    pub fn set_section(&mut self, section: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
        let operation = SetSection {
            section: section.to_string(),
            value: serde_json::from_str(value_json).map_err(js_error)?,
        };
        self.document.set_section(&operation).map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = setProperty)]
    pub fn set_property(&mut self, name: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_property(name, &serde_json::from_str(value_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = removeProperty)]
    pub fn remove_property(&mut self, name: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_property(name).map_err(js_error)?;
        self.take_update()
    }

    /// Declares this document the page `page_id` (DR-0068 (l)): while
    /// it holds no `source`, its properties are read through the
    /// projection and its user properties written by id. Writes
    /// nothing.
    #[wasm_bindgen(js_name = declarePage)]
    pub fn declare_page(&mut self, page_id: &str) -> Result<(), JsValue> {
        self.document.declare_page(page_id).map_err(js_error)?;
        // The changes of properties told before, by stored key, are
        // dropped, as the core drops its own.
        self.local_changes.properties.clear();
        Ok(())
    }

    /// Whether this document's properties are read and written by id
    /// (DR-0068 (l)): it was declared a page and holds no `source`.
    #[wasm_bindgen(js_name = readsPropertiesById)]
    #[must_use]
    pub fn reads_properties_by_id(&self) -> bool {
        self.document.reads_properties_by_id()
    }

    /// Creates the property `name` on the page `page_id` (DR-0068 (l)):
    /// its id and the update that writes it.
    #[wasm_bindgen(js_name = createProperty)]
    pub fn create_property(
        &mut self,
        page_id: &str,
        name: &str,
        value_json: &str,
        now: f64,
    ) -> Result<CreatedProperty, JsValue> {
        // NaN, an infinity, or a negative stores no `created`.
        let now = planrs_crdt::created_from_js_clock(now);
        let id = self
            .document
            .create_property(
                page_id,
                name,
                &serde_json::from_str(value_json).map_err(js_error)?,
                now,
            )
            .map_err(js_error)?;
        Ok(CreatedProperty {
            id,
            update: self.take_update()?,
        })
    }

    /// Renames the property `id`, writing only its names entry
    /// (DR-0068 (l)).
    #[wasm_bindgen(js_name = renameProperty)]
    pub fn rename_property(&mut self, id: &str, name: &str) -> Result<Vec<u8>, JsValue> {
        self.document.rename_property(id, name).map_err(js_error)?;
        self.take_update()
    }

    /// Writes the value of the property `id` (DR-0068 (l)).
    #[wasm_bindgen(js_name = setPropertyValue)]
    pub fn set_property_value(&mut self, id: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_property_value(id, &serde_json::from_str(value_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    /// Removes the property `id`, leaving a tombstone (DR-0068 (l)).
    #[wasm_bindgen(js_name = removePropertyById)]
    pub fn remove_property_by_id(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_property_by_id(id).map_err(js_error)?;
        self.take_update()
    }

    /// The page's properties by id, as a JSON array of `{ id, name,
    /// created?, value }`, oldest first (DR-0068 (l)).
    #[wasm_bindgen(js_name = propertiesById)]
    pub fn properties_by_id(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.properties_by_id().map_err(js_error)?)
            .map_err(js_error)
    }

    /// The page's properties by name, as a JSON object: the system keys
    /// and, for each name, the oldest property carrying it (DR-0068 (l)).
    #[wasm_bindgen(js_name = projectPropertiesByName)]
    pub fn project_properties_by_name(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.project_by_name().map_err(js_error)?).map_err(js_error)
    }

    #[wasm_bindgen(js_name = setPageBlocks)]
    pub fn set_page_blocks(&mut self, blocks_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_page_blocks(&serde_json::from_str(blocks_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = setPageBlock)]
    pub fn set_page_block(&mut self, index: u32, value_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_page_block(index, &serde_json::from_str(value_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = insertPageBlock)]
    pub fn insert_page_block(&mut self, index: u32, value_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .insert_page_block(index, &serde_json::from_str(value_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = removePageBlock)]
    pub fn remove_page_block(&mut self, index: u32) -> Result<Vec<u8>, JsValue> {
        self.document.remove_page_block(index).map_err(js_error)?;
        self.take_update()
    }

    /// Writes a block under its id; one the document does not show is
    /// placed before the block `before`, or last (DR-0060).
    #[wasm_bindgen(js_name = setBlock)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn set_block(
        &mut self,
        value_json: &str,
        before: Option<String>,
    ) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_block(
                &serde_json::from_str(value_json).map_err(js_error)?,
                before.as_deref(),
            )
            .map_err(js_error)?;
        self.take_update()
    }

    /// Adds a block inside the block `parent`, or at the top, before
    /// the block `before` or last, in one update.
    #[wasm_bindgen(js_name = addBlock)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn add_block(
        &mut self,
        value_json: &str,
        before: Option<String>,
        parent: Option<String>,
    ) -> Result<Vec<u8>, JsValue> {
        self.document
            .add_block(
                &serde_json::from_str(value_json).map_err(js_error)?,
                before.as_deref(),
                parent.as_deref(),
            )
            .map_err(js_error)?;
        self.take_update()
    }

    /// Adds the blocks `blocks_json` lists (`{ block, parent?, before? }`
    /// each), in one update.
    #[wasm_bindgen(js_name = addBlocks)]
    pub fn add_blocks(&mut self, blocks_json: &str) -> Result<Vec<u8>, JsValue> {
        let blocks: Vec<NewBlock> = serde_json::from_str(blocks_json).map_err(js_error)?;
        self.document.add_blocks(&blocks).map_err(js_error)?;
        self.take_update()
    }

    /// The entry `id`'s label in `text:labels` as its XML text form,
    /// or `undefined` when the root holds none naming it: see
    /// [`planrs_crdt::CrdtDocument::label_rich_text`].
    #[wasm_bindgen(js_name = labelRichText)]
    #[must_use]
    pub fn label_rich_text(&self, id: &str) -> Option<String> {
        self.document.label_rich_text(id)
    }

    /// Moves the shown blocks `ids_json` lists inside the block
    /// `parent`, or to the top, before the block `before` or last, in
    /// one update. Nothing moves into itself or into what lies in it.
    #[wasm_bindgen(js_name = moveBlocks)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn move_blocks(
        &mut self,
        ids_json: &str,
        parent: Option<String>,
        before: Option<String>,
    ) -> Result<Vec<u8>, JsValue> {
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
        self.document
            .move_blocks(&ids, parent.as_deref(), before.as_deref())
            .map_err(js_error)?;
        self.take_update()
    }

    /// Removes the blocks `ids_json` lists and every block inside
    /// them, in one update.
    #[wasm_bindgen(js_name = removeBlockTrees)]
    pub fn remove_block_trees(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
        self.document.remove_block_trees(&ids).map_err(js_error)?;
        self.take_update()
    }

    /// Changes fields of a shown block (`null` removes a field); a
    /// block that is not shown is left alone.
    #[wasm_bindgen(js_name = patchBlock)]
    pub fn patch_block(&mut self, id: &str, patch_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .patch_block(id, &serde_json::from_str(patch_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    /// Sets fields of a shown block one by one, in one update
    /// (FR-COLLAB-033): `fields_json` is an object from a field's name
    /// to its value, `null` removing it. A block the document does not
    /// show is left alone, and the update is empty.
    #[wasm_bindgen(js_name = setBlockFields)]
    pub fn set_block_fields(&mut self, id: &str, fields_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_block_fields(id, &serde_json::from_str(fields_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }

    /// Sets fields across several shown blocks in one update
    /// (FR-COLLAB-084): `updates_json` is a JSON array of
    /// `{ id, fields }` objects (`null` removes a field). Every field
    /// write is validated before anything is written; unshown blocks are
    /// skipped.
    #[wasm_bindgen(js_name = setBlocksFields)]
    pub fn set_blocks_fields(&mut self, updates_json: &str) -> Result<Vec<u8>, JsValue> {
        #[derive(serde::Deserialize)]
        struct BlockFieldsUpdate {
            id: String,
            fields: BTreeMap<String, serde_json::Value>,
        }
        let updates: Vec<(String, BTreeMap<String, serde_json::Value>)> =
            serde_json::from_str::<Vec<BlockFieldsUpdate>>(updates_json)
                .map_err(js_error)?
                .into_iter()
                .map(|update| (update.id, update.fields))
                .collect();
        self.document
            .set_blocks_fields(&updates)
            .map_err(js_error)?;
        self.take_update()
    }

    /// The shown blocks inside the block `parent`, in display order,
    /// each read whole, as a JSON array (FR-COLLAB-035).
    #[wasm_bindgen(js_name = blocksInside)]
    pub fn blocks_inside(&self, parent: &str) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.blocks_inside(parent).map_err(js_error)?)
            .map_err(js_error)
    }

    /// The shown block `id` read whole as JSON, or `null` when the
    /// document does not show it (FR-COLLAB-034).
    #[wasm_bindgen(js_name = block)]
    pub fn block(&self, id: &str) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.block(id).map_err(js_error)?).map_err(js_error)
    }

    /// Removes the blocks whose ids `ids_json` lists, in one update.
    #[wasm_bindgen(js_name = removeBlocks)]
    pub fn remove_blocks(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
        self.document.remove_blocks(&ids).map_err(js_error)?;
        self.take_update()
    }

    /// Puts the ids `ids_json` lists, in their order, in the list root
    /// `list:<name>` before `before`, or last, in one update.
    #[wasm_bindgen(js_name = placeInList)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn place_in_list(
        &mut self,
        name: &str,
        ids_json: &str,
        before: Option<String>,
    ) -> Result<Vec<u8>, JsValue> {
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
        self.document
            .place_in_list(name, &ids, before.as_deref())
            .map_err(js_error)?;
        self.take_update()
    }

    /// Removes a block, its place, where it lay, and its fields.
    #[wasm_bindgen(js_name = removeBlock)]
    pub fn remove_block(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_block(id).map_err(js_error)?;
        self.take_update()
    }

    /// Moves a shown block before the block `before`, or last.
    #[wasm_bindgen(js_name = moveBlock)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn move_block(&mut self, id: &str, before: Option<String>) -> Result<Vec<u8>, JsValue> {
        self.document
            .move_block(id, before.as_deref())
            .map_err(js_error)?;
        self.take_update()
    }

    /// Puts a block inside another, or at the top.
    #[wasm_bindgen(js_name = setBlockParent)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn set_block_parent(
        &mut self,
        id: &str,
        parent: Option<String>,
    ) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_block_parent(id, parent.as_deref())
            .map_err(js_error)?;
        self.take_update()
    }

    /// The register of the documents this one depends on, as a JSON
    /// object from the target's id to `all` or `properties`.
    #[wasm_bindgen(js_name = references)]
    pub fn references(&self) -> Result<String, JsValue> {
        let references: BTreeMap<String, &'static str> = self
            .document
            .references()
            .into_iter()
            .map(|(id, need)| (id, need.as_str()))
            .collect();
        serde_json::to_string(&references).map_err(js_error)
    }

    /// Registers a document this one depends on, with `all` or
    /// `properties`; `null` takes it out of the register.
    #[wasm_bindgen(js_name = setReference)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn set_reference(&mut self, id: &str, need: Option<String>) -> Result<Vec<u8>, JsValue> {
        match need.as_deref() {
            None => {
                self.document.remove_reference(id);
            }
            Some(need) => {
                let need = ReferenceNeed::parse(need)
                    .ok_or_else(|| js_error(format!("'{need}' is no need of a reference")))?;
                self.document.set_reference(id, need).map_err(js_error)?;
            }
        }
        self.take_update()
    }

    /// The ids of the members this document tags, as a JSON array.
    #[wasm_bindgen(js_name = mentions)]
    pub fn mentions(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.mentions()).map_err(js_error)
    }

    /// Registers a member this document tags, or with `tagged` false
    /// takes the member out of the register.
    #[wasm_bindgen(js_name = setMention)]
    pub fn set_mention(&mut self, id: &str, tagged: bool) -> Result<Vec<u8>, JsValue> {
        if tagged {
            self.document.set_mention(id).map_err(js_error)?;
        } else {
            self.document.remove_mention(id);
        }
        self.take_update()
    }

    /// Brings the register of the members this document tags in line
    /// with the members it mentions (FR-COLLAB-032); the update is empty
    /// when the register already was.
    #[wasm_bindgen(js_name = reconcileMentions)]
    pub fn reconcile_mentions(&mut self) -> Result<Vec<u8>, JsValue> {
        self.document.reconcile_mentions();
        self.take_update()
    }

    /// The ids of the members who have commented on this document, as a JSON
    /// array (`FR-COLLAB-088`, DR-0100).
    #[wasm_bindgen(js_name = commenters)]
    pub fn commenters(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.commenters()).map_err(js_error)
    }

    /// Registers a member as having commented on this document, or with
    /// `commented` false takes the member out of the register (`FR-COLLAB-088`).
    #[wasm_bindgen(js_name = setCommenter)]
    pub fn set_commenter(&mut self, id: &str, commented: bool) -> Result<Vec<u8>, JsValue> {
        if commented {
            self.document.set_commenter(id).map_err(js_error)?;
        } else {
            self.document.remove_commenter(id);
        }
        self.take_update()
    }

    /// Brings the register of the members who commented on this document in
    /// line with its active comments (`FR-COLLAB-090`, DR-0100); the update is
    /// empty when the register already was.
    #[wasm_bindgen(js_name = reconcileCommenters)]
    pub fn reconcile_commenters(&mut self) -> Result<Vec<u8>, JsValue> {
        self.document.reconcile_commenters();
        self.take_update()
    }

    /// The ids the list root `list:<name>` holds, as a JSON array.
    #[wasm_bindgen(js_name = listIds)]
    pub fn list_ids(&self, name: &str) -> Result<String, JsValue> {
        let ids = self.document.list_ids(name).map_err(js_error)?;
        serde_json::to_string(&ids).map_err(js_error)
    }

    /// Moves an id in the list root `list:<name>` before `before`, or
    /// last, adding it when the list does not hold it.
    #[wasm_bindgen(js_name = moveInList)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn move_in_list(
        &mut self,
        name: &str,
        id: &str,
        before: Option<String>,
    ) -> Result<Vec<u8>, JsValue> {
        self.document
            .move_in_list(name, id, before.as_deref())
            .map_err(js_error)?;
        self.take_update()
    }

    /// Removes an id from the list root `list:<name>`.
    #[wasm_bindgen(js_name = removeFromList)]
    pub fn remove_from_list(&mut self, name: &str, id: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_from_list(name, id).map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = applyUpdate)]
    pub fn apply_update(&mut self, update: &[u8]) -> Result<(), JsValue> {
        self.document.apply_update(update).map_err(js_error)?;
        self.document.clear_recorded_updates();
        Ok(())
    }

    /// Merges an update the server stored, or one the editor bound to
    /// this copy already holds, without the copy of the whole document
    /// `applyUpdate` keeps to fall back to. Returns whether anything
    /// outside rich text changed.
    #[wasm_bindgen(js_name = mergeTrustedUpdate)]
    pub fn merge_trusted_update(&mut self, update: &[u8]) -> Result<bool, JsValue> {
        let changed = self
            .document
            .merge_trusted_update(update)
            .map_err(js_error)?;
        self.document.clear_recorded_updates();
        Ok(changed)
    }

    #[wasm_bindgen(js_name = loadSnapshot)]
    pub fn load_snapshot(&mut self, snapshot: &[u8]) -> Result<(), JsValue> {
        self.document.apply_update(snapshot).map_err(js_error)?;
        self.document.clear_recorded_updates();
        Ok(())
    }

    /// Encodes the complete merged CRDT state. The offline cache stores this
    /// so a document can be reopened without the server.
    #[wasm_bindgen(js_name = encodeState)]
    pub fn encode_state(&self) -> Vec<u8> {
        self.document.encode_state()
    }

    #[wasm_bindgen(js_name = getSection)]
    pub fn get_section(&self, section: &str) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.get_section(section).map_err(js_error)?)
            .map_err(js_error)
    }

    pub fn snapshot(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.snapshot().map_err(js_error)?).map_err(js_error)
    }
}

/// A property created through `createProperty`: its id, and the update
/// that writes it.
#[wasm_bindgen]
pub struct CreatedProperty {
    id: String,
    update: Vec<u8>,
}

#[wasm_bindgen]
impl CreatedProperty {
    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.id.clone()
    }

    #[wasm_bindgen(getter)]
    pub fn update(&self) -> Vec<u8> {
        self.update.clone()
    }
}

/// A property name trimmed as the core trims it (DR-0068 (l)): see
/// [`planrs_crdt::trim_property_name`].
#[wasm_bindgen(js_name = trimPropertyName)]
#[must_use]
pub fn trim_property_name(name: &str) -> String {
    planrs_crdt::trim_property_name(name).to_owned()
}

/// Whether the loaders declare a page's document the page it is
/// (DR-0068 6a-3b): [`planrs_crdt::PAGES_BY_ID`], so a page the browser
/// builds is declared as the server will read it.
#[wasm_bindgen(js_name = pagesById)]
#[must_use]
pub fn pages_by_id() -> bool {
    PAGES_BY_ID
}

/// The id a create of `name` on the page `page_id` derives (DR-0068
/// (l)): see [`planrs_crdt::derived_property_id`].
#[wasm_bindgen(js_name = derivedPropertyId)]
pub fn derived_property_id(page_id: &str, name: &str) -> Result<String, JsValue> {
    planrs_crdt::derived_property_id(page_id, name).map_err(js_error)
}

/// The id of an update (FR-COLLAB-018): see [`planrs_crdt::update_id`]. Bytes
/// that are not an update are named by their hash, as the server does.
#[wasm_bindgen(js_name = updateId)]
#[must_use]
pub fn update_id(update: &[u8]) -> String {
    planrs_crdt::update_id(update).unwrap_or_else(|_| planrs_crdt::update_hash_id(update))
}
