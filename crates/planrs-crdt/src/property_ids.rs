//! Properties by id (DR-0068 (l)): a page's user property is stored under a
//! lower-case UUID, its value or header in `map:properties` and its name in
//! [`PROPERTY_NAMES_ROOT`], so a rename writes only the names entry and a
//! concurrent value edit stays (`FR-COLLAB-065`, `FR-COLLAB-070`).
//!
//! A document is read this way once [`CrdtDocument::declare_page`] names
//! it a page (DR-0068 package 6a-3a): its readers by name then read the
//! projection, and its writers by name accept only the system keys a
//! writer sets. Nothing declares a page until the loaders do (6a-3b,
//! 6a-3c).

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;
use yrs::{Any, Map, Number, Out, ReadTxn, Transact, TransactionMut, types::ToJson};

use super::{
    CrdtDocument, CrdtError, any_to_json, check_js_integers, encodes_as_bigint, json_to_any,
};

/// The root that holds the names of a page's properties, by id
/// (`FR-COLLAB-065`): `{ name, created }` for a property, `{ removed: true }`
/// for a removed one (`FR-COLLAB-073`).
pub const PROPERTY_NAMES_ROOT: &str = "map:property-names";

/// A page's system keys: kept under their reserved names in
/// `map:properties`, with no names entry and no id (`FR-PROP-091`), and
/// names no create or rename may give a property (`FR-PROP-100`).
pub const SYSTEM_PROPERTY_KEYS: [&str; 6] = [
    "title",
    "folder",
    "parent",
    "content_type",
    "source",
    "path",
];

/// The namespace of the ids a create derives (DR-0068 (l)), frozen:
/// `UUIDv5(NAMESPACE_URL, "urn:planrs:property-id")`, which is
/// `3bc97b97-d2d8-5c47-b0c6-48f98cb33459`.
pub const PROPERTY_ID_NAMESPACE: Uuid = Uuid::from_u128(0x3bc9_7b97_d2d8_5c47_b0c6_48f9_8cb3_3459);

/// The characters a name is trimmed of (DR-0068 (l)): those of Unicode's
/// `White_Space` property, and U+FEFF. Listed rather than taken from
/// `char::is_whitespace` or JavaScript's `trim`, which differ on U+0085 and
/// U+FEFF, so the rule is the same everywhere and never moves.
const NAME_SPACE: [char; 26] = [
    '\u{0009}', '\u{000A}', '\u{000B}', '\u{000C}', '\u{000D}', '\u{0020}', '\u{0085}', '\u{00A0}',
    '\u{1680}', '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}',
    '\u{2007}', '\u{2008}', '\u{2009}', '\u{200A}', '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}',
    '\u{3000}', '\u{FEFF}',
];

/// Whether a loader declares a page's document the page it is, so its
/// properties are read by id (DR-0068 (l)): on since the switch to ids
/// (package 6a-3c). The server's loaders and its batch create and copy,
/// and the workspace core, start from it; a test that needs pages read by
/// name turns it off for one repository or core of its own.
pub const PAGES_BY_ID: bool = true;

/// How many random ids a create draws before it gives up; one is taken
/// only by chance, so a second is never needed in practice.
const RANDOM_ID_TRIES: usize = 8;

/// The `now` a JavaScript caller hands a create (`Date.now()`), as the ms
/// [`CrdtDocument::create_property`] takes: a fractional one truncated, and
/// one that is no finite number of at least 0 (NaN from `+undefined`, an
/// infinity, a negative) as -1, which stores no `created` (`FR-COLLAB-074`).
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

/// A property name as it is stored and compared: trimmed of its leading and
/// trailing [`NAME_SPACE`] characters, never normalized (DR-0068 (l)). The
/// one trim of create, rename, and comparison, in Rust and, through WASM,
/// in the browser.
#[must_use]
pub fn trim_property_name(name: &str) -> &str {
    name.trim_matches(NAME_SPACE.as_slice())
}

