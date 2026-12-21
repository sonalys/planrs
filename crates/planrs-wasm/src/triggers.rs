use std::collections::BTreeMap;

use planrs_automation::{
    DocumentTriggerProjection, ExistingTriggerState, PollBlockConfig, PollDeadlineSource,
    PollOptionState, TriggerCatalog, TriggerOwnerKind, TriggerRegistry, effective_poll_deadline,
    format_poll_deadline_utc, is_poll_closed, normalize_poll_option, parse_poll_config,
    parse_poll_deadline, parse_poll_deadline_reference, parse_poll_deadline_source,
    poll_options_from_blocks, poll_totals, reconcile_triggers,
    resolve_poll_deadline_from_properties,
};
use serde_json::{Map, Value};
use wasm_bindgen::prelude::*;

use crate::js_error;

#[wasm_bindgen(js_name = triggerCatalog)]
pub fn trigger_catalog() -> Result<String, JsValue> {
    let plugin_catalog = planrs_automation::plugins::catalog();
    let catalog =
        TriggerCatalog::from_parts(TriggerRegistry::global().catalog().clone(), &plugin_catalog);
    serde_json::to_string(&catalog).map_err(js_error)
}

#[wasm_bindgen(js_name = reconcileTriggersJson)]
pub fn reconcile_triggers_json(
    existing_owners_json: &str,
    existing_triggers_json: &str,
    derived_json: &str,
    now_ms: f64,
    suppress_past: bool,
) -> Result<String, JsValue> {
    let existing_owners: Vec<(TriggerOwnerKind, String)> =
        serde_json::from_str(existing_owners_json).map_err(js_error)?;
    let existing_triggers: Vec<ExistingTriggerState> =
        serde_json::from_str(existing_triggers_json).map_err(js_error)?;
    let derived: DocumentTriggerProjection =
        serde_json::from_str(derived_json).map_err(js_error)?;
    #[expect(
        clippy::cast_possible_truncation,
        reason = "JS timestamps fit i64 milliseconds"
    )]
    let now = now_ms as i64;
    let plan = reconcile_triggers(
        &existing_owners,
        &existing_triggers,
        &derived,
        now,
        suppress_past,
    );
    serde_json::to_string(&plan).map_err(js_error)
}

#[wasm_bindgen(js_name = resolvePollDeadlineJson)]
pub fn resolve_poll_deadline_json(
    poll_config_json: &str,
    properties_by_doc_json: &str,
) -> Result<String, JsValue> {
    let poll_cfg: Value = serde_json::from_str(poll_config_json).map_err(js_error)?;
    let properties_by_doc: BTreeMap<String, Map<String, Value>> =
        if properties_by_doc_json.trim().is_empty() {
            BTreeMap::new()
        } else {
            serde_json::from_str(properties_by_doc_json).map_err(js_error)?
        };
    let (source, _closed) = parse_poll_deadline_source(&poll_cfg);
    let resolved_ms = match source {
        PollDeadlineSource::Static(ms) => Some(ms),
        PollDeadlineSource::Ref {
            document_id,
            property,
        } => properties_by_doc
            .get(&document_id)
            .or_else(|| {
                let lower = document_id.to_ascii_lowercase();
                properties_by_doc.get(&lower)
            })
            .and_then(|props| resolve_poll_deadline_from_properties(props, &property)),
        PollDeadlineSource::None => None,
    };
    let iso = resolved_ms.and_then(format_poll_deadline_utc);
    serde_json::to_string(&iso).map_err(js_error)
}

#[wasm_bindgen(js_name = parsePollDeadlineReference)]
pub fn parse_poll_deadline_reference_wasm(raw_json: &str) -> Result<String, JsValue> {
    let raw: Value = serde_json::from_str(raw_json).map_err(js_error)?;
    serde_json::to_string(&parse_poll_deadline_reference(&raw)).map_err(js_error)
}

#[wasm_bindgen(js_name = parsePollDeadline)]
pub fn parse_poll_deadline_wasm(raw: &str) -> Result<String, JsValue> {
    serde_json::to_string(&parse_poll_deadline(raw)).map_err(js_error)
}

#[wasm_bindgen(js_name = parsePollConfig)]
pub fn parse_poll_config_wasm(raw_json: &str) -> Result<String, JsValue> {
    let raw: Value = serde_json::from_str(raw_json).map_err(js_error)?;
    serde_json::to_string(&parse_poll_config(&raw)).map_err(js_error)
}

#[wasm_bindgen(js_name = normalizePollOption)]
pub fn normalize_poll_option_wasm(block_json: &str) -> Result<String, JsValue> {
    let block: Map<String, Value> = serde_json::from_str(block_json).map_err(js_error)?;
    serde_json::to_string(&normalize_poll_option(&block)).map_err(js_error)
}

#[wasm_bindgen(js_name = pollOptionsFromBlocks)]
pub fn poll_options_from_blocks_wasm(blocks_json: &str) -> Result<String, JsValue> {
    let blocks: Vec<Value> = serde_json::from_str(blocks_json).map_err(js_error)?;
    serde_json::to_string(&poll_options_from_blocks(&blocks)).map_err(js_error)
}

#[wasm_bindgen(js_name = effectivePollDeadline)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands an optional string over by value"
)]
pub fn effective_poll_deadline_wasm(
    poll_json: &str,
    resolved_deadline: Option<String>,
) -> Result<Option<String>, JsValue> {
    let poll: PollBlockConfig = serde_json::from_str(poll_json).map_err(js_error)?;
    Ok(effective_poll_deadline(&poll, resolved_deadline.as_deref()))
}

#[wasm_bindgen(js_name = isPollClosed)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen hands an optional string over by value"
)]
pub fn is_poll_closed_wasm(
    poll_json: &str,
    now_ms: f64,
    resolved_deadline: Option<String>,
) -> Result<bool, JsValue> {
    let poll: PollBlockConfig = serde_json::from_str(poll_json).map_err(js_error)?;
    #[expect(
        clippy::cast_possible_truncation,
        reason = "JS timestamps fit i64 milliseconds"
    )]
    let now = now_ms as i64;
    Ok(is_poll_closed(&poll, now, resolved_deadline.as_deref()))
}

#[wasm_bindgen(js_name = pollTotals)]
pub fn poll_totals_wasm(options_json: &str) -> Result<String, JsValue> {
    let options: Vec<PollOptionState> = serde_json::from_str(options_json).map_err(js_error)?;
    serde_json::to_string(&poll_totals(&options)).map_err(js_error)
}
