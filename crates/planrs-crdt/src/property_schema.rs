use std::collections::BTreeMap;

use planrs_api::{
    PropertySchemaEntry, default_value_for_schema_entry, format_property_schema_stamp,
    parse_property_schema_stamp, property_value_matches_schema,
    validate_properties_map_against_schema,
};
use yrs::{Any, Map, Transact, TransactionMut, types::ToJson};

use crate::{
    CrdtDocument, CrdtError, any_to_json, check_js_integers, derived_property_id, json_to_any,
};

pub const PROPERTY_SCHEMA_ROOT: &str = "map:property-schema";

impl CrdtDocument {
    pub fn set_property_schema_context(&mut self, folder_key: Option<&str>, version: u64) {
        self.property_schema_context = folder_key
            .map(|key| key.trim().trim_matches('/'))
            .filter(|key| !key.is_empty() && version > 0)
            .map(|key| (key.to_owned(), version));
    }

    pub(crate) fn stamp_property_schema(
        &self,
        txn: &mut TransactionMut<'_>,
        folder_key: &str,
        version: u64,
    ) -> bool {
        let folder = folder_key.trim().trim_matches('/');
        if folder.is_empty() || version == 0 {
            return false;
        }
        let key = format_property_schema_stamp(folder, version);
        if self.property_schema.contains_key(txn, &key) {
            return false;
        }
        self.property_schema
            .insert(txn, key.as_str(), Any::Bool(true));
        true
    }

    pub(crate) fn stamp_current_property_schema(&self, txn: &mut TransactionMut<'_>) {
        if let Some((folder_key, version)) = &self.property_schema_context {
            self.stamp_property_schema(txn, folder_key, *version);
        }
    }

    #[must_use]
    pub fn property_schema_versions(&self) -> BTreeMap<String, u64> {
        let txn = self.doc.transact();
        let mut versions = BTreeMap::new();
        for (key, _) in self.property_schema.iter(&txn) {
            if let Some((folder_key, version)) = parse_property_schema_stamp(key) {
                versions
                    .entry(folder_key.to_owned())
                    .and_modify(|current: &mut u64| *current = (*current).max(version))
                    .or_insert(version);
            }
        }
        versions
    }

    #[must_use]
    pub fn property_schema_version_for(&self, folder_key: &str) -> u64 {
        let folder = folder_key.trim().trim_matches('/');
        if folder.is_empty() {
            return 0;
        }
        self.property_schema_versions()
            .get(folder)
            .copied()
            .unwrap_or(0)
    }

    pub fn validate_properties_against_schema(
        &self,
        schema: &[PropertySchemaEntry],
    ) -> Result<(), CrdtError> {
        if schema.is_empty() {
            return Ok(());
        }
        let properties = self.get_properties()?;
        validate_properties_map_against_schema(&properties, schema)
            .map_err(CrdtError::SchemaViolation)
    }

    pub fn reconcile_properties_with_schema(
        &mut self,
        page_id: &str,
        folder_key: &str,
        schema_version: u64,
        schema: &[PropertySchemaEntry],
        now: i64,
    ) -> Result<bool, CrdtError> {
        if schema.is_empty() {
            return Ok(false);
        }
        if self.reads_properties_by_id() {
            let mut txn = self.doc.transact_mut();
            let existing = self.active_properties_by_name(&txn)?;
            let mut changed = false;
            for entry in schema {
                let default_value = default_value_for_schema_entry(entry);
                let default_any = json_to_any(&default_value)?;
                check_js_integers(&default_any, &format!("property '{}'", entry.name))?;
                if let Some(items) = existing.get(&entry.name) {
                    for (id, current) in items {
                        if !property_value_matches_schema(current, entry)
                            && self.properties.try_update(
                                &mut txn,
                                id.as_str(),
                                default_any.clone(),
                            )
                        {
                            changed = true;
                        }
                    }
                } else {
                    let derived = derived_property_id(page_id, &entry.name)?;
                    let id = if self.property_names.contains_key(&txn, &derived)
                        || self.properties.contains_key(&txn, &derived)
                    {
                        self.draw_random_property_id(&txn)?
                    } else {
                        derived
                    };
                    let names_entry = crate::property_ids::build_names_entry(&entry.name, now)?;
                    self.property_names
                        .insert(&mut txn, id.as_str(), names_entry);
                    self.properties.insert(&mut txn, id.as_str(), default_any);
                    changed = true;
                }
            }
            if changed {
                self.stamp_property_schema(&mut txn, folder_key, schema_version);
            }
            return Ok(changed);
        }

        let mut txn = self.doc.transact_mut();
        let mut changed = false;
        for entry in schema {
            let matches = match self.properties.get(&txn, &entry.name) {
                Some(current) => {
                    let current = any_to_json(current.to_json(&txn))?;
                    property_value_matches_schema(&current, entry)
                }
                None => false,
            };
            if !matches {
                let default_value = default_value_for_schema_entry(entry);
                let default_any = json_to_any(&default_value)?;
                check_js_integers(&default_any, &format!("property '{}'", entry.name))?;
                if self
                    .properties
                    .try_update(&mut txn, entry.name.as_str(), default_any)
                {
                    changed = true;
                }
            }
        }
        if changed {
            self.stamp_property_schema(&mut txn, folder_key, schema_version);
        }
        Ok(changed)
    }