/// The id a create of `name` on the page `page_id` derives (`FR-COLLAB-066`,
/// DR-0068 (l)): the `UUIDv5` under [`PROPERTY_ID_NAMESPACE`] of the page id's
/// lower-case hyphenated text, one byte 0x00, and the trimmed name, in
/// UTF-8.
///
/// # Errors
///
/// [`CrdtError::InvalidPageId`] when `page_id` is no hyphenated UUID.
pub fn derived_property_id(page_id: &str, name: &str) -> Result<String, CrdtError> {
    if !is_uuid_text(page_id, true) {
        return Err(CrdtError::InvalidPageId(page_id.to_owned()));
    }
    let mut bytes = page_id.to_ascii_lowercase().into_bytes();
    bytes.push(0);
    bytes.extend_from_slice(trim_property_name(name).as_bytes());
    Ok(Uuid::new_v5(&PROPERTY_ID_NAMESPACE, &bytes).to_string())
}

/// Whether `id` is a property id: a UUID in lower-case hyphenated text.
/// No system key is one (`FR-PROP-091`).
#[must_use]
pub fn is_property_id(id: &str) -> bool {
    is_uuid_text(id, false)
}

/// Whether `text` is a UUID's hyphenated text form, in lower case or, with
/// `any_case`, in either.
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

/// A property of a page as the by-id listing reads it (DR-0068 (l)).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PropertyById {
    pub id: String,
    /// Its trimmed name, or its id when its names entry holds no name
    /// (`FR-COLLAB-067`).
    pub name: String,
    /// When it was created, in ms since the epoch, as the creating device's
    /// clock told it; absent when not stored as a finite number of at least
    /// 0 (`FR-COLLAB-074`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<f64>,
    pub value: Value,
}

/// A names entry as read (DR-0067).
enum NamesEntry {
    Removed,
    Named {
        /// The trimmed name; none when it holds no name that is a string,
        /// non-empty once trimmed.
        name: Option<String>,
        created: Option<f64>,
    },
}

/// Reads a names entry tolerantly: `{ removed: true }` is a tombstone; any
/// other entry names a property, by its `name` when that is a string,
/// non-empty once trimmed (`FR-COLLAB-067`), with its `created` when that
/// is a finite number of at least 0 (`FR-COLLAB-074`). Unknown fields are
/// ignored.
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

/// A `created` that is a finite number of at least 0; anything else, an
/// integer no JavaScript number holds exactly (a `BigInt`) included, reads as
/// absent (`FR-COLLAB-074`).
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
    // `+ 0.0` reads -0 as 0.
    (created.is_finite() && created >= 0.0).then_some(created + 0.0)
}

/// The order of properties by age (`FR-PROP-094`): the smallest `created`
/// first, one without it after every one with it, ties and absents by the
/// smaller id. A total order, the same on every device.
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

/// A property read from both roots, before its value is.
struct ReadProperty<'a> {
    id: &'a str,
    name: Option<String>,
    created: Option<f64>,
    value: Out,
}

impl CrdtDocument {
    /// Declares this document the page `page_id` (DR-0068 (l)), accepted in
    /// either case: while it holds no `source`, its properties are read and
    /// written by id ([`Self::reads_properties_by_id`]), and a create an
    /// automation makes derives its id from this page. A document never
    /// declared, any other content type's, keeps its properties by name
    /// (`FR-PROP-101`). The changes of properties this copy's own writes
    /// made before are dropped: they were told by stored key, which a page
    /// read by id does not read, and a loader declares a page before any
    /// write. A copy that records its own edits tells its properties'
    /// changes by name from here on; one that does not tells none.
    ///
    /// # Errors
    ///
    /// [`CrdtError::InvalidPageId`] when `page_id` is no hyphenated UUID.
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

    /// Declares this copy the page `id`, as [`Self::declare_page`] does,
    /// when `pages_by_id` and `content_type`, its row's, is `page`: how a
    /// loader declares a copy it builds from a stored state (DR-0068
    /// 6a-3b). A page with a `source`, a table row, is declared too: its
    /// `source` is read at each use, so it keeps its properties by name
    /// (`FR-PROP-101`); any other content type is left undeclared.
    ///
    /// # Errors
    ///
    /// [`CrdtError::InvalidPageId`] when it is declared and `id` is no
    /// hyphenated UUID.
    pub fn declare_from_row(
        &mut self,
        pages_by_id: bool,
        id: &str,
        content_type: Option<&str>,
    ) -> Result<(), CrdtError> {
        if pages_by_id && content_type == Some("page") {
            self.declare_page(id)?;
        }
        // Its automations stored with rules name its values by its id
        // (DR-0074 package E4a), whatever its properties are read by.
        self.set_page_id(&id.to_ascii_lowercase());
        Ok(())
    }

