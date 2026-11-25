use std::collections::BTreeSet;

use serde_json::Value;

use crate::crdt::STRUCTURAL_PROPERTY_KEYS;

/// Turn a CRDT property diff and page section count change into a meaningful
/// audit action and detail.
pub fn describe_document_change(
    old: &Value,
    new: &Value,
    old_section_count: usize,
    new_section_count: usize,
) -> (&'static str, Option<String>) {
    let old_title = old.get("title").and_then(Value::as_str);
    let new_title = new.get("title").and_then(Value::as_str);
    if old_title != new_title {
        return ("renamed", new_title.map(str::to_string));
    }

    if new_section_count > old_section_count {
        return ("section_added", None);
    }
    if new_section_count < old_section_count {
        return ("section_removed", None);
    }

    let old_object = old.as_object();
    let new_object = new.as_object();
    let mut changed = BTreeSet::new();
    if let Some(new_object) = new_object {
        for key in new_object.keys() {
            if ignored_property(key) {
                continue;
            }
            if old_object.and_then(|object| object.get(key)) != new_object.get(key) {
                changed.insert(key.clone());
            }
        }
    }
    if let Some(old_object) = old_object {
        for key in old_object.keys() {
            if ignored_property(key) || new_object.is_some_and(|object| object.contains_key(key)) {
                continue;
            }
            changed.insert(key.clone());
        }
    }
    if !changed.is_empty() {
        return (
            "properties",
            Some(changed.into_iter().collect::<Vec<_>>().join(", ")),
        );
    }

    ("edited", None)
}

fn ignored_property(key: &str) -> bool {
    key == "title" || STRUCTURAL_PROPERTY_KEYS.contains(&key)
}

pub fn is_content_audit_action(action: &str) -> bool {
    matches!(
        action,
        "edited" | "renamed" | "properties" | "section_added" | "section_removed"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn title_changes_are_renames() {
        let (action, detail) =
            describe_document_change(&json!({"title": "Old"}), &json!({"title": "New"}), 3, 3);
        assert_eq!(action, "renamed");
        assert_eq!(detail.as_deref(), Some("New"));
    }

    #[test]
    fn section_counts_are_meaningful() {
        let page = json!({"title": "Page"});
        assert_eq!(
            describe_document_change(&page, &page, 1, 2).0,
            "section_added"
        );
        assert_eq!(
            describe_document_change(&page, &page, 2, 1).0,
            "section_removed"
        );
    }

    #[test]
    fn custom_property_changes_are_named() {
        let (action, detail) = describe_document_change(
            &json!({"title": "Page", "status": "todo"}),
            &json!({"title": "Page", "status": "done", "owner": "Ada"}),
            3,
            3,
        );
        assert_eq!(action, "properties");
        assert_eq!(detail.as_deref(), Some("owner, status"));
    }
}
