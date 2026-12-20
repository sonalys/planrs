use std::collections::BTreeMap;
#[cfg(feature = "server")]
use std::collections::HashMap;
use std::sync::{Arc, atomic::Ordering};

use chrono::{DateTime, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use yrs::{Map, ReadTxn, Transact, types::ToJson};

use crate::blocks::{ShownBlocks, page_block_id, validate_page_blocks, whole_block};
use crate::labels::root_labels;
use crate::{
    CrdtDocument, CrdtError, MAX_AUTOMATION_ENTRY_BYTES, MAX_AUTOMATION_KEY_BYTES,
    MAX_AUTOMATION_TRACE_ENTRY_BYTES, PropertyById, StructureDirty, any_to_json, check_bounded_any,
    check_js_integers, json_to_any, lock,
};

pub(crate) const SHAPE_DEFINITION: &str = "definition";
pub const PROPERTIES_SECTION: &str = "properties";
pub const STRUCTURAL_PROPERTY_KEYS: [&str; 5] =
    ["content_type", "folder", "parent", "owner_user_id", "width"];
pub const PAGE_KEYS_BY_NAME: [&str; 3] = ["title", "source", "path"];
pub const SHAPE_ROOT: &str = "map:shape";
pub const SECTIONS_ROOT: &str = "map:sections";
pub const PROPERTIES_ROOT: &str = "map:properties";

pub fn crdt_properties(value: &Value) -> Option<serde_json::Map<String, Value>> {
    let object = value.as_object()?;
    let mut properties = serde_json::Map::new();
    for (key, value) in object {
        if STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str()) {
            continue;
        }
        properties.insert(key.clone(), value.clone());
    }
    Some(properties)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewSection {
    pub name: String,
    #[serde(rename = "type")]
    pub section_type: SectionType,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SectionType {
    String,
    Number,
    Boolean,
    Array,
    Reference,
    Date,
    DateTimeTz,
    View {
        content_type: String,
        sections: BTreeMap<String, ViewSection>,
    },
}

impl SectionType {
    fn accepts(&self, value: &Value) -> bool {
        match (self, value) {
            (Self::String, Value::String(_))
            | (Self::Number, Value::Number(_))
            | (Self::Boolean, Value::Bool(_)) => true,
            (Self::Array, Value::Array(values)) => values.iter().all(|value| {
                matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_))
                    || is_reference_annotation(value)
            }),
            (Self::Reference, value) => is_reference_annotation(value),
            (Self::View { .. }, Value::Array(values)) => {
                values.iter().all(is_view_reference_annotation)
            }
            (Self::View { .. }, value) => {
                is_reference_annotation(value) && value.get("section").is_some()
            }
            (Self::Date, Value::String(value)) => NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .is_ok_and(|date| date.format("%Y-%m-%d").to_string() == *value),
            (Self::DateTimeTz, Value::String(value)) => DateTime::parse_from_rfc3339(value).is_ok(),
            _ => false,
        }
    }
}

impl Serialize for SectionType {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;