    pub fn validate_incoming_update_with_schema(
        &self,
        update: &[u8],
        schema: &[PropertySchemaEntry],
    ) -> Result<(), CrdtError> {
        if schema.is_empty() {
            return Ok(());
        }
        let mut trial = Self::rebuild(&self.encode_state());
        if let Some(page) = self.declared_page() {
            trial.declare_page(page)?;
        }
        trial.apply_update(update)?;
        trial.validate_properties_against_schema(schema)
    }
}

#[cfg(test)]
mod tests {
    use planrs_api::{ListItemType, PropertySchemaEntry, PropertyType};
    use serde_json::json;

    use crate::{CrdtDocument, skim_property_schema_versions};

    const PAGE: &str = "01a24223-0aeb-76e9-8b37-c011d5f64fcc";
    const FOLDER_A: &str =
        "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002";
    const FOLDER_B: &str =
        "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000003";

    fn schema_entry(name: &str, property_type: PropertyType) -> PropertySchemaEntry {
        PropertySchemaEntry {
            name: name.to_string(),
            property_type,
            item_type: (property_type == PropertyType::List).then_some(ListItemType::String),
            options: (property_type == PropertyType::Enum)
                .then(|| vec!["a".to_string(), "b".to_string(), "c".to_string()]),
            default_value: None,
        }
    }

    #[test]
    fn property_mutations_pair_schema_version_in_crdt_update() {
        let mut doc = CrdtDocument::with_client_id(1);
        doc.declare_page(PAGE).unwrap();
        doc.set_property_schema_context(Some(FOLDER_A), 7);

        let before = doc.state_vector();
        let id = doc
            .create_property(
                PAGE,
                "Status",
                &json!({"type": "string", "value": "Open"}),
                100,
            )
            .unwrap();
        let update = doc.encode_state_since(&before);

        assert_eq!(
            skim_property_schema_versions(&update).unwrap(),
            vec![(FOLDER_A.to_string(), 7)]
        );
        assert_eq!(doc.property_schema_version_for(FOLDER_A), 7);
        assert_eq!(doc.property_schema_version_for(FOLDER_B), 0);

        doc.set_property_schema_context(Some(FOLDER_A), 9);
        let before_remove = doc.state_vector();
        doc.remove_property_by_id(&id).unwrap();
        let remove_update = doc.encode_state_since(&before_remove);

        assert_eq!(
            skim_property_schema_versions(&remove_update).unwrap(),
            vec![(FOLDER_A.to_string(), 9)]
        );
        assert_eq!(doc.property_schema_version_for(FOLDER_A), 9);
    }

    #[test]
    fn reconcile_keeps_matching_types_reconstructs_mismatched_and_creates_missing() {
        let mut doc = CrdtDocument::with_client_id(2);
        doc.declare_page(PAGE).unwrap();
        doc.create_property(
            PAGE,
            "Status",
            &json!({"type": "string", "value": "In Progress"}),
            10,
        )
        .unwrap();
        doc.create_property(
            PAGE,
            "Priority",
            &json!({"type": "string", "value": "High"}),
            20,
        )
        .unwrap();

        let schema = vec![
            schema_entry("Status", PropertyType::String),
            schema_entry("Priority", PropertyType::Integer),
            schema_entry("Done", PropertyType::Boolean),
        ];

        let before = doc.state_vector();
        let changed = doc
            .reconcile_properties_with_schema(PAGE, FOLDER_A, 4, &schema, 30)
            .unwrap();
        assert!(changed);
        let delta = doc.encode_state_since(&before);
        assert_eq!(
            skim_property_schema_versions(&delta).unwrap(),
            vec![(FOLDER_A.to_string(), 4)]
        );

        let props = doc.get_properties().unwrap();
        assert_eq!(
            props.get("Status"),
            Some(&json!({"type": "string", "value": "In Progress"}))
        );
        assert_eq!(
            props.get("Priority"),
            Some(&json!({"type": "integer", "value": null}))
        );
        assert_eq!(
            props.get("Done"),
            Some(&json!({"type": "boolean", "value": false}))
        );
        assert!(doc.validate_properties_against_schema(&schema).is_ok());

        let changed_again = doc
            .reconcile_properties_with_schema(PAGE, FOLDER_A, 5, &schema, 40)
            .unwrap();
        assert!(!changed_again);
    }

