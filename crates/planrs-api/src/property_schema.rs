use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::INTERNAL_NON_CUSTOM_PROPERTY_KEYS;

pub const MAX_FOLDER_SCHEMA_PROPERTIES: usize = 64;
pub const MAX_SCHEMA_PROPERTY_NAME_LEN: usize = 128;
pub const MAX_ENUM_OPTIONS: usize = 64;
pub const SYSTEM_SCHEMA_SOURCE: &str = "system";
pub const WORKSPACE_ROOT_FOLDER_KEY: &str = "0190a000-0000-7000-8000-000000000001";
pub const DOCUMENT_WIDTH_PROPERTY: &str = "width";
pub const DEFAULT_DOCUMENT_WIDTH: &str = "thin";
pub const DOCUMENT_WIDTH_OPTIONS: [&str; 3] = ["thin", "wide", "full"];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocumentWidth {
    #[default]
    Thin,
    Wide,
    Full,
}

impl DocumentWidth {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Thin => "thin",
            Self::Wide => "wide",
            Self::Full => "full",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "thin" => Some(Self::Thin),
            "wide" => Some(Self::Wide),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    #[must_use]
    pub fn is_valid(raw: &str) -> bool {
        Self::parse(raw).is_some()
    }
}

const NAME_SPACE: [char; 26] = [
    '\u{0009}', '\u{000A}', '\u{000B}', '\u{000C}', '\u{000D}', '\u{0020}', '\u{0085}', '\u{00A0}',
    '\u{1680}', '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}',
    '\u{2007}', '\u{2008}', '\u{2009}', '\u{200A}', '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}',
    '\u{3000}', '\u{FEFF}',
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PropertyType {
    String,
    Enum,
    Url,
    Reference,
    User,
    Integer,
    Float,
    Boolean,
    Date,
    List,
    Dict,
    Coordinates,
    Color,
}

impl PropertyType {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Enum => "enum",
            Self::Url => "url",
            Self::Reference => "reference",
            Self::User => "user",
            Self::Integer => "integer",
            Self::Float => "float",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::List => "list",
            Self::Dict => "dict",
            Self::Coordinates => "coordinates",
            Self::Color => "color",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "string" => Some(Self::String),
            "enum" => Some(Self::Enum),
            "url" => Some(Self::Url),
            "reference" => Some(Self::Reference),
            "user" => Some(Self::User),
            "integer" => Some(Self::Integer),
            "float" => Some(Self::Float),
            "boolean" => Some(Self::Boolean),
            "date" => Some(Self::Date),
            "list" => Some(Self::List),
            "dict" => Some(Self::Dict),
            "coordinates" => Some(Self::Coordinates),
            "color" => Some(Self::Color),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ListItemType {
    String,
    Url,
    Reference,
    User,
    Integer,
    Float,
    Boolean,
    Date,
    Coordinates,
    Color,
}

impl ListItemType {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Url => "url",
            Self::Reference => "reference",
            Self::User => "user",
            Self::Integer => "integer",
            Self::Float => "float",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::Coordinates => "coordinates",
            Self::Color => "color",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "string" => Some(Self::String),
            "url" => Some(Self::Url),
            "reference" => Some(Self::Reference),
            "user" => Some(Self::User),
            "integer" => Some(Self::Integer),
            "float" => Some(Self::Float),
            "boolean" => Some(Self::Boolean),
            "date" => Some(Self::Date),
            "coordinates" => Some(Self::Coordinates),
            "color" => Some(Self::Color),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PropertySchemaEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub property_type: PropertyType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_type: Option<ListItemType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
}

impl PropertySchemaEntry {
    #[must_use]
    pub fn normalized_item_type(&self) -> Option<ListItemType> {
        if self.property_type == PropertyType::List {
            Some(self.item_type.unwrap_or(ListItemType::String))
        } else {
            None
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderPropertySchemaRecord {
    pub folder_key: String,
    pub entries: Vec<PropertySchemaEntry>,
    pub version: u64,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectivePropertySchemaEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub property_type: PropertyType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_type: Option<ListItemType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
    pub source_folder_key: String,
    pub inherited: bool,
    #[serde(default)]
    pub structural: bool,
}

impl EffectivePropertySchemaEntry {
    #[must_use]
    pub fn as_schema_entry(&self) -> PropertySchemaEntry {
        PropertySchemaEntry {
            name: self.name.clone(),
            property_type: self.property_type,
            item_type: self.item_type,
            options: self.options.clone(),
            default_value: self.default_value.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedFolderPropertySchema {
    pub folder_key: String,
    pub version: u64,
    pub effective_version: u64,
    pub own_entries: Vec<PropertySchemaEntry>,
    pub inherited_entries: Vec<EffectivePropertySchemaEntry>,
    pub effective_entries: Vec<EffectivePropertySchemaEntry>,
}

impl ResolvedFolderPropertySchema {
    #[must_use]
    pub fn custom_effective_entries(&self) -> Vec<PropertySchemaEntry> {
        self.effective_entries
            .iter()
            .filter(|entry| !entry.structural)
            .map(EffectivePropertySchemaEntry::as_schema_entry)
            .collect()
    }
}

#[must_use]
pub fn workspace_structural_schema_entries() -> Vec<EffectivePropertySchemaEntry> {
    INTERNAL_NON_CUSTOM_PROPERTY_KEYS
        .iter()
        .map(|name| {
            if *name == DOCUMENT_WIDTH_PROPERTY {
                EffectivePropertySchemaEntry {
                    name: (*name).to_string(),
                    property_type: PropertyType::Enum,
                    item_type: None,
                    options: Some(
                        DOCUMENT_WIDTH_OPTIONS
                            .iter()
                            .map(|option| (*option).to_string())
                            .collect(),
                    ),
                    default_value: Some(json!({
                        "type": "enum",
                        "value": DEFAULT_DOCUMENT_WIDTH,
                    })),
                    source_folder_key: SYSTEM_SCHEMA_SOURCE.to_string(),
                    inherited: true,
                    structural: true,
                }
            } else if *name == "created_at" || *name == "updated_at" {
                EffectivePropertySchemaEntry {
                    name: (*name).to_string(),
                    property_type: PropertyType::Date,
                    item_type: None,
                    options: None,
                    default_value: None,
                    source_folder_key: SYSTEM_SCHEMA_SOURCE.to_string(),
                    inherited: true,
                    structural: true,
                }
            } else {
                EffectivePropertySchemaEntry {
                    name: (*name).to_string(),
                    property_type: PropertyType::String,
                    item_type: None,
                    options: None,
                    default_value: None,
                    source_folder_key: SYSTEM_SCHEMA_SOURCE.to_string(),
                    inherited: true,
                    structural: true,
                }
            }
        })
        .collect()
}

#[must_use]
pub fn trim_schema_property_name(name: &str) -> &str {
    name.trim_matches(NAME_SPACE.as_slice())
}

#[must_use]
pub fn format_enum_options(options: &[String]) -> String {
    options
        .iter()
        .map(|option| serde_json::to_string(option).unwrap_or_else(|_| format!("\"{option}\"")))
        .collect::<Vec<_>>()
        .join(" | ")
}

pub fn parse_enum_options(raw: &str) -> Result<Vec<String>, String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if let Some(active) = quote {
            if ch == '\\' {
                current.push(ch);
                escaped = true;
            } else if ch == active {
                current.push(ch);
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            current.push(ch);
        } else if ch == '|' {
            parts.push(std::mem::take(&mut current));
        } else {
            current.push(ch);
        }
    }
    if quote.is_some() {
        return Err("Unterminated quote in enum options".to_string());
    }
    parts.push(current);

    let mut parsed = Vec::with_capacity(parts.len());
    for part in parts {
        let trimmed = trim_schema_property_name(&part);
        if trimmed.is_empty() {
            return Err("Enum options must not be empty".to_string());
        }
        let value = if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
            serde_json::from_str::<String>(trimmed)
                .map_err(|_| format!("Invalid quoted enum option {trimmed}"))?
        } else if trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2 {
            trimmed[1..trimmed.len() - 1]
                .replace("\\'", "'")
                .replace("\\\\", "\\")
        } else {
            trimmed.to_owned()
        };
        parsed.push(value);
    }
    validate_enum_options(&parsed)
}

pub fn validate_enum_options(options: &[String]) -> Result<Vec<String>, String> {
    if options.is_empty() {
        return Err("Enum property must define at least one option".to_string());
    }
    if options.len() > MAX_ENUM_OPTIONS {
        return Err(format!(
            "Enum property can define at most {MAX_ENUM_OPTIONS} options"
        ));
    }
    let mut seen = HashSet::with_capacity(options.len());
    let mut normalized = Vec::with_capacity(options.len());
    for option in options {
        let trimmed = trim_schema_property_name(option);
        if trimmed.is_empty() {
            return Err("Enum options must not be empty".to_string());
        }
        if trimmed.chars().count() > MAX_SCHEMA_PROPERTY_NAME_LEN {
            return Err(format!(
                "Enum option '{trimmed}' exceeds {MAX_SCHEMA_PROPERTY_NAME_LEN} characters"
            ));
        }
        if !seen.insert(trimmed.to_owned()) {
            return Err(format!("Duplicate enum option '{trimmed}'"));
        }
        normalized.push(trimmed.to_owned());
    }
    Ok(normalized)
}

#[must_use]
pub fn folder_ancestors_chain(folder_key: &str) -> Vec<String> {
    let trimmed = folder_key.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Vec::new();
    }
    let parts: Vec<&str> = trimmed
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if parts.is_empty() {
        return Vec::new();
    }
    let mut chain = Vec::with_capacity(parts.len());
    for len in (1..=parts.len()).rev() {
        chain.push(parts[..len].join("/"));
    }
    chain
}

#[must_use]
pub fn format_property_schema_stamp(folder_key: &str, version: u64) -> String {
    format!("{folder_key}@{version}")
}

#[must_use]
pub fn parse_property_schema_stamp(key: &str) -> Option<(&str, u64)> {
    let (folder_key, raw_version) = key.rsplit_once('@')?;
    if folder_key.is_empty() || raw_version.is_empty() {
        return None;
    }
    let version = raw_version.parse::<u64>().ok()?;
    (version > 0).then_some((folder_key, version))
}

pub fn validate_property_schema_entries(
    entries: &[PropertySchemaEntry],
) -> Result<Vec<PropertySchemaEntry>, String> {
    if entries.len() > MAX_FOLDER_SCHEMA_PROPERTIES {
        return Err(format!(
            "A folder schema can define at most {MAX_FOLDER_SCHEMA_PROPERTIES} properties"
        ));
    }
    let mut seen = HashSet::with_capacity(entries.len());
    let mut normalized = Vec::with_capacity(entries.len());
    for entry in entries {
        let name = trim_schema_property_name(&entry.name);
        if name.is_empty() {
            return Err("Property schema names must not be empty".to_string());
        }
        if name.chars().count() > MAX_SCHEMA_PROPERTY_NAME_LEN {
            return Err(format!(
                "Property schema name '{name}' exceeds {MAX_SCHEMA_PROPERTY_NAME_LEN} characters"
            ));
        }
        if !seen.insert(name.to_owned()) {
            return Err(format!("Duplicate property '{name}' in folder schema"));
        }
        if entry.property_type != PropertyType::List && entry.item_type.is_some() {
            return Err(format!(
                "Property '{name}' may only specify item_type when type is list"
            ));
        }
        let options = if entry.property_type == PropertyType::Enum {
            let raw_options = entry.options.as_deref().unwrap_or(&[]);
            Some(validate_enum_options(raw_options)?)
        } else {
            if entry.options.is_some() {
                return Err(format!(
                    "Property '{name}' may only specify options when type is enum"
                ));
            }
            None
        };
        let mut candidate = PropertySchemaEntry {
            name: name.to_owned(),
            property_type: entry.property_type,
            item_type: entry.normalized_item_type(),
            options,
            default_value: None,
        };
        if let Some(default_value) = entry
            .default_value
            .as_ref()
            .filter(|value| !value.is_null())
        {
            if !property_value_matches_schema(default_value, &candidate) {
                if candidate.property_type == PropertyType::Enum
                    && let Some(allowed) = candidate.options.as_deref()
                {
                    return Err(format!(
                        "Default value for property '{name}' must be one of {}",
                        format_enum_options(allowed)
                    ));
                }
                return Err(format!(
                    "Default value for property '{name}' must match type '{}'",
                    candidate.property_type.as_str()
                ));
            }
            candidate.default_value = Some(default_value.clone());
        }
        normalized.push(candidate);
    }
    Ok(normalized)
}

pub fn validate_schema_extension(
    own_entries: &[PropertySchemaEntry],
    inherited_entries: &[EffectivePropertySchemaEntry],
) -> Result<(), String> {
    let inherited_by_name: HashMap<&str, &EffectivePropertySchemaEntry> = inherited_entries
        .iter()
        .map(|entry| (entry.name.as_str(), entry))
        .collect();
    for entry in own_entries {
        if let Some(inherited) = inherited_by_name.get(entry.name.as_str()) {
            if inherited.structural {
                return Err(format!(
                    "Property '{}' is a mandatory workspace structural property and cannot be overridden",
                    entry.name
                ));
            }
            return Err(format!(
                "Property '{}' is inherited from a parent directory and cannot be overridden",
                entry.name
            ));
        }
    }
    Ok(())
}

#[must_use]
pub fn resolve_folder_property_schema(
    folder_key: &str,
    records: &[FolderPropertySchemaRecord],
) -> ResolvedFolderPropertySchema {
    let chain = folder_ancestors_chain(folder_key);
    let canonical = chain.first().cloned().unwrap_or_default();
    let by_key: HashMap<&str, &FolderPropertySchemaRecord> = records
        .iter()
        .map(|record| (record.folder_key.as_str(), record))
        .collect();
    let version = by_key.get(canonical.as_str()).map_or(0, |r| r.version);
    let effective_version = chain
        .iter()
        .filter_map(|key| by_key.get(key.as_str()).map(|record| record.version))
        .max()
        .unwrap_or(0);

    let structural_entries = workspace_structural_schema_entries();
    let mut seen: HashSet<String> = structural_entries
        .iter()
        .map(|entry| entry.name.clone())
        .collect();
    let mut inherited_entries = structural_entries.clone();
    let mut effective_entries = structural_entries;
    let mut own_entries = Vec::new();

    for ancestor in chain.iter().rev() {
        let Some(record) = by_key.get(ancestor.as_str()) else {
            continue;
        };
        let is_own = *ancestor == canonical;
        for entry in &record.entries {
            let name = trim_schema_property_name(&entry.name);
            if name.is_empty() || !seen.insert(name.to_owned()) {
                continue;
            }
            let item_type = entry.normalized_item_type();
            let options = if entry.property_type == PropertyType::Enum {
                entry.options.clone()
            } else {
                None
            };
            let default_value = entry.default_value.clone();
            if is_own {
                own_entries.push(PropertySchemaEntry {
                    name: name.to_owned(),
                    property_type: entry.property_type,
                    item_type,
                    options: options.clone(),
                    default_value: default_value.clone(),
                });
            }
            let effective = EffectivePropertySchemaEntry {
                name: name.to_owned(),
                property_type: entry.property_type,
                item_type,
                options,
                default_value,
                source_folder_key: ancestor.clone(),
                inherited: !is_own,
                structural: false,
            };
            if !is_own {
                inherited_entries.push(effective.clone());
            }
            effective_entries.push(effective);
        }
    }

    ResolvedFolderPropertySchema {
        folder_key: canonical,
        version,
        effective_version,
        own_entries,
        inherited_entries,
        effective_entries,
    }
}

#[must_use]
pub fn default_value_for_schema_entry(entry: &PropertySchemaEntry) -> Value {
    if let Some(custom_default) = entry.default_value.as_ref()
        && property_value_matches_schema(custom_default, entry)
    {
        return custom_default.clone();
    }
    match entry.property_type {
        PropertyType::String => json!({ "type": "string", "value": "" }),
        PropertyType::Enum => {
            let first = entry
                .options
                .as_deref()
                .and_then(|options| options.first())
                .map_or("", String::as_str);
            json!({ "type": "enum", "value": first })
        }
        PropertyType::Url => json!({ "type": "url", "value": null }),
        PropertyType::Reference => json!({ "type": "reference", "value": null }),
        PropertyType::User => json!({ "type": "user", "value": null }),
        PropertyType::Integer => json!({ "type": "integer", "value": null }),
        PropertyType::Float => json!({ "type": "float", "value": null }),
        PropertyType::Boolean => json!({ "type": "boolean", "value": false }),
        PropertyType::Date => json!({ "type": "date", "value": "" }),
        PropertyType::List => json!({
            "type": "list",
            "item_type": entry.item_type.unwrap_or(ListItemType::String).as_str(),
            "value": []
        }),
        PropertyType::Dict => json!({ "type": "dict", "value": {} }),
        PropertyType::Coordinates => json!({ "type": "coordinates", "value": null }),
        PropertyType::Color => json!({ "type": "color", "value": "" }),
    }
}

fn is_valid_typed_inner(
    property_type: PropertyType,
    inner: Option<&Value>,
    options: Option<&[String]>,
) -> bool {
    match property_type {
        PropertyType::String | PropertyType::Date | PropertyType::Color => {
            matches!(inner, Some(Value::String(_)))
        }
        PropertyType::Enum => match (inner, options) {
            (Some(Value::String(actual)), Some(allowed)) => {
                allowed.iter().any(|candidate| candidate == actual)
            }
            _ => false,
        },
        PropertyType::Boolean => matches!(inner, Some(Value::Bool(_))),
        PropertyType::Integer => match inner {
            None | Some(Value::Null) => true,
            Some(Value::Number(number)) => {
                number.is_i64()
                    || number.is_u64()
                    || number
                        .as_f64()
                        .is_some_and(|float| float.is_finite() && float.fract() == 0.0)
            }
            _ => false,
        },
        PropertyType::Float => match inner {
            None | Some(Value::Null) => true,
            Some(Value::Number(number)) => number.as_f64().is_some_and(f64::is_finite),
            _ => false,
        },
        PropertyType::Url => match inner {
            None | Some(Value::Null | Value::String(_)) => true,
            Some(Value::Object(map)) => map.get("href").and_then(Value::as_str).is_some(),
            _ => false,
        },
        PropertyType::Reference => match inner {
            None | Some(Value::Null) => true,
            Some(Value::Object(map)) => map.get("$ref").and_then(Value::as_str).is_some(),
            _ => false,
        },
        PropertyType::User => match inner {
            None | Some(Value::Null) => true,
            Some(Value::Object(map)) => map.get("$user").and_then(Value::as_str).is_some(),
            _ => false,
        },
        PropertyType::Coordinates => match inner {
            None | Some(Value::Null) => true,
            Some(Value::Object(map)) => {
                map.get("lat")
                    .and_then(Value::as_f64)
                    .is_some_and(f64::is_finite)
                    && map
                        .get("lng")
                        .and_then(Value::as_f64)
                        .is_some_and(f64::is_finite)
            }
            _ => false,
        },
        PropertyType::List => matches!(inner, Some(Value::Array(_))),
        PropertyType::Dict => matches!(inner, Some(Value::Object(_))),
    }
}

#[must_use]
pub fn property_value_matches_schema(value: &Value, entry: &PropertySchemaEntry) -> bool {
    if let Some(object) = value.as_object()
        && let Some(raw_type) = object.get("type").and_then(Value::as_str)
        && let Some(actual_type) = PropertyType::parse(raw_type)
    {
        if actual_type != entry.property_type {
            return false;
        }
        if actual_type == PropertyType::List {
            let actual_item = object
                .get("item_type")
                .and_then(Value::as_str)
                .and_then(ListItemType::parse)
                .unwrap_or(ListItemType::String);
            let expected_item = entry.item_type.unwrap_or(ListItemType::String);
            if actual_item != expected_item {
                return false;
            }
        }
        return is_valid_typed_inner(actual_type, object.get("value"), entry.options.as_deref());
    }
    entry.property_type == PropertyType::String && value.is_string()
}

pub fn validate_properties_map_against_schema(
    properties: &Map<String, Value>,
    schema: &[PropertySchemaEntry],
) -> Result<(), String> {
    for entry in schema {
        let Some(value) = properties.get(&entry.name) else {
            return Err(format!(
                "Property '{}' is required by the directory schema and cannot be removed",
                entry.name
            ));
        };
        if !property_value_matches_schema(value, entry) {
            if entry.property_type == PropertyType::Enum
                && let Some(options) = entry.options.as_deref()
            {
                return Err(format!(
                    "Property '{}' must be one of {} as required by the directory schema",
                    entry.name,
                    format_enum_options(options)
                ));
            }
            return Err(format!(
                "Property '{}' must have type '{}' as required by the directory schema",
                entry.name,
                entry.property_type.as_str()
            ));
        }
    }
    Ok(())
}

#[must_use]
pub fn strip_overridden_entries(
    descendant_entries: &[PropertySchemaEntry],
    parent_entries: &[PropertySchemaEntry],
) -> Option<Vec<PropertySchemaEntry>> {
    let parent_names: HashSet<&str> = parent_entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect();
    if descendant_entries
        .iter()
        .all(|entry| !parent_names.contains(entry.name.as_str()))
    {
        return None;
    }
    Some(
        descendant_entries
            .iter()
            .filter(|entry| !parent_names.contains(entry.name.as_str()))
            .cloned()
            .collect(),
    )
}

fn canonical_folder_key(raw: &str) -> String {
    raw.trim().trim_matches('/').to_ascii_lowercase()
}

fn schema_entries_match(left: &PropertySchemaEntry, right: &PropertySchemaEntry) -> bool {
    left.name == right.name
        && left.property_type == right.property_type
        && left.normalized_item_type() == right.normalized_item_type()
        && left.options == right.options
}

#[must_use]
pub fn folder_has_own_schema(folder_key: &str, records: &[FolderPropertySchemaRecord]) -> bool {
    let canonical = canonical_folder_key(folder_key);
    records.iter().any(|record| {
        canonical_folder_key(&record.folder_key) == canonical && !record.entries.is_empty()
    })
}

pub fn validate_folder_move_compatibility(
    moving_folder_key: &str,
    subtree_folder_keys: &[String],
    subtree_has_documents: bool,
    old_parent_folder_key: Option<&str>,
    new_parent_folder_key: Option<&str>,
    records: &[FolderPropertySchemaRecord],
) -> Result<(), String> {
    let moving_key = canonical_folder_key(moving_folder_key);
    let old_parent = old_parent_folder_key
        .map(canonical_folder_key)
        .filter(|key| !key.is_empty())
        .unwrap_or_else(|| WORKSPACE_ROOT_FOLDER_KEY.to_string());
    let new_parent = new_parent_folder_key
        .map(canonical_folder_key)
        .filter(|key| !key.is_empty())
        .unwrap_or_else(|| WORKSPACE_ROOT_FOLDER_KEY.to_string());
    if old_parent == new_parent {
        return Ok(());
    }
    if moving_key == WORKSPACE_ROOT_FOLDER_KEY {
        return Err("Cannot move the workspace root directory".to_string());
    }
    if folder_has_own_schema(&moving_key, records) {
        return Err("Cannot move a folder that defines its own property schema".to_string());
    }
    let prefix = format!("{moving_key}/");
    if subtree_folder_keys
        .iter()
        .any(|key| folder_has_own_schema(key, records))
        || records.iter().any(|record| {
            !record.entries.is_empty()
                && canonical_folder_key(&record.folder_key).starts_with(&prefix)
        })
    {
        return Err(
            "Cannot move a folder because a subfolder defines its own property schema".to_string(),
        );
    }
    if !subtree_has_documents {
        return Ok(());
    }
    let current_effective =
        resolve_folder_property_schema(&moving_key, records).custom_effective_entries();
    let target_effective =
        resolve_folder_property_schema(&new_parent, records).custom_effective_entries();
    for required in &target_effective {
        if !current_effective
            .iter()
            .any(|existing| schema_entries_match(existing, required))
        {
            return Err(format!(
                "Cannot move a non-empty folder into a directory that enforces property '{}' with an incompatible or additional schema",
                required.name
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, property_type: PropertyType) -> PropertySchemaEntry {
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
    fn resolves_inheritance_top_down_with_mandatory_structural_properties() {
        let root = "0190a000-0000-7000-8000-000000000001";
        let child = format!("{root}/0190a000-0000-7000-8000-000000000002");
        let grand = format!("{child}/0190a000-0000-7000-8000-000000000003");
        let records = vec![
            FolderPropertySchemaRecord {
                folder_key: root.to_string(),
                entries: vec![entry("Status", PropertyType::Enum)],
                version: 3,
                updated_at: "2026-12-14T00:00:00Z".to_string(),
            },
            FolderPropertySchemaRecord {
                folder_key: child.clone(),
                entries: vec![
                    entry("Status", PropertyType::Integer),
                    entry("Priority", PropertyType::Integer),
                ],
                version: 2,
                updated_at: "2026-12-14T00:00:00Z".to_string(),
            },
            FolderPropertySchemaRecord {
                folder_key: grand.clone(),
                entries: vec![entry("Owner", PropertyType::User)],
                version: 5,
                updated_at: "2026-12-14T00:00:00Z".to_string(),
            },
        ];

        let root_resolved = resolve_folder_property_schema(root, &records);
        assert_eq!(
            root_resolved
                .inherited_entries
                .iter()
                .filter(|item| item.structural)
                .count(),
            INTERNAL_NON_CUSTOM_PROPERTY_KEYS.len()
        );
        assert!(
            validate_schema_extension(
                &[entry("title", PropertyType::String)],
                &root_resolved.inherited_entries
            )
            .is_err()
        );
        assert!(
            validate_schema_extension(
                &[entry("width", PropertyType::String)],
                &root_resolved.inherited_entries
            )
            .is_err()
        );
        assert!(
            validate_schema_extension(
                &[entry("created_at", PropertyType::String)],
                &root_resolved.inherited_entries
            )
            .is_err()
        );
        assert!(
            validate_schema_extension(
                &[entry("updated_at", PropertyType::Date)],
                &root_resolved.inherited_entries
            )
            .is_err()
        );
        let created_entry = root_resolved
            .inherited_entries
            .iter()
            .find(|item| item.name == "created_at")
            .expect("expected created_at structural property");
        assert!(created_entry.structural);
        assert!(created_entry.inherited);
        assert_eq!(created_entry.property_type, PropertyType::Date);
        let updated_entry = root_resolved
            .inherited_entries
            .iter()
            .find(|item| item.name == "updated_at")
            .expect("expected updated_at structural property");
        assert!(updated_entry.structural);
        assert!(updated_entry.inherited);
        assert_eq!(updated_entry.property_type, PropertyType::Date);
        let width_entry = root_resolved
            .inherited_entries
            .iter()
            .find(|item| item.name == "width")
            .expect("expected width structural property");
        assert!(width_entry.structural);
        assert!(width_entry.inherited);
        assert_eq!(width_entry.property_type, PropertyType::Enum);
        assert_eq!(
            width_entry.options.as_deref(),
            Some(&["thin".to_string(), "wide".to_string(), "full".to_string()][..])
        );
        assert_eq!(
            width_entry.default_value,
            Some(json!({ "type": "enum", "value": "thin" }))
        );
        assert_eq!(DocumentWidth::parse("thin"), Some(DocumentWidth::Thin));
        assert_eq!(DocumentWidth::parse("wide"), Some(DocumentWidth::Wide));
        assert_eq!(DocumentWidth::parse("full"), Some(DocumentWidth::Full));
        assert_eq!(DocumentWidth::parse("narrow"), None);

        let resolved = resolve_folder_property_schema(&grand, &records);
        assert_eq!(resolved.version, 5);
        assert_eq!(resolved.effective_version, 5);
        let custom_inherited: Vec<_> = resolved
            .inherited_entries
            .iter()
            .filter(|item| !item.structural)
            .collect();
        assert_eq!(custom_inherited.len(), 2);
        assert_eq!(custom_inherited[0].name, "Status");
        assert_eq!(custom_inherited[0].property_type, PropertyType::Enum);
        assert_eq!(
            custom_inherited[0].options.as_deref(),
            Some(&["a".to_string(), "b".to_string(), "c".to_string()][..])
        );
        assert_eq!(custom_inherited[0].source_folder_key, root);
        assert_eq!(custom_inherited[1].name, "Priority");
        assert_eq!(custom_inherited[1].source_folder_key, child);
        assert_eq!(
            resolved.own_entries,
            vec![entry("Owner", PropertyType::User)]
        );
        assert_eq!(resolved.custom_effective_entries().len(), 3);
    }

    #[test]
    fn parses_formats_and_validates_typescript_style_enum_unions() {
        let parsed = parse_enum_options(r#""open" | "in progress" | "done""#).unwrap();
        assert_eq!(parsed, vec!["open", "in progress", "done"]);
        assert_eq!(
            format_enum_options(&parsed),
            r#""open" | "in progress" | "done""#
        );
        assert_eq!(
            parse_enum_options("a | b | c").unwrap(),
            vec!["a", "b", "c"]
        );
        assert!(parse_enum_options(r#""a" | "a""#).is_err());
        assert!(parse_enum_options("").is_err());
        assert!(parse_enum_options(r#""unterminated"#).is_err());

        let status = PropertySchemaEntry {
            name: "Status".to_string(),
            property_type: PropertyType::Enum,
            item_type: None,
            options: Some(vec!["a".to_string(), "b".to_string(), "c".to_string()]),
            default_value: None,
        };
        assert_eq!(
            default_value_for_schema_entry(&status),
            json!({ "type": "enum", "value": "a" })
        );
        assert!(property_value_matches_schema(
            &json!({ "type": "enum", "value": "b" }),
            &status
        ));
        assert!(!property_value_matches_schema(
            &json!({ "type": "enum", "value": "d" }),
            &status
        ));
        assert!(!property_value_matches_schema(
            &json!({ "type": "string", "value": "a" }),
            &status
        ));
    }

    #[test]
    fn validates_entries_and_rejects_duplicate_and_inherited_overrides() {
        assert!(
            validate_property_schema_entries(&[
                entry("Status", PropertyType::String),
                entry("Status", PropertyType::Integer),
            ])
            .is_err()
        );
        assert!(
            validate_property_schema_entries(&[PropertySchemaEntry {
                name: "Score".to_string(),
                property_type: PropertyType::Integer,
                item_type: Some(ListItemType::String),
                options: None,
                default_value: None,
            }])
            .is_err()
        );
        assert!(
            validate_property_schema_entries(&[PropertySchemaEntry {
                name: "Kind".to_string(),
                property_type: PropertyType::Enum,
                item_type: None,
                options: Some(Vec::new()),
                default_value: None,
            }])
            .is_err()
        );
        assert!(
            validate_property_schema_entries(&[PropertySchemaEntry {
                name: "Note".to_string(),
                property_type: PropertyType::String,
                item_type: None,
                options: Some(vec!["a".to_string()]),
                default_value: None,
            }])
            .is_err()
        );
        assert!(
            validate_property_schema_entries(&[PropertySchemaEntry {
                name: "Stage".to_string(),
                property_type: PropertyType::Enum,
                item_type: None,
                options: Some(vec!["todo".to_string(), "done".to_string()]),
                default_value: Some(json!({ "type": "enum", "value": "invalid" })),
            }])
            .is_err()
        );
        let validated_defaults = validate_property_schema_entries(&[
            PropertySchemaEntry {
                name: "Stage".to_string(),
                property_type: PropertyType::Enum,
                item_type: None,
                options: Some(vec!["todo".to_string(), "done".to_string()]),
                default_value: Some(json!({ "type": "enum", "value": "done" })),
            },
            PropertySchemaEntry {
                name: "Priority".to_string(),
                property_type: PropertyType::Integer,
                item_type: None,
                options: None,
                default_value: Some(json!({ "type": "integer", "value": 2 })),
            },
        ])
        .unwrap();
        assert_eq!(
            default_value_for_schema_entry(&validated_defaults[0]),
            json!({ "type": "enum", "value": "done" })
        );
        assert_eq!(
            default_value_for_schema_entry(&validated_defaults[1]),
            json!({ "type": "integer", "value": 2 })
        );

        let inherited = vec![EffectivePropertySchemaEntry {
            name: "Status".to_string(),
            property_type: PropertyType::String,
            item_type: None,
            options: None,
            default_value: None,
            source_folder_key: "root".to_string(),
            inherited: true,
            structural: false,
        }];
        assert!(
            validate_schema_extension(&[entry("Status", PropertyType::String)], &inherited)
                .is_err()
        );
        assert!(
            validate_schema_extension(&[entry("Priority", PropertyType::Integer)], &inherited)
                .is_ok()
        );
    }

    #[test]
    fn default_values_match_their_schema_and_detect_type_mismatches() {
        for property_type in [
            PropertyType::String,
            PropertyType::Enum,
            PropertyType::Url,
            PropertyType::Reference,
            PropertyType::User,
            PropertyType::Integer,
            PropertyType::Float,
            PropertyType::Boolean,
            PropertyType::Date,
            PropertyType::List,
            PropertyType::Dict,
            PropertyType::Coordinates,
            PropertyType::Color,
        ] {
            let schema_entry = entry("Field", property_type);
            let default = default_value_for_schema_entry(&schema_entry);
            assert!(
                property_value_matches_schema(&default, &schema_entry),
                "default value failed match for {property_type:?}: {default}"
            );
        }

        let tags_int = PropertySchemaEntry {
            name: "Tags".to_string(),
            property_type: PropertyType::List,
            item_type: Some(ListItemType::Integer),
            options: None,
            default_value: None,
        };
        let tags_str = entry("Tags", PropertyType::List);
        assert!(!property_value_matches_schema(
            &default_value_for_schema_entry(&tags_str),
            &tags_int
        ));
        assert!(property_value_matches_schema(
            &json!("plain"),
            &entry("Note", PropertyType::String)
        ));
        assert!(!property_value_matches_schema(
            &json!("plain"),
            &entry("Count", PropertyType::Integer)
        ));
    }

    #[test]
    fn stamp_round_trip() {
        let stamp = format_property_schema_stamp("root/child", 42);
        assert_eq!(stamp, "root/child@42");
        assert_eq!(
            parse_property_schema_stamp(&stamp),
            Some(("root/child", 42))
        );
        assert_eq!(parse_property_schema_stamp("root/child@0"), None);
        assert_eq!(parse_property_schema_stamp("@5"), None);
        assert_eq!(parse_property_schema_stamp("invalid"), None);
    }

    #[test]
    fn validates_folder_move_compatibility_rules() {
        let root = WORKSPACE_ROOT_FOLDER_KEY;
        let folder_a = format!("{root}/0190a000-0000-7000-8000-000000000002");
        let folder_a_sub = format!("{folder_a}/0190a000-0000-7000-8000-000000000003");
        let folder_b = format!("{root}/0190a000-0000-7000-8000-000000000004");
        let folder_c = format!("{root}/0190a000-0000-7000-8000-000000000005");

        let with_own_schema = vec![FolderPropertySchemaRecord {
            folder_key: folder_a.clone(),
            entries: vec![entry("Priority", PropertyType::Integer)],
            version: 1,
            updated_at: "2026-12-14T00:00:00Z".to_string(),
        }];
        assert!(
            validate_folder_move_compatibility(
                &folder_a,
                &[],
                false,
                Some(root),
                Some(&folder_b),
                &with_own_schema,
            )
            .is_err()
        );
        assert!(
            validate_folder_move_compatibility(
                &folder_a,
                &[],
                true,
                Some(root),
                Some(root),
                &with_own_schema,
            )
            .is_ok()
        );

        let with_sub_schema = vec![FolderPropertySchemaRecord {
            folder_key: folder_a_sub.clone(),
            entries: vec![entry("Owner", PropertyType::User)],
            version: 2,
            updated_at: "2026-12-14T00:00:00Z".to_string(),
        }];
        assert!(
            validate_folder_move_compatibility(
                &folder_a,
                std::slice::from_ref(&folder_a_sub),
                false,
                Some(root),
                Some(&folder_b),
                &with_sub_schema,
            )
            .is_err()
        );

        let with_target_schema = vec![
            FolderPropertySchemaRecord {
                folder_key: root.to_string(),
                entries: vec![entry("Team", PropertyType::String)],
                version: 1,
                updated_at: "2026-12-14T00:00:00Z".to_string(),
            },
            FolderPropertySchemaRecord {
                folder_key: folder_b.clone(),
                entries: vec![entry("Status", PropertyType::Enum)],
                version: 2,
                updated_at: "2026-12-14T00:00:00Z".to_string(),
            },
        ];
        assert!(
            validate_folder_move_compatibility(
                &folder_a,
                &[],
                false,
                Some(root),
                Some(&folder_b),
                &with_target_schema,
            )
            .is_ok()
        );
        assert!(
            validate_folder_move_compatibility(
                &folder_a,
                &[],
                true,
                Some(root),
                Some(&folder_b),
                &with_target_schema,
            )
            .is_err()
        );
        assert!(
            validate_folder_move_compatibility(
                &folder_a,
                &[],
                true,
                Some(root),
                Some(&folder_c),
                &with_target_schema,
            )
            .is_ok()
        );
    }
}