        match self {
            Self::String => serializer.serialize_str("string"),
            Self::Number => serializer.serialize_str("number"),
            Self::Boolean => serializer.serialize_str("boolean"),
            Self::Array => serializer.serialize_str("array"),
            Self::Reference => serializer.serialize_str("reference"),
            Self::Date => serializer.serialize_str("date"),
            Self::DateTimeTz => serializer.serialize_str("datetime_tz"),
            Self::View {
                content_type,
                sections,
            } => {
                let mut state = serializer.serialize_struct("ViewSectionType", 3)?;
                state.serialize_field("type", "view")?;
                state.serialize_field("content_type", content_type)?;
                state.serialize_field("sections", sections)?;
                state.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for SectionType {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Repr {
            Name(String),
            View(ViewRepr),
        }

        #[derive(Deserialize)]
        struct ViewRepr {
            #[serde(rename = "type")]
            kind: String,
            content_type: String,
            sections: BTreeMap<String, ViewSection>,
        }

        match Repr::deserialize(deserializer)? {
            Repr::Name(name) => match name.as_str() {
                "string" => Ok(Self::String),
                "number" => Ok(Self::Number),
                "boolean" => Ok(Self::Boolean),
                "array" => Ok(Self::Array),
                "reference" => Ok(Self::Reference),
                "date" => Ok(Self::Date),
                "datetime_tz" => Ok(Self::DateTimeTz),
                other => Err(serde::de::Error::custom(format!(
                    "unknown section type '{other}'"
                ))),
            },
            Repr::View(repr) => {
                if repr.kind != "view" {
                    return Err(serde::de::Error::custom(format!(
                        "unknown section type '{}'",
                        repr.kind
                    )));
                }
                if repr.content_type.trim().is_empty() {
                    return Err(serde::de::Error::custom(
                        "view content type must not be empty",
                    ));
                }
                if repr.sections.is_empty() {
                    return Err(serde::de::Error::custom(
                        "view must select at least one section",
                    ));
                }
                for (role, section) in &repr.sections {
                    if role.trim().is_empty() {
                        return Err(serde::de::Error::custom(
                            "view section roles must not be empty",
                        ));
                    }
                    if section.name.trim().is_empty() {
                        return Err(serde::de::Error::custom(
                            "view section names must not be empty",
                        ));
                    }
                    if section.target.trim().is_empty() {
                        return Err(serde::de::Error::custom(
                            "view section targets must not be empty",
                        ));
                    }
                    if matches!(section.section_type, Self::View { .. }) {
                        return Err(serde::de::Error::custom(
                            "view sections cannot reference another view",
                        ));
                    }
                }
                Ok(Self::View {
                    content_type: repr.content_type,
                    sections: repr.sections,
                })
            }
        }
    }
}

fn is_reference_annotation(value: &Value) -> bool {
    const MAX_INDENT: u64 = 3;
    let Some(annotation) = value.as_object() else {
        return false;
    };
    let Some(reference) = annotation.get("$ref").and_then(Value::as_str) else {
        return false;
    };
    if reference.trim().is_empty() {
        return false;
    }
    let allowed = [
        "$ref",
        "section",
        "sections",
        "property",
        "properties",
        "indent",
    ];
    if annotation
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
    {
        return false;
    }
    if let Some(indent) = annotation.get("indent") {
        let Some(indent) = indent.as_u64() else {
            return false;
        };
        if indent > MAX_INDENT {
            return false;
        }
        if annotation.contains_key("section")
            || annotation.contains_key("sections")
            || annotation.contains_key("property")
        {
            return false;
        }
    }
    let mapping: Vec<&String> = annotation
        .keys()
        .filter(|key| key.as_str() != "$ref" && key.as_str() != "indent")
        .collect();
    if mapping.is_empty() {
        return true;
    }
    if mapping.len() != 1 {
        return false;
    }
    if let Some(Value::String(section)) = annotation.get("section") {
        return !section.trim().is_empty();
    }
    if let Some(Value::String(property)) = annotation.get("property") {
        return !property.trim().is_empty();
    }
    if let Some(Value::Array(sections)) = annotation.get("sections") {
        return !sections.is_empty()
            && sections.iter().all(|section| {
                section
                    .as_str()
                    .is_some_and(|section| !section.trim().is_empty())
            });
    }
    if let Some(Value::Object(properties)) = annotation.get("properties") {
        return !properties.is_empty()
            && properties.values().all(|property| {
                property
                    .as_str()
                    .is_some_and(|property| !property.trim().is_empty())
            });
    }
    if let Some(Value::Array(properties)) = annotation.get("properties") {
        return !properties.is_empty()
            && properties.iter().all(|property| {
                property
                    .as_str()
                    .is_some_and(|property| !property.trim().is_empty())
            });
    }
    false
}

fn is_view_reference_annotation(value: &Value) -> bool {
    is_reference_annotation(value)
        && value.get("section").is_none()
        && value.get("property").is_none()
        && value.get("indent").is_none()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectShape {
    pub name: String,
    pub sections: BTreeMap<String, SectionType>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrdtSnapshot {
    pub shape: Option<ObjectShape>,
    pub sections: BTreeMap<String, Value>,
    #[serde(default)]
    pub properties: serde_json::Map<String, Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub properties_by_id: Vec<PropertyById>,
    #[serde(default)]
    pub blocks: Vec<Value>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub parents: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inside: BTreeMap<String, Vec<Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSection {
    pub section: String,
    pub value: Value,
}

impl CrdtDocument {
    pub fn define_shape(
        &mut self,
        name: String,
        sections: BTreeMap<String, SectionType>,
    ) -> Result<ObjectShape, CrdtError> {
        if name.trim().is_empty() {
            return Err(CrdtError::EmptyName("shape name"));
        }
        if sections.keys().any(|section| section.trim().is_empty()) {
            return Err(CrdtError::EmptyName("section name"));
        }

        let shape = ObjectShape { name, sections };
        if let Some(existing) = self.shape_snapshot()? {
            return if existing == shape {
                Ok(existing)
            } else {
                Err(CrdtError::ShapeConflict(shape.name))
            };
        }

        let value = yrs::encoding::serde::to_any(&shape)
            .map_err(|error| CrdtError::Serialization(error.to_string()))?;
        check_js_integers(&value, "the shape")?;
        self.shape
            .try_update(&mut self.doc.transact_mut(), SHAPE_DEFINITION, value);
        Ok(shape)
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(
            name = "crdt.set_section",
            skip_all,
            fields(section = %operation.section)
        )
    )]
    pub fn set_section(&mut self, operation: &SetSection) -> Result<(), CrdtError> {
        let shape = self
            .shape_snapshot()?
            .ok_or_else(|| CrdtError::UnknownShape("document".to_string()))?;
        let expected =
            shape
                .sections
                .get(&operation.section)
                .ok_or_else(|| CrdtError::UnknownSection {
                    shape: shape.name.clone(),
                    section: operation.section.clone(),
                })?;
        if !expected.accepts(&operation.value) {
            return Err(CrdtError::InvalidValue {
                section: operation.section.clone(),
                expected: expected.clone(),
            });
        }

        let value = json_to_any(&operation.value)?;
        check_js_integers(&value, &format!("section '{}'", operation.section))?;
        self.sections.try_update(
            &mut self.doc.transact_mut(),
            operation.section.as_str(),
            value,
        );
        Ok(())
    }

    pub fn get_section(&self, section: &str) -> Result<Option<Value>, CrdtError> {
        if section == PROPERTIES_SECTION {
            return Ok(Some(Value::Object(self.get_properties()?)));
        }
        let txn = self.doc.transact();
        self.sections
            .get(&txn, section)
            .map(|value| any_to_json(value.to_json(&txn)))
            .transpose()
    }
    #[cfg(feature = "server")]
    pub fn snapshot_sections(&self) -> Result<HashMap<String, Value>, CrdtError> {
        let mut map = HashMap::new();
        {
            let txn = self.doc.transact();
            for (section, value) in self.sections.iter(&txn) {
                if section != PROPERTIES_SECTION {
                    map.insert(section.to_owned(), any_to_json(value.to_json(&txn))?);
                }
            }
        }
        map.insert(
            PROPERTIES_SECTION.to_owned(),
            Value::Object(self.get_properties()?),
        );
        Ok(map)
    }
    pub fn set_property(&mut self, name: &str, value: &Value) -> Result<(), CrdtError> {
        let name = self.writable_property_name(name)?;
        let value = json_to_any(value)?;
        check_js_integers(&value, &format!("property '{name}'"))?;
        let mut txn = self.doc.transact_mut();
        self.properties.try_update(&mut txn, name, value);
        self.stamp_current_property_schema(&mut txn);
        Ok(())
    }
    pub fn remove_property(&mut self, name: &str) -> Result<(), CrdtError> {
        let name = self.writable_property_name(name)?;
        let mut txn = self.doc.transact_mut();
        self.properties.remove(&mut txn, name);
        self.stamp_current_property_schema(&mut txn);
        Ok(())
    }
    fn writable_property_name<'a>(&self, name: &'a str) -> Result<&'a str, CrdtError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CrdtError::EmptyName("property name"));
        }
        if STRUCTURAL_PROPERTY_KEYS.contains(&name) {
            return Err(CrdtError::StructuralProperty(name.to_string()));
        }
        if !PAGE_KEYS_BY_NAME.contains(&name) && self.reads_properties_by_id() {
            return Err(CrdtError::PropertyById(name.to_string()));
        }
        Ok(name)
    }
    pub fn get_properties(&self) -> Result<serde_json::Map<String, Value>, CrdtError> {
        if self.reads_properties_by_id() {
            return self.project_by_name();
        }
        let txn = self.doc.transact();
        let value = any_to_json(self.properties.to_json(&txn))?;
        Ok(value.as_object().cloned().unwrap_or_default())
    }
    pub(crate) fn shape_snapshot_arc(&self) -> Result<Option<Arc<ObjectShape>>, CrdtError> {
        let mut cached = lock(&self.shape_cache);
        if self.shape_stale.swap(false, Ordering::Relaxed) {
            match self.read_shape() {
                Ok(shape) => *cached = shape.map(Arc::new),
                Err(error) => {
                    self.shape_stale.store(true, Ordering::Relaxed);
                    return Err(error);
                }
            }
        }
        Ok(cached.clone())
    }

    pub(crate) fn shape_snapshot(&self) -> Result<Option<ObjectShape>, CrdtError> {
        Ok(self.shape_snapshot_arc()?.map(|shape| (*shape).clone()))
    }

    fn read_shape(&self) -> Result<Option<ObjectShape>, CrdtError> {
        let txn = self.doc.transact();
        self.shape
            .get(&txn, SHAPE_DEFINITION)
            .map(|value| any_to_json(value.to_json(&txn)))
            .transpose()?
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| CrdtError::InvalidSnapshot(error.to_string()))
    }

