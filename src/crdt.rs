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
use yrs::{
    Any, Array, ArrayRef, DeepObservable, Doc, In, Map, MapRef, Observable, ReadTxn, StateVector,
    Transact, Update,
    types::{Event, ToJson},
    updates::decoder::Decode,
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

/// Page sections are edited by id in a reserved root map. The visible order is
/// a separate array of ids, so content updates and reordering are independent
/// CRDT operations and snapshots still expose a plain vector.
pub const PAGE_SECTIONS_ROOT: &str = "page_sections";
pub const PAGE_SECTION_ORDER_ROOT: &str = "page_section_order";

fn validate_page_section(section: &Value) -> Result<String, CrdtError> {
    let object = section
        .as_object()
        .ok_or_else(|| CrdtError::InvalidSnapshot("page sections must be objects".into()))?;
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| CrdtError::InvalidSnapshot("page section id is required".into()))?;
    planrs_api::PageSectionId::parse(id)
        .map(|id| id.to_string())
        .map_err(|_| CrdtError::InvalidSnapshot(format!("invalid page section id '{id}'")))
}

fn validate_page_sections(sections: &[Value]) -> Result<(), CrdtError> {
    let mut ids = std::collections::BTreeSet::new();
    for section in sections {
        let id = validate_page_section(section)?;
        if !ids.insert(id.clone()) {
            return Err(CrdtError::InvalidSnapshot(format!(
                "duplicate page section id '{id}'"
            )));
        }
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
                    if matches!(section.section_type, SectionType::View { .. }) {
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
    let Some(annotation) = value.as_object() else {
        return false;
    };
    let Some(reference) = annotation.get("$ref").and_then(Value::as_str) else {
        return false;
    };
    if reference.trim().is_empty() {
        return false;
    }
    if annotation.len() == 1 {
        return true;
    }
    if annotation.len() != 2 {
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
    #[serde(default)]
    pub page_sections: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
    page_sections: MapRef,
    page_section_order: ArrayRef,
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
        let page_sections = doc.get_or_insert_map(PAGE_SECTIONS_ROOT);
        let page_section_order = doc.get_or_insert_array(PAGE_SECTION_ORDER_ROOT);
        let structure_changed = Arc::new(AtomicBool::new(false));
        let observed_structure = structure_changed.clone();
        shape.observe_deep("shape_changes", move |_txn, events| {
            if events.iter().any(|event| matches!(event, Event::Map(_))) {
                observed_structure.store(true, Ordering::Relaxed);
            }
        });
        let observed_structure = structure_changed.clone();
        sections.observe_deep("section_structure", move |_txn, events| {
            if events.iter().any(|event| matches!(event, Event::Map(_))) {
                observed_structure.store(true, Ordering::Relaxed);
            }
        });
        let observed_structure = structure_changed.clone();
        properties.observe_deep("property_structure", move |_txn, events| {
            if events.iter().any(|event| matches!(event, Event::Map(_))) {
                observed_structure.store(true, Ordering::Relaxed);
            }
        });
        let observed_structure = structure_changed.clone();
        page_sections.observe_deep("page_section_structure", move |_txn, events| {
            if events.iter().any(|event| matches!(event, Event::Map(_))) {
                observed_structure.store(true, Ordering::Relaxed);
            }
        });
        let observed_structure = structure_changed.clone();
        page_section_order.observe("page_section_order_structure", move |_txn, _event| {
            observed_structure.store(true, Ordering::Relaxed);
        });
        #[cfg(not(target_arch = "wasm32"))]
        let section_changes = Arc::new(Mutex::new(BTreeSet::new()));
        #[cfg(not(target_arch = "wasm32"))]
        let observed_section_changes = section_changes.clone();
        #[cfg(not(target_arch = "wasm32"))]
        sections.observe_deep("section_changes", move |txn, events| {
            let mut section_changes = observed_section_changes.lock().unwrap();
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
                observed_property_changes
                    .lock()
                    .unwrap()
                    .insert(PROPERTIES_SECTION.to_string());
            }
        });
        Self {
            doc,
            shape,
            sections,
            properties,
            page_sections,
            page_section_order,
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
    pub fn set_property(&mut self, name: &str, value: Value) -> Result<(), CrdtError> {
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

    fn page_section_order_ids<T: ReadTxn>(&self, txn: &T) -> Result<Vec<String>, CrdtError> {
        let len = self.page_section_order.len(txn);
        let mut ids = Vec::with_capacity(len as usize);
        for index in 0..len {
            let value = self
                .page_section_order
                .get(txn, index)
                .ok_or_else(|| CrdtError::InvalidSnapshot("missing page section id".into()))?;
            let value = any_to_json(value.to_json(txn))?;
            let id = value.as_str().ok_or_else(|| {
                CrdtError::InvalidSnapshot("page section ids must be strings".into())
            })?;
            ids.push(id.to_string());
        }
        Ok(ids)
    }

    /// Returns the ordered page section vector. Section data is stored by id;
    /// order lives in a separate CRDT array.
    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.get_page_sections", skip_all)
    )]
    pub fn get_page_sections(&self) -> Result<Vec<Value>, CrdtError> {
        let txn = self.doc.transact();
        let ids = self.page_section_order_ids(&txn)?;
        let mut sections = Vec::with_capacity(ids.len());
        for id in ids {
            let value = self.page_sections.get(&txn, &id).ok_or_else(|| {
                CrdtError::InvalidSnapshot(format!("page section '{id}' is missing"))
            })?;
            let value = any_to_json(value.to_json(&txn))?;
            let text = value.as_str().ok_or_else(|| {
                CrdtError::InvalidSnapshot("page section entries must be JSON strings".into())
            })?;
            let value = serde_json::from_str(text)
                .map_err(|error| CrdtError::InvalidSnapshot(error.to_string()))?;
            sections.push(value);
        }
        validate_page_sections(&sections)?;
        Ok(sections)
    }

    fn encoded_page_section(value: &Value) -> Result<(String, String), CrdtError> {
        let id = validate_page_section(value)?;
        let json = serde_json::to_string(value)
            .map_err(|error| CrdtError::Serialization(error.to_string()))?;
        Ok((id, json))
    }

    /// Updates a section in place without touching order.
    pub fn set_page_section(&mut self, id: &str, value: Value) -> Result<(), CrdtError> {
        let (value_id, json) = Self::encoded_page_section(&value)?;
        if value_id != id {
            return Err(CrdtError::InvalidSnapshot(
                "page section id does not match its value".into(),
            ));
        }
        self.page_sections
            .insert(&mut self.doc.transact_mut(), id.to_string(), In::from(json));
        Ok(())
    }

    /// Inserts a new section at the requested position.
    pub fn insert_page_section(&mut self, index: u32, value: Value) -> Result<(), CrdtError> {
        let (id, json) = Self::encoded_page_section(&value)?;
        let mut txn = self.doc.transact_mut();
        let ids = self.page_section_order_ids(&txn)?;
        if let Some(existing) = ids.iter().position(|existing| existing == &id) {
            self.page_section_order.remove(&mut txn, existing as u32);
        }
        self.page_sections
            .insert(&mut txn, id.clone(), In::from(json));
        let len = self.page_section_order.len(&txn);
        self.page_section_order
            .insert(&mut txn, index.min(len), In::from(id));
        Ok(())
    }

    pub fn remove_page_section(&mut self, id: &str) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        let ids = self.page_section_order_ids(&txn)?;
        if let Some(index) = ids.iter().position(|existing| existing == id) {
            if ids.len() <= 1 {
                return Err(CrdtError::InvalidSnapshot(
                    "a page must keep at least one section".into(),
                ));
            }
            self.page_sections.remove(&mut txn, id);
            self.page_section_order.remove(&mut txn, index as u32);
            return Ok(());
        }
        self.page_sections.remove(&mut txn, id);
        Ok(())
    }

    pub fn move_page_section(&mut self, id: &str, index: u32) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        let ids = self.page_section_order_ids(&txn)?;
        let Some(current) = ids.iter().position(|existing| existing == id) else {
            return Err(CrdtError::InvalidSnapshot(format!(
                "page section '{id}' is not in the order"
            )));
        };
        self.page_section_order.remove(&mut txn, current as u32);
        let len = self.page_section_order.len(&txn);
        self.page_section_order
            .insert(&mut txn, index.min(len), In::from(id.to_string()));
        Ok(())
    }

    /// Replaces the whole vector in one update. This is used only to seed a new
    /// page; normal edits use the per-id operations above.
    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "crdt.set_page_sections", skip_all)
    )]
    pub fn set_page_sections(&mut self, sections: Value) -> Result<(), CrdtError> {
        let sections = sections.as_array().cloned().ok_or_else(|| {
            CrdtError::InvalidSnapshot("page sections must be an array".to_string())
        })?;
        if sections.is_empty() {
            return Err(CrdtError::InvalidSnapshot(
                "a page must keep at least one section".to_string(),
            ));
        }
        validate_page_sections(&sections)?;
        let mut txn = self.doc.transact_mut();
        let ids = self.page_section_order_ids(&txn)?;
        for id in ids {
            self.page_sections.remove(&mut txn, &id);
        }
        let len = self.page_section_order.len(&txn);
        if len > 0 {
            self.page_section_order.remove_range(&mut txn, 0, len);
        }
        for (index, section) in sections.iter().enumerate() {
            let (id, json) = Self::encoded_page_section(section)?;
            self.page_sections
                .insert(&mut txn, id.clone(), In::from(json));
            self.page_section_order
                .insert(&mut txn, index as u32, In::from(id));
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
        let page_sections = self.get_page_sections()?;
        Ok(CrdtSnapshot {
            shape,
            sections,
            properties,
            page_sections,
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
        std::mem::take(&mut *self.section_changes.lock().unwrap())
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
        self.structure_changed.store(false, Ordering::Relaxed);
        self.apply_update_unchecked(update_bytes)?;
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
        if !self.page_sections.is_empty() {
            validate_page_sections(&self.page_sections)?;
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

fn any_to_json(value: Any) -> Result<Value, CrdtError> {
    serde_json::to_value(value).map_err(|error| CrdtError::Serialization(error.to_string()))
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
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
                .set_property(name, serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = removeProperty)]
        pub fn remove_property(&mut self, name: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_property(name).map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = setPageSections)]
        pub fn set_page_sections(&mut self, sections_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_page_sections(serde_json::from_str(sections_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = setPageSection)]
        pub fn set_page_section(&mut self, id: &str, value_json: &str) -> Result<Vec<u8>, JsValue> {
            self.document
                .set_page_section(id, serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = insertPageSection)]
        pub fn insert_page_section(
            &mut self,
            index: u32,
            value_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.document
                .insert_page_section(index, serde_json::from_str(value_json).map_err(js_error)?)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = removePageSection)]
        pub fn remove_page_section(&mut self, id: &str) -> Result<Vec<u8>, JsValue> {
            self.document.remove_page_section(id).map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = movePageSection)]
        pub fn move_page_section(&mut self, id: &str, index: u32) -> Result<Vec<u8>, JsValue> {
            self.document
                .move_page_section(id, index)
                .map_err(js_error)?;
            Ok(self.take_update())
        }

        #[wasm_bindgen(js_name = applyUpdate)]
        pub fn apply_update(&mut self, update: Vec<u8>) -> Result<(), JsValue> {
            self.document.apply_update(&update).map_err(js_error)?;
            self.update_cursor = self.document.state_vector();
            Ok(())
        }

        #[wasm_bindgen(js_name = loadSnapshot)]
        pub fn load_snapshot(&mut self, snapshot: Vec<u8>) -> Result<(), JsValue> {
            self.document.apply_update(&snapshot).map_err(js_error)?;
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
    //! - Page layout is a `page_sections` map keyed by section id and a
    //!   `page_section_order` array of ids. Snapshots expose the combined
    //!   ordered vector. A page always keeps at least one section.
    //! - Section types are `string`, `number`, `boolean`, `array`, `reference`,
    //!   `date`, `datetime_tz`, and `view`; `null` is not a type. Dates use
    //!   `YYYY-MM-DD`, timezone-aware datetimes use RFC 3339.
    //! - References use `{"$ref":"<document-uuid>"}` with an optional
    //!   `section`/`sections`; the latest state is always referenced. Arrays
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
            .set_page_sections(Value::Array(vec![reference_section("Cached title")]))
            .unwrap();

        let mut upstream = CrdtDocument::new();
        upstream.apply_update(&source.encode_state()).unwrap();

        source
            .set_page_section(&section_id, reference_section("Resolved title"))
            .unwrap();

        let snapshot = source.snapshot().unwrap();
        assert_eq!(
            snapshot.page_sections[0]["value"],
            reference_section("Resolved title")["value"]
        );
        assert!(
            snapshot.page_sections[0]["value"]
                .as_str()
                .unwrap()
                .contains("Resolved title")
        );

        upstream.apply_update(&source.encode_state()).unwrap();
        let upstream_snapshot = upstream.snapshot().unwrap();
        assert_eq!(
            upstream_snapshot.page_sections[0]["value"],
            reference_section("Resolved title")["value"]
        );
        assert_eq!(
            upstream_snapshot.page_sections[0]["value"],
            snapshot.page_sections[0]["value"]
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
        left.set_property("status", serde_json::json!("Draft"))
            .unwrap();
        right
            .set_property("title", serde_json::json!("Notes"))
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
            .set_property("status", serde_json::json!("Draft"))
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
            document.set_property("   ", serde_json::json!("value")),
            Err(CrdtError::EmptyName(_))
        ));
        for key in STRUCTURAL_PROPERTY_KEYS {
            assert!(matches!(
                document.set_property(key, serde_json::json!("value")),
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
    fn page_sections_never_become_empty() {
        let mut document = CrdtDocument::new();

        assert!(matches!(
            document.set_page_sections(Value::Array(Vec::new())),
            Err(CrdtError::InvalidSnapshot(_))
        ));
        assert!(document.get_page_sections().unwrap().is_empty());

        let id = planrs_api::PageSectionId::new().to_string();
        document
            .set_page_sections(json!([{ "id": id.clone(), "type": "text", "value": "" }]))
            .unwrap();

        assert!(matches!(
            document.remove_page_section(&id),
            Err(CrdtError::InvalidSnapshot(_))
        ));
        assert_eq!(document.get_page_sections().unwrap().len(), 1);
    }
}
