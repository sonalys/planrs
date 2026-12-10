//! Automation expressions as documents (DR-0074, package E2), as the
//! browser reaches them through WASM: the expression format of
//! `planrs-richtext` and the document service of `planrs-automation`. Each
//! function takes and gives JSON that [`wasm`] hands across as text, one
//! call per change of the field.
//!
//! As in `rich_text.rs`, what a writer hands is never a reason to throw: a
//! document that is not read is an answer (`{ "error": … }`). Every input
//! a writer hands (the field's JSON, stored XML, pasted text) is refused
//! past 32 KiB before any of it is read, as the format's reader refuses
//! ([`planrs_richtext::expression::MAX_INPUT_BYTES`]); the names' types the app hands are bounded too
//! ([`MAX_ENV_BYTES`]). Only types that are not JSON of the language's
//! types are an error, the caller's mistake.

use planrs_automation::dsl::document::{
    self, ImportError, Labels, is_item_name, labelled, value_name, within_limits,
};
use planrs_automation::dsl::header::{HeaderContext, check_header, check_header_with};
use planrs_automation::dsl::scope::{FORMULA, Rule};
use planrs_automation::dsl::{Env, Type};
use planrs_richtext::expression::{
    Expression, NotUnderstood, PmError, ReadError, from_pm_json, read, to_pm_json, value_attrs,
    write,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

/// The longest JSON of the names' types (`env`) or of the type expected
/// a check or a completion reads, in bytes: the app's own, not a writer's,
/// and larger than a document, since a table's row type names each of its
/// columns.
pub const MAX_ENV_BYTES: usize = 256 * 1024;

/// The answer for the field's JSON that is not read.
fn pm_error(error: PmError) -> Value {
    json!({
        "error": match error {
            PmError::TooLarge => "tooLarge",
            PmError::Malformed => "malformed",
        }
    })
}

/// The field's JSON read as the canonical document, and that document's
/// JSON when it differs from what the field holds (DR-0074 decision 7).
fn read_pm(pm_json: &str) -> Result<(Expression, Option<Value>), Value> {
    let document = from_pm_json(pm_json).map_err(pm_error)?;
    let canonical = to_pm_json(&document);
    let held: Option<Value> = serde_json::from_str(pm_json).ok();
    let differs = held.as_ref() != Some(&canonical);
    Ok((document, differs.then_some(canonical)))
}

/// An item name handed by the app: none, or one generation can write.
fn item_name(item: Option<&str>) -> Result<Option<&str>, Value> {
    match item {
        Some(name) if !is_item_name(name) => Err(json!({ "error": "itemName" })),
        item => Ok(item),
    }
}

/// The names' types and the type expected, as `checkExpression` reads
/// them (`null` or empty for no type expected).
fn types(env_json: &str, expected_json: &str) -> Result<(Env, Option<Type>), String> {
    if env_json.len() > MAX_ENV_BYTES || expected_json.len() > MAX_ENV_BYTES {
        return Err(format!(
            "the types handed are longer than {MAX_ENV_BYTES} bytes"
        ));
    }
    let env: Env = serde_json::from_str(env_json).map_err(|error| error.to_string())?;
    let expected = if expected_json.is_empty() || expected_json == "null" {
        None
    } else {
        Some(serde_json::from_str(expected_json).map_err(|error| error.to_string())?)
    };
    Ok((env, expected))
}

/// The names the writer knows values and columns by (`labels_json`, each
/// generated name to its current name; empty or `null` for none), which
/// messages use instead of the generated names (DR-0074 decision 9).
fn labels(labels_json: &str) -> Result<Labels, String> {
    if labels_json.len() > MAX_ENV_BYTES {
        return Err(format!(
            "the labels handed are longer than {MAX_ENV_BYTES} bytes"
        ));
    }
    if labels_json.is_empty() || labels_json == "null" {
        return Ok(Labels::new());
    }
    serde_json::from_str(labels_json).map_err(|error| error.to_string())
}

/// The field's `ProseMirror` JSON read as a document: `{ xml, canonical }`,
/// the stored XML and the canonical JSON when it differs from the field's
/// (`null` when not), or `{ error: "tooLarge" | "malformed" }`.
pub fn from_pm(pm_json: &str) -> Value {
    match read_pm(pm_json) {
        Ok((document, canonical)) => json!({ "xml": write(&document), "canonical": canonical }),
        Err(error) => error,
    }
}

/// A stored expression's XML as the field's JSON, `{ doc }`, or why it is
/// not read: `{ error: "tooLarge" }`, or `{ error: "newer" | "damaged",
/// wording }` (`FR-AUTO-208`, `FR-AUTO-215`).
pub fn to_pm(xml: &str) -> Value {
    match read(xml) {
        Ok(document) => json!({ "doc": to_pm_json(&document) }),
        Err(ReadError::TooLarge) => json!({ "error": "tooLarge" }),
        Err(ReadError::NotUnderstood(why)) => json!({
            "error": match why {
                NotUnderstood::Newer => "newer",
                NotUnderstood::Damaged => "damaged",
            },
            "wording": why.wording(),
        }),
    }
}

/// A value node's attributes, and the name its Rhai reads it by.
fn value_json(value: &planrs_richtext::expression::ValueNode) -> Value {
    let attrs: Map<String, Value> = value_attrs(value)
        .into_iter()
        .map(|(name, text)| (name.to_owned(), Value::from(text)))
        .collect();
    json!({ "value": attrs, "name": value_name(value) })
}

/// The field's document checked (DR-0074 decision 9), in the For each
/// whose item is named `item` or outside one, against the names' types
/// (`env_json`, each value by its generated name) and the type expected:
/// `{ xml, canonical, type, type_name, understood, diagnostics, values }`,
/// each diagnostic's `from` and `to` positions of the canonical document
/// and its message naming values by `labels_json` ([`labels`]), and
/// `values` the values it reads (`{ value, name }`), none past the limits;
/// or `{ error }` as [`from_pm`], or `{ error: "itemName" }`.
///
/// # Errors
///
/// Types or labels that are not JSON of the language's types or of names.
pub fn check(
    pm_json: &str,
    env_json: &str,
    expected_json: &str,
    item: Option<&str>,
    labels_json: &str,
) -> Result<Value, String> {
    let (document, canonical) = match read_pm(pm_json) {
        Ok(read) => read,
        Err(error) => return Ok(error),
    };
    let item = match item_name(item) {
        Ok(item) => item,
        Err(error) => return Ok(error),
    };
    let (env, expected) = types(env_json, expected_json)?;
    let catalog = planrs_automation::plugins::catalog();
    let labels = document::with_catalog_labels(&labels(labels_json)?, &catalog);
    let mut checked = document::check_document(&document, item, &env, expected.as_ref(), &catalog);
    for diagnostic in &mut checked.diagnostics {
        diagnostic.message = labelled(&diagnostic.message, &labels);
    }
    Ok(json!({
        "xml": write(&document),
        "canonical": canonical,
        "type": checked.ty,
        "type_name": checked.ty.name(),
        "understood": checked.understood,
        "diagnostics": checked.diagnostics,
        "values": checked.values.iter().map(value_json).collect::<Vec<_>>(),
    }))
}

/// What can be written at `position` of the field's document (DR-0074
/// decision 7): `{ place, completions, canonical }`, `place` one of
/// `code`, `template` (a text value's text), and `text` (a string or a
/// comment of code, or a document past its limits, where nothing is
/// picked), each completion's `from` and `to` positions of the canonical
/// document and its words naming values by `labels_json` ([`labels`]),
/// and `canonical` as [`from_pm`]'s; or `{ error }` as [`check`]. The
/// limits are counted before the types are read.
///
/// # Errors
///
/// Types or labels that are not JSON of the language's types or of names.
pub fn complete(
    pm_json: &str,
    position: usize,
    env_json: &str,
    expected_json: &str,
    item: Option<&str>,
    labels_json: &str,
) -> Result<Value, String> {
    let (document, canonical) = match read_pm(pm_json) {
        Ok(read) => read,
        Err(error) => return Ok(error),
    };
    let item = match item_name(item) {
        Ok(item) => item,
        Err(error) => return Ok(error),
    };
    if within_limits(&document).is_err() {
        return Ok(json!({ "place": "text", "completions": [], "canonical": canonical }));
    }
    let (env, expected) = types(env_json, expected_json)?;
    let catalog = planrs_automation::plugins::catalog();
    let labels = document::with_catalog_labels(&labels(labels_json)?, &catalog);
    let mut completed = document::complete_document_with(
        &document,
        item,
        position,
        &env,
        expected.as_ref(),
        &catalog,
        &labels,
    );
    for completion in &mut completed.completions {
        completion.label = labelled(&completion.label, &labels);
        completion.detail = labelled(&completion.detail, &labels);
        completion.info = labelled(&completion.info, &labels);
    }
    Ok(json!({
        "place": completed.place.name(),
        "completions": completed.completions,
        "canonical": canonical,
    }))
}

/// DR-0074 package P2d (`FR-AUTO-222`): the pages other than `page` an
/// automation's rules name properties of, each with the generated names of
/// those properties: `{ <page>: [<name>, …] }`, which the device resolves
/// each from that page's own document. Another page's blocks or entries are
/// never resolved (`FR-AUTO-044`), and an automation stored with WHEN, IF,
/// and THEN names none.
///
/// # Errors
///
/// An automation that does not read, with why.
pub fn other_pages(definition_json: &str, page: &str) -> Result<Value, String> {
    let automation = handed(definition_json)?;
    if page.is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    let mut pages = Map::new();
    for value in planrs_automation::rule_values(&automation) {
        if value.doc == page
            || value.doc.is_empty()
            || !matches!(
                value.at,
                planrs_richtext::expression::ValueAt::Property { .. }
            )
        {
            continue;
        }
        if let Value::Array(names) = pages
            .entry(value.doc.clone())
            .or_insert_with(|| Value::Array(Vec::new()))
        {
            names.push(Value::from(value_name(&value)));
        }
    }
    Ok(Value::Object(pages))
}

/// An automation the device hands, read.
fn handed(definition_json: &str) -> Result<planrs_automation::Automation, String> {
    if definition_json.len() > MAX_ENV_BYTES {
        return Err(format!(
            "the automation handed is longer than {MAX_ENV_BYTES} bytes"
        ));
    }
    let definition: Value =
        serde_json::from_str(definition_json).map_err(|error| error.to_string())?;
    planrs_automation::parse(&definition)
}

/// How a rule reads a field (DR-0071, DR-0074 package P3): as the rule's
/// header (`header`), as a formula's one body (`formula`), or as a part of
/// a rule read in the scope its header gives (`on`, the header's stored
/// XML; empty for a rule with no header yet). `page` is the automation's
/// page, `now` the clock a past `at` is warned against (milliseconds).
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RuleRole {
    #[serde(default)]
    header: bool,
    #[serde(default)]
    formula: bool,
    #[serde(default)]
    call: bool,
    #[serde(default)]
    on: String,
    #[serde(default)]
    page: String,
    #[serde(default)]
    now: i64,
}

/// `rule_json` read as a [`RuleRole`], bounded as the types are.
fn rule_role(rule_json: &str) -> Result<RuleRole, String> {
    if rule_json.len() > MAX_ENV_BYTES {
        return Err(format!(
            "the rule handed is longer than {MAX_ENV_BYTES} bytes"
        ));
    }
    serde_json::from_str(rule_json).map_err(|error| error.to_string())
}

/// The scope a part of a rule is read in: a formula's, or the one its
/// header gives; a header that is empty or does not read gives none, so
/// the change's functions are refused until it does (`FR-AUTO-162`).
fn rule_of(
    role: &RuleRole,
    env: &Env,
    catalog: &planrs_automation::plugins::PluginCatalog,
) -> Rule {
    if role.formula {
        return FORMULA;
    }
    if role.on.trim().is_empty() {
        return Rule::default();
    }
    read(&role.on).ok().map_or_else(Rule::default, |on| {
        check_header(
            &on,
            HeaderContext {
                env,
                page: &role.page,
                now: role.now,
                plugins: Some(catalog),
                lenient_plugins: false,
            },
        )
        .header
        .map_or_else(Rule::default, |header| header.rule_in(catalog))
    })
}

/// [`check`] for a field of a rule (DR-0071, DR-0074 package P3), as
/// `rule_json` says ([`RuleRole`]): a header is checked as one (its events,
/// `FR-AUTO-153`–`FR-AUTO-157`), anything else in its rule's scope
/// (`FR-AUTO-162`–`FR-AUTO-168`). The same answer as [`check`]'s; a header
/// gives no type.
///
/// # Errors
///
/// Types, labels, or a rule that are not JSON of what they hold.
pub fn check_rule(
    pm_json: &str,
    (env_json, expected_json): (&str, &str),
    item: Option<&str>,
    labels_json: &str,
    rule_json: &str,
) -> Result<Value, String> {
    let (document, canonical) = match read_pm(pm_json) {
        Ok(read) => read,
        Err(error) => return Ok(error),
    };
    let item = match item_name(item) {
        Ok(item) => item,
        Err(error) => return Ok(error),
    };
    let (env, expected) = types(env_json, expected_json)?;
    let labels = labels(labels_json)?;
    let role = rule_role(rule_json)?;
    let catalog = planrs_automation::plugins::catalog();
    if role.header {
        let checked = check_header_with(
            &document,
            HeaderContext {
                env: &env,
                page: &role.page,
                now: role.now,
                plugins: Some(&catalog),
                lenient_plugins: false,
            },
            &labels,
        );
        let values = if within_limits(&document).is_ok() {
            document::values(&document)
        } else {
            Vec::new()
        };
        return Ok(json!({
            "xml": write(&document),
            "canonical": canonical,
            "type": Type::Any,
            "type_name": Type::Any.name(),
            "understood": checked.header.is_some(),
            "diagnostics": checked.diagnostics,
            "values": values.iter().map(value_json).collect::<Vec<_>>(),
        }));
    }
    let scope = rule_of(&role, &env, &catalog);
    let checked = if role.call {
        document::check_rule_call_document_with(&document, (item, &env), &catalog, &scope, &labels)
    } else {
        document::check_rule_document_with(
            &document,
            (item, &env, expected.as_ref()),
            &catalog,
            &scope,
            &labels,
        )
    };
    Ok(json!({
        "xml": write(&document),
        "canonical": canonical,
        "type": checked.ty,
        "type_name": checked.ty.name(),
        "understood": checked.understood,
        "diagnostics": checked.diagnostics,
        "values": checked.values.iter().map(value_json).collect::<Vec<_>>(),
    }))
}

/// [`complete`] for a field of a rule (`FR-AUTO-170`), as `rule_json`
/// says ([`RuleRole`]): the change's functions offered only where its
/// rule's scope holds them. The same answer as [`complete`]'s.
///
/// # Errors
///
/// Types, labels, or a rule that are not JSON of what they hold.
pub fn complete_rule(
    pm_json: &str,
    position: usize,
    (env_json, expected_json): (&str, &str),
    item: Option<&str>,
    labels_json: &str,
    rule_json: &str,
) -> Result<Value, String> {
    let (document, canonical) = match read_pm(pm_json) {
        Ok(read) => read,
        Err(error) => return Ok(error),
    };
    let item = match item_name(item) {
        Ok(item) => item,
        Err(error) => return Ok(error),
    };
    if within_limits(&document).is_err() {
        return Ok(json!({ "place": "text", "completions": [], "canonical": canonical }));
    }
    let (env, expected) = types(env_json, expected_json)?;
    let role = rule_role(rule_json)?;
    let catalog = planrs_automation::plugins::catalog();
    let labels = document::with_catalog_labels(&labels(labels_json)?, &catalog);
    let mut completed = if role.header {
        // A header's `.` offers the events its value has (P3).
        document::complete_header_document(&document, position, &env, &catalog, &labels)
    } else {
        document::complete_rule_document_with(
            &document,
            item,
            position,
            &env,
            expected.as_ref(),
            &catalog,
            &rule_of(&role, &env, &catalog),
            &labels,
        )
    };
    for completion in &mut completed.completions {
        completion.label = labelled(&completion.label, &labels);
        completion.detail = labelled(&completion.detail, &labels);
        completion.info = labelled(&completion.info, &labels);
    }
    Ok(json!({
        "place": completed.place.name(),
        "completions": completed.completions,
        "canonical": canonical,
    }))
}

/// The Rhai the field's document generates (DR-0074 decision 4), in the
/// For each whose item is named `item` or outside one: `{ rhai }`, what
/// copying writes as plain text and what the field's lifting imports
/// (decisions 6 and 7); or `{ error }` as [`from_pm`], or `{ error:
/// "itemName" }`.
pub fn rhai(pm_json: &str, item: Option<&str>) -> Value {
    let (document, _) = match read_pm(pm_json) {
        Ok(read) => read,
        Err(error) => return error,
    };
    match item_name(item) {
        Ok(item) => json!({ "rhai": document::generate(&document, item).rhai }),
        Err(error) => error,
    }
}

/// Pasted Rhai read into a document (DR-0074 decision 6, `FR-AUTO-209`),
/// in the For each whose item is named `item` or outside one, as code, or
/// as a text value when `template`: `{ xml, doc }`, the stored XML and the
/// field's JSON; `{ template: null }` when it is no text value; or why
/// nothing is pasted, `{ error: "tooLarge" | "itemName" }` or `{ error:
/// "forbidden", character, at, message }` (`FR-AUTO-220`).
pub fn import(text: &str, item: Option<&str>, template: bool) -> Value {
    let imported = if template {
        document::import_template(text, item)
    } else {
        document::import(text, item).map(Some)
    };
    match imported {
        Ok(Some(document)) => json!({ "xml": write(&document), "doc": to_pm_json(&document) }),
        Ok(None) => json!({ "template": null }),
        Err(ImportError::TooLarge) => json!({ "error": "tooLarge" }),
        Err(ImportError::ItemName) => json!({ "error": "itemName" }),
        Err(ImportError::Forbidden(forbidden)) => json!({
            "error": "forbidden",
            "character": format!("U+{:04X}", u32::from(forbidden.character)),
            "at": forbidden.at,
            "message": forbidden.message(),
        }),
    }
}

#[cfg(target_arch = "wasm32")]
pub mod wasm {
    use wasm_bindgen::prelude::*;

    use crate::js_error;

    /// A For each's item name as JavaScript hands it: empty outside one.
    fn item_named(item: &str) -> Option<&str> {
        (!item.is_empty()).then_some(item)
    }

    /// DR-0074 decision 7: the expression field's `ProseMirror` JSON read
    /// as a document, `{ xml, canonical }` (the canonical JSON when it
    /// differs from the field's, `null` when not), or `{ error }`: see
    /// [`crate::expression::from_pm`]. Input past 32 KiB is refused unread.
    #[wasm_bindgen(js_name = expressionFromPm)]
    #[must_use]
    pub fn expression_from_pm(pm_json: &str) -> String {
        crate::expression::from_pm(pm_json).to_string()
    }

    /// DR-0074 decision 7: a stored expression's XML as the field's JSON,
    /// `{ doc }`, or `{ error }` (`tooLarge`, `newer`, `damaged`): see
    /// [`crate::expression::to_pm`]. Input past 32 KiB is refused unread.
    #[wasm_bindgen(js_name = expressionToPm)]
    #[must_use]
    pub fn expression_to_pm(xml: &str) -> String {
        crate::expression::to_pm(xml).to_string()
    }

    /// DR-0074 decision 9: the field's document checked in the For each
    /// whose item is named `item` (empty outside one) against the names'
    /// types and the type expected, every problem in positions and each
    /// message naming values by the labels handed (each generated name to
    /// its current name): see [`crate::expression::check`]. A document
    /// past 32 KiB is refused unread; types or labels that are not JSON of
    /// the language's types or of names throw.
    #[wasm_bindgen(js_name = checkExpressionDocument)]
    pub fn check_expression_document(
        pm_json: &str,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::check(
            pm_json,
            env_json,
            expected_json,
            item_named(item),
            labels_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 decision 7: what can be written at `position` of the
    /// field's document, read in the For each whose item is named `item`
    /// (empty outside one), and where the caret is, each completion's words
    /// naming values by the labels handed: see
    /// [`crate::expression::complete`].
    #[wasm_bindgen(js_name = completeExpressionDocument)]
    pub fn complete_expression_document(
        pm_json: &str,
        position: usize,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::complete(
            pm_json,
            position,
            env_json,
            expected_json,
            item_named(item),
            labels_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 package P3: a field of a rule checked as its rule reads it
    /// (`rule_json`: `{ header: true }` for the rule's header, `{ formula:
    /// true }`, or `{ on }`, the header's stored XML, for the rest; each
    /// with the automation's `page` and the clock `now`): see
    /// [`crate::expression::check_rule`]. The same answer as
    /// `checkExpressionDocument`'s.
    #[wasm_bindgen(js_name = checkRuleExpressionDocument)]
    pub fn check_rule_expression_document(
        pm_json: &str,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
        rule_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::check_rule(
            pm_json,
            (env_json, expected_json),
            item_named(item),
            labels_json,
            rule_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 package P3 (`FR-AUTO-170`): what can be written at
    /// `position` of a rule's field, as `checkRuleExpressionDocument` reads
    /// `rule_json`: see [`crate::expression::complete_rule`].
    #[wasm_bindgen(js_name = completeRuleExpressionDocument)]
    pub fn complete_rule_expression_document(
        pm_json: &str,
        position: usize,
        env_json: &str,
        expected_json: &str,
        item: &str,
        labels_json: &str,
        rule_json: &str,
    ) -> Result<String, JsValue> {
        crate::expression::complete_rule(
            pm_json,
            position,
            (env_json, expected_json),
            item_named(item),
            labels_json,
            rule_json,
        )
        .map(|answer| answer.to_string())
        .map_err(js_error)
    }

    /// DR-0074 decision 6: pasted Rhai read into a document, as code or,
    /// with `template` true, as a text value; or why nothing is pasted:
    /// see [`crate::expression::import`]. Text past 32 KiB is refused
    /// unread.
    #[wasm_bindgen(js_name = importExpression)]
    #[must_use]
    pub fn import_expression(text: &str, item: &str, template: bool) -> String {
        crate::expression::import(text, item_named(item), template).to_string()
    }

    /// DR-0074 decisions 4 and 7: the Rhai the field's document generates,
    /// in the For each whose item is named `item` (empty outside one), what
    /// copying writes as plain text: see [`crate::expression::rhai`].
    #[wasm_bindgen(js_name = expressionRhai)]
    pub fn expression_rhai(pm_json: &str, item: &str) -> String {
        crate::expression::rhai(pm_json, item_named(item)).to_string()
    }
}

#[cfg(test)]
mod tests;