    pub fn section_type(&self, section: &str) -> Result<SectionType, CrdtError> {
        let shape = self
            .shape_snapshot()?
            .ok_or_else(|| CrdtError::UnknownShape("document".to_string()))?;
        shape
            .sections
            .get(section)
            .cloned()
            .ok_or_else(|| CrdtError::UnknownSection {
                shape: shape.name,
                section: section.to_string(),
            })
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.snapshot", skip_all)
    )]
    pub fn snapshot(&self) -> Result<CrdtSnapshot, CrdtError> {
        self.read_snapshot(false)
    }

    fn read_snapshot(&self, check_integers: bool) -> Result<CrdtSnapshot, CrdtError> {
        let shape = self.shape_snapshot()?;
        let by_id = self
            .reads_properties_by_id()
            .then(|| Ok::<_, CrdtError>((self.project_by_name()?, self.properties_by_id()?)))
            .transpose()?;
        let txn = self.doc.transact();
        for (map, what) in [
            (&self.shape, "the shape"),
            (&self.sections, "a section"),
            (&self.properties, "a property"),
            (&self.property_schema, "a property schema version"),
            (&self.page_blocks, "a page block"),
            (&self.block_parents, "a block's parent"),
            (&self.fields, "a block's field"),
        ] {
            if map
                .iter(&txn)
                .any(|(_, value)| !matches!(value, yrs::Out::Any(_)))
            {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "{what} must be a plain value, not a shared type"
                )));
            }
        }
        let sections_any = self.sections.to_json(&txn);
        let properties_any = self.properties.to_json(&txn);
        if check_integers {
            check_js_integers(&self.shape.to_json(&txn), "the shape")?;
            check_js_integers(&sections_any, "a section")?;
            check_js_integers(&properties_any, "a property")?;
            self.check_blocks_and_fields(&txn)?;
        }
        let sections_value = any_to_json(sections_any)?;
        let sections = serde_json::from_value(sections_value)
            .map_err(|error| CrdtError::InvalidSnapshot(error.to_string()))?;
        let properties_value = any_to_json(properties_any)?;
        let stored = properties_value
            .as_object()
            .cloned()
            .ok_or_else(|| CrdtError::InvalidSnapshot("properties must be a map".to_string()))?;
        let (properties, properties_by_id) = by_id.unwrap_or((stored, Vec::new()));
        let ShownBlocks {
            blocks: shown,
            parents,
        } = self.shown_blocks(&txn);
        let fields = self.stored_fields(&txn);
        let labels = root_labels(&txn);
        let mut blocks = Vec::new();
        let mut inside: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for (_, block) in &shown {
            let id = page_block_id(block).unwrap_or_default();
            let parent = parents.get(id);
            let whole = whole_block(block, fields.get(id), labels.get(id), parent);
            match parent {
                Some(parent) => inside.entry(parent.clone()).or_default().push(whole),
                None => blocks.push(whole),
            }
        }
        Ok(CrdtSnapshot {
            shape,
            sections,
            properties,
            properties_by_id,
            blocks,
            parents,
            inside,
        })
    }

    fn check_plain_map<T: ReadTxn>(
        map: &yrs::MapRef,
        txn: &T,
        what: &str,
        check_integers: bool,
    ) -> Result<(), CrdtError> {
        for (_, value) in map.iter(txn) {
            let yrs::Out::Any(any) = value else {
                return Err(CrdtError::InvalidSnapshot(format!(
                    "{what} must be a plain value, not a shared type"
                )));
            };
            if check_integers {
                check_js_integers(&any, what)?;
            }
        }
        Ok(())
    }

    fn check_bounded_plain_entry(
        key: &str,
        value: yrs::Out,
        what: &str,
        max_bytes: usize,
        check_integers: bool,
        require_map: bool,
    ) -> Result<(), CrdtError> {
        let yrs::Out::Any(any) = value else {
            return Err(CrdtError::InvalidSnapshot(format!(
                "{what} must be a plain value, not a shared type"
            )));
        };
        if key.is_empty() {
            return Err(CrdtError::InvalidSnapshot(format!(
                "{what}'s key must not be empty"
            )));
        }
        if key.len() > MAX_AUTOMATION_KEY_BYTES {
            return Err(CrdtError::InvalidSnapshot(format!(
                "{what}'s key holds at most {MAX_AUTOMATION_KEY_BYTES} bytes"
            )));
        }
        if require_map && !matches!(&any, yrs::Any::Map(_)) {
            return Err(CrdtError::InvalidSnapshot(format!(
                "{what} must be a plain object"
            )));
        }
        check_bounded_any(&any, what, max_bytes, check_integers)
    }

    fn check_bounded_plain_map<T: ReadTxn>(
        map: &yrs::MapRef,
        txn: &T,
        what: &str,
        max_bytes: usize,
        check_integers: bool,
        require_map: bool,
    ) -> Result<(), CrdtError> {
        for (key, value) in map.iter(txn) {
            Self::check_bounded_plain_entry(
                key,
                value,
                what,
                max_bytes,
                check_integers,
                require_map,
            )?;
        }
        Ok(())
    }

    fn check_dirty_bounded_plain_map<T: ReadTxn>(
        map: &yrs::MapRef,
        txn: &T,
        keys: &[String],
        what: &str,
        max_bytes: usize,
        require_map: bool,
    ) -> Result<(), CrdtError> {
        for key in keys {
            let Some(value) = map.get(txn, key) else {
                continue;
            };
            Self::check_bounded_plain_entry(key, value, what, max_bytes, true, require_map)?;
        }
        Ok(())
    }

    fn validate_sections_against_shape<T: ReadTxn>(
        &self,
        txn: &T,
        shape: Option<&ObjectShape>,
    ) -> Result<(), CrdtError> {
        let Some(shape) = shape else {
            if self.sections.len(txn) == 0 {
                return Ok(());
            }
            return Err(CrdtError::InvalidSnapshot(
                "document sections exist without a shape".to_string(),
            ));
        };
        if shape.name.trim().is_empty()
            || shape
                .sections
                .keys()
                .any(|section| section.trim().is_empty())
        {
            return Err(CrdtError::InvalidSnapshot(
                "invalid document shape".to_string(),
            ));
        }
        for (section, value) in self.sections.iter(txn) {
            let expected =
                shape
                    .sections
                    .get(section)
                    .ok_or_else(|| CrdtError::UnknownSection {
                        shape: shape.name.clone(),
                        section: section.to_owned(),
                    })?;
            let json = any_to_json(value.to_json(txn))?;
            if !expected.accepts(&json) {
                return Err(CrdtError::InvalidValue {
                    section: section.to_owned(),
                    expected: expected.clone(),
                });
            }
        }
        Ok(())
    }

    fn validate_structural_properties<T: ReadTxn>(&self, txn: &T) -> Result<(), CrdtError> {
        for key in STRUCTURAL_PROPERTY_KEYS {
            if self.properties.contains_key(txn, key) {
                return Err(CrdtError::StructuralProperty(key.to_owned()));
            }
        }
        Ok(())
    }

    fn check_reference_cap<T: ReadTxn>(
        map: &yrs::MapRef,
        txn: &T,
        label: &str,
    ) -> Result<(), CrdtError> {
        if (map.len(txn) as usize) > crate::MAX_REFERENCES {
            return Err(CrdtError::InvalidSnapshot(format!(
                "a document holds at most {} {label}",
                crate::MAX_REFERENCES
            )));
        }
        Ok(())
    }

    pub(crate) fn validate_direct(&self, check_integers: bool) -> Result<(), CrdtError> {
        let shape = self.shape_snapshot_arc()?;
        let txn = self.doc.transact();
        Self::check_plain_map(&self.shape, &txn, "the shape", check_integers)?;
        Self::check_plain_map(&self.sections, &txn, "a section", check_integers)?;
        Self::check_plain_map(&self.properties, &txn, "a property", check_integers)?;
        Self::check_plain_map(
            &self.property_schema,
            &txn,
            "a property schema version",
            false,
        )?;
        Self::check_plain_map(&self.page_blocks, &txn, "a page block", false)?;
        Self::check_plain_map(&self.block_parents, &txn, "a block's parent", false)?;
        Self::check_plain_map(&self.fields, &txn, "a block's field", false)?;
        Self::check_bounded_plain_map(
            &self.automations,
            &txn,
            "an automation",
            MAX_AUTOMATION_ENTRY_BYTES,
            check_integers,
            true,
        )?;
        Self::check_bounded_plain_map(
            &self.automation_traces,
            &txn,
            "an automation trace",
            MAX_AUTOMATION_TRACE_ENTRY_BYTES,
            check_integers,
            false,
        )?;
        Self::check_reference_cap(&self.references, &txn, "references")?;
        Self::check_reference_cap(&self.mentions, &txn, "mentions")?;
        Self::check_reference_cap(&self.commenters, &txn, "commenters")?;
        if check_integers {
            self.check_blocks_and_fields(&txn)?;
        }
        self.validate_structural_properties(&txn)?;
        self.validate_sections_against_shape(&txn, shape.as_deref())
    }

    pub(crate) fn validate_after_update(
        &self,
        dirty: &StructureDirty,
        before_shape: Option<&ObjectShape>,
    ) -> Result<(), CrdtError> {
        let after_shape = if dirty.has(StructureDirty::SHAPE) {
            {
                let txn = self.doc.transact();
                Self::check_plain_map(&self.shape, &txn, "the shape", true)?;
            }
            Some(self.shape_snapshot_arc()?)
        } else {
            None
        };
        let txn = self.doc.transact();
        if dirty.has(StructureDirty::SECTIONS) {
            Self::check_plain_map(&self.sections, &txn, "a section", true)?;
        }
        if dirty.has(StructureDirty::PROPERTIES) {
            Self::check_plain_map(&self.properties, &txn, "a property", true)?;
        }
        if dirty.has(StructureDirty::PROPERTY_SCHEMA) {
            Self::check_plain_map(
                &self.property_schema,
                &txn,
                "a property schema version",
                false,
            )?;
        }
        if dirty.has(StructureDirty::PAGE_BLOCKS) {
            Self::check_plain_map(&self.page_blocks, &txn, "a page block", false)?;
        }
        if dirty.has(StructureDirty::BLOCK_PARENTS) {
            Self::check_plain_map(&self.block_parents, &txn, "a block's parent", false)?;
        }
        if dirty.has(StructureDirty::PAGE_BLOCKS | StructureDirty::PAGE_BLOCK_ORDER) {
            self.check_blocks(&txn)?;
        }
        if dirty.has(StructureDirty::FIELDS_FULL) {
            Self::check_plain_map(&self.fields, &txn, "a block's field", false)?;
            self.check_fields(&txn)?;
        } else if !dirty.fields_updated.is_empty() || !dirty.fields_inserted.is_empty() {
            self.check_dirty_fields(&txn, &dirty.fields_updated, &dirty.fields_inserted)?;
        }
        if dirty.has(StructureDirty::AUTOMATIONS_FULL) {
            Self::check_bounded_plain_map(
                &self.automations,
                &txn,
                "an automation",
                MAX_AUTOMATION_ENTRY_BYTES,
                true,
                true,
            )?;
        } else if !dirty.automations_touched.is_empty() {
            Self::check_dirty_bounded_plain_map(
                &self.automations,
                &txn,
                &dirty.automations_touched,
                "an automation",
                MAX_AUTOMATION_ENTRY_BYTES,
                true,
            )?;
        }
        if dirty.has(StructureDirty::AUTOMATION_TRACES_FULL) {
            Self::check_bounded_plain_map(
                &self.automation_traces,
                &txn,
                "an automation trace",
                MAX_AUTOMATION_TRACE_ENTRY_BYTES,
                true,
                false,
            )?;
        } else if !dirty.traces_touched.is_empty() {
            Self::check_dirty_bounded_plain_map(
                &self.automation_traces,
                &txn,
                &dirty.traces_touched,
                "an automation trace",
                MAX_AUTOMATION_TRACE_ENTRY_BYTES,
                false,
            )?;
        }
        if dirty.has(StructureDirty::REFERENCES) {
            Self::check_reference_cap(&self.references, &txn, "references")?;
        }
        if dirty.has(StructureDirty::MENTIONS) {
            Self::check_reference_cap(&self.mentions, &txn, "mentions")?;
        }
        if dirty.has(StructureDirty::COMMENTERS) {
            Self::check_reference_cap(&self.commenters, &txn, "commenters")?;
        }
        if dirty.has(StructureDirty::PROPERTIES) {
            self.validate_structural_properties(&txn)?;
        }
        if let Some(after) = &after_shape {
            self.validate_sections_against_shape(&txn, after.as_deref())?;
            if let Some(before) = before_shape
                && after.as_deref() != Some(before)
            {
                return Err(CrdtError::ShapeConflict(before.name.clone()));
            }
        } else if dirty.has(StructureDirty::SECTIONS) {
            self.validate_sections_against_shape(&txn, before_shape)?;
        }
        Ok(())
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.validate", skip_all)
    )]
    pub fn validate(&self) -> Result<(), CrdtError> {
        self.validate_direct(false)
    }
}

