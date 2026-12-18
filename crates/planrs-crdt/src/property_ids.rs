use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;
use yrs::{Any, Map, Number, Out, ReadTxn, Transact, TransactionMut, types::ToJson};

use super::{
    CrdtDocument, CrdtError, any_to_json, check_js_integers, encodes_as_bigint, json_to_any,
};
pub const PROPERTY_NAMES_ROOT: &str = "map:property-names";
pub const SYSTEM_PROPERTY_KEYS: [&str; 7] = [
    "title",
    "folder",
    "parent",
    "content_type",
    "source",
    "path",
    "width",
];
pub const PROPERTY_ID_NAMESPACE: Uuid = Uuid::from_u128(0x3bc9_7b97_d2d8_5c47_b0c6_48f9_8cb3_3459);
const NAME_SPACE: [char; 26] = [
    '\u{0009}', '\u{000A}', '\u{000B}', '\u{000C}', '\u{000D}', '\u{0020}', '\u{0085}', '\u{00A0}',
    '\u{1680}', '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}',
    '\u{2007}', '\u{2008}', '\u{2009}', '\u{200A}', '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}',
    '\u{3000}', '\u{FEFF}',
];
pub const PAGES_BY_ID: bool = true;
const RANDOM_ID_TRIES: usize = 8;
#[must_use]
#[expect(
    clippy::cast_possible_truncation,
    reason = "a finite clock in ms truncates to whole ms; a huge one saturates and stores no `created`"
)]
pub fn created_from_js_clock(now: f64) -> i64 {
    if now.is_finite() && now >= 0.0 {
        now as i64
    } else {
        -1
    }
}
#[must_use]
pub fn trim_property_name(name: &str) -> &str {
    name.trim_matches(NAME_SPACE.as_slice())
}
pub fn derived_property_id(page_id: &str, name: &str) -> Result<String, CrdtError> {
    if !is_uuid_text(page_id, true) {
        return Err(CrdtError::InvalidPageId(page_id.to_owned()));
    }
    let mut bytes = page_id.to_ascii_lowercase().into_bytes();
    bytes.push(0);
    bytes.extend_from_slice(trim_property_name(name).as_bytes());
    Ok(Uuid::new_v5(&PROPERTY_ID_NAMESPACE, &bytes).to_string())
}
#[must_use]
pub fn is_property_id(id: &str) -> bool {
    is_uuid_text(id, false)
}
fn is_uuid_text(text: &str, any_case: bool) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => {
                byte.is_ascii_digit()
                    || matches!(byte, b'a'..=b'f')
                    || (any_case && matches!(byte, b'A'..=b'F'))
            }
        })
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PropertyById {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<f64>,
    pub value: Value,
}
enum NamesEntry {
    Removed,
    Named {
        name: Option<String>,
        created: Option<f64>,
    },
}
fn read_names_entry(entry: &Out) -> NamesEntry {
    let Out::Any(Any::Map(fields)) = entry else {
        return NamesEntry::Named {
            name: None,
            created: None,
        };
    };
    if fields.get("removed") == Some(&Any::Bool(true)) {
        return NamesEntry::Removed;
    }
    let name = match fields.get("name") {
        Some(Any::String(name)) => Some(trim_property_name(name)).filter(|name| !name.is_empty()),
        _ => None,
    };
    NamesEntry::Named {
        name: name.map(str::to_owned),
        created: fields.get("created").and_then(read_created),
    }
}
#[expect(
    clippy::cast_precision_loss,
    reason = "an integer a JavaScript number holds exactly is one an f64 holds"
)]
fn read_created(created: &Any) -> Option<f64> {
    let created = match created {
        Any::Number(Number::Float(created)) => *created,
        Any::Number(Number::Int(created)) if !encodes_as_bigint(*created) => *created as f64,
        _ => return None,
    };
    (created.is_finite() && created >= 0.0).then_some(created + 0.0)
}
fn age_order(
    created: Option<f64>,
    id: &str,
    other_created: Option<f64>,
    other_id: &str,
) -> std::cmp::Ordering {
    match (created, other_created) {
        (Some(created), Some(other)) => created.total_cmp(&other).then_with(|| id.cmp(other_id)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => id.cmp(other_id),
    }
}
struct ReadProperty<'a> {
    id: &'a str,
    name: Option<String>,
    created: Option<f64>,
    value: Out,
}