    #[test]
    fn concurrent_schema_stamps_merge_monotonically_and_isolate_folders() {
        let mut a = CrdtDocument::with_client_id(10);
        let mut b = CrdtDocument::with_client_id(20);
        a.declare_page(PAGE).unwrap();
        b.declare_page(PAGE).unwrap();

        a.set_property_schema_context(Some(FOLDER_A), 5);
        a.create_property(PAGE, "A", &json!({"type": "string", "value": "x"}), 1)
            .unwrap();

        b.set_property_schema_context(Some(FOLDER_A), 3);
        b.create_property(PAGE, "B", &json!({"type": "string", "value": "y"}), 2)
            .unwrap();
        b.set_property_schema_context(Some(FOLDER_B), 2);
        b.create_property(PAGE, "C", &json!({"type": "string", "value": "z"}), 3)
            .unwrap();

        let state_a = a.encode_state();
        let state_b = b.encode_state();
        a.apply_update(&state_b).unwrap();
        b.apply_update(&state_a).unwrap();

        assert_eq!(a.property_schema_version_for(FOLDER_A), 5);
        assert_eq!(b.property_schema_version_for(FOLDER_A), 5);
        assert_eq!(a.property_schema_version_for(FOLDER_B), 2);
        assert_eq!(b.property_schema_version_for(FOLDER_B), 2);
    }

    #[test]
    fn reconcile_and_validate_enforce_enum_options_and_reject_invalid_updates() {
        let mut doc = CrdtDocument::with_client_id(30);
        doc.declare_page(PAGE).unwrap();
        let status_id = doc
            .create_property(PAGE, "Status", &json!({"type": "enum", "value": "b"}), 10)
            .unwrap();
        doc.create_property(PAGE, "Stage", &json!({"type": "enum", "value": "c"}), 11)
            .unwrap();

        let narrowed = vec![
            PropertySchemaEntry {
                name: "Status".to_string(),
                property_type: PropertyType::Enum,
                item_type: None,
                options: Some(vec!["a".to_string(), "c".to_string()]),
                default_value: Some(json!({"type": "enum", "value": "c"})),
            },
            PropertySchemaEntry {
                name: "Stage".to_string(),
                property_type: PropertyType::Enum,
                item_type: None,
                options: Some(vec!["a".to_string(), "c".to_string()]),
                default_value: None,
            },
        ];

        let before_reconcile = doc.state_vector();
        let changed = doc
            .reconcile_properties_with_schema(PAGE, FOLDER_A, 12, &narrowed, 20)
            .unwrap();
        assert!(changed);
        let reconcile_update = doc.encode_state_since(&before_reconcile);
        assert_eq!(
            skim_property_schema_versions(&reconcile_update).unwrap(),
            vec![(FOLDER_A.to_string(), 12)]
        );
        let props = doc.get_properties().unwrap();
        assert_eq!(
            props.get("Status"),
            Some(&json!({"type": "enum", "value": "c"}))
        );
        assert_eq!(
            props.get("Stage"),
            Some(&json!({"type": "enum", "value": "c"}))
        );

        let mut peer_invalid = CrdtDocument::with_client_id(31);
        peer_invalid.declare_page(PAGE).unwrap();
        peer_invalid.apply_update(&doc.encode_state()).unwrap();
        let before_invalid = peer_invalid.state_vector();
        peer_invalid
            .set_property_value(&status_id, &json!({"type": "enum", "value": "d"}))
            .unwrap();
        let invalid_update = peer_invalid.encode_state_since(&before_invalid);
        assert!(
            doc.validate_incoming_update_with_schema(&invalid_update, &narrowed)
                .is_err()
        );

        let mut peer_delete = CrdtDocument::with_client_id(32);
        peer_delete.declare_page(PAGE).unwrap();
        peer_delete.apply_update(&doc.encode_state()).unwrap();
        let before_delete = peer_delete.state_vector();
        peer_delete.remove_property_by_id(&status_id).unwrap();
        let delete_update = peer_delete.encode_state_since(&before_delete);
        assert!(
            doc.validate_incoming_update_with_schema(&delete_update, &narrowed)
                .is_err()
        );

        let mut peer_valid = CrdtDocument::with_client_id(33);
        peer_valid.declare_page(PAGE).unwrap();
        peer_valid.apply_update(&doc.encode_state()).unwrap();
        assert_eq!(peer_valid.property_schema_version_for(FOLDER_A), 12);
        peer_valid.set_property_schema_context(Some(FOLDER_A), 13);
        let before_valid = peer_valid.state_vector();
        peer_valid
            .set_property_value(&status_id, &json!({"type": "enum", "value": "c"}))
            .unwrap();
        let valid_update = peer_valid.encode_state_since(&before_valid);
        assert_eq!(
            skim_property_schema_versions(&valid_update).unwrap(),
            vec![(FOLDER_A.to_string(), 13)]
        );
        assert!(
            doc.validate_incoming_update_with_schema(&valid_update, &narrowed)
                .is_ok()
        );
    }
}
