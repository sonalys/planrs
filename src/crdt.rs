use std::collections::BTreeMap;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use chrono::{DateTime, NaiveDate};
#[cfg(not(target_arch = "wasm32"))]
use std::{collections::BTreeSet, sync::Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(not(target_arch = "wasm32"))]
use yrs::types::Event;
use yrs::{
    Any, Array, ArrayRef, DeepObservable, Doc, In, Map, MapRef, ReadTxn, StateVector, Transact,
    Update, types::ToJson, updates::decoder::Decode,
};

const SHAPE_DEFINITION: &str = "definition";

/// Reserved Yrs root map for document properties. It is intentionally outside
/// the shaped content sections so properties can be edited per key and merge
/// while offline.
pub const PROPERTIES_SECTION: &str = "properties";

/// Structural properties remain REST-only so permission checks and folder
/// moves stay server-authoritative. Every other property comes from the CRDT
/// `properties` section.
pub const STRUCTURAL_PROPERTY_KEYS: [&str; 3] = ["content_type", "folder", "parent"];

/// A page body is one ordered array of opaque JSON blocks. The server never
/// interprets a block: text HTML, headings, checklists, tables, and views are
/// all just values in the same array. Block order is array order, so there is
/// no separate section map or order index to keep in sync.
pub const PAGE_BLOCKS_ROOT: &str = "page_blocks";

