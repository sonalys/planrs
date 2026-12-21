use std::cmp::Ordering;

use chrono::{DateTime, Duration, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::DocumentId;

pub const MAX_COLLECTION_RULES: usize = 32;
pub const MAX_FILTER_PROPERTY_LEN: usize = 128;
pub const MAX_FILTER_VALUE_LEN: usize = 512;
pub const MAX_USER_FAVORITES: usize = 200;
pub const MAX_USER_VIEW_PREFERENCES: usize = 500;
pub const MAX_USER_PREF_KEY_LEN: usize = 128;

pub const INTERNAL_NON_CUSTOM_PROPERTY_KEYS: &[&str] = &[
    "content_type",
    "folder",
    "parent",
    "title",
    "source",
    "path",
    "width",
    "created_at",
    "updated_at",
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocumentSortBy {
    Manual,
    #[default]
    UpdatedAt,
    CreatedAt,
    Name,
}

impl DocumentSortBy {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::UpdatedAt => "updated_at",
            Self::CreatedAt => "created_at",
            Self::Name => "name",
        }
    }

    pub fn parse(raw: Option<&str>) -> Result<Self, &'static str> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None | Some("updated_at") => Ok(Self::UpdatedAt),
            Some("manual") => Ok(Self::Manual),
            Some("created_at") => Ok(Self::CreatedAt),
            Some("name") => Ok(Self::Name),
            Some(_) => Err("Invalid sortBy value"),
        }
    }

    #[must_use]
    pub const fn effective_indexed(self) -> Self {
        match self {
            Self::Manual => Self::UpdatedAt,
            other => other,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SortDirection {
    Asc,
    #[default]
    Desc,
}

impl SortDirection {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Asc => "asc",
            Self::Desc => "desc",
        }
    }

    pub fn parse(raw: Option<&str>, default_for: DocumentSortBy) -> Result<Self, &'static str> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None => Ok(match default_for {
                DocumentSortBy::Name => Self::Asc,
                DocumentSortBy::Manual | DocumentSortBy::UpdatedAt | DocumentSortBy::CreatedAt => {
                    Self::Desc
                }
            }),
            Some("asc") => Ok(Self::Asc),
            Some("desc") => Ok(Self::Desc),
            Some(_) => Err("Invalid sortDir value"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocumentGroupBy {
    #[default]
    None,
    CreatedAt,
    UpdatedAt,
    Name,
}

impl DocumentGroupBy {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::CreatedAt => "created_at",
            Self::UpdatedAt => "updated_at",
            Self::Name => "name",
        }
    }

    pub fn parse(raw: Option<&str>) -> Result<Self, &'static str> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None | Some("none") => Ok(Self::None),
            Some("created_at") => Ok(Self::CreatedAt),
            Some("updated_at") => Ok(Self::UpdatedAt),
            Some("name") => Ok(Self::Name),
            Some(_) => Err("Invalid groupBy value"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewMode {
    #[default]
    Table,
    Grid,
    Card,
}

impl ViewMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Table => "table",
            Self::Grid => "grid",
            Self::Card => "card",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, &'static str> {
        match raw.trim() {
            "table" => Ok(Self::Table),
            "grid" => Ok(Self::Grid),
            "card" => Ok(Self::Card),
            _ => Err("Invalid viewMode value"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CollectionMatchMode {
    #[default]
    All,
    Any,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CollectionFilterOperator {
    Equals,
    NotEquals,
    Contains,
    NotContains,
    Gt,
    Gte,
    Lt,
    Lte,
    Includes,
    NotIncludes,
    IsEmpty,
    IsNotEmpty,
    Exists,
    NotExists,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionFilterRule {
    #[serde(default)]
    pub id: String,
    pub property: String,
    #[serde(default)]
    pub property_type: Option<String>,
    pub operator: CollectionFilterOperator,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionFilterGroup {
    #[serde(default, rename = "match")]
    pub match_mode: CollectionMatchMode,
    #[serde(default)]
    pub rules: Vec<CollectionFilterRule>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refine: Vec<CollectionFilterRule>,
}

impl CollectionFilterGroup {
    pub fn parse_json(raw: &str) -> Result<Self, String> {
        let group: Self =
            serde_json::from_str(raw).map_err(|err| format!("Invalid collection filter: {err}"))?;
        group.validate()?;
        Ok(group)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.rules.len().saturating_add(self.refine.len()) > MAX_COLLECTION_RULES {
            return Err(format!(
                "Collection filter may contain at most {MAX_COLLECTION_RULES} rules"
            ));
        }
        for rule in self.rules.iter().chain(&self.refine) {
            let prop = rule.property.trim();
            if prop.is_empty() || prop.len() > MAX_FILTER_PROPERTY_LEN {
                return Err("Filter rule property name is invalid".to_string());
            }
            if let Some(val) = &rule.value
                && val.len() > MAX_FILTER_VALUE_LEN
            {
                return Err("Filter rule value is too long".to_string());
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueryOrdering {
    UpdatedAt(SortDirection),
    CreatedAt(SortDirection),
    Name(SortDirection),
    NameGroupThenName(SortDirection),
    NameGroupThenUpdatedAt(SortDirection),
    NameGroupThenCreatedAt(SortDirection),
}

impl QueryOrdering {
    #[must_use]
    pub const fn resolve(
        group_by: DocumentGroupBy,
        sort_by: DocumentSortBy,
        sort_dir: SortDirection,
    ) -> Self {
        let indexed_sort = sort_by.effective_indexed();
        match group_by {
            DocumentGroupBy::None => match indexed_sort {
                DocumentSortBy::UpdatedAt | DocumentSortBy::Manual => Self::UpdatedAt(sort_dir),
                DocumentSortBy::CreatedAt => Self::CreatedAt(sort_dir),
                DocumentSortBy::Name => Self::Name(sort_dir),
            },
            DocumentGroupBy::CreatedAt => {
                let dir = match indexed_sort {
                    DocumentSortBy::CreatedAt => sort_dir,
                    _ => SortDirection::Desc,
                };
                Self::CreatedAt(dir)
            }
            DocumentGroupBy::UpdatedAt => {
                let dir = match indexed_sort {
                    DocumentSortBy::UpdatedAt | DocumentSortBy::Manual => sort_dir,
                    _ => SortDirection::Desc,
                };
                Self::UpdatedAt(dir)
            }
            DocumentGroupBy::Name => match indexed_sort {
                DocumentSortBy::Name => Self::NameGroupThenName(sort_dir),
                DocumentSortBy::CreatedAt => Self::NameGroupThenCreatedAt(sort_dir),
                DocumentSortBy::UpdatedAt | DocumentSortBy::Manual => {
                    Self::NameGroupThenUpdatedAt(sort_dir)
                }
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DocumentQueryCursor {
    Timestamp {
        at: DateTime<Utc>,
        id: DocumentId,
    },
    Name {
        sort_name: String,
        id: DocumentId,
    },
    NameGroupName {
        group: String,
        sort_name: String,
        id: DocumentId,
    },
    NameGroupTimestamp {
        group: String,
        at: DateTime<Utc>,
        id: DocumentId,
    },
}

fn encode_hex(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(input.len() * 2);
    for &byte in input.as_bytes() {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex(input: &str) -> Option<String> {
    if !input.len().is_multiple_of(2) {
        return None;
    }
    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len() / 2);
    for &[hi_byte, lo_byte] in bytes.as_chunks::<2>().0 {
        let hi = (hi_byte as char).to_digit(16)?;
        let lo = (lo_byte as char).to_digit(16)?;
        decoded.push(u8::try_from((hi << 4) | lo).ok()?);
    }
    String::from_utf8(decoded).ok()
}

impl DocumentQueryCursor {
    #[must_use]
    pub fn format(&self) -> String {
        match self {
            Self::Timestamp { at, id } => {
                format!(
                    "ts|{}|{id}",
                    at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
                )
            }
            Self::Name { sort_name, id } => format!("nm|{}|{id}", encode_hex(sort_name)),
            Self::NameGroupName {
                group,
                sort_name,
                id,
            } => format!("gn|{group}|{}|{id}", encode_hex(sort_name)),
            Self::NameGroupTimestamp { group, at, id } => format!(
                "gt|{group}|{}|{id}",
                at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
            ),
        }
    }

    pub fn parse(raw: &str, ordering: QueryOrdering) -> Result<Self, &'static str> {
        if raw.len() > 2048 {
            return Err("Invalid document query cursor");
        }
        let valid_group = |g: &str| matches!(g.as_bytes(), [b'A'..=b'Z' | b'#']);
        let parts: Vec<&str> = raw.split('|').collect();
        match (ordering, parts.as_slice()) {
            (QueryOrdering::UpdatedAt(_) | QueryOrdering::CreatedAt(_), ["ts", ts_str, id_str]) => {
                let at = DateTime::parse_from_rfc3339(ts_str)
                    .map_err(|_| "Invalid document query cursor")?
                    .with_timezone(&Utc);
                let id = DocumentId::parse(id_str).map_err(|_| "Invalid document query cursor")?;
                Ok(Self::Timestamp { at, id })
            }
            (QueryOrdering::Name(_), ["nm", hex_name, id_str]) => {
                let sort_name = decode_hex(hex_name).ok_or("Invalid document query cursor")?;
                let id = DocumentId::parse(id_str).map_err(|_| "Invalid document query cursor")?;
                Ok(Self::Name { sort_name, id })
            }
            (QueryOrdering::NameGroupThenName(_), ["gn", group, hex_name, id_str])
                if valid_group(group) =>
            {
                let sort_name = decode_hex(hex_name).ok_or("Invalid document query cursor")?;
                let id = DocumentId::parse(id_str).map_err(|_| "Invalid document query cursor")?;
                Ok(Self::NameGroupName {
                    group: (*group).to_string(),
                    sort_name,
                    id,
                })
            }
            (
                QueryOrdering::NameGroupThenUpdatedAt(_) | QueryOrdering::NameGroupThenCreatedAt(_),
                ["gt", group, ts_str, id_str],
            ) if valid_group(group) => {
                let at = DateTime::parse_from_rfc3339(ts_str)
                    .map_err(|_| "Invalid document query cursor")?
                    .with_timezone(&Utc);
                let id = DocumentId::parse(id_str).map_err(|_| "Invalid document query cursor")?;
                Ok(Self::NameGroupTimestamp {
                    group: (*group).to_string(),
                    at,
                    id,
                })
            }
            _ => Err("Invalid document query cursor"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentQuery {
    pub folder: Option<String>,
    pub filter: Option<CollectionFilterGroup>,
    pub search: Option<String>,
    pub sort_by: DocumentSortBy,
    pub sort_dir: SortDirection,
    pub group_by: DocumentGroupBy,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[must_use]
pub fn clamp_query_limit(limit: Option<i32>) -> u32 {
    let raw = limit.unwrap_or(50).clamp(1, 200);
    u32::try_from(raw).unwrap_or(50)
}

const fn is_leading_emoji_char(ch: char) -> bool {
    let code = ch as u32;
    matches!(
        code,
        0x1F000..=0x1FAFF
            | 0x2600..=0x27BF
            | 0x2300..=0x23FF
            | 0x2B00..=0x2BFF
            | 0xFE0F
            | 0x200D
            | 0x20E3
    )
}

#[must_use]
pub fn normalize_sort_name(title: Option<&str>) -> String {
    let trimmed = title.map_or("", str::trim);
    if trimmed.is_empty() {
        return "untitled".to_string();
    }
    let mut rest = trimmed;
    loop {
        let next = rest.trim_start_matches(is_leading_emoji_char);
        if next.len() == rest.len() {
            break;
        }
        rest = next.trim_start();
    }
    let cleaned = rest.trim();
    if cleaned.is_empty() {
        trimmed.to_lowercase()
    } else {
        cleaned.to_lowercase()
    }
}

#[must_use]
pub fn document_name_group(sort_name: &str) -> String {
    match sort_name.as_bytes().first() {
        Some(byte) if byte.is_ascii_lowercase() => {
            char::from(byte.to_ascii_uppercase()).to_string()
        }
        _ => "#".to_string(),
    }
}

#[must_use]
pub fn cursor_for_document(
    ordering: QueryOrdering,
    id: DocumentId,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    title: Option<&str>,
) -> DocumentQueryCursor {
    match ordering {
        QueryOrdering::UpdatedAt(_) => DocumentQueryCursor::Timestamp { at: updated_at, id },
        QueryOrdering::CreatedAt(_) => DocumentQueryCursor::Timestamp { at: created_at, id },
        QueryOrdering::Name(_) => DocumentQueryCursor::Name {
            sort_name: normalize_sort_name(title),
            id,
        },
        QueryOrdering::NameGroupThenName(_) => {
            let sort_name = normalize_sort_name(title);
            let group = document_name_group(&sort_name);
            DocumentQueryCursor::NameGroupName {
                group,
                sort_name,
                id,
            }
        }
        QueryOrdering::NameGroupThenUpdatedAt(_) => {
            let sort_name = normalize_sort_name(title);
            let group = document_name_group(&sort_name);
            DocumentQueryCursor::NameGroupTimestamp {
                group,
                at: updated_at,
                id,
            }
        }
        QueryOrdering::NameGroupThenCreatedAt(_) => {
            let sort_name = normalize_sort_name(title);
            let group = document_name_group(&sort_name);
            DocumentQueryCursor::NameGroupTimestamp {
                group,
                at: created_at,
                id,
            }
        }
    }
}

#[must_use]
#[allow(clippy::too_many_arguments)]
pub fn compare_documents(
    ordering: QueryOrdering,
    left_id: DocumentId,
    left_created: DateTime<Utc>,
    left_updated: DateTime<Utc>,
    left_title: Option<&str>,
    right_id: DocumentId,
    right_created: DateTime<Utc>,
    right_updated: DateTime<Utc>,
    right_title: Option<&str>,
) -> Ordering {
    let apply_dir = |ord: Ordering, dir: SortDirection| match dir {
        SortDirection::Asc => ord,
        SortDirection::Desc => ord.reverse(),
    };
    match ordering {
        QueryOrdering::UpdatedAt(dir) => {
            apply_dir((left_updated, left_id).cmp(&(right_updated, right_id)), dir)
        }
        QueryOrdering::CreatedAt(dir) => {
            apply_dir((left_created, left_id).cmp(&(right_created, right_id)), dir)
        }
        QueryOrdering::Name(dir) => {
            let l = normalize_sort_name(left_title);
            let r = normalize_sort_name(right_title);
            apply_dir((l.as_bytes(), left_id).cmp(&(r.as_bytes(), right_id)), dir)
        }
        QueryOrdering::NameGroupThenName(dir) => {
            let l_name = normalize_sort_name(left_title);
            let r_name = normalize_sort_name(right_title);
            let l_grp = document_name_group(&l_name);
            let r_grp = document_name_group(&r_name);
            apply_dir(
                (l_grp.as_bytes(), l_name.as_bytes(), left_id).cmp(&(
                    r_grp.as_bytes(),
                    r_name.as_bytes(),
                    right_id,
                )),
                dir,
            )
        }
        QueryOrdering::NameGroupThenUpdatedAt(dir) => {
            let l_grp = document_name_group(&normalize_sort_name(left_title));
            let r_grp = document_name_group(&normalize_sort_name(right_title));
            l_grp.as_bytes().cmp(r_grp.as_bytes()).then_with(|| {
                apply_dir((left_updated, left_id).cmp(&(right_updated, right_id)), dir)
            })
        }
        QueryOrdering::NameGroupThenCreatedAt(dir) => {
            let l_grp = document_name_group(&normalize_sort_name(left_title));
            let r_grp = document_name_group(&normalize_sort_name(right_title));
            l_grp.as_bytes().cmp(r_grp.as_bytes()).then_with(|| {
                apply_dir((left_created, left_id).cmp(&(right_created, right_id)), dir)
            })
        }
    }
}

#[must_use]
pub fn is_after_cursor(
    ordering: QueryOrdering,
    cursor: &DocumentQueryCursor,
    id: DocumentId,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    title: Option<&str>,
) -> bool {
    match (ordering, cursor) {
        (QueryOrdering::UpdatedAt(dir), DocumentQueryCursor::Timestamp { at, id: cur_id }) => {
            let ord = (updated_at, id).cmp(&(*at, *cur_id));
            match dir {
                SortDirection::Asc => ord.is_gt(),
                SortDirection::Desc => ord.is_lt(),
            }
        }
        (QueryOrdering::CreatedAt(dir), DocumentQueryCursor::Timestamp { at, id: cur_id }) => {
            let ord = (created_at, id).cmp(&(*at, *cur_id));
            match dir {
                SortDirection::Asc => ord.is_gt(),
                SortDirection::Desc => ord.is_lt(),
            }
        }
        (
            QueryOrdering::Name(dir),
            DocumentQueryCursor::Name {
                sort_name,
                id: cur_id,
            },
        ) => {
            let name = normalize_sort_name(title);
            let ord = (name.as_bytes(), id).cmp(&(sort_name.as_bytes(), *cur_id));
            match dir {
                SortDirection::Asc => ord.is_gt(),
                SortDirection::Desc => ord.is_lt(),
            }
        }
        (
            QueryOrdering::NameGroupThenName(dir),
            DocumentQueryCursor::NameGroupName {
                group,
                sort_name,
                id: cur_id,
            },
        ) => {
            let name = normalize_sort_name(title);
            let doc_group = document_name_group(&name);
            let ord = (doc_group.as_bytes(), name.as_bytes(), id).cmp(&(
                group.as_bytes(),
                sort_name.as_bytes(),
                *cur_id,
            ));
            match dir {
                SortDirection::Asc => ord.is_gt(),
                SortDirection::Desc => ord.is_lt(),
            }
        }
        (
            QueryOrdering::NameGroupThenUpdatedAt(dir),
            DocumentQueryCursor::NameGroupTimestamp {
                group,
                at,
                id: cur_id,
            },
        ) => {
            let doc_group = document_name_group(&normalize_sort_name(title));
            match doc_group.as_bytes().cmp(group.as_bytes()) {
                Ordering::Greater => true,
                Ordering::Less => false,
                Ordering::Equal => {
                    let ord = (updated_at, id).cmp(&(*at, *cur_id));
                    match dir {
                        SortDirection::Asc => ord.is_gt(),
                        SortDirection::Desc => ord.is_lt(),
                    }
                }
            }
        }
        (
            QueryOrdering::NameGroupThenCreatedAt(dir),
            DocumentQueryCursor::NameGroupTimestamp {
                group,
                at,
                id: cur_id,
            },
        ) => {
            let doc_group = document_name_group(&normalize_sort_name(title));
            match doc_group.as_bytes().cmp(group.as_bytes()) {
                Ordering::Greater => true,
                Ordering::Less => false,
                Ordering::Equal => {
                    let ord = (created_at, id).cmp(&(*at, *cur_id));
                    match dir {
                        SortDirection::Asc => ord.is_gt(),
                        SortDirection::Desc => ord.is_lt(),
                    }
                }
            }
        }
        _ => false,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProjectedProperty {
    pub prop_type: String,
    pub text_val: Option<String>,
    pub num_val: Option<f64>,
    pub bool_val: Option<bool>,
    pub date_val: Option<String>,
    pub ref_val: Option<String>,
    pub list_vals: Option<Vec<String>>,
    pub is_empty: bool,
}

fn extract_list_item(item: &Value) -> Option<String> {
    let raw = match item {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        Value::Object(map) => map
            .get("$user")
            .and_then(Value::as_str)
            .or_else(|| map.get("$ref").and_then(Value::as_str))
            .or_else(|| map.get("href").and_then(Value::as_str))
            .map(str::to_string)
            .or_else(|| {
                let lat = map.get("lat")?;
                let lng = map.get("lng")?;
                Some(format!("{lat}, {lng}"))
            }),
        _ => None,
    }?;
    let trimmed = raw.trim().to_lowercase();
    (!trimmed.is_empty()).then_some(trimmed)
}

#[must_use]
pub fn project_property_value(raw_val: &Value) -> ProjectedProperty {
    let (prop_type, inner_val) = if let Some(obj) = raw_val.as_object()
        && let Some(kind) = obj.get("type").and_then(Value::as_str)
        && matches!(
            kind,
            "string"
                | "enum"
                | "url"
                | "reference"
                | "user"
                | "integer"
                | "float"
                | "boolean"
                | "date"
                | "list"
                | "dict"
                | "coordinates"
                | "color"
        ) {
        (kind, obj.get("value").unwrap_or(&Value::Null))
    } else {
        let inferred = match raw_val {
            Value::Number(_) => "float",
            Value::Bool(_) => "boolean",
            Value::Array(_) => "list",
            Value::Object(_) => "dict",
            _ => "string",
        };
        (inferred, raw_val)
    };

    let mut out = ProjectedProperty {
        prop_type: prop_type.to_string(),
        text_val: None,
        num_val: None,
        bool_val: None,
        date_val: None,
        ref_val: None,
        list_vals: None,
        is_empty: false,
    };

    if inner_val.is_null() {
        out.is_empty = true;
        return out;
    }

    match prop_type {
        "string" | "enum" => {
            let s = inner_val
                .as_str()
                .map_or_else(|| inner_val.to_string(), str::to_string);
            if s.trim().is_empty() {
                out.is_empty = true;
            } else {
                out.text_val = Some(s);
            }
        }
        "integer" | "float" => {
            let parsed = inner_val.as_f64().or_else(|| {
                inner_val
                    .as_str()
                    .and_then(|s| s.trim().parse::<f64>().ok())
            });
            if let Some(num) = parsed.filter(|n| n.is_finite()) {
                out.num_val = Some(num);
                out.text_val = Some(
                    inner_val
                        .as_str()
                        .map_or_else(|| inner_val.to_string(), |s| s.trim().to_string()),
                );
            } else {
                out.is_empty = true;
            }
        }
        "boolean" => {
            if let Some(b) = inner_val.as_bool() {
                out.bool_val = Some(b);
                out.text_val = Some(if b { "true" } else { "false" }.to_string());
            } else {
                out.is_empty = true;
            }
        }
        "date" => {
            if let Some(s) = inner_val.as_str() {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    out.is_empty = true;
                } else {
                    out.date_val = Some(trimmed.to_string());
                    out.text_val = Some(trimmed.to_string());
                }
            } else {
                out.is_empty = true;
            }
        }
        "color" => {
            if let Some(s) = inner_val.as_str() {
                let normalized = s.trim().to_lowercase();
                if normalized.is_empty() {
                    out.is_empty = true;
                } else {
                    out.ref_val = Some(normalized.clone());
                    out.text_val = Some(normalized);
                }
            } else {
                out.is_empty = true;
            }
        }
        "user" => {
            let id = inner_val
                .as_object()
                .and_then(|m| m.get("$user"))
                .and_then(Value::as_str)
                .map_or("", str::trim);
            out.is_empty = id.is_empty();
            if !id.is_empty() {
                out.ref_val = Some(id.to_string());
                out.text_val = Some(id.to_string());
            }
        }
        "reference" => {
            let id = inner_val
                .as_object()
                .and_then(|m| m.get("$ref"))
                .and_then(Value::as_str)
                .map_or("", str::trim);
            out.is_empty = id.is_empty();
            if !id.is_empty() {
                out.ref_val = Some(id.to_string());
                out.text_val = Some(id.to_string());
            }
        }
        "url" => {
            let href = inner_val
                .as_object()
                .and_then(|m| m.get("href"))
                .and_then(Value::as_str)
                .or_else(|| inner_val.as_str())
                .map_or("", str::trim);
            out.is_empty = href.is_empty();
            if !href.is_empty() {
                out.ref_val = Some(href.to_string());
                out.text_val = Some(href.to_string());
            }
        }
        "coordinates" => {
            if let Some(m) = inner_val.as_object()
                && let (Some(lat), Some(lng)) = (
                    m.get("lat")
                        .and_then(Value::as_f64)
                        .filter(|n| n.is_finite()),
                    m.get("lng")
                        .and_then(Value::as_f64)
                        .filter(|n| n.is_finite()),
                )
            {
                let lat_raw = m
                    .get("lat")
                    .map_or_else(|| lat.to_string(), Value::to_string);
                let lng_raw = m
                    .get("lng")
                    .map_or_else(|| lng.to_string(), Value::to_string);
                out.text_val = Some(format!("{lat_raw}, {lng_raw}"));
            } else {
                out.is_empty = true;
            }
        }
        "list" => {
            let items: Vec<String> = inner_val
                .as_array()
                .map_or_default(|arr| arr.iter().filter_map(extract_list_item).collect());
            out.is_empty = items.is_empty();
            if !items.is_empty() {
                out.list_vals = Some(items);
            }
        }
        "dict" => {
            out.is_empty = inner_val.as_object().is_none_or(serde_json::Map::is_empty);
        }
        _ => {
            out.is_empty = true;
        }
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimestampRuleTarget {
    DayRange {
        start: DateTime<Utc>,
        end_exclusive: DateTime<Utc>,
    },
    Exact(DateTime<Utc>),
}

#[must_use]
pub fn parse_timestamp_rule_bounds(raw: &str) -> Option<TimestampRuleTarget> {
    let trimmed = raw.trim();
    if let Ok(day) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        let start = Utc.from_utc_datetime(&day.and_hms_opt(0, 0, 0)?);
        let end_exclusive = start + Duration::days(1);
        return Some(TimestampRuleTarget::DayRange {
            start,
            end_exclusive,
        });
    }
    let dt = DateTime::parse_from_rfc3339(trimmed)
        .ok()?
        .with_timezone(&Utc);
    Some(TimestampRuleTarget::Exact(dt))
}

fn match_timestamp_rule(
    doc_ts: DateTime<Utc>,
    operator: CollectionFilterOperator,
    value: Option<&str>,
) -> bool {
    match operator {
        CollectionFilterOperator::Exists | CollectionFilterOperator::IsNotEmpty => true,
        CollectionFilterOperator::NotExists | CollectionFilterOperator::IsEmpty => false,
        _ => {
            let Some(target) = value.and_then(parse_timestamp_rule_bounds) else {
                return false;
            };
            match target {
                TimestampRuleTarget::DayRange {
                    start,
                    end_exclusive,
                } => match operator {
                    CollectionFilterOperator::Equals => doc_ts >= start && doc_ts < end_exclusive,
                    CollectionFilterOperator::NotEquals => {
                        doc_ts < start || doc_ts >= end_exclusive
                    }
                    CollectionFilterOperator::Gt => doc_ts >= end_exclusive,
                    CollectionFilterOperator::Gte => doc_ts >= start,
                    CollectionFilterOperator::Lt => doc_ts < start,
                    CollectionFilterOperator::Lte => doc_ts < end_exclusive,
                    _ => false,
                },
                TimestampRuleTarget::Exact(ts) => match operator {
                    CollectionFilterOperator::Equals => doc_ts == ts,
                    CollectionFilterOperator::NotEquals => doc_ts != ts,
                    CollectionFilterOperator::Gt => doc_ts > ts,
                    CollectionFilterOperator::Gte => doc_ts >= ts,
                    CollectionFilterOperator::Lt => doc_ts < ts,
                    CollectionFilterOperator::Lte => doc_ts <= ts,
                    _ => false,
                },
            }
        }
    }
}

fn match_title_rule(title: &str, operator: CollectionFilterOperator, value: Option<&str>) -> bool {
    let lower = title.to_lowercase();
    let trimmed_lower = title.trim().to_lowercase();
    let val_lower = value.map_or_default(|v| v.trim().to_lowercase());
    match operator {
        CollectionFilterOperator::Exists | CollectionFilterOperator::IsNotEmpty => {
            !title.trim().is_empty()
        }
        CollectionFilterOperator::NotExists | CollectionFilterOperator::IsEmpty => {
            title.trim().is_empty()
        }
        CollectionFilterOperator::Equals => trimmed_lower == val_lower,
        CollectionFilterOperator::NotEquals => trimmed_lower != val_lower,
        CollectionFilterOperator::Contains => !val_lower.is_empty() && lower.contains(&val_lower),
        CollectionFilterOperator::NotContains => {
            val_lower.is_empty() || !lower.contains(&val_lower)
        }
        _ => false,
    }
}

fn match_folder_rule(
    folder: &str,
    operator: CollectionFilterOperator,
    value: Option<&str>,
) -> bool {
    let expected = value.map_or("", str::trim).trim_matches('/');
    let actual = folder.trim().trim_matches('/');
    let in_subtree =
        !expected.is_empty() && (actual == expected || actual.starts_with(&format!("{expected}/")));
    match operator {
        CollectionFilterOperator::Exists | CollectionFilterOperator::IsNotEmpty => {
            !actual.is_empty()
        }
        CollectionFilterOperator::NotExists | CollectionFilterOperator::IsEmpty => {
            actual.is_empty()
        }
        CollectionFilterOperator::Equals => actual == expected,
        CollectionFilterOperator::NotEquals => actual != expected,
        CollectionFilterOperator::Contains | CollectionFilterOperator::Includes => in_subtree,
        CollectionFilterOperator::NotContains | CollectionFilterOperator::NotIncludes => {
            !in_subtree
        }
        _ => false,
    }
}

const NUMERIC_EQUALS_EPSILON: f64 = 1e-12;

fn custom_property_equals(prop: &ProjectedProperty, raw_value: &str) -> bool {
    let trimmed = raw_value.trim();
    let lower = trimmed.to_lowercase();
    if let Some(b) = prop.bool_val {
        if lower == "true" {
            return b;
        }
        if lower == "false" {
            return !b;
        }
        return false;
    }
    if let Some(n) = prop.num_val {
        if let Ok(expected_num) = trimmed.parse::<f64>()
            && expected_num.is_finite()
        {
            return (n - expected_num).abs() <= NUMERIC_EQUALS_EPSILON;
        }
        return false;
    }
    if let Some(d) = &prop.date_val
        && !d.is_empty()
    {
        return d == trimmed;
    }
    if let Some(r) = &prop.ref_val
        && !r.is_empty()
    {
        return r == trimmed || r.to_lowercase() == lower;
    }
    if let Some(t) = &prop.text_val {
        return t.trim().to_lowercase() == lower;
    }
    false
}

fn custom_property_contains(prop: &ProjectedProperty, lower: &str) -> bool {
    prop.text_val
        .as_deref()
        .is_some_and(|t| t.to_lowercase().contains(lower))
        || prop
            .list_vals
            .as_ref()
            .is_some_and(|items| items.iter().any(|item| item.contains(lower)))
}

fn custom_property_includes(prop: &ProjectedProperty, lower: &str) -> bool {
    prop.list_vals
        .as_ref()
        .is_some_and(|items| items.iter().any(|item| item == lower))
}

fn custom_property_compare(
    prop: &ProjectedProperty,
    operator: CollectionFilterOperator,
    trimmed: &str,
) -> bool {
    if let Some(n) = prop.num_val
        && let Ok(target) = trimmed.parse::<f64>()
        && target.is_finite()
    {
        return match operator {
            CollectionFilterOperator::Gt => n > target,
            CollectionFilterOperator::Gte => n >= target,
            CollectionFilterOperator::Lt => n < target,
            CollectionFilterOperator::Lte => n <= target,
            _ => false,
        };
    }
    if let Some(d) = prop.date_val.as_deref().filter(|s| !s.is_empty())
        && !trimmed.is_empty()
    {
        let ord = d.as_bytes().cmp(trimmed.as_bytes());
        return match operator {
            CollectionFilterOperator::Gt => ord.is_gt(),
            CollectionFilterOperator::Gte => ord.is_ge(),
            CollectionFilterOperator::Lt => ord.is_lt(),
            CollectionFilterOperator::Lte => ord.is_le(),
            _ => false,
        };
    }
    false
}

fn match_custom_property_rule(
    props: &[ProjectedProperty],
    operator: CollectionFilterOperator,
    value: Option<&str>,
) -> bool {
    let raw_value = value.unwrap_or("");
    let trimmed = raw_value.trim();
    let lower = trimmed.to_lowercase();

    match operator {
        CollectionFilterOperator::Exists => !props.is_empty(),
        CollectionFilterOperator::NotExists => props.is_empty(),
        CollectionFilterOperator::IsEmpty => !props.iter().any(|p| !p.is_empty),
        CollectionFilterOperator::IsNotEmpty => props.iter().any(|p| !p.is_empty),
        CollectionFilterOperator::Equals => {
            props.iter().any(|p| custom_property_equals(p, raw_value))
        }
        CollectionFilterOperator::NotEquals => {
            !props.iter().any(|p| custom_property_equals(p, raw_value))
        }
        CollectionFilterOperator::Contains => {
            !lower.is_empty() && props.iter().any(|p| custom_property_contains(p, &lower))
        }
        CollectionFilterOperator::NotContains => {
            lower.is_empty() || !props.iter().any(|p| custom_property_contains(p, &lower))
        }
        CollectionFilterOperator::Includes => {
            !lower.is_empty() && props.iter().any(|p| custom_property_includes(p, &lower))
        }
        CollectionFilterOperator::NotIncludes => {
            lower.is_empty() || !props.iter().any(|p| custom_property_includes(p, &lower))
        }
        CollectionFilterOperator::Gt
        | CollectionFilterOperator::Gte
        | CollectionFilterOperator::Lt
        | CollectionFilterOperator::Lte => props
            .iter()
            .any(|p| custom_property_compare(p, operator, trimmed)),
    }
}

fn match_optional_timestamp_rule(
    doc_ts: Option<DateTime<Utc>>,
    operator: CollectionFilterOperator,
    value: Option<&str>,
) -> bool {
    match doc_ts {
        Some(ts) => match_timestamp_rule(ts, operator, value),
        None => matches!(
            operator,
            CollectionFilterOperator::NotExists | CollectionFilterOperator::IsEmpty
        ),
    }
}

#[must_use]
pub fn match_collection_rule(
    properties: &Value,
    created_at: Option<DateTime<Utc>>,
    updated_at: Option<DateTime<Utc>>,
    deleted_at: Option<DateTime<Utc>>,
    title_override: Option<&str>,
    rule: &CollectionFilterRule,
) -> bool {
    let key_lower = rule.property.trim().to_lowercase();
    let val = rule.value.as_deref();
    let obj = properties.as_object();
    match key_lower.as_str() {
        "title" => {
            let title = title_override
                .or_else(|| obj.and_then(|map| map.get("title").and_then(Value::as_str)))
                .unwrap_or("");
            match_title_rule(title, rule.operator, val)
        }
        "folder" => {
            let folder = obj
                .and_then(|map| map.get("folder").and_then(Value::as_str))
                .unwrap_or("");
            match_folder_rule(folder, rule.operator, val)
        }
        "created_at" => match_optional_timestamp_rule(created_at, rule.operator, val),
        "updated_at" => match_optional_timestamp_rule(updated_at, rule.operator, val),
        "deleted_at" => match_optional_timestamp_rule(deleted_at, rule.operator, val),
        _ => {
            let projected: Vec<ProjectedProperty> = obj.map_or_default(|map| {
                map.iter()
                    .filter(|(k, _)| {
                        !INTERNAL_NON_CUSTOM_PROPERTY_KEYS.contains(&k.as_str())
                            && k.to_lowercase() == key_lower
                    })
                    .map(|(_, v)| project_property_value(v))
                    .collect()
            });
            match_custom_property_rule(&projected, rule.operator, val)
        }
    }
}

#[must_use]
pub fn match_raw_filter_rule(raw_value: Option<&Value>, rule: &CollectionFilterRule) -> bool {
    match raw_value {
        Some(value) => {
            let projected = [project_property_value(value)];
            match_custom_property_rule(&projected, rule.operator, rule.value.as_deref())
        }
        None => match_custom_property_rule(&[], rule.operator, rule.value.as_deref()),
    }
}

#[must_use]
pub fn matches_collection_filter(
    properties: &Value,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    group: &CollectionFilterGroup,
) -> bool {
    if group.rules.is_empty() || !properties.is_object() {
        return false;
    }

    let eval_rule = |rule: &CollectionFilterRule| -> bool {
        match_collection_rule(
            properties,
            Some(created_at),
            Some(updated_at),
            None,
            None,
            rule,
        )
    };

    let base_match = match group.match_mode {
        CollectionMatchMode::All => group.rules.iter().all(eval_rule),
        CollectionMatchMode::Any => group.rules.iter().any(eval_rule),
    };
    base_match && group.refine.iter().all(eval_rule)
}

#[must_use]
pub fn is_standalone_workspace_page(properties: &Value) -> bool {
    let Some(obj) = properties.as_object() else {
        return false;
    };
    if obj.get("content_type").and_then(Value::as_str) != Some("page") {
        return false;
    }
    if obj
        .get("parent")
        .and_then(Value::as_str)
        .is_some_and(|p| !p.is_empty())
    {
        return false;
    }
    obj.get("folder")
        .and_then(Value::as_str)
        .is_some_and(|f| !f.is_empty())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserFavoriteRecord {
    pub target_type: String,
    pub target_id: String,
    pub position: i32,
}

pub fn validate_favorites(items: Vec<(String, String)>) -> Result<Vec<UserFavoriteRecord>, String> {
    if items.len() > MAX_USER_FAVORITES {
        return Err(format!(
            "At most {MAX_USER_FAVORITES} favorites may be saved"
        ));
    }
    let mut seen = std::collections::HashSet::with_capacity(items.len());
    let mut normalized = Vec::with_capacity(items.len());
    for (target_type, target_id) in items {
        let kind = target_type.trim();
        if !matches!(kind, "document" | "folder" | "collection") {
            return Err("Invalid favorite targetType".to_string());
        }
        let id = target_id.trim();
        if id.is_empty() || id.len() > MAX_USER_PREF_KEY_LEN {
            return Err("Invalid favorite targetId".to_string());
        }
        let canonical_id = if kind == "document" {
            DocumentId::parse(id)
                .map_err(|_| "Invalid favorite document id".to_string())?
                .to_string()
        } else {
            id.to_string()
        };
        if !seen.insert((kind.to_string(), canonical_id.clone())) {
            continue;
        }
        let position = i32::try_from(normalized.len()).unwrap_or(i32::MAX);
        normalized.push(UserFavoriteRecord {
            target_type: kind.to_string(),
            target_id: canonical_id,
            position,
        });
    }
    Ok(normalized)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserViewPreferenceRecord {
    pub scope_key: String,
    pub view_mode: ViewMode,
    pub sort_by: DocumentSortBy,
    pub sort_dir: SortDirection,
    pub group_by: DocumentGroupBy,
}

impl UserViewPreferenceRecord {
    pub fn validate_parts(
        scope_key: &str,
        view_mode: &str,
        sort_by: &str,
        sort_dir: &str,
        group_by: &str,
    ) -> Result<Self, String> {
        let scope = scope_key.trim();
        if scope.is_empty() || scope.len() > MAX_USER_PREF_KEY_LEN {
            return Err("Invalid view preference scopeKey".to_string());
        }
        let view_mode = ViewMode::parse(view_mode).map_err(str::to_string)?;
        let sort_by = DocumentSortBy::parse(Some(sort_by)).map_err(str::to_string)?;
        let sort_dir = SortDirection::parse(Some(sort_dir), sort_by).map_err(str::to_string)?;
        let group_by = DocumentGroupBy::parse(Some(group_by)).map_err(str::to_string)?;
        Ok(Self {
            scope_key: scope.to_string(),
            view_mode,
            sort_by,
            sort_dir,
            group_by,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_sort_name_strips_leading_emojis_and_lowercases() {
        assert_eq!(normalize_sort_name(None), "untitled");
        assert_eq!(normalize_sort_name(Some("")), "untitled");
        assert_eq!(normalize_sort_name(Some("   ")), "untitled");
        assert_eq!(normalize_sort_name(Some("📄 Untitled")), "untitled");
        assert_eq!(normalize_sort_name(Some("🚀 Launch Plan")), "launch plan");
        assert_eq!(normalize_sort_name(Some("Alpha")), "alpha");
        assert_eq!(normalize_sort_name(Some("🔥")), "🔥");
        assert_eq!(document_name_group("alpha"), "A");
        assert_eq!(document_name_group("zeta"), "Z");
        assert_eq!(document_name_group("123 roadmap"), "#");
        assert_eq!(document_name_group("🔥"), "#");
    }

    #[test]
    fn cursor_round_trips_for_every_ordering() {
        let id = DocumentId::new();
        let now = Utc.with_ymd_and_hms(2026, 12, 13, 18, 0, 0).unwrap();
        for ordering in [
            QueryOrdering::UpdatedAt(SortDirection::Desc),
            QueryOrdering::CreatedAt(SortDirection::Asc),
            QueryOrdering::Name(SortDirection::Asc),
            QueryOrdering::NameGroupThenName(SortDirection::Asc),
            QueryOrdering::NameGroupThenUpdatedAt(SortDirection::Desc),
            QueryOrdering::NameGroupThenCreatedAt(SortDirection::Asc),
        ] {
            let cursor = cursor_for_document(ordering, id, now, now, Some("🚀 Launch Plan"));
            let encoded = cursor.format();
            let decoded = DocumentQueryCursor::parse(&encoded, ordering).unwrap();
            assert_eq!(decoded, cursor);
        }
    }

    #[test]
    fn collection_filter_evaluates_typed_properties_and_empty_rules() {
        let now = Utc.with_ymd_and_hms(2026, 12, 13, 12, 0, 0).unwrap();
        let props = json!({
            "content_type": "page",
            "folder": "workspace/0190a000-0000-7000-8000-000000000001",
            "title": "🚀 Launch Spec",
            "Status": { "type": "string", "value": "In Progress" },
            "Priority": { "type": "integer", "value": 2 },
            "Done": { "type": "boolean", "value": false },
            "Due": { "type": "date", "value": "2026-12-20" },
            "Tags": { "type": "list", "item_type": "string", "value": ["Backend", "Q4"] },
            "Owner": { "type": "user", "value": { "$user": "0190a000-0000-7000-8000-000000000099" } }
        });

        assert!(!matches_collection_filter(
            &props,
            now,
            now,
            &CollectionFilterGroup::default()
        ));

        let group = CollectionFilterGroup {
            match_mode: CollectionMatchMode::All,
            rules: vec![
                CollectionFilterRule {
                    id: "1".into(),
                    property: "status".into(),
                    property_type: Some("string".into()),
                    operator: CollectionFilterOperator::Equals,
                    value: Some("in progress".into()),
                },
                CollectionFilterRule {
                    id: "2".into(),
                    property: "Priority".into(),
                    property_type: Some("integer".into()),
                    operator: CollectionFilterOperator::Lte,
                    value: Some("2".into()),
                },
                CollectionFilterRule {
                    id: "3".into(),
                    property: "Done".into(),
                    property_type: Some("boolean".into()),
                    operator: CollectionFilterOperator::Equals,
                    value: Some("false".into()),
                },
                CollectionFilterRule {
                    id: "4".into(),
                    property: "Tags".into(),
                    property_type: Some("list".into()),
                    operator: CollectionFilterOperator::Includes,
                    value: Some("q4".into()),
                },
                CollectionFilterRule {
                    id: "5".into(),
                    property: "Due".into(),
                    property_type: Some("date".into()),
                    operator: CollectionFilterOperator::Gte,
                    value: Some("2026-12-15".into()),
                },
                CollectionFilterRule {
                    id: "6".into(),
                    property: "folder".into(),
                    property_type: Some("folder".into()),
                    operator: CollectionFilterOperator::Contains,
                    value: Some("workspace".into()),
                },
            ],
            refine: Vec::new(),
        };
        assert!(matches_collection_filter(&props, now, now, &group));

        let any_with_refine_hit = CollectionFilterGroup {
            match_mode: CollectionMatchMode::Any,
            rules: vec![
                CollectionFilterRule {
                    id: "a1".into(),
                    property: "status".into(),
                    property_type: None,
                    operator: CollectionFilterOperator::Equals,
                    value: Some("archived".into()),
                },
                CollectionFilterRule {
                    id: "a2".into(),
                    property: "Priority".into(),
                    property_type: None,
                    operator: CollectionFilterOperator::Equals,
                    value: Some("2".into()),
                },
            ],
            refine: vec![CollectionFilterRule {
                id: "rf1".into(),
                property: "title".into(),
                property_type: None,
                operator: CollectionFilterOperator::Contains,
                value: Some("launch".into()),
            }],
        };
        assert!(matches_collection_filter(
            &props,
            now,
            now,
            &any_with_refine_hit
        ));
        let mut any_with_refine_miss = any_with_refine_hit;
        any_with_refine_miss.refine[0].value = Some("billing".into());
        assert!(!matches_collection_filter(
            &props,
            now,
            now,
            &any_with_refine_miss
        ));

        let exact_ts = "2026-12-13T12:00:00Z";
        for (op, expected) in [
            (CollectionFilterOperator::Equals, true),
            (CollectionFilterOperator::NotEquals, false),
            (CollectionFilterOperator::Gte, true),
            (CollectionFilterOperator::Lte, true),
            (CollectionFilterOperator::Gt, false),
            (CollectionFilterOperator::Lt, false),
        ] {
            let g = CollectionFilterGroup {
                match_mode: CollectionMatchMode::All,
                rules: vec![CollectionFilterRule {
                    id: "ts".into(),
                    property: "created_at".into(),
                    property_type: None,
                    operator: op,
                    value: Some(exact_ts.into()),
                }],
                refine: Vec::new(),
            };
            assert_eq!(matches_collection_filter(&props, now, now, &g), expected);
        }

        let colliding = json!({
            "content_type": "page",
            "folder": "workspace/f1",
            "title": "Colliding",
            "Status": { "type": "string", "value": "" },
            "status": { "type": "string", "value": "Active" },
            "BadCoords": { "type": "coordinates", "value": { "lat": null, "lng": null } },
            "Huge": { "type": "float", "value": "1e400" }
        });
        assert!(matches_collection_filter(
            &colliding,
            now,
            now,
            &CollectionFilterGroup {
                match_mode: CollectionMatchMode::All,
                rules: vec![
                    CollectionFilterRule {
                        id: "c1".into(),
                        property: "Status".into(),
                        property_type: None,
                        operator: CollectionFilterOperator::Equals,
                        value: Some("active".into()),
                    },
                    CollectionFilterRule {
                        id: "c2".into(),
                        property: "BadCoords".into(),
                        property_type: None,
                        operator: CollectionFilterOperator::IsEmpty,
                        value: None,
                    },
                    CollectionFilterRule {
                        id: "c3".into(),
                        property: "Huge".into(),
                        property_type: None,
                        operator: CollectionFilterOperator::IsEmpty,
                        value: None,
                    },
                ],
                refine: Vec::new(),
            }
        ));

        let huge_cursor = format!("nm|{}|{}", "61".repeat(1200), DocumentId::new());
        assert!(
            DocumentQueryCursor::parse(&huge_cursor, QueryOrdering::Name(SortDirection::Asc))
                .is_err()
        );
        assert!(
            DocumentQueryCursor::parse(
                &format!("gn|!|61|{}", DocumentId::new()),
                QueryOrdering::NameGroupThenName(SortDirection::Asc),
            )
            .is_err()
        );
    }

    #[test]
    fn matches_single_rules_with_deleted_at_title_override_and_raw_values() {
        let now = Utc::now();
        let props = json!({
            "title": "Stored Title",
            "Status": { "type": "string", "value": "Done" }
        });
        let title_rule = CollectionFilterRule {
            id: String::new(),
            property: "title".into(),
            property_type: None,
            operator: CollectionFilterOperator::Contains,
            value: Some("override".into()),
        };
        assert!(!match_collection_rule(
            &props,
            Some(now),
            Some(now),
            None,
            None,
            &title_rule
        ));
        assert!(match_collection_rule(
            &props,
            Some(now),
            Some(now),
            None,
            Some("My Override Heading"),
            &title_rule
        ));

        let deleted_exists = CollectionFilterRule {
            id: String::new(),
            property: "deleted_at".into(),
            property_type: None,
            operator: CollectionFilterOperator::Exists,
            value: None,
        };
        assert!(!match_collection_rule(
            &props,
            Some(now),
            Some(now),
            None,
            None,
            &deleted_exists
        ));
        assert!(match_collection_rule(
            &props,
            Some(now),
            Some(now),
            Some(now),
            None,
            &deleted_exists
        ));

        let raw_num = json!({ "type": "integer", "value": 42 });
        let gte_rule = CollectionFilterRule {
            id: String::new(),
            property: "col".into(),
            property_type: None,
            operator: CollectionFilterOperator::Gte,
            value: Some("40".into()),
        };
        assert!(match_raw_filter_rule(Some(&raw_num), &gte_rule));
        assert!(!match_raw_filter_rule(None, &gte_rule));
    }
}