impl CrdtDocument {
    pub fn declare_page(&mut self, page_id: &str) -> Result<(), CrdtError> {
        if !is_uuid_text(page_id, true) {
            return Err(CrdtError::InvalidPageId(page_id.to_owned()));
        }
        self.absorb_local_changes();
        self.local_changes.properties.clear();
        self.page = Some(page_id.to_ascii_lowercase());
        self.set_page_id(&page_id.to_ascii_lowercase());
        self.property_view = if self.entries_view.is_some() {
            self.get_properties().ok()
        } else {
            None
        };
        Ok(())
    }
    pub fn declare_from_row(
        &mut self,
        pages_by_id: bool,
        id: &str,
        content_type: Option<&str>,
    ) -> Result<(), CrdtError> {
        if pages_by_id && matches!(content_type, Some("page" | "user-profile")) {
            self.declare_page(id)?;
        }
        self.set_page_id(&id.to_ascii_lowercase());
        Ok(())
    }
    #[must_use]
    pub fn declared_page(&self) -> Option<&str> {
        self.page.as_deref()
    }
    #[must_use]
    pub fn reads_properties_by_id(&self) -> bool {
        self.page.is_some()
            && !matches!(
                self.properties.get(&self.doc.transact(), "source"),
                Some(Out::Any(Any::String(source))) if !source.is_empty()
            )
    }
    pub(super) fn oldest_property_id<T: ReadTxn>(
        &self,
        txn: &T,
        name: &str,
        removed: &HashSet<String>,
    ) -> Option<String> {
        let mut oldest: Option<(String, Option<f64>)> = None;
        self.visit_properties_by_id(txn, &mut 0, |property| {
            if property.name.as_deref().unwrap_or(property.id) != name
                || removed.contains(property.id)
            {
                return;
            }
            let older = oldest.as_ref().is_none_or(|(id, created)| {
                age_order(property.created, property.id, *created, id).is_lt()
            });
            if older {
                oldest = Some((property.id.to_owned(), property.created));
            }
        });
        oldest.map(|(id, _)| id)
    }
    fn visit_properties_by_id<T: ReadTxn>(
        &self,
        txn: &T,
        steps: &mut usize,
        mut visit: impl FnMut(ReadProperty<'_>),
    ) {
        for (id, entry) in self.property_names.iter(txn) {
            *steps += 1;
            if !is_property_id(id) {
                continue;
            }
            let NamesEntry::Named { name, created } = read_names_entry(&entry) else {
                continue;
            };
            *steps += 1;
            let Some(value) = self.properties.get(txn, id) else {
                continue;
            };
            visit(ReadProperty {
                id,
                name,
                created,
                value,
            });
        }
    }
    pub fn properties_by_id(&self) -> Result<Vec<PropertyById>, CrdtError> {
        self.properties_by_id_counted(&mut 0)
    }

    fn properties_by_id_counted(&self, steps: &mut usize) -> Result<Vec<PropertyById>, CrdtError> {
        let txn = self.doc.transact();
        let mut read = Vec::new();
        self.visit_properties_by_id(&txn, steps, |property| {
            let value = any_to_json(property.value.to_json(&txn));
            read.push(value.map(|value| PropertyById {
                id: property.id.to_owned(),
                name: property.name.unwrap_or_else(|| property.id.to_owned()),
                created: property.created,
                value,
            }));
        });
        let mut read = read.into_iter().collect::<Result<Vec<_>, _>>()?;
        read.sort_unstable_by(|left, right| {
            *steps += 1;
            age_order(left.created, &left.id, right.created, &right.id)
        });
        Ok(read)
    }
    pub fn project_by_name(&self) -> Result<serde_json::Map<String, Value>, CrdtError> {
        self.project_by_name_counted(&mut 0)
    }

    fn project_by_name_counted(
        &self,
        steps: &mut usize,
    ) -> Result<serde_json::Map<String, Value>, CrdtError> {
        struct Oldest {
            id: String,
            created: Option<f64>,
        }
        let txn = self.doc.transact();
        let mut oldest: HashMap<String, Oldest> = HashMap::new();
        let mut compared = 0;
        self.visit_properties_by_id(&txn, steps, |property| {
            let name = property.name.unwrap_or_else(|| property.id.to_owned());
            if SYSTEM_PROPERTY_KEYS.contains(&name.as_str()) {
                return;
            }
            match oldest.get_mut(&name) {
                Some(held) => {
                    compared += 1;
                    if age_order(property.created, property.id, held.created, &held.id).is_lt() {
                        property.id.clone_into(&mut held.id);
                        held.created = property.created;
                    }
                }
                None => {
                    oldest.insert(
                        name,
                        Oldest {
                            id: property.id.to_owned(),
                            created: property.created,
                        },
                    );
                }
            }
        });
        *steps += compared;
        let mut projected = serde_json::Map::new();
        for key in SYSTEM_PROPERTY_KEYS {
            *steps += 1;
            if let Some(value) = self.properties.get(&txn, key) {
                projected.insert(key.to_owned(), any_to_json(value.to_json(&txn))?);
            }
        }
        for (name, held) in oldest {
            *steps += 1;
            if let Some(value) = self.properties.get(&txn, &held.id) {
                projected.insert(name, any_to_json(value.to_json(&txn))?);
            }
        }
        Ok(projected)
    }
    fn shows_name<T: ReadTxn>(&self, txn: &T, name: &str, except: Option<&str>) -> bool {
        let mut shown = false;
        self.visit_properties_by_id(txn, &mut 0, |property| {
            shown |= Some(property.id) != except
                && property.name.as_deref().unwrap_or(property.id) == name;
        });
        shown
    }
    fn usable_name<'a>(&self, name: &'a str, except: Option<&str>) -> Result<&'a str, CrdtError> {
        let name = trim_property_name(name);
        if name.is_empty() {
            return Err(CrdtError::EmptyName("property name"));
        }
        if SYSTEM_PROPERTY_KEYS.contains(&name) {
            return Err(CrdtError::ReservedPropertyName(name.to_owned()));
        }
        if self.shows_name(&self.doc.transact(), name, except) {
            return Err(CrdtError::PropertyNameTaken(name.to_owned()));
        }
        Ok(name)
    }
    fn reads_property<T: ReadTxn>(&self, txn: &T, id: &str) -> bool {
        is_property_id(id)
            && self.properties.contains_key(txn, id)
            && self
                .property_names
                .get(txn, id)
                .is_some_and(|entry| matches!(read_names_entry(&entry), NamesEntry::Named { .. }))
    }
    pub(crate) fn active_properties_by_name<T: ReadTxn>(
        &self,
        txn: &T,
    ) -> Result<HashMap<String, Vec<(String, Value)>>, CrdtError> {
        let mut by_name: HashMap<String, Vec<(String, Option<f64>, Value)>> = HashMap::new();
        let mut errors = None;
        self.visit_properties_by_id(txn, &mut 0, |property| {
            if errors.is_some() {
                return;
            }
            let name = property.name.unwrap_or_else(|| property.id.to_owned());
            match any_to_json(property.value.to_json(txn)) {
                Ok(value) => {
                    by_name.entry(name).or_default().push((
                        property.id.to_owned(),
                        property.created,
                        value,
                    ));
                }
                Err(error) => {
                    errors = Some(error);
                }
            }
        });
        if let Some(error) = errors {
            return Err(error);
        }
        let mut result = HashMap::with_capacity(by_name.len());
        for (name, mut items) in by_name {
            items.sort_unstable_by(|left, right| age_order(left.1, &left.0, right.1, &right.0));
            result.insert(
                name,
                items
                    .into_iter()
                    .map(|(id, _, value)| (id, value))
                    .collect(),
            );
        }
        Ok(result)
    }

    pub(crate) fn draw_random_property_id<T: ReadTxn>(&self, txn: &T) -> Result<String, CrdtError> {
        self.random_property_id(txn, |bytes| getrandom::getrandom(bytes))
    }

    pub fn create_property(
        &mut self,
        page_id: &str,
        name: &str,
        value: &Value,
        now: i64,
    ) -> Result<String, CrdtError> {
        let name = self.usable_name(name, None)?;
        let derived = derived_property_id(page_id, name)?;
        let value = json_to_any(value)?;
        check_js_integers(&value, &format!("property '{name}'"))?;
        let entry = new_names_entry(name, now)?;
        let mut txn = self.doc.transact_mut();
        let id = if self.property_names.contains_key(&txn, &derived) {
            self.random_property_id(&txn, |bytes| getrandom::getrandom(bytes))?
        } else {
            derived
        };
        self.property_names.insert(&mut txn, id.as_str(), entry);
        self.properties.insert(&mut txn, id.as_str(), value);
        self.stamp_current_property_schema(&mut txn);
        Ok(id)
    }
    fn random_property_id<T: ReadTxn>(
        &self,
        txn: &T,
        mut draw: impl FnMut(&mut [u8; 16]) -> Result<(), getrandom::Error>,
    ) -> Result<String, CrdtError> {
        for _ in 0..RANDOM_ID_TRIES {
            let mut bytes = [0; 16];
            draw(&mut bytes).map_err(|_| CrdtError::NoPropertyId)?;
            let id = uuid::Builder::from_random_bytes(bytes)
                .into_uuid()
                .to_string();
            if !self.property_names.contains_key(txn, &id)
                && !self.properties.contains_key(txn, &id)
            {
                return Ok(id);
            }
        }
        Err(CrdtError::NoPropertyId)
    }
    pub fn rename_property(&mut self, id: &str, name: &str) -> Result<(), CrdtError> {
        if !self.reads_property(&self.doc.transact(), id) {
            return Err(CrdtError::UnknownProperty(id.to_owned()));
        }
        let name = self.usable_name(name, Some(id))?;
        let mut txn = self.doc.transact_mut();
        let mut entry = match self.property_names.get(&txn, id) {
            Some(Out::Any(Any::Map(fields))) => (*fields).clone(),
            _ => HashMap::new(),
        };
        entry.insert("name".to_owned(), Any::from(name));
        self.property_names
            .try_update(&mut txn, id, Any::from(entry));
        self.stamp_current_property_schema(&mut txn);
        Ok(())
    }
    pub fn set_property_value(&mut self, id: &str, value: &Value) -> Result<(), CrdtError> {
        if !self.reads_property(&self.doc.transact(), id) {
            return Err(CrdtError::UnknownProperty(id.to_owned()));
        }
        let value = json_to_any(value)?;
        check_js_integers(&value, &format!("property '{id}'"))?;
        let mut txn = self.doc.transact_mut();
        self.properties.try_update(&mut txn, id, value);
        self.stamp_current_property_schema(&mut txn);
        Ok(())
    }
    pub fn remove_property_by_id(&mut self, id: &str) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        if !is_property_id(id)
            || !(self.property_names.contains_key(&txn, id)
                || self.properties.contains_key(&txn, id))
        {
            return Err(CrdtError::UnknownProperty(id.to_owned()));
        }
        self.write_removal(&mut txn, id);
        self.stamp_current_property_schema(&mut txn);
        Ok(())
    }
    fn write_removal(&self, txn: &mut TransactionMut<'_>, id: &str) {
        let tombstone = Any::from(HashMap::from([("removed".to_owned(), Any::Bool(true))]));
        self.property_names.try_update(txn, id, tombstone);
        self.properties.remove(txn, id);
    }
    pub(super) fn plan_write_by_id<T: ReadTxn>(
        &self,
        txn: &T,
        name: &str,
        removes: bool,
        run: &mut ByIdRun,
        now: i64,
    ) -> Result<WriteById, CrdtError> {
        let name = trim_property_name(name);
        if name.is_empty() {
            return Err(CrdtError::EmptyName("property name"));
        }
        if SYSTEM_PROPERTY_KEYS.contains(&name) {
            return Err(CrdtError::ReservedPropertyName(name.to_owned()));
        }
        let current = run
            .created
            .get(name)
            .filter(|id| !run.removed.contains(*id))
            .cloned()
            .or_else(|| self.oldest_property_id(txn, name, &run.removed));
        if let Some(id) = current {
            if removes {
                run.removed.insert(id.clone());
            }
            return Ok(WriteById::Existing(id));
        }
        if removes {
            return Ok(WriteById::Absent);
        }
        let page = self
            .page
            .as_deref()
            .ok_or_else(|| CrdtError::InvalidPageId(String::new()))?;
        let derived = derived_property_id(page, name)?;
        let id = if self.property_names.contains_key(txn, &derived)
            || run.removed.contains(&derived)
            || run.created.values().any(|id| *id == derived)
        {
            self.random_property_id(txn, |bytes| getrandom::getrandom(bytes))?
        } else {
            derived
        };
        run.created.insert(name.to_owned(), id.clone());
        Ok(WriteById::Created(id, new_names_entry(name, now)?))
    }
    pub(super) fn write_by_id(
        &self,
        txn: &mut TransactionMut<'_>,
        write: WriteById,
        value: Option<Any>,
    ) -> bool {
        match (write, value) {
            (WriteById::Existing(id), Some(value)) => {
                self.properties.try_update(txn, id.as_str(), value)
            }
            (WriteById::Existing(id), None) => {
                self.write_removal(txn, &id);
                true
            }
            (WriteById::Created(id, entry), Some(value)) => {
                self.property_names.insert(txn, id.as_str(), entry);
                self.properties.insert(txn, id.as_str(), value);
                true
            }
            (WriteById::Created(..) | WriteById::Absent, _) => false,
        }
    }
}
#[derive(Default)]
pub(super) struct ByIdRun {
    created: HashMap<String, String>,
    removed: HashSet<String>,
}
pub(super) enum WriteById {
    Existing(String),
    Created(String, Any),
    Absent,
}
pub(crate) fn build_names_entry(name: &str, now: i64) -> Result<Any, CrdtError> {
    new_names_entry(name, now)
}

fn new_names_entry(name: &str, now: i64) -> Result<Any, CrdtError> {
    let mut entry = serde_json::Map::new();
    entry.insert("name".to_owned(), Value::from(name));
    if (0..=Number::I64_MAX_SAFE_INTEGER).contains(&now) {
        entry.insert("created".to_owned(), Value::from(now));
    }
    json_to_any(&Value::Object(entry))
}

#[cfg(test)]
mod tests;