/// Locks a mutex whose data stays consistent even if a holder panicked: the
/// guarded sets are only ever inserted into or drained.
#[cfg(not(target_arch = "wasm32"))]
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn validate_page_blocks(blocks: &[Value]) -> Result<(), CrdtError> {
    if blocks.iter().any(|block| !block.is_object()) {
        return Err(CrdtError::InvalidSnapshot(
            "page blocks must be objects".into(),
        ));
    }
    Ok(())
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CrdtSnapshot {
    pub shape: Option<ObjectShape>,
    pub sections: BTreeMap<String, Value>,
    #[serde(default)]
    pub properties: serde_json::Map<String, Value>,
    #[serde(default)]
    pub blocks: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSection {
    pub section: String,
    pub value: Value,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CrdtError {
    #[error("{0} must not be empty")]
    EmptyName(&'static str),
    #[error("shape '{0}' is already defined differently")]
    ShapeConflict(String),
    #[error("shape '{0}' is not defined")]
    UnknownShape(String),
    #[error("section '{section}' is not defined on shape '{shape}'")]
    UnknownSection { shape: String, section: String },
    #[error("property '{0}' is structural and managed by the document API")]
    StructuralProperty(String),
    #[error("value for section '{section}' must be {expected:?}")]
    InvalidValue {
        section: String,
        expected: SectionType,
    },
    #[error("invalid CRDT update: {0}")]
    InvalidUpdate(String),
    #[error("invalid CRDT snapshot: {0}")]
    InvalidSnapshot(String),
    #[error("failed to serialize CRDT data: {0}")]
    Serialization(String),
}

pub struct CrdtDocument {
    doc: Doc,
    shape: MapRef,
    sections: MapRef,
    properties: MapRef,
    page_blocks: ArrayRef,
    /// Set whenever a structural root (shape, sections, properties, page
    /// layout) changes. Rich-text fragments are separate roots, so ordinary
    /// typing does not set it. Used to skip full snapshot validation on the
    /// collaborative hot path.
    structure_changed: Arc<AtomicBool>,
    #[cfg(not(target_arch = "wasm32"))]
    section_changes: Arc<Mutex<BTreeSet<String>>>,
}

impl Default for CrdtDocument {
    fn default() -> Self {
        Self::new()
    }
}

impl CrdtDocument {
    pub fn new() -> Self {
        let doc = Doc::new();
        let shape = doc.get_or_insert_map("shape");
        let sections = doc.get_or_insert_map("sections");
        let properties = doc.get_or_insert_map(PROPERTIES_SECTION);
        let page_blocks = doc.get_or_insert_array(PAGE_BLOCKS_ROOT);
        let structure_changed = Arc::new(AtomicBool::new(false));
        // Any event below a structural root counts, whatever shared type
        // raised it. A value in these roots may itself be a shared type, and
        // an edit inside it changes the JSON the root projects to without
        // raising an event on the root itself.
        for (root, key) in [
            (&shape, "shape_changes"),
            (&sections, "section_structure"),
            (&properties, "property_structure"),
        ] {
            let observed_structure = structure_changed.clone();
            root.observe_deep(key, move |_txn, _events| {
                observed_structure.store(true, Ordering::Relaxed);
            });
        }
        let observed_structure = structure_changed.clone();
        page_blocks.observe_deep("page_blocks_structure", move |_txn, _events| {
            observed_structure.store(true, Ordering::Relaxed);
        });
        #[cfg(not(target_arch = "wasm32"))]
        let section_changes = Arc::new(Mutex::new(BTreeSet::new()));
        #[cfg(not(target_arch = "wasm32"))]
        let observed_section_changes = section_changes.clone();
        #[cfg(not(target_arch = "wasm32"))]
        sections.observe_deep("section_changes", move |txn, events| {
            let mut section_changes = lock(&observed_section_changes);
            for event in events.iter() {
                let Event::Map(event) = event else {
                    continue;
                };
                if event.path().is_empty() {
                    section_changes.extend(event.keys(txn).keys().map(ToString::to_string));
                }
            }
        });
        #[cfg(not(target_arch = "wasm32"))]
        let observed_property_changes = section_changes.clone();
        #[cfg(not(target_arch = "wasm32"))]
        properties.observe_deep("property_changes", move |_txn, events| {
            if events.iter().any(|event| matches!(event, Event::Map(_))) {
                lock(&observed_property_changes).insert(PROPERTIES_SECTION.to_string());
            }
        });
        Self {
            doc,
            shape,
            sections,
            properties,
            page_blocks,
            structure_changed,
            #[cfg(not(target_arch = "wasm32"))]
            section_changes,
        }
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "crdt.restore",
            skip_all,
            fields(snapshot_bytes = snapshot.len(), updates = updates.len())
        )
    )]
    pub fn restore(snapshot: &[u8], updates: &[Vec<u8>]) -> Result<Self, CrdtError> {
        let mut document = Self::new();
        if !snapshot.is_empty() {
            document.apply_update_unchecked(snapshot)?;
        }
        for update in updates {
            if !update.is_empty() {
                document.apply_update_unchecked(update)?;
            }
        }
        document.validate()?;
        Ok(document)
    }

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
        if let Some(existing) = self.snapshot()?.shape {
            return if existing == shape {
                Ok(existing)
            } else {
                Err(CrdtError::ShapeConflict(shape.name))
            };
        }

        let json = serde_json::to_string(&shape)
            .map_err(|error| CrdtError::Serialization(error.to_string()))?;
        let value =
            Any::from_json(&json).map_err(|error| CrdtError::Serialization(error.to_string()))?;
        self.shape
            .insert(&mut self.doc.transact_mut(), SHAPE_DEFINITION, value);
        Ok(shape)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "crdt.set_section",
            skip_all,
            fields(section = %operation.section)
        )
    )]
    pub fn set_section(&mut self, operation: &SetSection) -> Result<(), CrdtError> {
        let snapshot = self.snapshot()?;
        let shape = snapshot
            .shape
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

        let json = serde_json::to_string(&operation.value)
            .map_err(|error| CrdtError::Serialization(error.to_string()))?;
        let value =
            Any::from_json(&json).map_err(|error| CrdtError::Serialization(error.to_string()))?;
        self.sections.insert(
            &mut self.doc.transact_mut(),
            operation.section.clone(),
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

    /// Properties live in a reserved Yrs map outside the shaped sections so
    /// they can be edited per key and merged offline.
    pub fn set_property(&mut self, name: &str, value: &Value) -> Result<(), CrdtError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CrdtError::EmptyName("property name"));
        }
        if STRUCTURAL_PROPERTY_KEYS.contains(&name) {
            return Err(CrdtError::StructuralProperty(name.to_string()));
        }
        let json = serde_json::to_string(&value)
            .map_err(|error| CrdtError::Serialization(error.to_string()))?;
        let value =
            Any::from_json(&json).map_err(|error| CrdtError::Serialization(error.to_string()))?;
        self.properties
            .insert(&mut self.doc.transact_mut(), name.to_string(), value);
        Ok(())
    }

    pub fn remove_property(&mut self, name: &str) -> Result<(), CrdtError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(CrdtError::EmptyName("property name"));
        }
        if STRUCTURAL_PROPERTY_KEYS.contains(&name) {
            return Err(CrdtError::StructuralProperty(name.to_string()));
        }
        self.properties.remove(&mut self.doc.transact_mut(), name);
        Ok(())
    }

    pub fn get_properties(&self) -> Result<serde_json::Map<String, Value>, CrdtError> {
        let txn = self.doc.transact();
        let value = any_to_json(self.properties.to_json(&txn))?;
        Ok(value.as_object().cloned().unwrap_or_default())
    }

    fn page_blocks_value<T: ReadTxn>(&self, txn: &T) -> Result<Vec<Value>, CrdtError> {
        let len = self.page_blocks.len(txn);
        let mut blocks = Vec::with_capacity(len as usize);
        for index in 0..len {
            let value = self
                .page_blocks
                .get(txn, index)
                .ok_or_else(|| CrdtError::InvalidSnapshot("missing page block".into()))?;
            let value = any_to_json(value.to_json(txn))?;
            let text = value.as_str().ok_or_else(|| {
                CrdtError::InvalidSnapshot("page blocks must be JSON strings".into())
            })?;
            let value = serde_json::from_str(text)
                .map_err(|error| CrdtError::InvalidSnapshot(error.to_string()))?;
            blocks.push(value);
        }
        Ok(blocks)
    }

    /// Returns the ordered page body as one vector of opaque blocks.
    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.get_page_blocks", skip_all)
    )]
    pub fn get_page_blocks(&self) -> Result<Vec<Value>, CrdtError> {
        let txn = self.doc.transact();
        let blocks = self.page_blocks_value(&txn)?;
        validate_page_blocks(&blocks)?;
        Ok(blocks)
    }

    fn encoded_page_block(value: &Value) -> Result<String, CrdtError> {
        if !value.is_object() {
            return Err(CrdtError::InvalidSnapshot(
                "page blocks must be objects".into(),
            ));
        }
        serde_json::to_string(value).map_err(|error| CrdtError::Serialization(error.to_string()))
    }

    /// Replaces one block in place. No id lookup and no separate order index:
    /// the array position is the block position.
    pub fn set_page_block(&mut self, index: u32, value: &Value) -> Result<(), CrdtError> {
        let json = Self::encoded_page_block(value)?;
        let mut txn = self.doc.transact_mut();
        if index >= self.page_blocks.len(&txn) {
            return Err(CrdtError::InvalidSnapshot(format!(
                "page block index {index} is out of range"
            )));
        }
        self.page_blocks.remove(&mut txn, index);
        self.page_blocks.insert(&mut txn, index, In::from(json));
        Ok(())
    }

    /// Inserts a block at the requested position.
    pub fn insert_page_block(&mut self, index: u32, value: &Value) -> Result<(), CrdtError> {
        let json = Self::encoded_page_block(value)?;
        let mut txn = self.doc.transact_mut();
        let len = self.page_blocks.len(&txn);
        self.page_blocks
            .insert(&mut txn, index.min(len), In::from(json));
        Ok(())
    }

    pub fn remove_page_block(&mut self, index: u32) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        let len = self.page_blocks.len(&txn);
        if index >= len {
            return Err(CrdtError::InvalidSnapshot(format!(
                "page block index {index} is out of range"
            )));
        }
        self.page_blocks.remove(&mut txn, index);
        Ok(())
    }

    /// Replaces the whole page body in one update. Used to seed a new page and
    /// by the prototype when the editor document is authoritative.
    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.set_page_blocks", skip_all)
    )]
    pub fn set_page_blocks(&mut self, blocks: &Value) -> Result<(), CrdtError> {
        let blocks = blocks.as_array().cloned().ok_or_else(|| {
            CrdtError::InvalidSnapshot("page blocks must be an array".to_string())
        })?;
        validate_page_blocks(&blocks)?;
        let mut txn = self.doc.transact_mut();
        let len = self.page_blocks.len(&txn);
        if len > 0 {
            self.page_blocks.remove_range(&mut txn, 0, len);
        }
        for (index, block) in (0u32..).zip(&blocks) {
            let json = Self::encoded_page_block(block)?;
            self.page_blocks.insert(&mut txn, index, In::from(json));
        }
        Ok(())
    }

    fn shape_snapshot(&self) -> Result<Option<ObjectShape>, CrdtError> {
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
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.snapshot", skip_all)
    )]
    pub fn snapshot(&self) -> Result<CrdtSnapshot, CrdtError> {
        let shape = self.shape_snapshot()?;
        let txn = self.doc.transact();
        let sections_value = any_to_json(self.sections.to_json(&txn))?;
        let sections = serde_json::from_value(sections_value)
            .map_err(|error| CrdtError::InvalidSnapshot(error.to_string()))?;
        let properties_value = any_to_json(self.properties.to_json(&txn))?;
        let properties = properties_value
            .as_object()
            .cloned()
            .ok_or_else(|| CrdtError::InvalidSnapshot("properties must be a map".to_string()))?;
        drop(txn);
        let blocks = self.get_page_blocks()?;
        Ok(CrdtSnapshot {
            shape,
            sections,
            properties,
            blocks,
        })
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.validate", skip_all)
    )]
    pub fn validate(&self) -> Result<(), CrdtError> {
        self.snapshot()?.validate()
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.encode_state", skip_all)
    )]
    pub fn encode_state(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.state_vector", skip_all)
    )]
    pub fn state_vector(&self) -> StateVector {
        self.doc.transact().state_vector()
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.encode_state_since", skip_all)
    )]
    pub fn encode_state_since(&self, state_vector: &StateVector) -> Vec<u8> {
        self.doc.transact().encode_state_as_update_v1(state_vector)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn take_section_changes(&self) -> Vec<String> {
        std::mem::take(&mut *lock(&self.section_changes))
            .into_iter()
            .collect()
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[tracing::instrument(
        name = "crdt.apply_update_delta",
        skip_all,
        fields(bytes = update_bytes.len())
    )]
    pub(crate) fn apply_update_and_encode_delta(
        &mut self,
        update_bytes: &[u8],
    ) -> Result<Vec<u8>, CrdtError> {
        self.take_section_changes();
        let before_shape = self.shape_snapshot()?;
        let before = self.state_vector();
        let had_missing_updates = self.doc.transact().has_missing_updates();
        self.structure_changed.store(false, Ordering::Relaxed);
        self.apply_update_unchecked(update_bytes)?;
        // An update that depends on changes this document has never seen
        // cannot be integrated or validated. Yrs would park it and carry it
        // in every later encoded state, so refuse it instead of storing it.
        if !had_missing_updates && self.doc.transact().has_missing_updates() {
            return Err(CrdtError::InvalidUpdate(
                "update depends on changes the document does not have".to_string(),
            ));
        }
        // Rich-text fragments live in their own roots, so a typing update
        // leaves every structural root untouched. Skip the full JSON snapshot
        // and transition validation in that (dominant) case.
        if self.structure_changed.swap(false, Ordering::Relaxed) {
            let after_snapshot = self.snapshot()?;
            after_snapshot.validate()?;
            if let Some(shape) = &before_shape
                && after_snapshot.shape.as_ref() != Some(shape)
            {
                return Err(CrdtError::ShapeConflict(shape.name.clone()));
            }
        }
        let after = self.state_vector();
        if before == after {
            return Ok(update_bytes.to_vec());
        }
        Ok(self.encode_state_since(&before))
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.apply_update", skip_all, fields(bytes = update_bytes.len()))
    )]
    pub fn apply_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        // The optimistic path avoids copying the whole document. Keep a
        // binary backup so a rejected structural update still leaves the
        // caller's document intact.
        let backup = self.encode_state();
        let before_shape = self.shape_snapshot()?;
        self.structure_changed.store(false, Ordering::Relaxed);
        let result = (|| {
            self.apply_update_unchecked(update_bytes)?;
            if self.structure_changed.swap(false, Ordering::Relaxed) {
                let after = self.snapshot()?;
                after.validate()?;
                if let Some(shape) = &before_shape
                    && after.shape.as_ref() != Some(shape)
                {
                    return Err(CrdtError::ShapeConflict(shape.name.clone()));
                }
            }
            Ok(())
        })();
        #[cfg(not(target_arch = "wasm32"))]
        self.take_section_changes();
        if let Err(error) = result {
            *self = Self::restore(&backup, &[])?;
            return Err(error);
        }
        Ok(())
    }

    /// Merges an update the log already holds, as `restore` replays a tail:
    /// it was validated when it was accepted. Merging one the document
    /// already holds changes nothing.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn merge_stored_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        self.apply_update_unchecked(update_bytes)
    }

    // Yrs documents use interior mutability, so nothing here needs `&mut`.
    // Exclusive access is still the contract: a second transaction on the
    // same document would panic.
    #[expect(
        clippy::needless_pass_by_ref_mut,
        reason = "exclusive access is the contract"
    )]
    fn apply_update_unchecked(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        let update = Update::decode_v1(update_bytes)
            .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
        self.doc
            .transact_mut()
            .apply_update(update)
            .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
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

/// The id of an update (FR-COLLAB-018, DR-0051), computed from its bytes the
/// same way on the server and, through WASM, on the device: the CRDT ids of
/// the items it adds, as `client:from-to` (the client's lowest clock and the
/// end of its highest block, exclusive) for each client in ascending order,
/// joined by commas. These are the ranges `Y.parseUpdateMeta` reports.
///
/// An update that adds no items (it only deletes) has no CRDT id of its own;
/// it is named by its content instead: see [`update_hash_id`].
///
/// # Errors
///
/// [`CrdtError::InvalidUpdate`] when the bytes are not a v1 update.
pub fn update_id(update: &[u8]) -> Result<String, CrdtError> {
    let decoded =
        Update::decode_v1(update).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
    // Items and garbage-collected ranges alike; skips are never a client's
    // first or last block, so its bounds are those of the blocks it adds.
    let inserted = decoded.insertions(true);
    let mut ranges: Vec<(u64, u32, u32)> = inserted
        .iter()
        .filter_map(|(client, ranges)| {
            let from = ranges.iter().map(|range| range.start).min()?;
            let to = ranges.iter().map(|range| range.end).max()?;
            Some((client.get(), from, to))
        })
        .collect();
    if ranges.is_empty() {
        return Ok(update_hash_id(update));
    }
    ranges.sort_unstable_by_key(|(client, _, _)| *client);
    Ok(ranges
        .iter()
        .map(|(client, from, to)| format!("{client}:{from}-{to}"))
        .collect::<Vec<_>>()
        .join(","))
}

/// The id of an update named by its content: `h:` and the first 16 lowercase
/// hex digits of the SHA-256 of its bytes. Used for an update that adds no
/// items, and for bytes that are not an update at all.
#[must_use]
pub fn update_hash_id(update: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;
    let digest = Sha256::digest(update);
    let mut id = String::with_capacity(18);
    id.push_str("h:");
    for byte in digest.iter().take(8) {
        let _ = write!(id, "{byte:02x}");
    }
    id
}

fn any_to_json(value: Any) -> Result<Value, CrdtError> {
    serde_json::to_value(value).map_err(|error| CrdtError::Serialization(error.to_string()))
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{CrdtDocument, SetSection, StateVector};
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct WasmCrdtDocument {
        document: CrdtDocument,
        update_cursor: StateVector,
    }

    #[wasm_bindgen]
    impl WasmCrdtDocument {
        #[wasm_bindgen(constructor)]
        pub fn new() -> Self {
            Self {
                document: CrdtDocument::new(),
                update_cursor: StateVector::default(),
            }
        }

        fn take_update(&mut self) -> Vec<u8> {
            let update = self.document.encode_state_since(&self.update_cursor);
            self.update_cursor = self.document.state_vector();
            update
        }

        #[wasm_bindgen(js_name = defineShape)]
        pub fn define_shape(
            &mut self,
            name: &str,
            sections_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            let sections = serde_json::from_str(sections_json).map_err(js_error)?;
            self.document
                .define_shape(name.to_string(), sections)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = setSection)]
        pub fn set_section(&mut self, section: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
            let operation = SetSection {
                section: section.to_string(),
                value: serde_json::from_str(value_json).map_err(js_error)?,
            };
            self.document.set_section(&operation).map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = setProperty)]
        pub fn set_property(&mut self, name: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_property(name, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = removeProperty)]
        pub fn remove_property(&mut self, name: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_property(name).map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = setPageBlocks)]
        pub fn set_page_blocks(&mut self, blocks_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_page_blocks(&serde_json::from_str(blocks_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = setPageBlock)]
        pub fn set_page_block(&mut self, index: u32, value_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_page_block(index, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = insertPageBlock)]
        pub fn insert_page_block(
            &mut self,
            index: u32,
            value_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .insert_page_block(index, &serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = removePageBlock)]
        pub fn remove_page_block(&mut self, index: u32) -> Result<Vec<u8>, JsValue> {
            self.document.remove_page_block(index).map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = applyUpdate)]
        pub fn apply_update(&mut self, update: &[u8]) -> Result<(), JsValue> {
            self.document.apply_update(update).map_err(js_error)?;
            self.update_cursor = self.document.state_vector();
            Ok(())
        }

        #[wasm_bindgen(js_name = loadSnapshot)]
        pub fn load_snapshot(&mut self, snapshot: &[u8]) -> Result<(), JsValue> {
            self.document.apply_update(snapshot).map_err(js_error)?;
            self.update_cursor = self.document.state_vector();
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

    /// The id of an update (FR-COLLAB-018): see [`super::update_id`]. Bytes
    /// that are not an update are named by their hash, as the server does.
    #[wasm_bindgen(js_name = updateId)]
    #[must_use]
    #[allow(
        unreachable_pub,
        reason = "wasm-bindgen exports public functions only; JavaScript reaches it"
    )]
    pub fn update_id(update: &[u8]) -> String {
        super::update_id(update).unwrap_or_else(|_| super::update_hash_id(update))
    }

    fn js_error(error: impl std::fmt::Display) -> JsValue {
        JsValue::from_str(&error.to_string())
    }
}

