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
pub const MAX_ENV_BYTES: usize = 256 * 1024;
fn pm_error(error: PmError) -> Value {
    json!({
        "error": match error {
            PmError::TooLarge => "tooLarge",
            PmError::Malformed => "malformed",
        }
    })
}
fn read_pm(pm_json: &str) -> Result<(Expression, Option<Value>), Value> {
    let document = from_pm_json(pm_json).map_err(pm_error)?;
    let canonical = to_pm_json(&document);
    let held: Option<Value> = serde_json::from_str(pm_json).ok();
    let differs = held.as_ref() != Some(&canonical);
    Ok((document, differs.then_some(canonical)))
}
fn item_name(item: Option<&str>) -> Result<Option<&str>, Value> {
    match item {
        Some(name) if !is_item_name(name) => Err(json!({ "error": "itemName" })),
        item => Ok(item),
    }
}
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
pub fn from_pm(pm_json: &str) -> Value {
    match read_pm(pm_json) {
        Ok((document, canonical)) => json!({ "xml": write(&document), "canonical": canonical }),
        Err(error) => error,
    }
}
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
fn value_json(value: &planrs_richtext::expression::ValueNode) -> Value {
    let attrs: Map<String, Value> = value_attrs(value)
        .into_iter()
        .map(|(name, text)| (name.to_owned(), Value::from(text)))
        .collect();
    json!({ "value": attrs, "name": value_name(value) })
}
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
fn rule_role(rule_json: &str) -> Result<RuleRole, String> {
    if rule_json.len() > MAX_ENV_BYTES {
        return Err(format!(
            "the rule handed is longer than {MAX_ENV_BYTES} bytes"
        ));
    }
    serde_json::from_str(rule_json).map_err(|error| error.to_string())
}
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
    fn item_named(item: &str) -> Option<&str> {
        (!item.is_empty()).then_some(item)
    }
    #[wasm_bindgen(js_name = expressionFromPm)]
    #[must_use]
    pub fn expression_from_pm(pm_json: &str) -> String {
        crate::expression::from_pm(pm_json).to_string()
    }
    #[wasm_bindgen(js_name = expressionToPm)]
    #[must_use]
    pub fn expression_to_pm(xml: &str) -> String {
        crate::expression::to_pm(xml).to_string()
    }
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
    #[wasm_bindgen(js_name = importExpression)]
    #[must_use]
    pub fn import_expression(text: &str, item: &str, template: bool) -> String {
        crate::expression::import(text, item_named(item), template).to_string()
    }
    #[wasm_bindgen(js_name = expressionRhai)]
    pub fn expression_rhai(pm_json: &str, item: &str) -> String {
        crate::expression::rhai(pm_json, item_named(item)).to_string()
    }
}

#[cfg(test)]
mod tests;
