use planrs_richtext::{
    Embeds, Limits, Node, Parsed, PmError, Scope, StoredError, TooLarge, from_pm_json_str,
    from_stored_json_str, literal, names_json, parse as parse_text, plain_text, serialize,
    to_pm_json,
};
use serde_json::{Value, json};
fn limits(name: &str) -> Result<Limits, String> {
    Limits::named(name).ok_or_else(|| format!("no rich-text limits are named {name:?}"))
}
fn tree_json(nodes: &[Node]) -> Value {
    serde_json::to_value(nodes).unwrap_or(Value::Null)
}
fn read_tree(tree: &str) -> Result<Vec<Node>, Value> {
    from_stored_json_str(tree, Embeds::Skip).map_err(|error| {
        json!({
            "error": match error {
                StoredError::TooDeep => "tooDeep",
                StoredError::Malformed | StoredError::Embed => "malformed",
            }
        })
    })
}
pub fn parse(input: &str, limits_name: &str) -> Result<Value, String> {
    Ok(match parse_text(input, limits(limits_name)?) {
        Ok(Parsed::RichText(nodes)) => json!({ "kind": "richText", "tree": tree_json(&nodes) }),
        Ok(Parsed::Literal(text)) => {
            let tree = tree_json(&literal(&text));
            json!({ "kind": "literal", "text": text, "tree": tree })
        }
        Err(TooLarge) => json!({ "kind": "refused" }),
    })
}
pub fn serialize_tree(tree: &str) -> Value {
    read_tree(tree).map_or_else(|error| error, |nodes| json!({ "xml": serialize(&nodes) }))
}
pub fn conform(tree: &str) -> Value {
    read_tree(tree).map_or_else(
        |error| error,
        |nodes| json!({ "tree": tree_json(&planrs_richtext::conform(&nodes)) }),
    )
}
pub fn is_canonical_v1(tree: &str, scope: &str) -> Result<bool, String> {
    let scope =
        Scope::named(scope).ok_or_else(|| format!("no rich-text scope is named {scope:?}"))?;
    Ok(from_stored_json_str(tree, Embeds::Refuse)
        .is_ok_and(|nodes| planrs_richtext::is_canonical_v1(&nodes, scope)))
}
pub fn plain(tree: &str) -> Value {
    read_tree(tree).map_or_else(|error| error, |nodes| json!({ "text": plain_text(&nodes) }))
}
pub fn to_pm(tree: &str) -> Value {
    read_tree(tree).map_or_else(|error| error, |nodes| json!({ "doc": to_pm_json(&nodes) }))
}
pub fn from_pm(json: &str, limits_name: &str) -> Result<Value, String> {
    Ok(match from_pm_json_str(json, limits(limits_name)?) {
        Ok(nodes) => json!({ "tree": tree_json(&nodes) }),
        Err(error) => json!({
            "error": match error {
                PmError::Malformed => "malformed",
                PmError::TooDeep => "tooDeep",
                PmError::TooLarge => "tooLarge",
            }
        }),
    })
}
pub fn names() -> Value {
    names_json()
}

#[cfg(target_arch = "wasm32")]
pub mod wasm {
    use wasm_bindgen::prelude::*;

