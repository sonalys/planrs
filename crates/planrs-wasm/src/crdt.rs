use std::collections::BTreeMap;

use planrs_crdt::{
    AutomationRun, CrdtDocument, EditorBlockOp, LocalChanges, MAX_AUTOMATIONS, NewBlock,
    PAGES_BY_ID, ReferenceNeed, SetSection,
};
use wasm_bindgen::prelude::*;

use crate::js_error;

#[wasm_bindgen]
pub struct WasmCrdtDocument {
    document: CrdtDocument,
    automation_runs: Vec<AutomationRun>,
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
        let excess = self.automation_runs.len().saturating_sub(MAX_AUTOMATIONS);
        self.automation_runs.drain(..excess);
        self.document.take_recorded_update().map_err(js_error)
    }
    #[wasm_bindgen(js_name = automations)]
    pub fn automations(&self) -> Result<String, JsValue> {
        let automations: serde_json::Map<String, serde_json::Value> =
            self.document.automations().into_iter().collect();
        serde_json::to_string(&automations).map_err(js_error)
    }
    #[wasm_bindgen(js_name = setAutomation)]
    pub fn set_automation(&mut self, id: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_automation(id, &serde_json::from_str(value_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }
    #[wasm_bindgen(js_name = rewriteAutomationIds)]
    pub fn rewrite_automation_ids(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
        let ids: BTreeMap<String, String> = serde_json::from_str(ids_json).map_err(js_error)?;
        if !self
            .document
            .rewrite_automation_ids(&ids)
            .map_err(js_error)?
        {
            return Ok(Vec::new());
        }
        self.take_update()
    }
    #[wasm_bindgen(js_name = setAutomationLabels)]
    pub fn set_automation_labels(&mut self, labels_json: &str) -> Result<(), JsValue> {
        self.document
            .set_automation_labels(serde_json::from_str(labels_json).map_err(js_error)?);
        Ok(())
    }
    #[wasm_bindgen(js_name = setAutomationUsers)]
    pub fn set_automation_users(&mut self, users_json: &str) -> Result<(), JsValue> {
        self.document
            .set_automation_users(serde_json::from_str(users_json).map_err(js_error)?);
        Ok(())
    }
    #[wasm_bindgen(js_name = setAutomationGroups)]
    pub fn set_automation_groups(&mut self, groups_json: &str) -> Result<(), JsValue> {
        self.document
            .set_automation_groups(serde_json::from_str(groups_json).map_err(js_error)?);
        Ok(())
    }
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
    #[wasm_bindgen(js_name = setPageId)]
    pub fn set_page_id(&mut self, id: &str) {
        self.document.set_page_id(id);
    }
    #[wasm_bindgen(js_name = setActorId)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional string over by value"
    )]
    pub fn set_actor_id(&mut self, actor_id: Option<String>) {
        self.document.set_actor_id(actor_id.as_deref());
    }
    #[wasm_bindgen(js_name = setDocumentWriters)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands an optional JSON string over by value"
    )]
    pub fn set_document_writers(&mut self, writers_json: Option<String>) -> Result<(), JsValue> {
        let writers = match writers_json.as_deref() {
            Some(raw) if !raw.is_empty() => {
                let parsed: Vec<String> = serde_json::from_str(raw).map_err(js_error)?;
                Some(parsed)
            }
            _ => None,
        };
        self.document.set_document_writers(writers);
        Ok(())
    }
    #[wasm_bindgen(js_name = automationConflicts)]
    pub fn automation_conflicts(&self, id: &str, value_json: &str) -> Result<String, JsValue> {
        let value: serde_json::Value = serde_json::from_str(value_json).map_err(js_error)?;
        let problems = self
            .document
            .parse_automation(&value)
            .map_or_default(|automation| self.document.automation_conflicts(id, &automation));
        serde_json::to_string(&problems).map_err(js_error)
    }
    #[wasm_bindgen(js_name = removeAutomation)]
    pub fn remove_automation(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_automation(id);
        self.take_update()
    }
    #[wasm_bindgen(js_name = takeAutomationRuns)]
    pub fn take_automation_runs(&mut self) -> Result<String, JsValue> {
        serde_json::to_string(&std::mem::take(&mut self.automation_runs)).map_err(js_error)
    }
    #[wasm_bindgen(js_name = takeLocalChanges)]
    pub fn take_local_changes(&mut self) -> Result<String, JsValue> {
        let mut changes = std::mem::take(&mut self.local_changes);
        self.document.prune_local_changes(&mut changes);
        serde_json::to_string(&changes).map_err(js_error)
    }
    #[wasm_bindgen(js_name = mergeLocalUpdate)]
    pub fn merge_local_update(&mut self, update: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.document.merge_local_update(update).map_err(js_error)?;
        self.document.clear_recorded_updates();
        self.take_update()
    }
    #[wasm_bindgen(js_name = applyAutomationWrites)]
    pub fn apply_automation_writes(&mut self, writes_json: &str) -> Result<Vec<u8>, JsValue> {
        let writes: Vec<planrs_automation::Write> =
            serde_json::from_str(writes_json).map_err(js_error)?;
        self.document
            .write_automation_properties(&writes, chrono::Utc::now().timestamp_millis())
            .map_err(js_error)?;
        self.document.take_recorded_update().map_err(js_error)
    }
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
        let prepared =
            CrdtDocument::prepare_automation_trace(automation_id, &trace).map_err(js_error)?;
        self.document
            .write_automation_properties(&writes, chrono::Utc::now().timestamp_millis())
            .map_err(js_error)?;
        self.document.record_prepared_automation_trace(prepared);
        self.document.take_recorded_update().map_err(js_error)
    }
    #[wasm_bindgen(js_name = automationTraces)]
    pub fn automation_traces(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.automation_traces()).map_err(js_error)
    }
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
    #[wasm_bindgen(js_name = takeAutomationTracesChanged)]
    #[must_use]
    pub fn take_automation_traces_changed(&self) -> bool {
        self.document.take_traces_changed()
    }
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
    #[wasm_bindgen(js_name = declarePage)]
    pub fn declare_page(&mut self, page_id: &str) -> Result<(), JsValue> {
        self.document.declare_page(page_id).map_err(js_error)?;
        self.local_changes.properties.clear();
        Ok(())
    }

    #[wasm_bindgen(getter, js_name = clientID)]
    #[must_use]
    pub fn client_id(&self) -> f64 {
        #[expect(
            clippy::cast_precision_loss,
            reason = "client ids fit within JS safe integer range"
        )]
        {
            self.document.client_id() as f64
        }
    }

    #[wasm_bindgen(js_name = takeStructureChanged)]
    #[must_use]
    pub fn take_structure_changed(&self) -> bool {
        self.document.take_structure_changed()
    }

    #[wasm_bindgen(js_name = commitLocalBridgeEdit)]
    pub fn commit_local_bridge_edit(&mut self) -> Result<Vec<u8>, JsValue> {
        self.document.clear_recorded_updates();
        self.take_update()
    }

    #[wasm_bindgen(js_name = applyEditorBlockOps)]
    pub fn apply_editor_block_ops(
        &mut self,
        ops_json: &str,
        as_editor_origin: bool,
    ) -> Result<Vec<u8>, JsValue> {
        let ops: Vec<EditorBlockOp> = serde_json::from_str(ops_json).map_err(js_error)?;
        let origin = as_editor_origin.then_some(crate::editor_bridge::EDITOR_LOCAL_ORIGIN);
        let changed = self
            .document
            .apply_editor_block_ops(&ops, origin)
            .map_err(js_error)?;
        if !changed {
            return Ok(Vec::new());
        }
        self.take_update()
    }

    #[wasm_bindgen(js_name = hasBodyContent)]
    #[must_use]
    pub fn has_body_content(&self) -> bool {
        crate::editor_bridge::has_body_content(self.document.yrs_doc())
    }

    #[wasm_bindgen(js_name = bodySectionContent)]
    pub fn body_section_content(&self, section_id: &str) -> Result<String, JsValue> {
        crate::editor_bridge::read_body_section_content_json(self.document.yrs_doc(), section_id)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = createEditorBridge)]
    pub fn create_editor_bridge(
        &self,
        root_name: &str,
        include_page_blocks: Option<bool>,
    ) -> Result<crate::editor_bridge::wasm::WasmEditorBridge, JsValue> {
        Ok(crate::editor_bridge::wasm::WasmEditorBridge::from_doc(
            self.document.yrs_doc().clone(),
            root_name,
            include_page_blocks.unwrap_or(false),
        ))
    }

    #[wasm_bindgen(js_name = createLabelBridge)]
    pub fn create_label_bridge(
        &self,
        label_id: &str,
    ) -> Result<crate::editor_bridge::wasm::WasmEditorBridge, JsValue> {
        crate::editor_bridge::wasm::WasmEditorBridge::for_label(
            self.document.yrs_doc().clone(),
            label_id,
        )
        .map_err(js_error)
    }

    #[wasm_bindgen(js_name = createLabelsWatcher)]
    #[must_use]
    pub fn create_labels_watcher(&self) -> crate::editor_bridge::wasm::WasmLabelsWatcher {
        crate::editor_bridge::wasm::WasmLabelsWatcher::from_doc(self.document.yrs_doc())
    }

    #[wasm_bindgen(js_name = hasLabel)]
    #[must_use]
    pub fn has_label(&self, label_id: &str) -> bool {
        crate::editor_bridge::has_label(self.document.yrs_doc(), label_id)
    }

    #[wasm_bindgen(js_name = ensureLabel)]
    pub fn ensure_label(&mut self, label_id: &str) -> Result<Vec<u8>, JsValue> {
        if !crate::editor_bridge::ensure_label_in_doc(self.document.yrs_doc(), label_id) {
            return Ok(Vec::new());
        }
        self.take_update()
    }

    #[wasm_bindgen(js_name = writeLabelPmDocJson)]
    pub fn write_label_pm_doc_json(
        &mut self,
        label_id: &str,
        doc_json: &str,
    ) -> Result<Vec<u8>, JsValue> {
        crate::editor_bridge::write_label_pm_doc_json(self.document.yrs_doc(), label_id, doc_json)
            .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = writeLabelContent)]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen passes optional strings by value"
    )]
    pub fn write_label_content(
        &mut self,
        label_id: &str,
        rich_text: Option<String>,
        plain: Option<String>,
    ) -> Result<Vec<u8>, JsValue> {
        crate::editor_bridge::write_label_content(
            self.document.yrs_doc(),
            label_id,
            rich_text.as_deref(),
            plain.as_deref(),
        )
        .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = labelPmDocJson)]
    pub fn label_pm_doc_json(&self, label_id: &str) -> Result<String, JsValue> {
        crate::editor_bridge::label_pm_doc_json(self.document.yrs_doc(), label_id).map_err(js_error)
    }

    #[wasm_bindgen(js_name = labelRawXmlTreeJson)]
    pub fn label_raw_xml_tree_json(&self, label_id: &str) -> Result<String, JsValue> {
        crate::editor_bridge::label_raw_xml_tree_json(self.document.yrs_doc(), label_id)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = encodeLabelRelativePosition)]
    pub fn encode_label_relative_position(
        &self,
        label_id: &str,
        path: &[u32],
        offset_utf16: u32,
        assoc: i8,
    ) -> Result<Vec<u8>, JsValue> {
        crate::editor_bridge::encode_label_relative_position(
            self.document.yrs_doc(),
            label_id,
            path,
            offset_utf16,
            assoc,
        )
        .map_err(js_error)
    }

    #[wasm_bindgen(js_name = decodeLabelRelativePosition)]
    pub fn decode_label_relative_position(
        &self,
        label_id: &str,
        encoded: &[u8],
    ) -> Result<String, JsValue> {
        crate::editor_bridge::decode_label_relative_position(
            self.document.yrs_doc(),
            label_id,
            encoded,
        )
        .map_err(js_error)
    }

    #[wasm_bindgen(js_name = rootHasContent)]
    #[must_use]
    pub fn root_has_content(&self, root_name: &str) -> bool {
        crate::editor_bridge::root_has_content(self.document.yrs_doc(), root_name)
    }

    #[wasm_bindgen(js_name = rootHasText)]
    #[must_use]
    pub fn root_has_text(&self, root_name: &str) -> bool {
        crate::editor_bridge::root_has_text(self.document.yrs_doc(), root_name)
    }

    #[wasm_bindgen(js_name = rootPmDocJson)]
    pub fn root_pm_doc_json(&self, root_name: &str) -> Result<String, JsValue> {
        crate::editor_bridge::root_pm_doc_json(self.document.yrs_doc(), root_name).map_err(js_error)
    }

    #[wasm_bindgen(js_name = rootRawXmlTreeJson)]
    pub fn root_raw_xml_tree_json(&self, root_name: &str) -> Result<String, JsValue> {
        crate::editor_bridge::root_raw_xml_tree_json(self.document.yrs_doc(), root_name)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = writeRootPmDocJson)]
    pub fn write_root_pm_doc_json(
        &mut self,
        root_name: &str,
        doc_json: &str,
    ) -> Result<Vec<u8>, JsValue> {
        crate::editor_bridge::write_root_pm_doc_json(self.document.yrs_doc(), root_name, doc_json)
            .map_err(js_error)?;
        self.take_update()
    }

    #[wasm_bindgen(js_name = isSectionSeeded)]
    #[must_use]
    pub fn is_section_seeded(&self, section_key: &str) -> bool {
        crate::editor_bridge::is_section_seeded(self.document.yrs_doc(), section_key)
    }

    #[wasm_bindgen(js_name = hasSectionSeedEntry)]
    #[must_use]
    pub fn has_section_seed_entry(&self, section_key: &str) -> bool {
        crate::editor_bridge::has_section_seed_entry(self.document.yrs_doc(), section_key)
    }

    #[wasm_bindgen(js_name = setSectionSeeded)]
    pub fn set_section_seeded(
        &mut self,
        section_key: &str,
        value: bool,
    ) -> Result<Vec<u8>, JsValue> {
        crate::editor_bridge::set_section_seeded(self.document.yrs_doc(), section_key, value);
        self.take_update()
    }

    #[wasm_bindgen(js_name = claimSeedToken)]
    pub fn claim_seed_token(&mut self, section_key: &str, token: &str) -> Result<Vec<u8>, JsValue> {
        if !crate::editor_bridge::claim_seed_token(self.document.yrs_doc(), section_key, token) {
            return Ok(Vec::new());
        }
        self.take_update()
    }

    #[wasm_bindgen(js_name = seedTokenMatches)]
    #[must_use]
    pub fn seed_token_matches(&self, section_key: &str, token: &str) -> bool {
        crate::editor_bridge::seed_token_matches(self.document.yrs_doc(), section_key, token)
    }

    #[wasm_bindgen(js_name = seedRootIfEmpty)]
    pub fn seed_root_if_empty(
        &mut self,
        root_name: &str,
        section_key: &str,
        doc_json: &str,
        flow: bool,
    ) -> Result<Vec<u8>, JsValue> {
        let seeded = crate::editor_bridge::seed_root_if_empty(
            self.document.yrs_doc(),
            root_name,
            section_key,
            doc_json,
            flow,
        )
        .map_err(js_error)?;
        if !seeded {
            return Ok(Vec::new());
        }
        self.take_update()
    }
    #[wasm_bindgen(js_name = readsPropertiesById)]
    #[must_use]
    pub fn reads_properties_by_id(&self) -> bool {
        self.document.reads_properties_by_id()
    }
    #[wasm_bindgen(js_name = createProperty)]
    pub fn create_property(
        &mut self,
        page_id: &str,
        name: &str,
        value_json: &str,
        now: f64,
    ) -> Result<CreatedProperty, JsValue> {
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
    #[wasm_bindgen(js_name = renameProperty)]
    pub fn rename_property(&mut self, id: &str, name: &str) -> Result<Vec<u8>, JsValue> {
        self.document.rename_property(id, name).map_err(js_error)?;
        self.take_update()
    }
    #[wasm_bindgen(js_name = setPropertyValue)]
    pub fn set_property_value(&mut self, id: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_property_value(id, &serde_json::from_str(value_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }
    #[wasm_bindgen(js_name = removePropertyById)]
    pub fn remove_property_by_id(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_property_by_id(id).map_err(js_error)?;
        self.take_update()
    }
    #[wasm_bindgen(js_name = propertiesById)]
    pub fn properties_by_id(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.properties_by_id().map_err(js_error)?)
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name = projectPropertiesByName)]
    pub fn project_properties_by_name(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.project_by_name().map_err(js_error)?).map_err(js_error)
    }
    #[wasm_bindgen(js_name = setPropertySchemaContext)]
    #[expect(
        clippy::needless_pass_by_value,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "wasm-bindgen passes optional strings by value and JS versions as finite non-negative numbers"
    )]
    pub fn set_property_schema_context(&mut self, folder_key: Option<String>, version: f64) {
        let version = if version.is_finite() && version >= 0.0 {
            version.trunc() as u64
        } else {
            0
        };
        self.document
            .set_property_schema_context(folder_key.as_deref(), version);
    }
    #[wasm_bindgen(js_name = propertySchemaVersions)]
    pub fn property_schema_versions(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.property_schema_versions()).map_err(js_error)
    }
    #[wasm_bindgen(js_name = propertySchemaVersionFor)]
    #[must_use]
    #[expect(
        clippy::cast_precision_loss,
        reason = "schema versions fit within JS safe integer range"
    )]
    pub fn property_schema_version_for(&self, folder_key: &str) -> f64 {
        self.document.property_schema_version_for(folder_key) as f64
    }
    #[wasm_bindgen(js_name = validatePropertiesAgainstSchema)]
    pub fn validate_properties_against_schema(&self, entries_json: &str) -> Result<(), JsValue> {
        let schema: Vec<planrs_api::PropertySchemaEntry> =
            serde_json::from_str(entries_json).map_err(js_error)?;
        self.document
            .validate_properties_against_schema(&schema)
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name = validateIncomingUpdateWithSchema)]
    pub fn validate_incoming_update_with_schema(
        &self,
        update: &[u8],
        entries_json: &str,
    ) -> Result<(), JsValue> {
        let schema: Vec<planrs_api::PropertySchemaEntry> =
            serde_json::from_str(entries_json).map_err(js_error)?;
        self.document
            .validate_incoming_update_with_schema(update, &schema)
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name = reconcilePropertiesWithSchema)]
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "JS version numbers are finite non-negative safe integers"
    )]
    pub fn reconcile_properties_with_schema(
        &mut self,
        page_id: &str,
        folder_key: &str,
        schema_version: f64,
        entries_json: &str,
        now: f64,
    ) -> Result<Vec<u8>, JsValue> {
        let schema: Vec<planrs_api::PropertySchemaEntry> =
            serde_json::from_str(entries_json).map_err(js_error)?;
        let version = if schema_version.is_finite() && schema_version >= 0.0 {
            schema_version.trunc() as u64
        } else {
            0
        };
        let now = planrs_crdt::created_from_js_clock(now);
        let changed = self
            .document
            .reconcile_properties_with_schema(page_id, folder_key, version, &schema, now)
            .map_err(js_error)?;
        if !changed {
            return Ok(Vec::new());
        }
        self.take_update()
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
    #[wasm_bindgen(js_name = addBlocks)]
    pub fn add_blocks(&mut self, blocks_json: &str) -> Result<Vec<u8>, JsValue> {
        let blocks: Vec<NewBlock> = serde_json::from_str(blocks_json).map_err(js_error)?;
        self.document.add_blocks(&blocks).map_err(js_error)?;
        self.take_update()
    }
    #[wasm_bindgen(js_name = labelRichText)]
    #[must_use]
    pub fn label_rich_text(&self, id: &str) -> Option<String> {
        self.document.label_rich_text(id)
    }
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
    #[wasm_bindgen(js_name = removeBlockTrees)]
    pub fn remove_block_trees(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
        self.document.remove_block_trees(&ids).map_err(js_error)?;
        self.take_update()
    }
    #[wasm_bindgen(js_name = patchBlock)]
    pub fn patch_block(&mut self, id: &str, patch_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .patch_block(id, &serde_json::from_str(patch_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }
    #[wasm_bindgen(js_name = setBlockFields)]
    pub fn set_block_fields(&mut self, id: &str, fields_json: &str) -> Result<Vec<u8>, JsValue> {
        self.document
            .set_block_fields(id, &serde_json::from_str(fields_json).map_err(js_error)?)
            .map_err(js_error)?;
        self.take_update()
    }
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
    #[wasm_bindgen(js_name = blocksInside)]
    pub fn blocks_inside(&self, parent: &str) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.blocks_inside(parent).map_err(js_error)?)
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name = block)]
    pub fn block(&self, id: &str) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.block(id).map_err(js_error)?).map_err(js_error)
    }
    #[wasm_bindgen(js_name = removeBlocks)]
    pub fn remove_blocks(&mut self, ids_json: &str) -> Result<Vec<u8>, JsValue> {
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(js_error)?;
        self.document.remove_blocks(&ids).map_err(js_error)?;
        self.take_update()
    }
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
    #[wasm_bindgen(js_name = removeBlock)]
    pub fn remove_block(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
        self.document.remove_block(id).map_err(js_error)?;
        self.take_update()
    }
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
    #[wasm_bindgen(js_name = mentions)]
    pub fn mentions(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.mentions()).map_err(js_error)
    }
    #[wasm_bindgen(js_name = setMention)]
    pub fn set_mention(&mut self, id: &str, tagged: bool) -> Result<Vec<u8>, JsValue> {
        if tagged {
            self.document.set_mention(id).map_err(js_error)?;
        } else {
            self.document.remove_mention(id);
        }
        self.take_update()
    }
    #[wasm_bindgen(js_name = reconcileMentions)]
    pub fn reconcile_mentions(&mut self) -> Result<Vec<u8>, JsValue> {
        self.document.reconcile_mentions();
        self.take_update()
    }
    #[wasm_bindgen(js_name = commenters)]
    pub fn commenters(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.commenters()).map_err(js_error)
    }
    #[wasm_bindgen(js_name = setCommenter)]
    pub fn set_commenter(&mut self, id: &str, commented: bool) -> Result<Vec<u8>, JsValue> {
        if commented {
            self.document.set_commenter(id).map_err(js_error)?;
        } else {
            self.document.remove_commenter(id);
        }
        self.take_update()
    }
    #[wasm_bindgen(js_name = reconcileCommenters)]
    pub fn reconcile_commenters(&mut self) -> Result<Vec<u8>, JsValue> {
        self.document.reconcile_commenters();
        self.take_update()
    }
    #[wasm_bindgen(js_name = listIds)]
    pub fn list_ids(&self, name: &str) -> Result<String, JsValue> {
        let ids = self.document.list_ids(name).map_err(js_error)?;
        serde_json::to_string(&ids).map_err(js_error)
    }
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
    #[wasm_bindgen(js_name = encodeState)]
    pub fn encode_state(&self) -> Vec<u8> {
        self.document.encode_state()
    }

    #[wasm_bindgen(js_name = takeMentionsChanged)]
    #[must_use]
    pub fn take_mentions_changed(&self) -> bool {
        self.document.take_mentions_changed()
    }

    #[wasm_bindgen(js_name = takeCommentersChanged)]
    #[must_use]
    pub fn take_commenters_changed(&self) -> bool {
        self.document.take_commenters_changed()
    }

    #[wasm_bindgen(js_name = getSection)]
    pub fn get_section(&self, section: &str) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.get_section(section).map_err(js_error)?)
            .map_err(js_error)
    }

    pub fn snapshot(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.snapshot().map_err(js_error)?).map_err(js_error)
    }

    #[wasm_bindgen(js_name = extractSearchText)]
    #[must_use]
    pub fn extract_search_text(&self) -> String {
        self.document.extract_search_text()
    }

    #[wasm_bindgen(js_name = extractSearchChunksJson)]
    pub fn extract_search_chunks_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.extract_search_chunks()).map_err(js_error)
    }

    #[wasm_bindgen(js_name = deriveTriggersJson)]
    pub fn derive_triggers_json(&self, ctx_json: &str) -> Result<String, JsValue> {
        #[derive(serde::Deserialize, Default)]
        struct DeriveCtxInput {
            #[serde(default)]
            now_ms: i64,
            #[serde(default)]
            document_id: Option<String>,
            #[serde(default)]
            writers: Option<Vec<String>>,
            #[serde(default)]
            external_properties:
                Option<BTreeMap<String, serde_json::Map<String, serde_json::Value>>>,
        }
        let parsed: DeriveCtxInput = if ctx_json.trim().is_empty() {
            DeriveCtxInput::default()
        } else {
            serde_json::from_str(ctx_json).map_err(js_error)?
        };
        let ctx = planrs_automation::TriggerDerivationContext {
            now_ms: parsed.now_ms,
            document_id: parsed.document_id.as_deref(),
            writers: parsed.writers.as_deref(),
            external_properties: parsed.external_properties.as_ref(),
        };
        serde_json::to_string(&self.document.derive_triggers(&ctx)).map_err(js_error)
    }

    #[wasm_bindgen(js_name = triggerCapableBlocksJson)]
    pub fn trigger_capable_blocks_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.document.trigger_capable_blocks()).map_err(js_error)
    }

    #[wasm_bindgen(js_name = evaluateDueTriggerJson)]
    pub fn evaluate_due_trigger_json(
        &self,
        trigger_key_json: &str,
        now_ms: f64,
        ctx_json: &str,
    ) -> Result<String, JsValue> {
        #[derive(serde::Deserialize, Default)]
        struct FireCtxInput {
            #[serde(default)]
            document_id: Option<String>,
            #[serde(default)]
            writers: Option<Vec<String>>,
            #[serde(default)]
            external_properties:
                Option<BTreeMap<String, serde_json::Map<String, serde_json::Value>>>,
            #[serde(default)]
            expected_occurrence_key: Option<String>,
        }
        let key: planrs_automation::TriggerKey =
            serde_json::from_str(trigger_key_json).map_err(js_error)?;
        let parsed: FireCtxInput = if ctx_json.trim().is_empty() {
            FireCtxInput::default()
        } else {
            serde_json::from_str(ctx_json).map_err(js_error)?
        };
        #[expect(
            clippy::cast_possible_truncation,
            reason = "JS timestamps fit i64 milliseconds"
        )]
        let now = now_ms as i64;
        let ctx = planrs_automation::TriggerFireContext {
            now_ms: now,
            document_id: parsed.document_id.as_deref(),
            writers: parsed.writers.as_deref(),
            external_properties: parsed.external_properties.as_ref(),
            expected_occurrence_key: parsed.expected_occurrence_key.as_deref(),
        };
        serde_json::to_string(&self.document.evaluate_due_trigger(&key, &ctx)).map_err(js_error)
    }
}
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
#[wasm_bindgen(js_name = trimPropertyName)]
#[must_use]
pub fn trim_property_name(name: &str) -> String {
    planrs_crdt::trim_property_name(name).to_owned()
}
#[wasm_bindgen(js_name = pagesById)]
#[must_use]
pub fn pages_by_id() -> bool {
    PAGES_BY_ID
}
#[wasm_bindgen(js_name = derivedPropertyId)]
pub fn derived_property_id(page_id: &str, name: &str) -> Result<String, JsValue> {
    planrs_crdt::derived_property_id(page_id, name).map_err(js_error)
}
#[wasm_bindgen(js_name = updateId)]
#[must_use]
pub fn update_id(update: &[u8]) -> String {
    planrs_crdt::update_id(update).unwrap_or_else(|_| planrs_crdt::update_hash_id(update))
}
#[wasm_bindgen(js_name = skimPropertySchemaVersions)]
pub fn skim_property_schema_versions(update: &[u8]) -> Result<String, JsValue> {
    let versions = planrs_crdt::skim_property_schema_versions(update).map_err(js_error)?;
    serde_json::to_string(&versions).map_err(js_error)
}
#[wasm_bindgen(js_name = parseEnumOptions)]
pub fn parse_enum_options(raw: &str) -> Result<String, JsValue> {
    let options = planrs_api::parse_enum_options(raw).map_err(js_error)?;
    serde_json::to_string(&options).map_err(js_error)
}
#[wasm_bindgen(js_name = formatEnumOptions)]
pub fn format_enum_options(options_json: &str) -> Result<String, JsValue> {
    let options: Vec<String> = serde_json::from_str(options_json).map_err(js_error)?;
    Ok(planrs_api::format_enum_options(&options))
}
