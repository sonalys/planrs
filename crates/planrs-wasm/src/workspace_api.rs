use chrono::{DateTime, Utc};
use planrs_api::{
    CollectionFilterGroup, CollectionFilterRule, DocumentId, EffectivePropertySchemaEntry,
    FolderPropertySchemaRecord, ListItemType, MAX_ENUM_OPTIONS, MAX_FOLDER_SCHEMA_PROPERTIES,
    MAX_SCHEMA_PROPERTY_NAME_LEN, PropertySchemaEntry, PropertyType, SearchableDocument,
    SearchableUser, UserId, WORKSPACE_ROOT_FOLDER_KEY, default_value_for_schema_entry,
    document_name_group, folder_ancestors_chain, fuzzy_score_candidate, highlight_query_segments,
    is_standalone_workspace_page, match_collection_rule, match_raw_filter_rule,
    matches_collection_filter, normalize_sort_name, project_property_value,
    property_value_matches_schema, resolve_folder_property_schema, resolve_search_highlight_terms,
    trim_schema_property_name, validate_enum_options, validate_folder_move_compatibility,
    validate_property_schema_entries, validate_schema_extension,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

use crate::js_error;

#[derive(Serialize)]
struct JsResolvedFolderPropertySchema {
    folder_key: String,
    effective_version: u64,
    own_version: u64,
    inherited: Vec<EffectivePropertySchemaEntry>,
    own: Vec<PropertySchemaEntry>,
    effective: Vec<EffectivePropertySchemaEntry>,
}

#[derive(Deserialize)]
struct JsSchemaEntryStub {
    #[serde(default)]
    name: String,
    #[serde(rename = "type")]
    property_type: PropertyType,
    #[serde(default)]
    item_type: Option<ListItemType>,
    #[serde(default)]
    options: Option<Vec<String>>,
    #[serde(default)]
    default_value: Option<Value>,
}

impl From<JsSchemaEntryStub> for PropertySchemaEntry {
    fn from(stub: JsSchemaEntryStub) -> Self {
        Self {
            name: stub.name,
            property_type: stub.property_type,
            item_type: stub.item_type,
            options: stub.options,
            default_value: stub.default_value,
        }
    }
}

#[derive(Deserialize)]
struct ValidateNewSchemaEntryInput {
    raw_name: String,
    property_type: PropertyType,
    #[serde(default)]
    item_type: String,
    #[serde(default)]
    enum_options: Vec<String>,
    #[serde(default)]
    inherited: Vec<EffectivePropertySchemaEntry>,
    #[serde(default)]
    own: Vec<PropertySchemaEntry>,
    #[serde(default)]
    default_value: Option<Value>,
}

#[derive(Deserialize)]
struct FolderMoveCheckItem {
    moving_folder_key: String,
    #[serde(default)]
    subtree_folder_keys: Vec<String>,
    subtree_has_documents: bool,
    #[serde(default)]
    old_parent_folder_key: Option<String>,
}

#[derive(Deserialize)]
struct ValidateFolderMovesInput {
    items: Vec<FolderMoveCheckItem>,
    #[serde(default)]
    target_parent_folder_key: Option<String>,
    #[serde(default)]
    records: Vec<FolderPropertySchemaRecord>,
}

fn canonical_root_chain(folder_key: &str) -> Vec<String> {
    let mut chain: Vec<String> = folder_ancestors_chain(folder_key)
        .into_iter()
        .rev()
        .map(|segment| segment.to_ascii_lowercase())
        .collect();
    if chain.is_empty() {
        return chain;
    }
    if chain[0] != WORKSPACE_ROOT_FOLDER_KEY {
        chain.insert(0, WORKSPACE_ROOT_FOLDER_KEY.to_owned());
    }
    chain
}

fn resolve_schema_with_workspace_root(
    folder_key: &str,
    records: &[FolderPropertySchemaRecord],
) -> planrs_api::ResolvedFolderPropertySchema {
    let trimmed = folder_key.trim().trim_matches('/').to_ascii_lowercase();
    let mut normalized_records = Vec::with_capacity(records.len());
    for record in records {
        let mut cloned = record.clone();
        cloned.folder_key = cloned
            .folder_key
            .trim()
            .trim_matches('/')
            .to_ascii_lowercase();
        normalized_records.push(cloned);
    }
    let direct = resolve_folder_property_schema(&trimmed, &normalized_records);
    if trimmed.is_empty()
        || trimmed == WORKSPACE_ROOT_FOLDER_KEY
        || trimmed.starts_with(&format!("{WORKSPACE_ROOT_FOLDER_KEY}/"))
    {
        return direct;
    }
    let has_workspace_root = normalized_records
        .iter()
        .any(|r| r.folder_key == WORKSPACE_ROOT_FOLDER_KEY);
    if !has_workspace_root {
        return direct;
    }
    let prefixed = format!("{WORKSPACE_ROOT_FOLDER_KEY}/{trimmed}");
    let mut prefixed_records = Vec::with_capacity(normalized_records.len());
    for record in normalized_records {
        let mut cloned = record;
        if cloned.folder_key != WORKSPACE_ROOT_FOLDER_KEY
            && !cloned
                .folder_key
                .starts_with(&format!("{WORKSPACE_ROOT_FOLDER_KEY}/"))
        {
            cloned.folder_key = format!("{WORKSPACE_ROOT_FOLDER_KEY}/{}", cloned.folder_key);
        }
        prefixed_records.push(cloned);
    }
    let mut resolved = resolve_folder_property_schema(&prefixed, &prefixed_records);
    resolved.folder_key = trimmed;
    let strip_prefix = format!("{WORKSPACE_ROOT_FOLDER_KEY}/");
    for entry in resolved
        .inherited_entries
        .iter_mut()
        .chain(resolved.effective_entries.iter_mut())
    {
        if let Some(rest) = entry.source_folder_key.strip_prefix(&strip_prefix) {
            entry.source_folder_key = rest.to_owned();
        }
    }
    resolved
}

#[wasm_bindgen(js_name = folderAncestorsChain)]
pub fn folder_ancestors_chain_wasm(folder_key: &str) -> Result<String, JsValue> {
    serde_json::to_string(&canonical_root_chain(folder_key)).map_err(js_error)
}

#[wasm_bindgen(js_name = resolveFolderPropertySchema)]
pub fn resolve_folder_property_schema_wasm(
    folder_key: &str,
    records_json: &str,
) -> Result<String, JsValue> {
    let records: Vec<FolderPropertySchemaRecord> =
        serde_json::from_str(records_json).map_err(js_error)?;
    let resolved = resolve_schema_with_workspace_root(folder_key, &records);
    let out = JsResolvedFolderPropertySchema {
        folder_key: resolved.folder_key,
        effective_version: resolved.effective_version,
        own_version: resolved.version,
        inherited: resolved.inherited_entries,
        own: resolved.own_entries,
        effective: resolved.effective_entries,
    };
    serde_json::to_string(&out).map_err(js_error)
}

#[wasm_bindgen(js_name = effectiveSchemaVersionFor)]
pub fn effective_schema_version_for_wasm(
    folder_key: &str,
    records_json: &str,
) -> Result<u64, JsValue> {
    let records: Vec<FolderPropertySchemaRecord> =
        serde_json::from_str(records_json).map_err(js_error)?;
    Ok(resolve_schema_with_workspace_root(folder_key, &records).effective_version)
}

#[wasm_bindgen(js_name = defaultSchemaValue)]
pub fn default_schema_value_wasm(entry_json: &str) -> Result<String, JsValue> {
    let stub: JsSchemaEntryStub = serde_json::from_str(entry_json).map_err(js_error)?;
    let entry: PropertySchemaEntry = stub.into();
    serde_json::to_string(&default_value_for_schema_entry(&entry)).map_err(js_error)
}

#[wasm_bindgen(js_name = propertyValueMatchesSchemaEntry)]
pub fn property_value_matches_schema_entry_wasm(
    value_json: &str,
    entry_json: &str,
) -> Result<bool, JsValue> {
    let value: Value = serde_json::from_str(value_json).map_err(js_error)?;
    let stub: JsSchemaEntryStub = serde_json::from_str(entry_json).map_err(js_error)?;
    let entry: PropertySchemaEntry = stub.into();
    Ok(property_value_matches_schema(&value, &entry))
}

#[wasm_bindgen(js_name = validateEnumOptionDraft)]
pub fn validate_enum_option_draft_wasm(raw: &str, existing_json: &str) -> Result<String, JsValue> {
    let existing: Vec<String> = serde_json::from_str(existing_json).map_err(js_error)?;
    let trimmed = trim_schema_property_name(raw);
    if trimmed.is_empty() {
        return serde_json::to_string(&json!({
            "ok": false,
            "error": "Enter an option value."
        }))
        .map_err(js_error);
    }
    let mut combined = existing;
    combined.push(trimmed.to_owned());
    match validate_enum_options(&combined) {
        Ok(normalized) => {
            let value = normalized
                .last()
                .cloned()
                .unwrap_or_else(|| trimmed.to_owned());
            serde_json::to_string(&json!({ "ok": true, "value": value })).map_err(js_error)
        }
        Err(error) => {
            serde_json::to_string(&json!({ "ok": false, "error": error })).map_err(js_error)
        }
    }
}

#[wasm_bindgen(js_name = validateNewSchemaEntry)]
pub fn validate_new_schema_entry_wasm(input_json: &str) -> Result<String, JsValue> {
    let input: ValidateNewSchemaEntryInput = serde_json::from_str(input_json).map_err(js_error)?;
    let name = trim_schema_property_name(&input.raw_name).to_owned();
    if name.is_empty() {
        return serde_json::to_string(&json!({
            "ok": false,
            "problem": { "field": "name", "message": "Enter a property name." }
        }))
        .map_err(js_error);
    }
    if name.chars().count() > MAX_SCHEMA_PROPERTY_NAME_LEN {
        return serde_json::to_string(&json!({
            "ok": false,
            "problem": {
                "field": "name",
                "message": format!("Property names must be at most {MAX_SCHEMA_PROPERTY_NAME_LEN} characters.")
            }
        }))
        .map_err(js_error);
    }
    if let Some(inherited) = input.inherited.iter().find(|entry| entry.name == name) {
        return serde_json::to_string(&json!({
            "ok": false,
            "problem": {
                "field": "name",
                "message": if inherited.structural {
                    format!("\"{name}\" is inherited from Workspace (structural) and cannot be overridden.")
                } else {
                    format!("\"{name}\" is inherited from {} and cannot be overridden.", inherited.source_folder_key)
                },
                "inheritedSource": inherited.source_folder_key,
                "inheritedStructural": inherited.structural
            }
        }))
        .map_err(js_error);
    }
    if input.own.iter().any(|entry| entry.name == name) {
        return serde_json::to_string(&json!({
            "ok": false,
            "problem": {
                "field": "name",
                "message": format!("\"{name}\" is already defined on this directory.")
            }
        }))
        .map_err(js_error);
    }
    if input.own.len() >= MAX_FOLDER_SCHEMA_PROPERTIES {
        return serde_json::to_string(&json!({
            "ok": false,
            "problem": {
                "field": "name",
                "message": format!("A directory may define at most {MAX_FOLDER_SCHEMA_PROPERTIES} properties.")
            }
        }))
        .map_err(js_error);
    }

    let item_type = if input.property_type == PropertyType::List {
        let Some(parsed) = ListItemType::parse(&input.item_type) else {
            return serde_json::to_string(&json!({
                "ok": false,
                "problem": { "field": "itemType", "message": "Choose a valid list item type." }
            }))
            .map_err(js_error);
        };
        Some(parsed)
    } else {
        None
    };

    let options = if input.property_type == PropertyType::Enum {
        if input.enum_options.is_empty() {
            return serde_json::to_string(&json!({
                "ok": false,
                "problem": { "field": "options", "message": "Add at least one option for an enum property." }
            }))
            .map_err(js_error);
        }
        if input.enum_options.len() > MAX_ENUM_OPTIONS {
            return serde_json::to_string(&json!({
                "ok": false,
                "problem": {
                    "field": "options",
                    "message": format!("Enum properties may define at most {MAX_ENUM_OPTIONS} options.")
                }
            }))
            .map_err(js_error);
        }
        match validate_enum_options(&input.enum_options) {
            Ok(normalized) => Some(normalized),
            Err(error) => {
                return serde_json::to_string(&json!({
                    "ok": false,
                    "problem": { "field": "options", "message": error }
                }))
                .map_err(js_error);
            }
        }
    } else {
        None
    };

    let default_value = input.default_value.filter(|v| !v.is_null());
    let candidate = PropertySchemaEntry {
        name,
        property_type: input.property_type,
        item_type,
        options,
        default_value: default_value.clone(),
    };
    if let Err(error) =
        validate_schema_extension(std::slice::from_ref(&candidate), &input.inherited)
    {
        return serde_json::to_string(&json!({
            "ok": false,
            "problem": { "field": "name", "message": error }
        }))
        .map_err(js_error);
    }
    let validated = match validate_property_schema_entries(std::slice::from_ref(&candidate)) {
        Ok(mut list) => list.pop().unwrap_or(candidate),
        Err(error) => {
            let field = if default_value.is_some()
                && !property_value_matches_schema(
                    default_value.as_ref().unwrap_or(&Value::Null),
                    &candidate,
                ) {
                "defaultValue"
            } else {
                "name"
            };
            return serde_json::to_string(&json!({
                "ok": false,
                "problem": { "field": field, "message": error }
            }))
            .map_err(js_error);
        }
    };
    serde_json::to_string(&json!({ "ok": true, "entry": validated })).map_err(js_error)
}

#[wasm_bindgen(js_name = validateFolderMoveCompatibility)]
pub fn validate_folder_move_compatibility_wasm(input_json: &str) -> Result<String, JsValue> {
    let input: ValidateFolderMovesInput = serde_json::from_str(input_json).map_err(js_error)?;
    for item in &input.items {
        if let Err(error) = validate_folder_move_compatibility(
            &item.moving_folder_key,
            &item.subtree_folder_keys,
            item.subtree_has_documents,
            item.old_parent_folder_key.as_deref(),
            input.target_parent_folder_key.as_deref(),
            &input.records,
        ) {
            return serde_json::to_string(&json!({ "ok": false, "error": error }))
                .map_err(js_error);
        }
    }
    serde_json::to_string(&json!({ "ok": true })).map_err(js_error)
}

#[derive(Deserialize)]
struct JsDocForFilter {
    #[serde(default)]
    properties: Value,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    deleted_at: Option<String>,
}

fn parse_optional_rfc3339(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

#[derive(Serialize)]
struct CleanFilterRule {
    property: String,
    operator: planrs_api::CollectionFilterOperator,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<String>,
}

#[derive(Serialize)]
struct CleanFilterGroup {
    #[serde(rename = "match")]
    match_mode: planrs_api::CollectionMatchMode,
    rules: Vec<CleanFilterRule>,
}

#[wasm_bindgen(js_name = normalizeSortName)]
#[must_use]
pub fn normalize_sort_name_wasm(title: &str) -> String {
    normalize_sort_name(Some(title))
}

#[wasm_bindgen(js_name = documentNameGroup)]
#[must_use]
pub fn document_name_group_wasm(title: &str) -> String {
    document_name_group(&normalize_sort_name(Some(title)))
}

#[wasm_bindgen(js_name = parseCollectionFilterGroup)]
#[must_use]
pub fn parse_collection_filter_group_wasm(raw_json: &str) -> String {
    let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
        return "null".to_owned();
    };
    let Some(obj) = val.as_object() else {
        return "null".to_owned();
    };
    let has_match = obj
        .get("match")
        .and_then(Value::as_str)
        .is_some_and(|m| m == "all" || m == "any");
    let has_rules = obj.get("rules").is_some_and(Value::is_array);
    if !has_match || !has_rules {
        return "null".to_owned();
    }
    let Ok(group) = CollectionFilterGroup::parse_json(raw_json) else {
        return "null".to_owned();
    };
    let clean = CleanFilterGroup {
        match_mode: group.match_mode,
        rules: group
            .rules
            .into_iter()
            .map(|r| CleanFilterRule {
                property: r.property.trim().to_owned(),
                operator: r.operator,
                value: r.value,
            })
            .collect(),
    };
    serde_json::to_string(&clean).unwrap_or_else(|_| "null".to_owned())
}

fn doc_matches_collection_group(doc: &JsDocForFilter, group: &CollectionFilterGroup) -> bool {
    if doc
        .deleted_at
        .as_deref()
        .is_some_and(|raw| !raw.trim().is_empty())
    {
        return false;
    }
    if !is_standalone_workspace_page(&doc.properties) {
        return false;
    }
    let created = parse_optional_rfc3339(&doc.created_at).unwrap_or_else(Utc::now);
    let updated = parse_optional_rfc3339(&doc.updated_at).unwrap_or_else(Utc::now);
    matches_collection_filter(&doc.properties, created, updated, group)
}

#[wasm_bindgen(js_name = matchesCollectionFilter)]
pub fn matches_collection_filter_wasm(doc_json: &str, group_json: &str) -> Result<bool, JsValue> {
    let doc: JsDocForFilter = serde_json::from_str(doc_json).map_err(js_error)?;
    let Ok(group) = serde_json::from_str::<CollectionFilterGroup>(group_json) else {
        return Ok(false);
    };
    Ok(doc_matches_collection_group(&doc, &group))
}

#[wasm_bindgen(js_name = filterCollectionIndices)]
pub fn filter_collection_indices_wasm(
    docs_json: &str,
    group_json: &str,
) -> Result<String, JsValue> {
    let docs: Vec<JsDocForFilter> = serde_json::from_str(docs_json).map_err(js_error)?;
    let Ok(group) = serde_json::from_str::<CollectionFilterGroup>(group_json) else {
        return Ok("[]".to_owned());
    };
    if group.rules.is_empty() {
        return Ok("[]".to_owned());
    }
    let indices: Vec<usize> = docs
        .iter()
        .enumerate()
        .filter_map(|(idx, doc)| doc_matches_collection_group(doc, &group).then_some(idx))
        .collect();
    serde_json::to_string(&indices).map_err(js_error)
}

#[wasm_bindgen(js_name = matchesFilterRules)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen passes optional strings by value"
)]
pub fn matches_filter_rules_wasm(
    doc_json: &str,
    rules_json: &str,
    title_override: Option<String>,
) -> Result<bool, JsValue> {
    let doc: JsDocForFilter = serde_json::from_str(doc_json).map_err(js_error)?;
    let rules: Vec<CollectionFilterRule> = serde_json::from_str(rules_json).map_err(js_error)?;
    let created = parse_optional_rfc3339(&doc.created_at);
    let updated = parse_optional_rfc3339(&doc.updated_at);
    let deleted = doc.deleted_at.as_deref().and_then(parse_optional_rfc3339);
    let title_ref = title_override.as_deref();
    Ok(rules.iter().all(|rule| {
        match_collection_rule(&doc.properties, created, updated, deleted, title_ref, rule)
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsProjectedProperty {
    text_val: Option<String>,
    num_val: Option<f64>,
    bool_val: Option<bool>,
    date_val: Option<String>,
    ref_val: Option<String>,
    list_vals: Option<Vec<String>>,
    is_empty: bool,
}

#[wasm_bindgen(js_name = projectPropertyValue)]
pub fn project_property_value_wasm(raw_json: &str) -> Result<String, JsValue> {
    let val: Value = serde_json::from_str(raw_json).map_err(js_error)?;
    let projected = project_property_value(&val);
    let out = JsProjectedProperty {
        text_val: projected.text_val,
        num_val: projected.num_val,
        bool_val: projected.bool_val,
        date_val: projected.date_val,
        ref_val: projected.ref_val,
        list_vals: projected.list_vals,
        is_empty: projected.is_empty,
    };
    serde_json::to_string(&out).map_err(js_error)
}

#[wasm_bindgen(js_name = matchesRawFilterRule)]
pub fn matches_raw_filter_rule_wasm(
    raw_value_json: &str,
    rule_json: &str,
) -> Result<bool, JsValue> {
    let rule: CollectionFilterRule = serde_json::from_str(rule_json).map_err(js_error)?;
    if raw_value_json.is_empty() {
        return Ok(match_raw_filter_rule(None, &rule));
    }
    let val: Value = serde_json::from_str(raw_value_json).map_err(js_error)?;
    Ok(match_raw_filter_rule(Some(&val), &rule))
}

#[derive(Deserialize)]
struct JsHighlightUser {
    id: String,
    username: String,
    #[serde(default)]
    first_name: Option<String>,
    #[serde(default)]
    last_name: Option<String>,
    #[serde(default)]
    groups: Vec<String>,
}

#[derive(Deserialize)]
struct JsHighlightGroup {
    name: String,
}

#[derive(Deserialize)]
struct JsHighlightDoc {
    id: String,
    title: String,
}

#[derive(Deserialize)]
struct HighlightTermsInput {
    query: String,
    #[serde(default)]
    users: Vec<JsHighlightUser>,
    #[serde(default)]
    groups: Vec<JsHighlightGroup>,
    #[serde(default)]
    docs: Vec<JsHighlightDoc>,
    #[serde(default)]
    current_user_id: Option<String>,
}

#[wasm_bindgen(js_name = fuzzyScoreCandidate)]
#[must_use]
pub fn fuzzy_score_candidate_wasm(query: &str, title: &str, extra: &str) -> i32 {
    fuzzy_score_candidate(query, title, extra).unwrap_or(-1)
}

#[wasm_bindgen(js_name = resolveSearchHighlightTerms)]
pub fn resolve_search_highlight_terms_wasm(input_json: &str) -> Result<String, JsValue> {
    let input: HighlightTermsInput = serde_json::from_str(input_json).map_err(js_error)?;
    let parsed_users: Vec<(UserId, &JsHighlightUser)> = input
        .users
        .iter()
        .filter_map(|u| UserId::parse(&u.id).ok().map(|id| (id, u)))
        .collect();
    let searchable_users: Vec<SearchableUser<'_>> = parsed_users
        .iter()
        .map(|(id, u)| SearchableUser {
            id: *id,
            username: &u.username,
            first_name: u.first_name.as_deref(),
            last_name: u.last_name.as_deref(),
            groups: &u.groups,
        })
        .collect();
    let group_names: Vec<&str> = input.groups.iter().map(|g| g.name.as_str()).collect();
    let parsed_docs: Vec<(DocumentId, &str)> = input
        .docs
        .iter()
        .filter_map(|d| {
            DocumentId::parse(&d.id)
                .ok()
                .map(|id| (id, d.title.as_str()))
        })
        .collect();
    let searchable_docs: Vec<SearchableDocument<'_>> = parsed_docs
        .iter()
        .map(|(id, title)| SearchableDocument { id: *id, title })
        .collect();
    let current_uid = input
        .current_user_id
        .as_deref()
        .and_then(|raw| UserId::parse(raw).ok());
    let terms = resolve_search_highlight_terms(
        &input.query,
        &searchable_users,
        &group_names,
        &searchable_docs,
        current_uid,
    );
    serde_json::to_string(&terms).map_err(js_error)
}

#[wasm_bindgen(js_name = highlightQuerySegments)]
pub fn highlight_query_segments_wasm(
    text: &str,
    query: &str,
    extra_terms_json: &str,
) -> Result<String, JsValue> {
    let extra_terms: Vec<String> = if extra_terms_json.is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(extra_terms_json).map_err(js_error)?
    };
    let segments = highlight_query_segments(text, query, &extra_terms);
    serde_json::to_string(&segments).map_err(js_error)
}