#[cfg(test)]
mod tests {
    //! CRDT document requirements.
    //!
    //! - Page title and custom properties live in the reserved `properties`
    //!   map, outside shaped sections. Each property is its own map entry, so
    //!   concurrent/offline edits merge per key. Structural keys
    //!   (`content_type`, `folder`, `parent`) are rejected and never enter the
    //!   CRDT.
    //! - A page body is one ordered array of opaque blocks. Snapshot order is
    //!   array order. The server does not interpret block contents.
    //! - Section types are `string`, `number`, `boolean`, `array`, `reference`,
    //!   `date`, `datetime_tz`, and `view`; `null` is not a type. Dates use
    //!   `YYYY-MM-DD`, timezone-aware datetimes use RFC 3339.
    //! - References use `{"$ref":"<document-uuid>"}` with an optional
    //!   `section`/`sections`; the latest state is always referenced. A
    //!   checklist annotation may also carry a small `indent` depth. Arrays
    //!   contain scalars or reference annotations, not nested objects/arrays.
    //!   Shape definitions are immutable.
    //! - A `view` section declares a content type and the child sections it
    //!   renders; its value is an array of reference annotations.
    //! - Outgoing rich-text references are computed at runtime, not persisted as
    //!   a page property.

    use super::*;
    use serde_json::json;