    use crate::js_error;
    #[wasm_bindgen(js_name = richTextParse)]
    pub fn rich_text_parse(input: &str, limits: &str) -> Result<String, JsValue> {
        crate::rich_text::parse(input, limits)
            .map(|answer| answer.to_string())
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name = richTextSerialize)]
    #[must_use]
    pub fn rich_text_serialize(tree_json: &str) -> String {
        crate::rich_text::serialize_tree(tree_json).to_string()
    }
    #[wasm_bindgen(js_name = richTextConform)]
    #[must_use]
    pub fn rich_text_conform(tree_json: &str) -> String {
        crate::rich_text::conform(tree_json).to_string()
    }
    #[wasm_bindgen(js_name = richTextIsCanonicalV1)]
    pub fn rich_text_is_canonical_v1(tree_json: &str, scope: &str) -> Result<bool, JsValue> {
        crate::rich_text::is_canonical_v1(tree_json, scope).map_err(js_error)
    }
    #[wasm_bindgen(js_name = richTextPlain)]
    #[must_use]
    pub fn rich_text_plain(tree_json: &str) -> String {
        crate::rich_text::plain(tree_json).to_string()
    }
    #[wasm_bindgen(js_name = richTextToPmJson)]
    #[must_use]
    pub fn rich_text_to_pm_json(tree_json: &str) -> String {
        crate::rich_text::to_pm(tree_json).to_string()
    }
    #[wasm_bindgen(js_name = richTextFromPmJson)]
    pub fn rich_text_from_pm_json(json: &str, limits: &str) -> Result<String, JsValue> {
        crate::rich_text::from_pm(json, limits)
            .map(|answer| answer.to_string())
            .map_err(js_error)
    }
    #[wasm_bindgen(js_name = richTextNames)]
    #[must_use]
    pub fn rich_text_names() -> String {
        crate::rich_text::names().to_string()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{conform, from_pm, is_canonical_v1, names, parse, plain, serialize_tree, to_pm};

    const BOLD: &str = r#"[{"element":"p","children":[{"text":[{"insert":"a"},{"insert":"b","attributes":{"b":{}}}]}]}]"#;

    #[test]
    fn a_string_reads_as_rich_text_literal_text_or_is_refused() {
        assert_eq!(
            parse("<rich-text v=\"1\"><p>a</p></rich-text>", "body"),
            Ok(json!({ "kind": "richText", "tree": [
                { "element": "p", "children": [{ "text": [{ "insert": "a" }] }] },
            ] }))
        );
        assert_eq!(
            parse("<p>a\nb</p>", "label"),
            Ok(json!({ "kind": "literal", "text": "<p>a\nb</p>", "tree": [
                { "element": "p", "children": [
                    { "text": [{ "insert": "<p>a" }] },
                    { "element": "br" },
                    { "text": [{ "insert": "b</p>" }] },
                ] },
            ] }))
        );
        let big = "x".repeat(planrs_richtext::MAX_FIELD_BYTES + 1);
        assert_eq!(parse(&big, "root"), Ok(json!({ "kind": "refused" })));
    }

    #[test]
    fn an_unknown_name_of_limits_or_scope_is_an_error() {
        assert!(parse("a", "section").is_err());
        assert!(from_pm("{}", "Body").is_err());
        assert!(is_canonical_v1("[]", "values").is_err());
    }

    #[test]
    fn a_tree_is_spelled_conformed_read_and_validated() {
        assert_eq!(
            serialize_tree(BOLD),
            json!({ "xml": "<rich-text v=\"1\"><p>a<b>b</b></p></rich-text>" })
        );
        assert_eq!(plain(BOLD), json!({ "text": "ab" }));
        assert_eq!(is_canonical_v1(BOLD, "value"), Ok(true));
        assert_eq!(is_canonical_v1(BOLD, "body"), Ok(false));
        let unknown = r#"[{"element":"x-block","children":[{"text":[{"insert":"a"}]}]}]"#;
        assert_eq!(is_canonical_v1(unknown, "value"), Ok(false));
        assert_eq!(
            conform(unknown),
            json!({ "tree": [{ "element": "p", "children": [{ "text": [{ "insert": "a" }] }] }] })
        );
        let doc = to_pm(BOLD)["doc"].to_string();
        assert_eq!(
            from_pm(&doc, "body"),
            Ok(json!({ "tree": serde_json::from_str::<serde_json::Value>(BOLD).unwrap() }))
        );
    }

    #[test]
    fn a_tree_that_is_not_read_is_an_answer() {
        let embed =
            r#"[{"element":"p","children":[{"text":[{"insert":"a"},{"insert":{"image":"x"}}]}]}]"#;
        assert_eq!(plain(embed), json!({ "text": "a" }));
        assert_eq!(is_canonical_v1(embed, "value"), Ok(false));
        for tree in ["{", "{}", r#"[{"text":5}]"#] {
            assert_eq!(
                serialize_tree(tree),
                json!({ "error": "malformed" }),
                "{tree}"
            );
            assert_eq!(conform(tree), json!({ "error": "malformed" }), "{tree}");
            assert_eq!(plain(tree), json!({ "error": "malformed" }), "{tree}");
            assert_eq!(to_pm(tree), json!({ "error": "malformed" }), "{tree}");
            assert_eq!(is_canonical_v1(tree, "value"), Ok(false), "{tree}");
        }
        let hostile = "[".repeat(100_000);
        assert_eq!(serialize_tree(&hostile), json!({ "error": "tooDeep" }));
        assert_eq!(from_pm(&hostile, "root"), Ok(json!({ "error": "tooDeep" })));
        assert_eq!(from_pm("[", "root"), Ok(json!({ "error": "malformed" })));
        let big = format!("\"{}\"", "x".repeat(planrs_richtext::MAX_FIELD_BYTES));
        assert_eq!(from_pm(&big, "body"), Ok(json!({ "error": "tooLarge" })));
    }

    #[test]
    fn the_vocabulary_is_names_json() {
        assert_eq!(names(), planrs_richtext::names_json());
        assert_eq!(names()["depth"]["root"], planrs_richtext::MAX_TYPE_DEPTH);
    }
}