    /// The page this document was declared, lower-cased.
    #[must_use]
    pub fn declared_page(&self) -> Option<&str> {
        self.page.as_deref()
    }

    /// Whether this document's properties are read and written by id
    /// (DR-0068 (l)): it was declared a page and its `source` is no
    /// non-empty string, a table row being a page with a `source`
    /// (`FR-PROP-101`). Read from the document at each use, never kept.
    #[must_use]
    pub fn reads_properties_by_id(&self) -> bool {
        self.page.is_some()
            && !matches!(
                self.properties.get(&self.doc.transact(), "source"),
                Some(Out::Any(Any::String(source))) if !source.is_empty()
            )
    }

    /// The id of the oldest property read under `name` ([`age_order`]), the
    /// one the projection maps the name to (`FR-PROP-094`), the ids in
    /// `removed` left out.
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

    /// Visits every property read under its id (`FR-COLLAB-071`): a names
    /// entry under a property id that is no tombstone, beside a value or
    /// header in `map:properties`. One pass over the names root; `steps`
    /// counts the entries it visits and the values it looks up
    /// (`NFR-RELIABILITY-041`).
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

    /// The page's properties by id (DR-0068 (l)), each with its name, its
    /// creation time, and its value, oldest first in the projection's order
    /// ([`age_order`]), so the server and the browser list them alike.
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
        // Reading is linear; the order costs the sort's comparisons, which
        // `steps` counts too.
        read.sort_unstable_by(|left, right| {
            *steps += 1;
            age_order(left.created, &left.id, right.created, &right.id)
        });
        Ok(read)
    }

    /// The page's properties by name, for the readers that keep that shape
    /// (the page listing, the offline GraphQL store; DR-0068 (l)): the
    /// system keys under their names (`FR-PROP-097`); a property named like
    /// one left out (`FR-PROP-099`); a name several properties carry mapped
    /// to the oldest of them (`FR-PROP-094`). One pass over the names root
    /// and one lookup per name, no sort (`NFR-RELIABILITY-041`).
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

    /// Whether a property read under an id other than `except` shows
    /// `name`.
    fn shows_name<T: ReadTxn>(&self, txn: &T, name: &str, except: Option<&str>) -> bool {
        let mut shown = false;
        self.visit_properties_by_id(txn, &mut 0, |property| {
            shown |= Some(property.id) != except
                && property.name.as_deref().unwrap_or(property.id) == name;
        });
        shown
    }

    /// The trimmed `name`, refused when empty, reserved, or shown by a
    /// property of the page other than `except` (`FR-PROP-100`).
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

    /// Whether a property is read under `id`.
    fn reads_property<T: ReadTxn>(&self, txn: &T, id: &str) -> bool {
        is_property_id(id)
            && self.properties.contains_key(txn, id)
            && self
                .property_names
                .get(txn, id)
                .is_some_and(|entry| matches!(read_names_entry(&entry), NamesEntry::Named { .. }))
    }

    /// Creates the property `name` on the page `page_id` holding `value`,
    /// and returns its id (DR-0068 (l)). The id is the one
    /// [`derived_property_id`] gives, unless the names root holds an entry
    /// under it, whatever the entry holds (a property renamed since, a
    /// removed one's tombstone, an entry readers skip), and a random `UUIDv4`
    /// then (`FR-COLLAB-066`, `FR-PROP-090`, `FR-PROP-098`). The names
    /// entry `{ name, created: now }` and the value are written in one
    /// update (`FR-COLLAB-072`).
    ///
    /// # Errors
    ///
    /// An empty, a reserved, or a shown name (`FR-PROP-100`); a page id
    /// that is no UUID; a value holding an integer no JavaScript number
    /// holds exactly (`NFR-RELIABILITY-020`).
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
        Ok(id)
    }

    /// A random `UUIDv4` neither root holds.
    /// Its bytes come from `draw`; a draw that fails is no id: an error, never
    /// a panic, which in WASM would trap the core.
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

    /// Renames the property `id` (`FR-PROP-088`): writes only its names
    /// entry, with `name` and everything else the entry held, `created`
    /// included (`FR-COLLAB-070`), so the update does not grow with the
    /// value (`NFR-RELIABILITY-040`). The name it already has writes
    /// nothing.
    ///
    /// # Errors
    ///
    /// No property read under `id`; an empty, a reserved, or a name another
    /// property shows (`FR-PROP-100`).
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
        Ok(())
    }

    /// Writes the value of the property `id`; its names entry is never
    /// written (`FR-COLLAB-070`). An unchanged value makes no update
    /// (`NFR-RELIABILITY-021`).
    ///
    /// # Errors
    ///
    /// No property read under `id`; a value holding an integer no
    /// JavaScript number holds exactly (`NFR-RELIABILITY-020`).
    pub fn set_property_value(&mut self, id: &str, value: &Value) -> Result<(), CrdtError> {
        if !self.reads_property(&self.doc.transact(), id) {
            return Err(CrdtError::UnknownProperty(id.to_owned()));
        }
        let value = json_to_any(value)?;
        check_js_integers(&value, &format!("property '{id}'"))?;
        self.properties
            .try_update(&mut self.doc.transact_mut(), id, value);
        Ok(())
    }

    /// Removes the property `id` in one update (`FR-COLLAB-073`): its names
    /// entry becomes the tombstone `{ removed: true }`, which keeps the id
    /// taken (`FR-PROP-098`), and its value or header is deleted.
    ///
    /// # Errors
    ///
    /// Neither root holds anything under `id`, or it is no property id.
    pub fn remove_property_by_id(&mut self, id: &str) -> Result<(), CrdtError> {
        let mut txn = self.doc.transact_mut();
        if !is_property_id(id)
            || !(self.property_names.contains_key(&txn, id)
                || self.properties.contains_key(&txn, id))
        {
            return Err(CrdtError::UnknownProperty(id.to_owned()));
        }
        self.write_removal(&mut txn, id);
        Ok(())
    }

    /// Writes the removal of the property `id` in `txn` (`FR-COLLAB-073`):
    /// the tombstone, and the value or header deleted.
    fn write_removal(&self, txn: &mut TransactionMut<'_>, id: &str) {
        let tombstone = Any::from(HashMap::from([("removed".to_owned(), Any::Bool(true))]));
        self.property_names.try_update(txn, id, tombstone);
        self.properties.remove(txn, id);
        // DR-0068 package 6 (FR-COLLAB-073): remove here, in this
        // transaction, every path under `p/<id>/` in `map:values` and those
        // paths' elements of `list:value-order`.
    }

    /// Where an automation's write of the user property `name` lands on a
    /// page read by id (DR-0068 (l)), planned before anything is written:
    /// the oldest property read under the name, the one the projection
    /// reads (`FR-PROP-094`), as the run's earlier writes in `run` left the
    /// page: a property they created, and none they removed; or, for a
    /// value, a property created under the id [`Self::create_property`]
    /// would give it, `now` its creation time. So a name removed and then
    /// set in one run lands in the next property carrying it, or a new one.
    /// Removing a name no property shows writes nothing.
    ///
    /// # Errors
    ///
    /// An empty name; a system key's name, which is written by name; a
    /// document declared no page; no id could be drawn.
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
        // A system key is written by its name, never by id (`FR-PROP-091`).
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

    /// Writes `value` where [`Self::plan_write_by_id`] planned it in `txn`,
    /// `None` removing the property; whether it changed what is read.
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
                // A removal of a property created earlier in the run, or
                // read now: either way, something read is gone.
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

/// What one automation run's writes planned so far on a page read by id
/// (DR-0068 (l)), so a later write of a name lands where the earlier ones
/// left it: the properties they create, by name, and the ids they remove.
#[derive(Default)]
pub(super) struct ByIdRun {
    created: HashMap<String, String>,
    removed: HashSet<String>,
}

/// Where an automation's write of a page's user property lands (DR-0068
/// (l)), as [`CrdtDocument::plan_write_by_id`] planned it.
pub(super) enum WriteById {
    /// The property read under this id: its value set, or it removed.
    Existing(String),
    /// A property created under this id with this names entry.
    Created(String, Any),
    /// The removal of a name no property shows: nothing is written.
    Absent,
}

/// The names entry a create writes (`FR-COLLAB-074`): `{ name, created:
/// now }`, without `created` when `now` lies before the epoch or past what
/// a JavaScript number holds exactly, which readers would read as absent.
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