impl CrdtSnapshot {
    pub fn validate(&self) -> Result<(), CrdtError> {
        for key in self.properties.keys() {
            if STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str()) {
                return Err(CrdtError::StructuralProperty(key.clone()));
            }
        }
        if !self.blocks.is_empty() {
            validate_page_blocks(&self.blocks)?;
        }
        for blocks in self.inside.values() {
            validate_page_blocks(blocks)?;
        }
        let Some(shape) = &self.shape else {
            if self.sections.is_empty() {
                return Ok(());
            }
            return Err(CrdtError::InvalidSnapshot(
                "document sections exist without a shape".to_string(),
            ));
        };
        if shape.name.trim().is_empty()
            || shape
                .sections
                .keys()
                .any(|section| section.trim().is_empty())
        {
            return Err(CrdtError::InvalidSnapshot(
                "invalid document shape".to_string(),
            ));
        }

        for (section, value) in &self.sections {
            let expected =
                shape
                    .sections
                    .get(section)
                    .ok_or_else(|| CrdtError::UnknownSection {
                        shape: shape.name.clone(),
                        section: section.clone(),
                    })?;
            if !expected.accepts(value) {
                return Err(CrdtError::InvalidValue {
                    section: section.clone(),
                    expected: expected.clone(),
                });
            }
        }
        Ok(())
    }
}