    fn note_document() -> CrdtDocument {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "note".into(),
                BTreeMap::from([("title".into(), SectionType::String)]),
            )
            .unwrap();
        document
    }

    #[test]
    fn concurrent_yrs_updates_converge() {
        let seed = note_document().encode_state();
        let mut left = CrdtDocument::new();
        let mut right = CrdtDocument::new();
        left.apply_update(&seed).unwrap();
        right.apply_update(&seed).unwrap();

        left.set_section(&SetSection {
            section: "title".into(),
            value: Value::String("left".into()),
        })
        .unwrap();
        right
            .set_section(&SetSection {
                section: "title".into(),
                value: Value::String("right".into()),
            })
            .unwrap();

        let left_update = left.encode_state();
        let right_update = right.encode_state();
        left.apply_update(&right_update).unwrap();
        right.apply_update(&left_update).unwrap();

        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
    }

    #[test]
    fn inline_reference_label_updates_reach_snapshot_and_upstream_replica() {
        let section_id = planrs_api::PageSectionId::new().to_string();
        let target_id = planrs_api::DocumentId::new().to_string();
        let reference_section = |label: &str| {
            json!({
                "id": section_id,
                "type": "text",
                "value": format!(
                    "<p>See <span data-doc-ref=\"{target_id}\" data-doc-property=\"title\" class=\"document-reference\">{label}</span></p>"
                ),
            })
        };

        let mut source = CrdtDocument::new();
        source
            .define_shape(
                "page".into(),
                BTreeMap::from([
                    ("checklist".into(), SectionType::Array),
                    ("scratch".into(), SectionType::String),
                ]),
            )
            .unwrap();
        source
            .set_page_blocks(&Value::Array(vec![reference_section("Cached title")]))
            .unwrap();

        let mut upstream = CrdtDocument::new();
        upstream.apply_update(&source.encode_state()).unwrap();

        source
            .set_page_block(0, &reference_section("Resolved title"))
            .unwrap();

        let snapshot = source.snapshot().unwrap();
        assert_eq!(
            snapshot.blocks[0]["value"],
            reference_section("Resolved title")["value"]
        );
        assert!(
            snapshot.blocks[0]["value"]
                .as_str()
                .unwrap()
                .contains("Resolved title")
        );

        upstream.apply_update(&source.encode_state()).unwrap();
        let upstream_snapshot = upstream.snapshot().unwrap();
        assert_eq!(
            upstream_snapshot.blocks[0]["value"],
            reference_section("Resolved title")["value"]
        );
        assert_eq!(
            upstream_snapshot.blocks[0]["value"],
            snapshot.blocks[0]["value"]
        );
    }

    #[test]
    fn section_changes_are_reported_without_scanning_the_document() {
        let mut document = note_document();
        document.take_section_changes();
        document
            .set_section(&SetSection {
                section: "title".into(),
                value: Value::String("updated".into()),
            })
            .unwrap();

        assert_eq!(document.take_section_changes(), vec!["title"]);
        assert_eq!(
            document.get_section("title").unwrap(),
            Some(Value::String("updated".into()))
        );
    }

    #[test]
    fn properties_are_not_shaped_sections_and_merge_per_key() {
        let mut left = CrdtDocument::new();
        let mut right = CrdtDocument::new();
        left.set_property("status", &serde_json::json!("Draft"))
            .unwrap();
        right
            .set_property("title", &serde_json::json!("Notes"))
            .unwrap();

        let left_update = left.encode_state();
        let right_update = right.encode_state();
        left.apply_update(&right_update).unwrap();
        right.apply_update(&left_update).unwrap();

        assert_eq!(left.snapshot().unwrap(), right.snapshot().unwrap());
        assert_eq!(
            left.get_properties().unwrap().get("status"),
            Some(&serde_json::json!("Draft"))
        );
        assert_eq!(
            left.get_properties().unwrap().get("title"),
            Some(&serde_json::json!("Notes"))
        );

        let mut shaped = CrdtDocument::new();
        shaped
            .define_shape(
                "page".into(),
                BTreeMap::from([("title".into(), SectionType::String)]),
            )
            .unwrap();
        assert!(matches!(
            shaped.set_section(&SetSection {
                section: PROPERTIES_SECTION.into(),
                value: serde_json::json!({"status": "Draft"}),
            }),
            Err(CrdtError::UnknownSection { .. })
        ));
    }

    #[test]
    fn property_changes_are_reported_as_the_reserved_section() {
        let mut document = CrdtDocument::new();
        document.take_section_changes();
        document
            .set_property("status", &serde_json::json!("Draft"))
            .unwrap();

        assert_eq!(
            document.take_section_changes(),
            vec![PROPERTIES_SECTION.to_string()]
        );
        assert_eq!(
            document.get_section(PROPERTIES_SECTION).unwrap(),
            Some(serde_json::json!({"status": "Draft"}))
        );
    }

    // Requirement: structural metadata (`content_type`, `folder`, `parent`) is
    // deliberately not part of the CRDT properties map, so folder moves and
    // permission checks stay server-authoritative.
    #[test]
    fn structural_properties_are_rejected_by_the_crdt() {
        let mut document = CrdtDocument::new();
        assert!(matches!(
            document.set_property("   ", &serde_json::json!("value")),
            Err(CrdtError::EmptyName(_))
        ));
        for key in STRUCTURAL_PROPERTY_KEYS {
            assert!(matches!(
                document.set_property(key, &serde_json::json!("value")),
                Err(CrdtError::StructuralProperty(_))
            ));
            assert!(matches!(
                document.remove_property(key),
                Err(CrdtError::StructuralProperty(_))
            ));
        }
    }

    // Requirement: a reference points at the latest state of a document. It
    // may select one section or several; the server preserves the annotation
    // without fetching or verifying the target.
    #[test]
    fn reference_sections_allow_a_document_or_section_target_only() {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "article".into(),
                BTreeMap::from([("related".into(), SectionType::Reference)]),
            )
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "section": "displayName"
                }),
            })
            .unwrap();
        assert_eq!(
            document.get_section("related").unwrap(),
            Some(serde_json::json!({
                "$ref": "document-uuid",
                "section": "displayName"
            }))
        );
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "sections": ["done", "label"]
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "property": "status"
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "properties": ["status", "owner"]
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "properties": {"label": "title", "done": "completed"}
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "properties": {"label": "title", "done": "completed"},
                    "indent": 2
                }),
            })
            .unwrap();
        document
            .set_section(&SetSection {
                section: "related".into(),
                value: serde_json::json!({
                    "$ref": "document-uuid",
                    "indent": 0
                }),
            })
            .unwrap();

        for value in [
            serde_json::json!({}),
            serde_json::json!({"$ref": ""}),
            serde_json::json!({"$ref": "document-uuid", "section": ""}),
            serde_json::json!({"$ref": "document-uuid", "sections": []}),
            serde_json::json!({"$ref": "document-uuid", "sections": ["done", ""]}),
            serde_json::json!({"$ref": "document-uuid", "sections": "done"}),
            serde_json::json!({"$ref": "document-uuid", "property": ""}),
            serde_json::json!({"$ref": "document-uuid", "properties": []}),
            serde_json::json!({"$ref": "document-uuid", "properties": ["status", ""]}),
            serde_json::json!({"$ref": "document-uuid", "properties": "status"}),
            serde_json::json!({"$ref": "document-uuid", "properties": {}}),
            serde_json::json!({"$ref": "document-uuid", "properties": {"label": ""}}),
            serde_json::json!({"$ref": "document-uuid", "properties": {"label": 1}}),
            serde_json::json!({"$ref": "document-uuid", "section": "done", "sections": ["label"]}),
            serde_json::json!({"$ref": "document-uuid", "object_id": "old-model"}),
            serde_json::json!({"$ref": "document-uuid", "version": 1}),
            serde_json::json!({"$ref": "document-uuid", "section": "name", "extra": true}),
            serde_json::json!({"$ref": "document-uuid", "indent": -1}),
            serde_json::json!({"$ref": "document-uuid", "indent": 1.5}),
            serde_json::json!({"$ref": "document-uuid", "indent": "2"}),
            serde_json::json!({"$ref": "document-uuid", "indent": 4}),
            serde_json::json!({"$ref": "document-uuid", "indent": 1, "section": "name"}),
            serde_json::json!({"$ref": "document-uuid", "indent": 1, "extra": true}),
        ] {
            let result = document.set_section(&SetSection {
                section: "related".into(),
                value,
            });
            assert!(matches!(result, Err(CrdtError::InvalidValue { .. })));
        }
    }

    // Requirement: arrays contain scalar values or reference annotations, not
    // nested objects or arrays.
    #[test]
    fn arrays_do_not_embed_objects_or_nested_arrays() {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "table".into(),
                BTreeMap::from([("refs".into(), SectionType::Array)]),
            )
            .unwrap();
        document
            .set_section(&SetSection {
                section: "refs".into(),
                value: serde_json::json!([
                    {"$ref":"document-uuid","section":"title"},
                    {"$ref":"other-document","sections":["title","body"]}
                ]),
            })
            .unwrap();
        assert!(matches!(
            document.set_section(&SetSection {
                section: "refs".into(),
                value: serde_json::json!([{"embedded": true}]),
            }),
            Err(CrdtError::InvalidValue { .. })
        ));
    }

    /// A peer that writes Yrs directly, without the validating API.
    #[cfg(not(target_arch = "wasm32"))]
    fn raw_peer(server: &CrdtDocument) -> (Doc, MapRef) {
        let peer = Doc::new();
        let sections = peer.get_or_insert_map("sections");
        peer.transact_mut()
            .apply_update(Update::decode_v1(&server.encode_state()).unwrap())
            .unwrap();
        (peer, sections)
    }

    // Requirement: every stored update keeps the document valid. A value in a
    // structural root may be a shared type; an edit inside it changes the
    // section's value without touching the root, and must still be validated.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn edits_inside_a_nested_shared_type_are_validated() {
        let mut server = CrdtDocument::new();
        server
            .define_shape(
                "table".into(),
                BTreeMap::from([("refs".into(), SectionType::Array)]),
            )
            .unwrap();
        let (peer, sections) = raw_peer(&server);

        // An empty nested array is a valid value for an array section.
        let before = peer.transact().state_vector();
        let nested = sections.insert(
            &mut peer.transact_mut(),
            "refs",
            yrs::ArrayPrelim::default(),
        );
        let insert = peer.transact().encode_state_as_update_v1(&before);
        server.apply_update_and_encode_delta(&insert).unwrap();

        // Pushing an embedded object into it is not, and raises no event on
        // the `sections` map itself.
        let before = peer.transact().state_vector();
        nested.push_back(
            &mut peer.transact_mut(),
            Any::from_json(r#"{"embedded":true}"#).unwrap(),
        );
        let push = peer.transact().encode_state_as_update_v1(&before);
        assert!(matches!(
            server.apply_update_and_encode_delta(&push),
            Err(CrdtError::InvalidValue { .. })
        ));
    }

    // Requirement: the server stores only updates it can integrate. An update
    // whose predecessors are missing would be parked by Yrs and carried,
    // unvalidated, in every later state.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn an_update_with_missing_predecessors_is_refused() {
        use yrs::Text as _;

        let mut server = note_document();
        let (peer, _) = raw_peer(&server);
        let text = peer.get_or_insert_text("body");

        text.push(&mut peer.transact_mut(), "first");
        let before = peer.transact().state_vector();
        text.push(&mut peer.transact_mut(), " second");
        let gapped = peer.transact().encode_state_as_update_v1(&before);

        assert!(matches!(
            server.apply_update_and_encode_delta(&gapped),
            Err(CrdtError::InvalidUpdate(_))
        ));
    }

    // Requirement: a `view` section renders a list of referenced documents. It
    // declares a content type for the front end and the child sections the view
    // needs. A missing child section is treated as its zero value (`false` for
    // booleans, `""` for strings) and may be set later.
    #[test]
    fn view_sections_reference_documents_with_selected_sections() {
        let view = SectionType::View {
            content_type: "checklist".into(),
            sections: BTreeMap::from([
                (
                    "done".into(),
                    ViewSection {
                        name: "Done".into(),
                        section_type: SectionType::Boolean,
                        target: "done".into(),
                    },
                ),
                (
                    "label".into(),
                    ViewSection {
                        name: "Label".into(),
                        section_type: SectionType::String,
                        target: "label".into(),
                    },
                ),
            ]),
        };
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "page".into(),
                BTreeMap::from([("items".into(), view.clone())]),
            )
            .unwrap();
        document
            .set_section(&SetSection {
                section: "items".into(),
                value: serde_json::json!([
                    {"$ref": "first-item"},
                    {"$ref": "second-item", "sections": ["done", "label"]}
                ]),
            })
            .unwrap();
        assert_eq!(document.section_type("items").unwrap(), view);
        document
            .set_section(&SetSection {
                section: "items".into(),
                value: serde_json::json!({
                    "$ref": "source-page",
                    "section": "checklist"
                }),
            })
            .unwrap();

        for value in [
            serde_json::json!(["first-item"]),
            serde_json::json!([{"$ref": "first-item", "section": "label"}]),
            serde_json::json!([{"$ref": "first-item", "extra": true}]),
        ] {
            assert!(matches!(
                document.set_section(&SetSection {
                    section: "items".into(),
                    value,
                }),
                Err(CrdtError::InvalidValue { .. })
            ));
        }

        let encoded = serde_json::json!({
            "type": "view",
            "content_type": "checklist",
            "sections": {
                "done": {"name": "Done", "type": "boolean", "target": "done"},
                "label": {"name": "Label", "type": "string", "target": "label"}
            }
        });
        assert_eq!(serde_json::to_value(&view).unwrap(), encoded);
        assert_eq!(
            serde_json::from_value::<SectionType>(encoded).unwrap(),
            view
        );
        for invalid in [
            serde_json::json!({"type": "view", "content_type": "", "sections": {"label": {"name": "Label", "type": "string", "target": "label"}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"": {"name": "Label", "type": "string", "target": "label"}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "", "type": "string", "target": "label"}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "string", "target": ""}}}),
            serde_json::json!({"type": "view", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "view", "target": "label"}}}),
            serde_json::json!({"type": "other", "content_type": "checklist", "sections": {"label": {"name": "Label", "type": "string", "target": "label"}}}),
        ] {
            assert!(serde_json::from_value::<SectionType>(invalid).is_err());
        }
    }

    // Requirement: dates use `YYYY-MM-DD`; timezone-aware datetimes use RFC
    // 3339 (for example `2026-11-24T21:00:00+01:00`). `null` is not a section
    // type.
    #[test]
    fn dates_require_calendar_dates_and_timezone_aware_datetimes() {
        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "event".into(),
                BTreeMap::from([
                    ("day".into(), SectionType::Date),
                    ("starts_at".into(), SectionType::DateTimeTz),
                ]),
            )
            .unwrap();
        for (section, value) in [
            ("day", "2026-11-24"),
            ("starts_at", "2026-11-24T21:00:00+01:00"),
        ] {
            document
                .set_section(&SetSection {
                    section: section.into(),
                    value: Value::String(value.into()),
                })
                .unwrap();
        }

        for (section, value) in [("day", "2026-02-30"), ("starts_at", "2026-11-24T21:00:00")] {
            assert!(matches!(
                document.set_section(&SetSection {
                    section: section.into(),
                    value: Value::String(value.into()),
                }),
                Err(CrdtError::InvalidValue { .. })
            ));
        }
        assert!(serde_json::from_value::<SectionType>(Value::String("null".into())).is_err());
    }

    #[test]
    fn rejects_invalid_values_and_invalid_remote_updates_without_mutating_state() {
        let mut document = note_document();
        let before = document.snapshot().unwrap();
        let invalid = SetSection {
            section: "title".into(),
            value: Value::Bool(true),
        };

        assert!(matches!(
            document.set_section(&invalid),
            Err(CrdtError::InvalidValue { .. })
        ));
        assert!(document.apply_update(b"invalid").is_err());
        assert_eq!(document.snapshot().unwrap(), before);
    }

    #[test]
    fn page_blocks_keep_array_order_and_allow_an_empty_page() {
        let mut document = CrdtDocument::new();

        document.set_page_blocks(&Value::Array(Vec::new())).unwrap();
        assert!(document.get_page_blocks().unwrap().is_empty());

        document
            .set_page_blocks(&json!([
                { "id": "a", "type": "text", "value": "first" },
                { "id": "b", "type": "checklist" }
            ]))
            .unwrap();
        assert_eq!(document.get_page_blocks().unwrap().len(), 2);

        document.remove_page_block(1).unwrap();
        document
            .insert_page_block(1, &json!({ "id": "c", "type": "text", "value": "third" }))
            .unwrap();
        document
            .set_page_block(0, &json!({ "id": "a", "type": "text", "value": "edited" }))
            .unwrap();

        let blocks = document.get_page_blocks().unwrap();
        assert_eq!(blocks[0]["value"], json!("edited"));
        assert_eq!(blocks[1]["id"], json!("c"));
        assert!(matches!(
            document.remove_page_block(9),
            Err(CrdtError::InvalidSnapshot(_))
        ));
    }

    /// Inserts `text` at `at` and returns the update that made it.
    fn typed(doc: &Doc, at: u32, text: &str) -> Vec<u8> {
        let root = doc.get_or_insert_text("t");
        let before = doc.transact().state_vector();
        let mut txn = doc.transact_mut();
        yrs::Text::insert(&root, &mut txn, at, text);
        drop(txn);
        doc.transact().encode_state_as_update_v1(&before)
    }

    // FR-COLLAB-018: an update is named by the CRDT ids of the items it adds.
    #[test]
    fn an_update_is_named_by_the_clock_range_it_adds() {
        let doc = Doc::with_client_id(7);
        assert_eq!(update_id(&typed(&doc, 0, "hello")).unwrap(), "7:0-5");
        // A later update starts where the earlier one ended.
        assert_eq!(update_id(&typed(&doc, 5, "abc")).unwrap(), "7:5-8");
    }

    // FR-COLLAB-018: a merged update names every client, in ascending order.
    #[test]
    fn a_merged_update_names_each_client_in_order() {
        let late = Doc::with_client_id(900);
        let early = Doc::with_client_id(3);
        let merged = yrs::merge_updates_v1([
            typed(&late, 0, "xyz").as_slice(),
            typed(&early, 0, "ab").as_slice(),
        ])
        .unwrap();
        assert_eq!(update_id(&merged).unwrap(), "3:0-2,900:0-3");
    }

    // FR-COLLAB-018: an update that only deletes is named by its content,
    // the same on every call.
    #[test]
    fn a_delete_only_update_is_named_by_its_hash() {
        let doc = Doc::with_client_id(5);
        let root = doc.get_or_insert_text("t");
        typed(&doc, 0, "hello");
        let before = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            yrs::Text::remove_range(&root, &mut txn, 1, 2);
        }
        let deleted = doc.transact().encode_state_as_update_v1(&before);
        let id = update_id(&deleted).unwrap();
        assert!(id.starts_with("h:"), "{id}");
        assert_eq!(id.len(), 18);
        assert!(
            id[2..]
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
        assert_eq!(update_id(&deleted).unwrap(), id);
        assert_eq!(update_hash_id(&deleted), id);
        assert_ne!(update_hash_id(&[0, 0]), id);
    }

    #[test]
    fn bytes_that_are_not_an_update_have_no_crdt_id() {
        assert!(matches!(
            update_id(&[0xff, 0xff, 0xff]),
            Err(CrdtError::InvalidUpdate(_))
        ));
    }
}
