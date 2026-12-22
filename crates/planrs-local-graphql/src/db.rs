use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::ops::Bound;

use chrono::{DateTime, SecondsFormat, Utc};
use planrs_api::search::{DocumentSearchScorer, SEARCH_DOC_MARKER_PREFIX, SearchTagKind};
use planrs_api::{
    BlobKindFilter, CollectionFilterGroup, DEFAULT_SNIPPET_MAX_CHARS, DocumentGroupBy, DocumentId,
    DocumentQueryCursor, DocumentSortBy, DocumentWidth, FolderPropertySchemaRecord,
    MAX_USER_VIEW_PREFERENCES, ObjectId, ParsedSearchQuery, PropertySchemaEntry, QueryOrdering,
    SearchableDocument, SearchableUser, SortDirection, SubjectId, UserId, UserViewPreferenceRecord,
    clamp_blob_limit, clamp_document_search_limit, clamp_query_limit, compare_documents,
    cursor_for_document, expand_search_query_tags, extract_search_snippet_resolved,
    format_blob_cursor, is_after_cursor, matches_blob_search, matches_collection_filter,
    parse_blob_cursor, parse_blob_kind, parse_blob_search_tokens, parse_document_search_query,
    resolve_folder_property_schema, validate_favorites,
};
use planrs_auth::{
    AccessControl, AccessRelation as AuthAccessRelation, BLOB_CONTENT_TYPE, DocumentMeta,
    MAX_BLOB_REFERRERS, WORKSPACE_FOLDER, parent_folder_key, resolve_inherited_relations,
    valid_folder_key,
};
use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeSeq;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;
use serde_json::{Value as JsonValue, json};

use crate::property_index::{DocTimestamps, FilterPlan, LocalPropertyIndex};
use crate::search_index::{CandidateKind, LocalSearchIndex};
use crate::{
    AccessRelation, DirectoryUser, DirectoryUserInput, Document, DocumentActivity,
    DocumentAutomationStatus, DocumentInput, DocumentPage, DocumentSearchHit, FolderPropertySchema,
    FolderPropertySchemaInput, GroupSummary, GroupSummaryInput, LocalUploadedBlobMeta,
    PluginCatalog, RelationInput, ResolvedFolderPropertySchema, SNAPSHOT_VERSION, SearchChunkInput,
    ThemeCatalog, UploadedBlob, UploadedBlobInput, UploadedBlobPage, UserActivityPage,
    UserAppearance, UserFavorite, UserFavoriteInput, UserViewPreference, UserViewPreferenceInput,
};

pub(crate) fn normalize_folder_key(key: &str) -> Option<String> {
    valid_folder_key(key)
}

fn is_canonical_lowercase_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36
        || bytes[8] != b'-'
        || bytes[13] != b'-'
        || bytes[18] != b'-'
        || bytes[23] != b'-'
    {
        return false;
    }
    for (idx, &byte) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            continue;
        }
        if !matches!(byte, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

fn canonical_document_id(id: &str) -> String {
    if is_canonical_lowercase_uuid(id) {
        return id.to_owned();
    }
    DocumentId::parse(id).map_or_else(|_| id.to_string(), |parsed| parsed.to_string())
}

fn default_user_appearance() -> UserAppearance {
    UserAppearance {
        theme_selection: "default".to_string(),
        theme_installation_id: None,
        theme_options_json: "{}".to_string(),
        custom_theme_json: None,
    }
}

fn default_theme_catalog() -> ThemeCatalog {
    ThemeCatalog {
        workspace_default_id: None,
        themes_json: "[]".to_string(),
    }
}

fn default_plugin_catalog() -> PluginCatalog {
    PluginCatalog {
        plugins_json: "[]".to_string(),
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
enum PropField {
    #[default]
    None,
    Slice(u32, u32),
    Owned(String),
}

impl PropField {
    fn as_str<'a>(&'a self, props: &'a str) -> Option<&'a str> {
        match self {
            Self::None => None,
            Self::Slice(start, end) => props.get(*start as usize..*end as usize),
            Self::Owned(value) => Some(value.as_str()),
        }
    }
}

#[derive(Default)]
struct RawExtractedFields<'de> {
    content_type: Option<&'de RawValue>,
    folder: Option<&'de RawValue>,
    parent: Option<&'de RawValue>,
    title: Option<&'de RawValue>,
    width: Option<&'de RawValue>,
    referrers: Option<&'de RawValue>,
}

impl<'de> Deserialize<'de> for RawExtractedFields<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct DocFieldsVisitor;

        impl<'de> Visitor<'de> for DocFieldsVisitor {
            type Value = RawExtractedFields<'de>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = RawExtractedFields::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "content_type" => {
                            fields.content_type = Some(map.next_value::<&'de RawValue>()?);
                        }
                        "folder" => {
                            fields.folder = Some(map.next_value::<&'de RawValue>()?);
                        }
                        "parent" => {
                            fields.parent = Some(map.next_value::<&'de RawValue>()?);
                        }
                        "title" => {
                            fields.title = Some(map.next_value::<&'de RawValue>()?);
                        }
                        "width" => {
                            fields.width = Some(map.next_value::<&'de RawValue>()?);
                        }
                        "referrers" => {
                            fields.referrers = Some(map.next_value::<&'de RawValue>()?);
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(fields)
            }
        }

        deserializer.deserialize_map(DocFieldsVisitor)
    }
}

struct ExtractedDocFields {
    content_type: PropField,
    folder: PropField,
    parent: PropField,
    title: PropField,
    width: PropField,
    referrers: Vec<DocumentId>,
}

impl Default for ExtractedDocFields {
    fn default() -> Self {
        Self {
            content_type: PropField::None,
            folder: PropField::None,
            parent: PropField::None,
            title: PropField::None,
            width: PropField::None,
            referrers: Vec::new(),
        }
    }
}

fn raw_to_prop_field(props: &str, raw: Option<&RawValue>) -> PropField {
    let Some(raw) = raw else {
        return PropField::None;
    };
    let s = raw.get();
    if s.len() >= 2 && s.as_bytes()[0] == b'"' && s.as_bytes()[s.len() - 1] == b'"' {
        let inner = &s[1..s.len() - 1];
        if !inner.as_bytes().contains(&b'\\') {
            let base = props.as_ptr() as usize;
            let ptr = inner.as_ptr() as usize;
            if ptr >= base && ptr + inner.len() <= base + props.len() {
                let start = ptr - base;
                let end = start + inner.len();
                if let (Ok(start), Ok(end)) = (u32::try_from(start), u32::try_from(end)) {
                    return PropField::Slice(start, end);
                }
            }
            return PropField::Owned(inner.to_owned());
        }
        if let Ok(unescaped) = serde_json::from_str::<String>(s) {
            return PropField::Owned(unescaped);
        }
    }
    PropField::None
}

fn parse_raw_referrers(raw: &RawValue) -> Vec<DocumentId> {
    let Ok(items) = serde_json::from_str::<Vec<&RawValue>>(raw.get()) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let s = item.get();
        if s.len() < 2 || s.as_bytes()[0] != b'"' || s.as_bytes()[s.len() - 1] != b'"' {
            continue;
        }
        let inner = &s[1..s.len() - 1];
        if !inner.as_bytes().contains(&b'\\') {
            if let Ok(id) = DocumentId::parse(inner) {
                out.push(id);
            }
        } else if let Ok(unescaped) = serde_json::from_str::<String>(s)
            && let Ok(id) = DocumentId::parse(&unescaped)
        {
            out.push(id);
        }
    }
    out
}

fn extract_document_fields(properties: &str) -> (ExtractedDocFields, bool) {
    match serde_json::from_str::<RawExtractedFields<'_>>(properties) {
        Ok(raw) => {
            let content_type = raw_to_prop_field(properties, raw.content_type);
            let folder = raw_to_prop_field(properties, raw.folder);
            let parent = raw_to_prop_field(properties, raw.parent);
            let title = raw_to_prop_field(properties, raw.title);
            let width = raw_to_prop_field(properties, raw.width);
            let referrers = if content_type.as_str(properties) == Some(BLOB_CONTENT_TYPE)
                && let Some(raw_ref) = raw.referrers
            {
                parse_raw_referrers(raw_ref)
            } else {
                Vec::new()
            };
            (
                ExtractedDocFields {
                    content_type,
                    folder,
                    parent,
                    title,
                    width,
                    referrers,
                },
                true,
            )
        }
        Err(_) => (ExtractedDocFields::default(), false),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredDocument {
    id: String,
    parsed_id: Option<DocumentId>,
    canonical_id_override: Option<String>,
    created_at: String,
    created_at_secs: i64,
    created_at_nanos: u32,
    updated_at: String,
    updated_at_secs: i64,
    updated_at_nanos: u32,
    deleted_at: Option<String>,
    deleted_by: Option<String>,
    properties: String,
    properties_valid_object: bool,
    content_type: PropField,
    folder: PropField,
    parent: PropField,
    title: PropField,
    width: PropField,
    referrers: Vec<DocumentId>,
    is_standalone_page: bool,
}

impl StoredDocument {
    fn from_input(input: DocumentInput) -> Self {
        let parsed_id = DocumentId::parse(&input.id).ok();
        let canonical_id_override = parsed_id.and_then(|id| {
            if is_canonical_lowercase_uuid(&input.id) {
                None
            } else {
                let formatted = id.to_string();
                (formatted != input.id).then_some(formatted)
            }
        });
        let created_dt = parse_timestamp(&input.created_at);
        let updated_dt = parse_timestamp(&input.updated_at);
        let (fields, properties_valid_object) = extract_document_fields(&input.properties);
        let is_standalone_page = fields.content_type.as_str(&input.properties) == Some("page")
            && fields
                .parent
                .as_str(&input.properties)
                .is_none_or(str::is_empty)
            && fields
                .folder
                .as_str(&input.properties)
                .is_some_and(|f| !f.is_empty());
        Self {
            id: input.id,
            parsed_id,
            canonical_id_override,
            created_at: input.created_at,
            created_at_secs: created_dt.timestamp(),
            created_at_nanos: created_dt.timestamp_subsec_nanos(),
            updated_at: input.updated_at,
            updated_at_secs: updated_dt.timestamp(),
            updated_at_nanos: updated_dt.timestamp_subsec_nanos(),
            deleted_at: input.deleted_at,
            deleted_by: input.deleted_by,
            properties: input.properties,
            properties_valid_object,
            content_type: fields.content_type,
            folder: fields.folder,
            parent: fields.parent,
            title: fields.title,
            width: fields.width,
            referrers: fields.referrers,
            is_standalone_page,
        }
    }

    fn canonical_id(&self) -> &str {
        self.canonical_id_override.as_deref().unwrap_or(&self.id)
    }

    fn content_type(&self) -> Option<&str> {
        self.content_type.as_str(&self.properties)
    }

    fn folder(&self) -> Option<&str> {
        self.folder.as_str(&self.properties)
    }

    fn parent(&self) -> Option<&str> {
        self.parent.as_str(&self.properties)
    }

    fn title(&self) -> Option<&str> {
        self.title.as_str(&self.properties)
    }

    fn width(&self) -> Option<&str> {
        self.width.as_str(&self.properties)
    }

    fn created_at_dt(&self) -> DateTime<Utc> {
        DateTime::from_timestamp(self.created_at_secs, self.created_at_nanos)
            .unwrap_or(DateTime::<Utc>::UNIX_EPOCH)
    }

    fn updated_at_dt(&self) -> DateTime<Utc> {
        DateTime::from_timestamp(self.updated_at_secs, self.updated_at_nanos)
            .unwrap_or(DateTime::<Utc>::UNIX_EPOCH)
    }

    fn access_meta_eq(&self, other: &Self) -> bool {
        self.deleted_at.is_some() == other.deleted_at.is_some()
            && self.content_type() == other.content_type()
            && self.folder() == other.folder()
            && self.parent() == other.parent()
            && self.referrers == other.referrers
    }

    fn to_document(&self) -> Document {
        Document {
            id: self.id.clone(),
            created_at: self.created_at.clone(),
            updated_at: self.updated_at.clone(),
            deleted_at: self.deleted_at.clone(),
            deleted_by: self.deleted_by.clone(),
            properties: self.properties.clone(),
            title: self.title().map(str::to_owned),
            content_type: self.content_type().map(str::to_owned),
            folder: self.folder().map(str::to_owned),
            parent: self.parent().map(str::to_owned),
            width: self.width().map(str::to_owned),
        }
    }

    fn to_document_meta(&self, id: DocumentId) -> DocumentMeta {
        DocumentMeta {
            id,
            content_type: self.content_type().unwrap_or_default().to_owned(),
            folder: self.folder().map(str::to_owned),
            parent: self.parent().map(str::to_owned),
            referrers: self.referrers.clone(),
        }
    }
}

mod stored_documents_serde {
    use super::{
        BTreeMap, Deserializer, SeqAccess, SerializeSeq, Serializer, StoredDocument, Visitor, fmt,
    };

    pub(super) fn serialize<S: Serializer>(
        map: &BTreeMap<String, StoredDocument>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(map.len()))?;
        for doc in map.values() {
            seq.serialize_element(doc)?;
        }
        seq.end()
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<BTreeMap<String, StoredDocument>, D::Error> {
        struct DocsVisitor;

        impl<'de> Visitor<'de> for DocsVisitor {
            type Value = BTreeMap<String, StoredDocument>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a sequence of stored documents")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut map = BTreeMap::new();
                while let Some(doc) = seq.next_element::<StoredDocument>()? {
                    map.insert(doc.id.clone(), doc);
                }
                Ok(map)
            }
        }

        deserializer.deserialize_seq(DocsVisitor)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredUploadedBlob {
    id: String,
    owner_id: Option<String>,
    name: Option<String>,
    media_type: String,
    size: i32,
    sha256: String,
    created_at: String,
    width: Option<i32>,
    height: Option<i32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredUser {
    id: String,
    username: String,
    groups: Vec<String>,
    first_name: Option<String>,
    last_name: Option<String>,
    avatar_url: Option<String>,
    #[serde(default)]
    deleted_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredFavorite {
    target_type: String,
    target_id: String,
    position: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredViewPreference {
    scope_key: String,
    view_mode: String,
    sort_by: String,
    sort_dir: String,
    group_by: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredFolderPropertySchema {
    folder_key: String,
    entries_json: String,
    version: u64,
    updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredSearchDoc {
    title_text: String,
    offline_available: bool,
    chunks: BTreeMap<String, String>,
}

#[derive(Serialize)]
struct BorrowedSearchDoc<'a> {
    title_text: &'a str,
    offline_available: bool,
    chunks: BTreeMap<&'a str, &'a str>,
}

#[derive(Default, Serialize, Deserialize)]
struct LocalStore {
    #[serde(with = "stored_documents_serde")]
    documents: BTreeMap<String, StoredDocument>,
    relations: BTreeMap<(String, String, String), String>,
    uploaded_blobs: BTreeMap<String, StoredUploadedBlob>,
    users: BTreeMap<String, StoredUser>,
    groups: BTreeMap<String, bool>,
    theme_catalog: Option<ThemeCatalog>,
    my_appearance: Option<UserAppearance>,
    plugin_catalog: Option<PluginCatalog>,
    document_automations: BTreeMap<String, Vec<DocumentAutomationStatus>>,
    document_activities: BTreeMap<String, DocumentActivity>,
    user_activity_pages: BTreeMap<(String, String), UserActivityPage>,
    user_document_pages: BTreeMap<(String, String), DocumentPage>,
    user_favorites: Vec<StoredFavorite>,
    user_view_preferences: BTreeMap<String, StoredViewPreference>,
    folder_property_schemas: BTreeMap<String, StoredFolderPropertySchema>,
    search_docs: BTreeMap<String, StoredSearchDoc>,
}

#[derive(Serialize)]
struct LocalStoreRef<'a> {
    #[serde(serialize_with = "stored_documents_serde::serialize")]
    documents: &'a BTreeMap<String, StoredDocument>,
    relations: &'a BTreeMap<(String, String, String), String>,
    uploaded_blobs: &'a BTreeMap<String, StoredUploadedBlob>,
    users: &'a BTreeMap<String, StoredUser>,
    groups: &'a BTreeMap<String, bool>,
    theme_catalog: &'a Option<ThemeCatalog>,
    my_appearance: &'a Option<UserAppearance>,
    plugin_catalog: &'a Option<PluginCatalog>,
    document_automations: &'a BTreeMap<String, Vec<DocumentAutomationStatus>>,
    document_activities: &'a BTreeMap<String, DocumentActivity>,
    user_activity_pages: &'a BTreeMap<(String, String), UserActivityPage>,
    user_document_pages: &'a BTreeMap<(String, String), DocumentPage>,
    user_favorites: &'a [StoredFavorite],
    user_view_preferences: &'a BTreeMap<String, StoredViewPreference>,
    folder_property_schemas: &'a BTreeMap<String, StoredFolderPropertySchema>,
    search_docs: BTreeMap<&'a str, BorrowedSearchDoc<'a>>,
}

fn valid_dimension(value: i32) -> Option<i32> {
    (1..=100_000).contains(&value).then_some(value)
}

fn parse_2_digits(bytes: &[u8], offset: usize) -> Option<u32> {
    let d0 = bytes[offset].wrapping_sub(b'0');
    let d1 = bytes[offset + 1].wrapping_sub(b'0');
    (d0 < 10 && d1 < 10).then_some(u32::from(d0) * 10 + u32::from(d1))
}

fn parse_4_digits(bytes: &[u8], offset: usize) -> Option<i32> {
    let hi = parse_2_digits(bytes, offset)?;
    let lo = parse_2_digits(bytes, offset + 2)?;
    Some((hi * 100 + lo).cast_signed())
}

fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn parse_rfc3339_utc_fast(iso: &str) -> Option<DateTime<Utc>> {
    let b = iso.as_bytes();
    if b.len() < 20 || b[b.len() - 1] != b'Z' {
        return None;
    }
    if b[4] != b'-'
        || b[7] != b'-'
        || (b[10] != b'T' && b[10] != b't')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year = parse_4_digits(b, 0)?;
    let month = parse_2_digits(b, 5)?;
    let day = parse_2_digits(b, 8)?;
    if month == 0 || month > 12 || day == 0 || day > days_in_month(year, month) {
        return None;
    }
    let hour = parse_2_digits(b, 11)?;
    let minute = parse_2_digits(b, 14)?;
    let second = parse_2_digits(b, 17)?;
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let nanos = if b.len() == 20 {
        0u32
    } else {
        if b[19] != b'.' || b.len() == 21 {
            return None;
        }
        let frac = &b[20..b.len() - 1];
        if frac.len() > 9 {
            return None;
        }
        let mut value = 0u32;
        let mut scale = 100_000_000u32;
        for &ch in frac {
            let digit = ch.wrapping_sub(b'0');
            if digit >= 10 {
                return None;
            }
            value += u32::from(digit) * scale;
            scale /= 10;
        }
        value
    };
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + i64::from(hour) * 3_600 + i64::from(minute) * 60 + i64::from(second);
    DateTime::from_timestamp(secs, nanos)
}

fn parse_timestamp_strict(iso: &str) -> Option<DateTime<Utc>> {
    if let Some(dt) = parse_rfc3339_utc_fast(iso) {
        return Some(dt);
    }
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn parse_timestamp(iso: &str) -> DateTime<Utc> {
    parse_timestamp_strict(iso).unwrap_or(DateTime::<Utc>::UNIX_EPOCH)
}

fn normalize_owner(owner: Option<&str>) -> Option<&str> {
    owner.filter(|value| !value.is_empty())
}

fn is_image_media_type(media_type: &str) -> bool {
    media_type.to_ascii_lowercase().starts_with("image/")
}

fn push_json_str(out: &mut String, value: &str) {
    if !value.bytes().any(|b| b < 0x20 || b == b'"' || b == b'\\') {
        out.push('"');
        out.push_str(value);
        out.push('"');
    } else if let Ok(escaped) = serde_json::to_string(value) {
        out.push_str(&escaped);
    } else {
        out.push_str("\"\"");
    }
}

fn push_raw_json_or(out: &mut String, raw: &str, fallback: &str) {
    if serde_json::from_str::<&RawValue>(raw).is_ok() {
        out.push_str(raw);
    } else {
        out.push_str(fallback);
    }
}

fn write_document_summary_json(out: &mut String, stored: &StoredDocument) {
    out.push_str(r#"{"id":"#);
    push_json_str(out, &stored.id);
    out.push_str(r#","created_at":"#);
    push_json_str(out, &stored.created_at);
    out.push_str(r#","updated_at":"#);
    push_json_str(out, &stored.updated_at);
    out.push_str(r#","deleted_at":"#);
    match &stored.deleted_at {
        Some(value) => push_json_str(out, value),
        None => out.push_str("null"),
    }
    out.push_str(r#","deleted_by":"#);
    match &stored.deleted_by {
        Some(value) => push_json_str(out, value),
        None => out.push_str("null"),
    }
    out.push_str(r#","properties":"#);
    if stored.properties_valid_object {
        out.push_str(&stored.properties);
    } else {
        out.push_str("{}");
    }
    out.push('}');
}

fn document_matches(stored: &StoredDocument, filter: &BTreeMap<String, String>) -> bool {
    if filter.is_empty() {
        return true;
    }
    let mut needs_json = false;
    for (key, expected) in filter {
        match key.as_str() {
            "content_type" => {
                if stored.content_type() != Some(expected.as_str()) {
                    return false;
                }
            }
            "folder" => {
                if stored.folder() != Some(expected.as_str()) {
                    return false;
                }
            }
            "parent" => {
                if stored.parent() != Some(expected.as_str()) {
                    return false;
                }
            }
            "title" => {
                if stored.title() != Some(expected.as_str()) {
                    return false;
                }
            }
            "width" => {
                if stored.width() != Some(expected.as_str()) {
                    return false;
                }
            }
            _ => needs_json = true,
        }
    }
    if !needs_json {
        return true;
    }
    let parsed: JsonValue = serde_json::from_str(&stored.properties).unwrap_or_else(|_| json!({}));
    filter.iter().all(|(key, expected)| {
        parsed
            .get(key)
            .and_then(JsonValue::as_str)
            .is_some_and(|actual| actual == expected)
    })
}

pub(crate) struct LocalDatabase {
    store: LocalStore,
    access_dirty: bool,
    relations_dirty: bool,
    core_dirty: bool,
    dirty_search_docs: HashSet<String>,
    deleted_search_docs: HashSet<String>,
    search_index: LocalSearchIndex,
    property_index: LocalPropertyIndex,
}

impl LocalDatabase {
    pub(crate) fn new() -> Self {
        let mut search_index = LocalSearchIndex::default();
        search_index.mark_loaded();
        Self {
            store: LocalStore::default(),
            access_dirty: false,
            relations_dirty: false,
            core_dirty: false,
            dirty_search_docs: HashSet::new(),
            deleted_search_docs: HashSet::new(),
            search_index,
            property_index: LocalPropertyIndex::default(),
        }
    }

    pub(crate) fn from_snapshot(snapshot: &[u8]) -> Result<Self, String> {
        let (db, _) = Self::from_snapshot_prefix(snapshot)?;
        Ok(db)
    }

    pub(crate) fn from_snapshot_prefix(snapshot: &[u8]) -> Result<(Self, &[u8]), String> {
        let ((version, store), rest): ((u32, LocalStore), &[u8]) =
            postcard::take_from_bytes(snapshot).map_err(|error| error.to_string())?;
        if version != SNAPSHOT_VERSION {
            return Err(format!(
                "local graphql snapshot version {version} is not supported"
            ));
        }
        let mut search_index = LocalSearchIndex::default();
        if store.search_docs.is_empty() {
            search_index.mark_loaded();
        }
        Ok((
            Self {
                store,
                access_dirty: false,
                relations_dirty: false,
                core_dirty: false,
                dirty_search_docs: HashSet::new(),
                deleted_search_docs: HashSet::new(),
                search_index,
                property_index: LocalPropertyIndex::default(),
            },
            rest,
        ))
    }

    pub(crate) fn restore_search_doc(&mut self, doc_id: &str, bytes: &[u8]) -> Result<(), String> {
        let (version, entry): (u32, StoredSearchDoc) =
            postcard::from_bytes(bytes).map_err(|error| error.to_string())?;
        if version != SNAPSHOT_VERSION {
            return Err(format!(
                "local search doc snapshot version {version} is not supported"
            ));
        }
        let canonical = canonical_document_id(doc_id);
        if self.search_index.is_loaded() && self.search_index.is_empty() {
            self.search_index = LocalSearchIndex::default();
        }
        if self.search_index.is_loaded() {
            self.search_index.replace_doc(
                canonical,
                entry.title_text,
                &entry.chunks,
                entry.offline_available,
            );
        } else {
            self.store.search_docs.insert(canonical, entry);
        }
        Ok(())
    }

    fn ensure_search_index_loaded(&mut self) {
        if self.search_index.is_loaded() {
            return;
        }
        let pending = std::mem::take(&mut self.store.search_docs);
        for (doc_id, doc) in pending {
            let canonical = canonical_document_id(&doc_id);
            self.search_index.replace_doc(
                canonical,
                doc.title_text,
                &doc.chunks,
                doc.offline_available,
            );
        }
        self.search_index.mark_loaded();
    }

    fn is_property_indexed_doc(stored: &StoredDocument) -> bool {
        stored.deleted_at.is_none() && stored.is_standalone_page && stored.parsed_id.is_some()
    }

    fn ensure_property_index_built(&mut self) {
        if self.property_index.is_built() {
            return;
        }
        for stored in self.store.documents.values() {
            if !Self::is_property_indexed_doc(stored) {
                continue;
            }
            let Some(parsed_id) = stored.parsed_id else {
                continue;
            };
            self.property_index.insert_new_doc(
                stored.id.clone(),
                parsed_id,
                DocTimestamps {
                    created_at_secs: stored.created_at_secs,
                    created_at_nanos: stored.created_at_nanos,
                    updated_at_secs: stored.updated_at_secs,
                    updated_at_nanos: stored.updated_at_nanos,
                },
                &stored.properties,
            );
        }
        self.property_index.mark_built();
    }

    pub(crate) fn replace_document_search_chunks(
        &mut self,
        document_id: &str,
        title_text: &str,
        chunks: &BTreeMap<String, String>,
        offline_available: bool,
    ) {
        let canonical = canonical_document_id(document_id);
        self.deleted_search_docs.remove(&canonical);
        self.dirty_search_docs.insert(canonical.clone());
        if self.search_index.is_loaded() {
            self.search_index.replace_doc(
                canonical,
                title_text.to_owned(),
                chunks,
                offline_available,
            );
        } else {
            let filtered = chunks
                .iter()
                .filter(|(_, text)| !text.is_empty())
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            self.store.search_docs.insert(
                canonical,
                StoredSearchDoc {
                    title_text: title_text.to_owned(),
                    offline_available,
                    chunks: filtered,
                },
            );
        }
    }

    pub(crate) fn patch_document_search_chunks(
        &mut self,
        document_id: &str,
        title_text: &str,
        upserts: &[(String, String)],
        deletes: &[String],
        offline_available: bool,
    ) {
        let canonical = canonical_document_id(document_id);
        self.deleted_search_docs.remove(&canonical);
        self.dirty_search_docs.insert(canonical.clone());
        if self.search_index.is_loaded() {
            self.search_index.patch_doc(
                &canonical,
                title_text,
                upserts,
                deletes,
                offline_available,
            );
        } else {
            let entry =
                self.store
                    .search_docs
                    .entry(canonical)
                    .or_insert_with(|| StoredSearchDoc {
                        title_text: title_text.to_owned(),
                        offline_available,
                        chunks: BTreeMap::new(),
                    });
            title_text.clone_into(&mut entry.title_text);
            entry.offline_available = offline_available;
            for key in deletes {
                entry.chunks.remove(key);
            }
            for (key, text) in upserts {
                if text.is_empty() {
                    entry.chunks.remove(key);
                } else {
                    entry.chunks.insert(key.clone(), text.clone());
                }
            }
        }
    }

    pub(crate) fn replace_document_search_chunks_inputs(
        &mut self,
        document_id: &str,
        title_text: &str,
        chunks: Vec<SearchChunkInput>,
        offline_available: bool,
    ) {
        let map: BTreeMap<String, String> = chunks
            .into_iter()
            .filter(|chunk| !chunk.chunk_key.is_empty() && !chunk.chunk_text.is_empty())
            .map(|chunk| (chunk.chunk_key, chunk.chunk_text))
            .collect();
        self.replace_document_search_chunks(document_id, title_text, &map, offline_available);
    }

    pub(crate) fn patch_document_search_chunks_inputs(
        &mut self,
        document_id: &str,
        title_text: &str,
        upserts: Vec<SearchChunkInput>,
        deletes: &[String],
        offline_available: bool,
    ) {
        let pairs: Vec<(String, String)> = upserts
            .into_iter()
            .filter(|chunk| !chunk.chunk_key.is_empty())
            .map(|chunk| (chunk.chunk_key, chunk.chunk_text))
            .collect();
        self.patch_document_search_chunks(
            document_id,
            title_text,
            &pairs,
            deletes,
            offline_available,
        );
    }

    pub(crate) fn delete_document_search_index(&mut self, document_id: &str) {
        let canonical = canonical_document_id(document_id);
        let existed = if self.search_index.is_loaded() {
            let had = self.search_index.contains(&canonical);
            self.search_index.remove(&canonical);
            had
        } else {
            self.store.search_docs.remove(&canonical).is_some()
        };
        if existed {
            self.dirty_search_docs.remove(&canonical);
            self.deleted_search_docs.insert(canonical);
        }
    }

    pub(crate) fn sync_offline_available_documents(
        &mut self,
        document_ids: &[String],
    ) -> Vec<String> {
        let available: HashSet<String> = document_ids
            .iter()
            .map(|id| canonical_document_id(id))
            .collect();
        let mut missing: Vec<String> = if self.search_index.is_loaded() {
            for changed_id in self.search_index.set_offline_available(&available) {
                self.deleted_search_docs.remove(&changed_id);
                self.dirty_search_docs.insert(changed_id);
            }
            available
                .into_iter()
                .filter(|id| !self.search_index.contains(id))
                .collect()
        } else {
            for (doc_id, entry) in &mut self.store.search_docs {
                let next = available.contains(doc_id);
                if entry.offline_available != next {
                    entry.offline_available = next;
                    self.deleted_search_docs.remove(doc_id);
                    self.dirty_search_docs.insert(doc_id.clone());
                }
            }
            available
                .into_iter()
                .filter(|id| !self.store.search_docs.contains_key(id))
                .collect()
        };
        missing.sort();
        missing
    }

    pub(crate) fn take_access_dirty(&mut self) -> (bool, bool) {
        let state = (self.access_dirty, self.relations_dirty);
        self.access_dirty = false;
        self.relations_dirty = false;
        state
    }

    pub(crate) fn mark_reset_dirty(&mut self) {
        self.access_dirty = true;
        self.relations_dirty = true;
        self.core_dirty = true;
    }

    pub(crate) fn take_core_dirty(&mut self) -> bool {
        let dirty = self.core_dirty;
        self.core_dirty = false;
        dirty
    }

    pub(crate) fn mark_core_dirty(&mut self) {
        self.core_dirty = true;
    }

    pub(crate) fn take_dirty_search_changes(
        &mut self,
    ) -> Result<crate::DirtySearchChanges, String> {
        let dirty_ids: Vec<String> = self.dirty_search_docs.drain().collect();
        let deleted_ids: Vec<String> = self.deleted_search_docs.drain().collect();
        let mut upserts = Vec::with_capacity(dirty_ids.len());
        for doc_id in dirty_ids {
            if let Some(bytes) = self.snapshot_search_doc(&doc_id)? {
                upserts.push((doc_id, bytes));
            }
        }
        Ok((upserts, deleted_ids))
    }

    fn snapshot_search_doc(&self, doc_id: &str) -> Result<Option<Vec<u8>>, String> {
        if self.search_index.is_loaded() {
            let Some(slot) = self.search_index.slot_of(doc_id) else {
                return Ok(None);
            };
            let Some(entry) = self.search_index.entry(slot) else {
                return Ok(None);
            };
            let borrowed = BorrowedSearchDoc {
                title_text: &entry.title_text,
                offline_available: entry.offline_available,
                chunks: entry.chunks_iter().collect(),
            };
            let bytes = postcard::to_allocvec(&(SNAPSHOT_VERSION, borrowed))
                .map_err(|error| error.to_string())?;
            return Ok(Some(bytes));
        }
        let Some(entry) = self.store.search_docs.get(doc_id) else {
            return Ok(None);
        };
        let bytes =
            postcard::to_allocvec(&(SNAPSHOT_VERSION, entry)).map_err(|error| error.to_string())?;
        Ok(Some(bytes))
    }

    fn write_store_into(
        &self,
        out: Vec<u8>,
        include_search: bool,
        include_relations: bool,
    ) -> Result<Vec<u8>, String> {
        if include_search && include_relations && !self.search_index.is_loaded() {
            return postcard::to_extend(&(SNAPSHOT_VERSION, &self.store), out)
                .map_err(|error| error.to_string());
        }
        let empty_relations = BTreeMap::new();
        let search_docs: BTreeMap<&str, BorrowedSearchDoc<'_>> = if include_search {
            if self.search_index.is_loaded() {
                self.search_index
                    .doc_entries()
                    .map(|(doc_id, entry)| {
                        (
                            doc_id,
                            BorrowedSearchDoc {
                                title_text: &entry.title_text,
                                offline_available: entry.offline_available,
                                chunks: entry.chunks_iter().collect(),
                            },
                        )
                    })
                    .collect()
            } else {
                self.store
                    .search_docs
                    .iter()
                    .map(|(doc_id, entry)| {
                        (
                            doc_id.as_str(),
                            BorrowedSearchDoc {
                                title_text: &entry.title_text,
                                offline_available: entry.offline_available,
                                chunks: entry
                                    .chunks
                                    .iter()
                                    .map(|(k, v)| (k.as_str(), v.as_str()))
                                    .collect(),
                            },
                        )
                    })
                    .collect()
            }
        } else {
            BTreeMap::new()
        };
        let view = LocalStoreRef {
            documents: &self.store.documents,
            relations: if include_relations {
                &self.store.relations
            } else {
                &empty_relations
            },
            uploaded_blobs: &self.store.uploaded_blobs,
            users: &self.store.users,
            groups: &self.store.groups,
            theme_catalog: &self.store.theme_catalog,
            my_appearance: &self.store.my_appearance,
            plugin_catalog: &self.store.plugin_catalog,
            document_automations: &self.store.document_automations,
            document_activities: &self.store.document_activities,
            user_activity_pages: &self.store.user_activity_pages,
            user_document_pages: &self.store.user_document_pages,
            user_favorites: &self.store.user_favorites,
            user_view_preferences: &self.store.user_view_preferences,
            folder_property_schemas: &self.store.folder_property_schemas,
            search_docs,
        };
        postcard::to_extend(&(SNAPSHOT_VERSION, view), out).map_err(|error| error.to_string())
    }

    pub(crate) fn write_snapshot_into(&self, out: Vec<u8>) -> Result<Vec<u8>, String> {
        self.write_store_into(out, true, true)
    }

    pub(crate) fn write_workspace_snapshot_into(
        &self,
        out: Vec<u8>,
        include_search: bool,
    ) -> Result<Vec<u8>, String> {
        self.write_store_into(out, include_search, false)
    }

    pub(crate) fn clear_relations(&mut self) {
        self.store.relations.clear();
    }

    pub(crate) fn has_document_caches(&self) -> bool {
        !self.store.document_automations.is_empty()
            || !self.store.document_activities.is_empty()
            || !self.store.user_activity_pages.is_empty()
            || !self.store.user_document_pages.is_empty()
            || if self.search_index.is_loaded() {
                !self.search_index.is_empty()
            } else {
                !self.store.search_docs.is_empty()
            }
    }

    pub(crate) fn snapshot(&self) -> Result<Vec<u8>, String> {
        self.write_snapshot_into(Vec::new())
    }

    pub(crate) fn document_metas_for_access(
        &self,
        is_public: bool,
    ) -> Result<(Vec<DocumentMeta>, HashSet<DocumentId>), String> {
        let mut metas = Vec::with_capacity(self.store.documents.len());
        let mut trashed = HashSet::new();
        for stored in self.store.documents.values() {
            let id = match stored.parsed_id {
                Some(id) => id,
                None => DocumentId::parse(&stored.id).map_err(|error| error.to_string())?,
            };
            if stored.deleted_at.is_some() {
                trashed.insert(id);
                if is_public {
                    continue;
                }
            }
            metas.push(stored.to_document_meta(id));
        }
        Ok((metas, trashed))
    }

    fn collect_documents(
        &self,
        filter: &BTreeMap<String, String>,
        before: Option<&str>,
        limit: usize,
        trashed: bool,
    ) -> (Vec<&StoredDocument>, Option<String>) {
        let mut documents = Vec::with_capacity(limit.min(self.store.documents.len()));
        let mut has_more = false;
        let iter = match before {
            Some(before_id) => self
                .store
                .documents
                .range::<str, _>((Bound::Unbounded, Bound::Excluded(before_id))),
            None => self
                .store
                .documents
                .range::<str, _>((Bound::Unbounded, Bound::Unbounded)),
        };
        for (_, stored) in iter.rev() {
            if stored.deleted_at.is_some() != trashed {
                continue;
            }
            if !document_matches(stored, filter) {
                continue;
            }
            if documents.len() == limit {
                has_more = true;
                break;
            }
            documents.push(stored);
        }
        let next_cursor = has_more
            .then(|| documents.last().map(|document| document.id.clone()))
            .flatten();
        (documents, next_cursor)
    }

    pub(crate) fn documents(
        &self,
        filter: &BTreeMap<String, String>,
        before: Option<&str>,
        limit: usize,
        trashed: bool,
    ) -> DocumentPage {
        let (documents, next_cursor) = self.collect_documents(filter, before, limit, trashed);
        DocumentPage {
            items: documents
                .into_iter()
                .map(StoredDocument::to_document)
                .collect(),
            next_cursor,
        }
    }

    pub(crate) fn documents_summary_json(
        &self,
        filter: &BTreeMap<String, String>,
        before: Option<&str>,
        limit: usize,
        trashed: bool,
    ) -> String {
        let (documents, next_cursor) = self.collect_documents(filter, before, limit, trashed);
        let mut out = String::with_capacity(documents.len() * 384 + 64);
        out.push_str(r#"{"items":["#);
        for (idx, stored) in documents.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            write_document_summary_json(&mut out, stored);
        }
        out.push_str(r#"],"next_cursor":"#);
        match next_cursor {
            Some(cursor) => push_json_str(&mut out, &cursor),
            None => out.push_str("null"),
        }
        out.push('}');
        out
    }

    pub(crate) fn document_summary_json(&self, id: &str) -> Option<String> {
        let stored = self.store.documents.get(id)?;
        let mut out = String::with_capacity(stored.properties.len() + 192);
        write_document_summary_json(&mut out, stored);
        Some(out)
    }

    fn collect_doc_titles(&self) -> HashMap<DocumentId, String> {
        let mut doc_titles = HashMap::new();
        for stored in self.store.documents.values() {
            if stored.deleted_at.is_some() {
                continue;
            }
            let Some(id) = stored.parsed_id else {
                continue;
            };
            if let Some(title) = stored.title() {
                let trimmed = title.trim();
                if !trimmed.is_empty() {
                    doc_titles.insert(id, trimmed.to_owned());
                }
            }
        }
        doc_titles
    }

    fn expand_local_search(
        &self,
        parsed: &mut ParsedSearchQuery,
        doc_titles: &HashMap<DocumentId, String>,
    ) -> HashMap<UserId, String> {
        let parsed_users: Vec<(UserId, &StoredUser)> = self
            .store
            .users
            .values()
            .filter_map(|user| UserId::parse(&user.id).ok().map(|id| (id, user)))
            .collect();
        let searchable_users: Vec<SearchableUser<'_>> = parsed_users
            .iter()
            .map(|(id, user)| SearchableUser {
                id: *id,
                username: &user.username,
                first_name: user.first_name.as_deref(),
                last_name: user.last_name.as_deref(),
                groups: if user.deleted_at.is_some() {
                    &[]
                } else {
                    &user.groups
                },
            })
            .collect();
        let group_names: Vec<&str> = self.store.groups.keys().map(String::as_str).collect();
        let searchable_docs: Vec<SearchableDocument<'_>> = doc_titles
            .iter()
            .map(|(id, title)| SearchableDocument {
                id: *id,
                title: title.as_str(),
            })
            .collect();
        expand_search_query_tags(
            parsed,
            &searchable_users,
            &group_names,
            &searchable_docs,
            None,
        );
        parsed_users
            .into_iter()
            .map(|(id, user)| (id, user.username.clone()))
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_query_documents(
        &mut self,
        folder: Option<&str>,
        filter_rules_json: Option<&str>,
        search: Option<&str>,
        offline_only: bool,
        sort_by: Option<&str>,
        sort_dir: Option<&str>,
        group_by: Option<&str>,
        cursor: Option<&str>,
        limit: Option<i32>,
    ) -> Result<(Vec<&StoredDocument>, Option<String>), String> {
        struct Candidate<'a> {
            stored: &'a StoredDocument,
            id: DocumentId,
            created_at: DateTime<Utc>,
            updated_at: DateTime<Utc>,
        }

        let folder = folder
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| {
                normalize_folder_key(value).ok_or_else(|| "Invalid folder key".to_string())
            })
            .transpose()?;
        let filter = filter_rules_json
            .filter(|value| !value.trim().is_empty())
            .map(CollectionFilterGroup::parse_json)
            .transpose()?;
        let mut parsed_search = parse_document_search_query(search).map_err(str::to_string)?;
        let sort_by = DocumentSortBy::parse(sort_by).map_err(str::to_string)?;
        let sort_dir = SortDirection::parse(sort_dir, sort_by).map_err(str::to_string)?;
        let group_by = DocumentGroupBy::parse(group_by).map_err(str::to_string)?;
        let ordering = QueryOrdering::resolve(group_by, sort_by, sort_dir);
        let parsed_cursor = cursor
            .filter(|value| !value.trim().is_empty())
            .map(|raw| DocumentQueryCursor::parse(raw, ordering).map_err(str::to_string))
            .transpose()?;
        let limit = usize::try_from(clamp_query_limit(limit)).unwrap_or(50);

        if let Some(group) = &filter
            && group.rules.is_empty()
        {
            return Ok((Vec::new(), None));
        }

        if offline_only || parsed_search.is_some() {
            self.ensure_search_index_loaded();
        }
        if filter.is_some() {
            self.ensure_property_index_built();
        }
        if let Some(parsed) = parsed_search.as_mut() {
            let doc_titles = if parsed
                .tags
                .iter()
                .any(|tag| tag.kind == SearchTagKind::Reference)
            {
                self.collect_doc_titles()
            } else {
                HashMap::new()
            };
            let _ = self.expand_local_search(parsed, &doc_titles);
            if parsed.has_unresolvable_tag() {
                return Ok((Vec::new(), None));
            }
        }
        let indexed_candidates = parsed_search
            .as_ref()
            .map(|query| self.search_index.candidates(query, offline_only));
        let filter_plan = filter
            .as_ref()
            .map(|group| self.property_index.candidates(group));
        if matches!(filter_plan, Some(FilterPlan::Empty)) {
            return Ok((Vec::new(), None));
        }

        let mut candidates: Vec<Candidate<'_>> = Vec::new();
        let timestamp_order = match ordering {
            QueryOrdering::UpdatedAt(dir) => Some((true, dir)),
            QueryOrdering::CreatedAt(dir) => Some((false, dir)),
            _ => None,
        };
        if let (Some(group), Some(FilterPlan::Slots(slots)), Some((use_updated, dir))) =
            (&filter, &filter_plan, timestamp_order)
            && parsed_search.is_none()
            && !offline_only
        {
            struct RankedSlot {
                secs: i64,
                nanos: u32,
                id: DocumentId,
                slot: u32,
            }

            let cursor_key = match parsed_cursor.as_ref() {
                Some(DocumentQueryCursor::Timestamp { at, id }) => {
                    Some((at.timestamp(), at.timestamp_subsec_nanos(), *id))
                }
                _ => None,
            };
            let mut ranked = Vec::with_capacity(slots.len());
            for &slot in slots {
                let Some(meta) = self.property_index.meta(slot) else {
                    continue;
                };
                if let Some(expected_folder) = folder.as_deref()
                    && self
                        .store
                        .documents
                        .get(&meta.id_key)
                        .is_none_or(|stored| stored.folder() != Some(expected_folder))
                {
                    continue;
                }
                let (secs, nanos) = if use_updated {
                    (meta.updated_at_secs, meta.updated_at_nanos)
                } else {
                    (meta.created_at_secs, meta.created_at_nanos)
                };
                if let Some(cur) = cursor_key {
                    let ord = (secs, nanos, meta.parsed_id).cmp(&cur);
                    let after = match dir {
                        SortDirection::Asc => ord.is_gt(),
                        SortDirection::Desc => ord.is_lt(),
                    };
                    if !after {
                        continue;
                    }
                }
                ranked.push(RankedSlot {
                    secs,
                    nanos,
                    id: meta.parsed_id,
                    slot,
                });
            }
            ranked.sort_unstable_by(|left, right| {
                let ord =
                    (left.secs, left.nanos, left.id).cmp(&(right.secs, right.nanos, right.id));
                match dir {
                    SortDirection::Asc => ord,
                    SortDirection::Desc => ord.reverse(),
                }
            });
            for item in ranked {
                let Some(meta) = self.property_index.meta(item.slot) else {
                    continue;
                };
                let Some(stored) = self.store.documents.get(&meta.id_key) else {
                    continue;
                };
                let created_at = stored.created_at_dt();
                let updated_at = stored.updated_at_dt();
                let props: JsonValue =
                    serde_json::from_str(&stored.properties).unwrap_or_else(|_| json!({}));
                if !matches_collection_filter(&props, created_at, updated_at, group) {
                    continue;
                }
                candidates.push(Candidate {
                    stored,
                    id: item.id,
                    created_at,
                    updated_at,
                });
                if candidates.len() > limit {
                    break;
                }
            }
        } else {
            enum DocIter<'a, 'b> {
                Indexed {
                    slots: std::slice::Iter<'b, u32>,
                    property_index: &'a LocalPropertyIndex,
                    documents: &'a BTreeMap<String, StoredDocument>,
                },
                All(std::collections::btree_map::Values<'a, String, StoredDocument>),
            }

            impl<'a> Iterator for DocIter<'a, '_> {
                type Item = &'a StoredDocument;

                fn next(&mut self) -> Option<Self::Item> {
                    match self {
                        Self::Indexed {
                            slots,
                            property_index,
                            documents,
                        } => {
                            for &slot in slots.by_ref() {
                                if let Some(meta) = property_index.meta(slot)
                                    && let Some(stored) = documents.get(&meta.id_key)
                                {
                                    return Some(stored);
                                }
                            }
                            None
                        }
                        Self::All(values) => values.next(),
                    }
                }
            }

            let mut scorer = DocumentSearchScorer::default();
            let mut body_buf = String::new();
            let iter = if let Some(FilterPlan::Slots(slots)) = &filter_plan {
                DocIter::Indexed {
                    slots: slots.iter(),
                    property_index: &self.property_index,
                    documents: &self.store.documents,
                }
            } else {
                DocIter::All(self.store.documents.values())
            };
            for stored in iter {
                if stored.deleted_at.is_some() || !stored.is_standalone_page {
                    continue;
                }
                if let Some(expected_folder) = folder.as_deref()
                    && stored.folder() != Some(expected_folder)
                {
                    continue;
                }
                let Some(id) = stored.parsed_id else {
                    continue;
                };
                let slot = if offline_only || indexed_candidates.is_some() {
                    self.search_index.slot_of(stored.canonical_id())
                } else {
                    None
                };
                if offline_only
                    && !slot
                        .and_then(|s| self.search_index.entry(s))
                        .is_some_and(|entry| entry.offline_available)
                {
                    continue;
                }
                let candidate_kind = if let Some(cand) = &indexed_candidates {
                    if let Some(slot) = slot {
                        let Some(kind) = cand.classify(slot) else {
                            continue;
                        };
                        Some(kind)
                    } else {
                        Some(CandidateKind::TitleOnly)
                    }
                } else {
                    None
                };
                let title_str = stored.title().unwrap_or("");
                if let Some(parsed) = &parsed_search {
                    let use_body = candidate_kind == Some(CandidateKind::Full);
                    let body: &str = if use_body {
                        if let Some(entry) = slot.and_then(|s| self.search_index.entry(s)) {
                            entry.join_body_into(&mut body_buf);
                            body_buf.as_str()
                        } else {
                            ""
                        }
                    } else {
                        ""
                    };
                    if scorer.score(parsed, title_str, body).is_none() {
                        continue;
                    }
                }
                let created_at = stored.created_at_dt();
                let updated_at = stored.updated_at_dt();
                if let Some(group) = &filter {
                    let props: JsonValue =
                        serde_json::from_str(&stored.properties).unwrap_or_else(|_| json!({}));
                    if !matches_collection_filter(&props, created_at, updated_at, group) {
                        continue;
                    }
                }
                if let Some(cur) = &parsed_cursor
                    && !is_after_cursor(ordering, cur, id, created_at, updated_at, stored.title())
                {
                    continue;
                }
                candidates.push(Candidate {
                    stored,
                    id,
                    created_at,
                    updated_at,
                });
            }

            candidates.sort_by(|left, right| {
                compare_documents(
                    ordering,
                    left.id,
                    left.created_at,
                    left.updated_at,
                    left.stored.title(),
                    right.id,
                    right.created_at,
                    right.updated_at,
                    right.stored.title(),
                )
            });
        }

        let has_more = candidates.len() > limit;
        candidates.truncate(limit);
        let next_cursor = has_more
            .then(|| {
                candidates.last().map(|last| {
                    cursor_for_document(
                        ordering,
                        last.id,
                        last.created_at,
                        last.updated_at,
                        last.stored.title(),
                    )
                    .format()
                })
            })
            .flatten();

        Ok((
            candidates.into_iter().map(|c| c.stored).collect(),
            next_cursor,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn query_documents(
        &mut self,
        folder: Option<&str>,
        filter_rules_json: Option<&str>,
        search: Option<&str>,
        offline_only: bool,
        sort_by: Option<&str>,
        sort_dir: Option<&str>,
        group_by: Option<&str>,
        cursor: Option<&str>,
        limit: Option<i32>,
    ) -> Result<DocumentPage, String> {
        let (items, next_cursor) = self.collect_query_documents(
            folder,
            filter_rules_json,
            search,
            offline_only,
            sort_by,
            sort_dir,
            group_by,
            cursor,
            limit,
        )?;
        Ok(DocumentPage {
            items: items.into_iter().map(StoredDocument::to_document).collect(),
            next_cursor,
        })
    }

    pub(crate) fn search_documents(
        &mut self,
        query: &str,
        folder: Option<&str>,
        include_subfolders: bool,
        offline_only: bool,
        limit: Option<i32>,
    ) -> Result<Vec<DocumentSearchHit>, String> {
        let Some(mut parsed) = parse_document_search_query(Some(query)).map_err(str::to_string)?
        else {
            return Ok(Vec::new());
        };
        let folder = folder
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| {
                normalize_folder_key(value).ok_or_else(|| "Invalid folder key".to_string())
            })
            .transpose()?;
        let limit = usize::try_from(clamp_document_search_limit(limit)).unwrap_or(20);

        self.ensure_search_index_loaded();
        let mut doc_titles: Option<HashMap<DocumentId, String>> = parsed
            .tags
            .iter()
            .any(|tag| tag.kind == SearchTagKind::Reference)
            .then(|| self.collect_doc_titles());
        let empty_titles = HashMap::new();
        let user_names =
            self.expand_local_search(&mut parsed, doc_titles.as_ref().unwrap_or(&empty_titles));
        if parsed.has_unresolvable_tag() {
            return Ok(Vec::new());
        }
        let indexed_candidates = self.search_index.candidates(&parsed, offline_only);

        let mut hits: Vec<(DateTime<Utc>, DocumentSearchHit)> = Vec::new();
        let mut scorer = DocumentSearchScorer::default();
        let mut body_buf = String::new();
        for stored in self.store.documents.values() {
            if stored.deleted_at.is_some() || !stored.is_standalone_page {
                continue;
            }
            let doc_folder = stored.folder().unwrap_or_default();
            if let Some(expected_folder) = folder.as_deref() {
                let in_scope = if include_subfolders {
                    doc_folder == expected_folder
                        || doc_folder
                            .strip_prefix(expected_folder)
                            .is_some_and(|rest| rest.starts_with('/'))
                } else {
                    doc_folder == expected_folder
                };
                if !in_scope {
                    continue;
                }
            } else if doc_folder.is_empty() {
                continue;
            }
            if stored.parsed_id.is_none() {
                continue;
            }
            let slot = self.search_index.slot_of(stored.canonical_id());
            let indexed_entry = slot.and_then(|s| self.search_index.entry(s));
            if offline_only && !indexed_entry.is_some_and(|entry| entry.offline_available) {
                continue;
            }
            let kind = if let Some(slot) = slot {
                let Some(kind) = indexed_candidates.classify(slot) else {
                    continue;
                };
                kind
            } else {
                CandidateKind::TitleOnly
            };
            let title = stored.title().unwrap_or_default();
            let body: &str = if kind == CandidateKind::Full
                && let Some(entry) = indexed_entry
            {
                entry.join_body_into(&mut body_buf);
                body_buf.as_str()
            } else {
                ""
            };
            let Some(rank) = scorer.score(&parsed, title, body) else {
                continue;
            };
            let snippet = rank
                .matched_in_content
                .then(|| {
                    if body.contains(SEARCH_DOC_MARKER_PREFIX) && doc_titles.is_none() {
                        doc_titles = Some(self.collect_doc_titles());
                    }
                    let titles_ref = doc_titles.as_ref().unwrap_or(&empty_titles);
                    extract_search_snippet_resolved(
                        body,
                        &parsed,
                        DEFAULT_SNIPPET_MAX_CHARS,
                        |uid| user_names.get(&uid).cloned(),
                        |did| titles_ref.get(&did).cloned(),
                    )
                })
                .flatten();
            let doc = stored.to_document();
            let updated_at = stored.updated_at_dt();
            hits.push((
                updated_at,
                DocumentSearchHit {
                    document: doc,
                    snippet,
                    matched_in_title: rank.matched_in_title,
                    matched_in_content: rank.matched_in_content,
                    score: rank.score,
                },
            ));
        }

        hits.sort_by(|left, right| {
            right
                .1
                .score
                .cmp(&left.1.score)
                .then_with(|| right.0.cmp(&left.0))
                .then_with(|| right.1.document.id.cmp(&left.1.document.id))
        });
        hits.truncate(limit);
        Ok(hits.into_iter().map(|(_, hit)| hit).collect())
    }

    pub(crate) fn my_favorites(&self) -> Vec<UserFavorite> {
        let mut items: Vec<UserFavorite> = self
            .store
            .user_favorites
            .iter()
            .map(|entry| UserFavorite {
                target_type: entry.target_type.clone(),
                target_id: entry.target_id.clone(),
                position: entry.position,
            })
            .collect();
        items.sort_by_key(|entry| entry.position);
        items
    }

    pub(crate) fn set_my_favorites(
        &mut self,
        items: Vec<UserFavoriteInput>,
    ) -> Result<Vec<UserFavorite>, String> {
        let validated = validate_favorites(
            items
                .into_iter()
                .map(|entry| (entry.target_type, entry.target_id))
                .collect(),
        )?;
        self.store.user_favorites = validated
            .iter()
            .map(|entry| StoredFavorite {
                target_type: entry.target_type.clone(),
                target_id: entry.target_id.clone(),
                position: entry.position,
            })
            .collect();
        self.core_dirty = true;
        Ok(validated
            .into_iter()
            .map(|entry| UserFavorite {
                target_type: entry.target_type,
                target_id: entry.target_id,
                position: entry.position,
            })
            .collect())
    }

    pub(crate) fn my_view_preferences(&self) -> Vec<UserViewPreference> {
        self.store
            .user_view_preferences
            .values()
            .map(|entry| UserViewPreference {
                scope_key: entry.scope_key.clone(),
                view_mode: entry.view_mode.clone(),
                sort_by: entry.sort_by.clone(),
                sort_dir: entry.sort_dir.clone(),
                group_by: entry.group_by.clone(),
            })
            .collect()
    }

    pub(crate) fn set_my_view_preference(
        &mut self,
        input: &UserViewPreferenceInput,
    ) -> Result<UserViewPreference, String> {
        let record = UserViewPreferenceRecord::validate_parts(
            &input.scope_key,
            &input.view_mode,
            &input.sort_by,
            &input.sort_dir,
            &input.group_by,
        )?;
        if !self
            .store
            .user_view_preferences
            .contains_key(&record.scope_key)
            && self.store.user_view_preferences.len() >= MAX_USER_VIEW_PREFERENCES
        {
            return Err(format!(
                "At most {MAX_USER_VIEW_PREFERENCES} view preferences may be saved"
            ));
        }
        let stored = StoredViewPreference {
            scope_key: record.scope_key.clone(),
            view_mode: record.view_mode.as_str().to_string(),
            sort_by: record.sort_by.as_str().to_string(),
            sort_dir: record.sort_dir.as_str().to_string(),
            group_by: record.group_by.as_str().to_string(),
        };
        let out = UserViewPreference {
            scope_key: stored.scope_key.clone(),
            view_mode: stored.view_mode.clone(),
            sort_by: stored.sort_by.clone(),
            sort_dir: stored.sort_dir.clone(),
            group_by: stored.group_by.clone(),
        };
        self.store
            .user_view_preferences
            .insert(record.scope_key, stored);
        self.core_dirty = true;
        Ok(out)
    }

    pub(crate) fn replace_my_view_preferences(
        &mut self,
        inputs: Vec<UserViewPreferenceInput>,
    ) -> Result<(), String> {
        let mut deduped = BTreeMap::new();
        for input in inputs {
            let record = UserViewPreferenceRecord::validate_parts(
                &input.scope_key,
                &input.view_mode,
                &input.sort_by,
                &input.sort_dir,
                &input.group_by,
            )?;
            deduped.insert(
                record.scope_key.clone(),
                StoredViewPreference {
                    scope_key: record.scope_key,
                    view_mode: record.view_mode.as_str().to_string(),
                    sort_by: record.sort_by.as_str().to_string(),
                    sort_dir: record.sort_dir.as_str().to_string(),
                    group_by: record.group_by.as_str().to_string(),
                },
            );
        }
        if deduped.len() > MAX_USER_VIEW_PREFERENCES {
            return Err(format!(
                "At most {MAX_USER_VIEW_PREFERENCES} view preferences may be saved"
            ));
        }
        self.store.user_view_preferences = deduped;
        self.core_dirty = true;
        Ok(())
    }

    pub(crate) fn document(&self, id: &str) -> Option<Document> {
        self.store
            .documents
            .get(id)
            .map(StoredDocument::to_document)
    }

    pub(crate) fn all_documents(&self) -> Vec<Document> {
        self.store
            .documents
            .values()
            .rev()
            .map(StoredDocument::to_document)
            .collect()
    }

    pub(crate) fn relations(
        &self,
        subject_id: Option<&str>,
        object_type: Option<&str>,
        object_id: Option<&str>,
    ) -> Vec<AccessRelation> {
        self.store
            .relations
            .iter()
            .filter(|((subj, otype, oid), _)| {
                subject_id.is_none_or(|value| subj == value)
                    && object_type.is_none_or(|value| otype == value)
                    && object_id.is_none_or(|value| oid == value)
            })
            .map(|((subj, otype, oid), relation)| AccessRelation {
                subject_id: subj.clone(),
                object_type: otype.clone(),
                object_id: oid.clone(),
                relation: relation.clone(),
            })
            .collect()
    }

    pub(crate) fn inherited_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, String> {
        if !matches!(object_type, "document" | "folder") {
            return Err("Invalid object type".to_string());
        }
        let chain = if object_type == "folder" {
            let key =
                normalize_folder_key(object_id).ok_or_else(|| "Invalid folder key".to_string())?;
            parent_folder_key(&key).map_or_default(|parent| AccessControl::folder_chain(&parent))
        } else {
            let Some(document) = self.store.documents.get(object_id) else {
                return Ok(Vec::new());
            };
            document
                .folder()
                .and_then(valid_folder_key)
                .map_or_default(|folder| AccessControl::folder_chain(&folder))
        };
        if chain.is_empty() {
            return Ok(Vec::new());
        }
        let to_auth = |wanted_type: &str| -> Vec<AuthAccessRelation> {
            self.store
                .relations
                .iter()
                .filter(|((_, otype, _), _)| otype == wanted_type)
                .filter_map(|((subj, otype, oid), rel)| {
                    let subject_id = SubjectId::parse(subj).ok()?;
                    Some(AuthAccessRelation {
                        subject_id,
                        object_type: otype.clone(),
                        object_id: ObjectId::from(oid.clone()),
                        relation: rel.clone(),
                    })
                })
                .collect()
        };
        let folder_rows = to_auth("folder");
        let system_rows = to_auth("system");
        Ok(
            resolve_inherited_relations(&chain, &folder_rows, &system_rows)
                .into_iter()
                .map(|row| AccessRelation {
                    subject_id: row.subject_id.to_string(),
                    object_type: row.object_type,
                    object_id: row.object_id.to_string(),
                    relation: row.relation,
                })
                .collect(),
        )
    }

    fn sync_indexed_title(&mut self, canonical: &str, title: Option<&str>) {
        let Some(title) = title else {
            return;
        };
        if self.search_index.is_loaded() {
            if self.search_index.update_title_if_present(canonical, title) {
                self.deleted_search_docs.remove(canonical);
                self.dirty_search_docs.insert(canonical.to_owned());
            }
        } else if let Some(entry) = self.store.search_docs.get_mut(canonical)
            && entry.title_text != title
        {
            title.clone_into(&mut entry.title_text);
            self.deleted_search_docs.remove(canonical);
            self.dirty_search_docs.insert(canonical.to_owned());
        }
    }

    pub(crate) fn upsert_document(&mut self, document: DocumentInput) {
        let stored = StoredDocument::from_input(document);
        let has_search = if self.search_index.is_loaded() {
            !self.search_index.is_empty()
        } else {
            !self.store.search_docs.is_empty()
        };
        let search_title_sync = if has_search {
            stored
                .title()
                .map(|title| (stored.canonical_id().to_owned(), title.to_owned()))
        } else {
            None
        };
        let id = stored.id.clone();
        let next_indexed = Self::is_property_indexed_doc(&stored);
        let next_parsed_id = stored.parsed_id;
        let next_ts = DocTimestamps {
            created_at_secs: stored.created_at_secs,
            created_at_nanos: stored.created_at_nanos,
            updated_at_secs: stored.updated_at_secs,
            updated_at_nanos: stored.updated_at_nanos,
        };
        let access_changed = self
            .store
            .documents
            .get(&id)
            .is_none_or(|prev_doc| !prev_doc.access_meta_eq(&stored));
        let prev = self.store.documents.insert(id.clone(), stored);
        if self.property_index.is_built()
            && let Some(next_doc) = self.store.documents.get(&id)
        {
            let prev_indexed = prev
                .as_ref()
                .filter(|doc| Self::is_property_indexed_doc(doc));
            match (prev_indexed, next_indexed, next_parsed_id) {
                (Some(prev_doc), true, Some(parsed_id)) => {
                    self.property_index.upsert_doc(
                        &id,
                        parsed_id,
                        next_ts,
                        Some(&prev_doc.properties),
                        &next_doc.properties,
                    );
                }
                (None, true, Some(parsed_id)) => {
                    self.property_index.insert_new_doc(
                        id,
                        parsed_id,
                        next_ts,
                        &next_doc.properties,
                    );
                }
                (Some(prev_doc), _, _) => {
                    self.property_index
                        .remove_doc(&id, Some(&prev_doc.properties));
                }
                _ => {}
            }
        }
        if let Some((canonical, title)) = search_title_sync {
            self.sync_indexed_title(&canonical, Some(&title));
        }
        if access_changed {
            self.access_dirty = true;
        }
        self.core_dirty = true;
    }

    pub(crate) fn upsert_documents(&mut self, documents: Vec<DocumentInput>) {
        for document in documents {
            self.upsert_document(document);
        }
    }

    pub(crate) fn replace_documents(&mut self, documents: Vec<DocumentInput>) {
        let sync_titles = if self.search_index.is_loaded() {
            !self.search_index.is_empty()
        } else {
            !self.store.search_docs.is_empty()
        };
        let mut title_updates: Vec<(String, String)> = Vec::new();
        self.store.documents.clear();
        self.property_index.clear_unbuilt();
        for document in documents {
            let stored = StoredDocument::from_input(document);
            if sync_titles && let Some(title) = stored.title() {
                let canonical = stored.canonical_id();
                let present = if self.search_index.is_loaded() {
                    self.search_index.contains(canonical)
                } else {
                    self.store.search_docs.contains_key(canonical)
                };
                if present {
                    title_updates.push((canonical.to_owned(), title.to_owned()));
                }
            }
            self.store.documents.insert(stored.id.clone(), stored);
        }
        for (canonical, title) in title_updates {
            self.sync_indexed_title(&canonical, Some(&title));
        }
        self.access_dirty = true;
        self.core_dirty = true;
    }

    pub(crate) fn delete_document(&mut self, id: &str) {
        let prev = self.store.documents.remove(id);
        if self.property_index.is_built()
            && let Some(prev_doc) = prev
            && Self::is_property_indexed_doc(&prev_doc)
        {
            self.property_index
                .remove_doc(id, Some(&prev_doc.properties));
        }
        self.delete_document_search_index(id);
        self.access_dirty = true;
        self.core_dirty = true;
    }

    pub(crate) fn set_relation(
        &mut self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Result<(), String> {
        if !matches!(object_type, "document" | "folder") {
            return Err("Invalid object type".to_string());
        }
        let object_id = if object_type == "folder" {
            normalize_folder_key(object_id).ok_or_else(|| "Invalid folder key".to_string())?
        } else {
            canonical_document_id(object_id)
        };
        if !matches!(relation, "" | "viewer" | "editor" | "owner" | "none") {
            return Err("Invalid relation".to_string());
        }
        if subject_id == SubjectId::INHERIT {
            if relation == "owner" {
                if object_type == "folder" && object_id == WORKSPACE_FOLDER {
                    return Err(
                        "The workspace root folder has no parent folder to inherit from"
                            .to_string(),
                    );
                }
                let inherit_key = (
                    SubjectId::INHERIT.to_owned(),
                    object_type.to_owned(),
                    object_id.clone(),
                );
                if self
                    .store
                    .relations
                    .get(&inherit_key)
                    .is_some_and(|existing| existing == "none")
                {
                    return Err(
                        "Private items must have an explicit owner; switch to Inherit first"
                            .to_string(),
                    );
                }
                self.store.relations.retain(|(_, otype, oid), rel| {
                    !(otype == object_type && oid == &object_id && rel == "owner")
                });
                self.access_dirty = true;
                self.relations_dirty = true;
                self.core_dirty = true;
                return Ok(());
            }
            if !matches!(relation, "" | "none") {
                return Err("Inheritance override only accepts 'none'".to_string());
            }
            if object_type == "folder" && object_id == WORKSPACE_FOLDER && relation == "none" {
                return Err(
                    "The workspace root folder has no parent folder to inherit from".to_string(),
                );
            }
        }
        if subject_id == "*" && !matches!(relation, "" | "viewer" | "none") {
            return Err("Public link access is read-only".to_string());
        }
        if relation == "owner" {
            if object_type == "folder" && object_id == WORKSPACE_FOLDER {
                return Err("The workspace root folder cannot have an owner".to_string());
            }
            if subject_id == "*"
                || subject_id == SubjectId::INHERIT
                || subject_id.starts_with("group:")
            {
                return Err(if object_type == "folder" {
                    "A folder owner must be a user".to_string()
                } else {
                    "A document owner must be a user".to_string()
                });
            }
        }
        let existing_key = (
            subject_id.to_owned(),
            object_type.to_owned(),
            object_id.clone(),
        );
        if relation != "owner"
            && self
                .store
                .relations
                .get(&existing_key)
                .is_some_and(|existing| existing == "owner")
        {
            return Err("Transfer ownership instead of removing or demoting the owner".to_string());
        }
        if relation == "owner" {
            self.store.relations.retain(|(_, otype, oid), rel| {
                !(otype == object_type && oid == &object_id && rel == "owner")
            });
        }
        self.write_relation(existing_key, relation);
        Ok(())
    }

    fn write_relation(&mut self, key: (String, String, String), relation: &str) {
        if relation.is_empty() {
            self.store.relations.remove(&key);
        } else {
            self.store.relations.insert(key, relation.to_owned());
        }
        self.access_dirty = true;
        self.relations_dirty = true;
        self.core_dirty = true;
    }

    pub(crate) fn upsert_relations(&mut self, relations: Vec<RelationInput>) -> Result<(), String> {
        for relation in relations {
            self.set_relation(
                &relation.subject_id,
                &relation.object_type,
                &relation.object_id,
                &relation.relation,
            )?;
        }
        Ok(())
    }

    pub(crate) fn replace_relations(
        &mut self,
        relations: Vec<RelationInput>,
    ) -> Result<(), String> {
        let mut prepared = Vec::with_capacity(relations.len());
        for relation in relations {
            if relation.object_type == "system" {
                if relation.subject_id == "*" || relation.relation.as_str() != "admin" {
                    return Err("Invalid relation".to_string());
                }
                prepared.push((
                    relation.subject_id,
                    relation.object_type,
                    relation.object_id,
                    relation.relation,
                ));
                continue;
            }
            if !matches!(relation.object_type.as_str(), "document" | "folder") {
                return Err("Invalid object type".to_string());
            }
            let relation_value = if relation.subject_id == "*"
                && !matches!(relation.relation.as_str(), "" | "viewer" | "none")
            {
                "viewer".to_string()
            } else {
                relation.relation
            };
            if !matches!(
                relation_value.as_str(),
                "" | "viewer" | "editor" | "owner" | "none"
            ) {
                return Err("Invalid relation".to_string());
            }
            if relation.subject_id == SubjectId::INHERIT
                && !matches!(relation_value.as_str(), "" | "none")
            {
                return Err("Inheritance override only accepts 'none'".to_string());
            }
            let object_id = if relation.object_type == "folder" {
                normalize_folder_key(&relation.object_id).unwrap_or(relation.object_id)
            } else {
                canonical_document_id(&relation.object_id)
            };
            if relation_value == "owner" {
                if relation.object_type == "folder" && object_id == WORKSPACE_FOLDER {
                    return Err("The workspace root folder cannot have an owner".to_string());
                }
                if relation.subject_id == "*"
                    || relation.subject_id == SubjectId::INHERIT
                    || relation.subject_id.starts_with("group:")
                {
                    return Err(if relation.object_type == "folder" {
                        "A folder owner must be a user".to_string()
                    } else {
                        "A document owner must be a user".to_string()
                    });
                }
            }
            prepared.push((
                relation.subject_id,
                relation.object_type,
                object_id,
                relation_value,
            ));
        }

        self.store.relations.clear();
        self.access_dirty = true;
        self.relations_dirty = true;
        self.core_dirty = true;
        let mut owners: HashMap<(String, String), String> = HashMap::new();
        for (subject_id, object_type, object_id, relation_value) in prepared {
            if relation_value == "owner"
                && let Some(prev_subject) =
                    owners.insert((object_type.clone(), object_id.clone()), subject_id.clone())
                && prev_subject != subject_id
            {
                let prev_key = (prev_subject, object_type.clone(), object_id.clone());
                if self
                    .store
                    .relations
                    .get(&prev_key)
                    .is_some_and(|rel| rel == "owner")
                {
                    self.store.relations.remove(&prev_key);
                }
            }
            if relation_value.is_empty() {
                self.store
                    .relations
                    .remove(&(subject_id, object_type, object_id));
            } else {
                self.store
                    .relations
                    .insert((subject_id, object_type, object_id), relation_value);
            }
        }
        Ok(())
    }

    pub(crate) fn uploaded_blobs(
        &self,
        owner_id: Option<&str>,
        q: Option<&str>,
        kind: Option<&str>,
        before: Option<&str>,
        limit: Option<i32>,
    ) -> Result<UploadedBlobPage, String> {
        let kind = parse_blob_kind(kind).map_err(str::to_string)?;
        let tokens = parse_blob_search_tokens(q).map_err(str::to_string)?;
        let before = parse_blob_cursor(before).map_err(str::to_string)?;
        let limit = usize::try_from(clamp_blob_limit(limit)).unwrap_or(24);
        let Some(owner) = normalize_owner(owner_id) else {
            return Ok(UploadedBlobPage {
                items: Vec::new(),
                next_cursor: None,
            });
        };

        let mut rows: Vec<&StoredUploadedBlob> = self
            .store
            .uploaded_blobs
            .values()
            .filter(|row| row.owner_id.as_deref() == Some(owner))
            .filter(|row| kind == BlobKindFilter::All || is_image_media_type(&row.media_type))
            .filter(|row| {
                matches_blob_search(row.name.as_deref().unwrap_or(""), &row.media_type, &tokens)
            })
            .filter(|row| {
                before.is_none_or(|(before_ts, before_id)| {
                    let row_ts = parse_timestamp(&row.created_at);
                    let row_id = DocumentId::parse(&row.id).ok();
                    match row_id {
                        Some(id) => (row_ts, id) < (before_ts, before_id),
                        None => row_ts < before_ts,
                    }
                })
            })
            .collect();

        rows.sort_by(|left, right| {
            let left_key = (parse_timestamp(&left.created_at), left.id.as_str());
            let right_key = (parse_timestamp(&right.created_at), right.id.as_str());
            right_key.cmp(&left_key)
        });

        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = has_more
            .then(|| {
                rows.last().map(|last| {
                    DocumentId::parse(&last.id).map_or_else(
                        |_| format!("{}|{}", last.created_at, last.id),
                        |id| format_blob_cursor(parse_timestamp(&last.created_at), id),
                    )
                })
            })
            .flatten();

        Ok(UploadedBlobPage {
            items: rows
                .into_iter()
                .map(|row| UploadedBlob {
                    id: row.id.clone(),
                    name: row.name.clone(),
                    media_type: row.media_type.clone(),
                    size: row.size,
                    sha256: row.sha256.clone(),
                    created_at: row.created_at.clone(),
                })
                .collect(),
            next_cursor,
        })
    }

    pub(crate) fn uploaded_blob_meta(&self, id: &str) -> Option<LocalUploadedBlobMeta> {
        let canonical = canonical_document_id(id);
        let row = self.store.uploaded_blobs.get(&canonical)?;
        Some(LocalUploadedBlobMeta {
            id: row.id.clone(),
            owner_id: row.owner_id.clone(),
            width: row.width.and_then(valid_dimension),
            height: row.height.and_then(valid_dimension),
        })
    }

    pub(crate) fn upsert_uploaded_blobs(&mut self, blobs: Vec<UploadedBlobInput>) {
        for blob in blobs {
            let id = canonical_document_id(&blob.id);
            self.write_uploaded_blob(id, blob, None);
        }
    }

    pub(crate) fn reconcile_uploaded_blobs(
        &mut self,
        owner_id: Option<&str>,
        kind: Option<&str>,
        blobs: Vec<UploadedBlobInput>,
        has_more: bool,
    ) -> Result<(), String> {
        let kind = parse_blob_kind(kind).map_err(str::to_string)?;
        let Some(owner) = normalize_owner(owner_id) else {
            return Ok(());
        };

        let mut keep_ids = HashSet::with_capacity(blobs.len());
        let mut oldest: Option<(DateTime<Utc>, String)> = None;
        for blob in blobs {
            let id = canonical_document_id(&blob.id);
            keep_ids.insert(id.clone());
            let created_at = self.write_uploaded_blob(id.clone(), blob, Some(owner));
            if has_more && let Some(created_ts) = parse_timestamp_strict(&created_at) {
                let key = (created_ts, id);
                if oldest.as_ref().is_none_or(|current| key < *current) {
                    oldest = Some(key);
                }
            }
        }

        self.store.uploaded_blobs.retain(|_, row| {
            if row.owner_id.as_deref() != Some(owner) {
                return true;
            }
            if kind == BlobKindFilter::Image && !is_image_media_type(&row.media_type) {
                return true;
            }
            if keep_ids.contains(&row.id) {
                return true;
            }
            if !has_more {
                return false;
            }
            if let Some((oldest_ts, oldest_id)) = &oldest {
                (parse_timestamp(&row.created_at), row.id.as_str())
                    < (*oldest_ts, oldest_id.as_str())
            } else {
                true
            }
        });
        self.core_dirty = true;
        Ok(())
    }

    fn write_uploaded_blob(
        &mut self,
        id: String,
        incoming: UploadedBlobInput,
        fallback_owner: Option<&str>,
    ) -> String {
        let prior = self.store.uploaded_blobs.get(&id);
        let owner_id = incoming
            .owner_id
            .filter(|value| !value.is_empty())
            .or_else(|| {
                fallback_owner
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| prior.and_then(|entry| entry.owner_id.clone()));
        let name = incoming.name.filter(|value| !value.is_empty());
        let media_type = if incoming.media_type.is_empty() {
            prior.map_or_else(
                || "application/octet-stream".to_string(),
                |entry| entry.media_type.clone(),
            )
        } else {
            incoming.media_type
        };
        let size = incoming.size.max(0);
        let sha256 = if incoming.sha256.is_empty() {
            prior.map_or_else(String::new, |entry| entry.sha256.clone())
        } else {
            incoming.sha256
        };
        let created_at = if incoming.created_at.is_empty() {
            prior.map_or_else(
                || Utc::now().to_rfc3339_opts(SecondsFormat::AutoSi, true),
                |entry| entry.created_at.clone(),
            )
        } else {
            incoming.created_at
        };
        let dims = incoming
            .width
            .and_then(valid_dimension)
            .zip(incoming.height.and_then(valid_dimension))
            .or_else(|| prior.and_then(|entry| entry.width.zip(entry.height)));
        let width = dims.map(|(w, _)| w);
        let height = dims.map(|(_, h)| h);

        let created_copy = created_at.clone();
        self.store.uploaded_blobs.insert(
            id.clone(),
            StoredUploadedBlob {
                id,
                owner_id,
                name,
                media_type,
                size,
                sha256,
                created_at,
                width,
                height,
            },
        );
        self.core_dirty = true;
        created_copy
    }

    pub(crate) fn users(&self, include_deleted: bool) -> Vec<DirectoryUser> {
        let mut users: Vec<DirectoryUser> = self
            .store
            .users
            .values()
            .filter(|user| include_deleted || user.deleted_at.is_none())
            .map(|user| DirectoryUser {
                id: user.id.clone(),
                username: user.username.clone(),
                groups: if user.deleted_at.is_some() {
                    Vec::new()
                } else {
                    user.groups.clone()
                },
                first_name: user.first_name.clone(),
                last_name: user.last_name.clone(),
                avatar_url: user.avatar_url.clone(),
                deleted_at: user.deleted_at.clone(),
            })
            .collect();
        users.sort_by(|left, right| {
            left.username
                .cmp(&right.username)
                .then_with(|| left.id.cmp(&right.id))
        });
        users
    }

    pub(crate) fn replace_users(&mut self, users: Vec<DirectoryUserInput>) {
        self.store.users.clear();
        for user in users {
            let deleted = user.deleted_at.is_some();
            self.store.users.insert(
                user.id.clone(),
                StoredUser {
                    id: user.id,
                    username: user.username,
                    groups: if deleted { Vec::new() } else { user.groups },
                    first_name: user.first_name,
                    last_name: user.last_name,
                    avatar_url: user.avatar_url,
                    deleted_at: user.deleted_at,
                },
            );
        }
        self.core_dirty = true;
    }

    pub(crate) fn groups(&self) -> Vec<GroupSummary> {
        let mut groups: Vec<GroupSummary> = self
            .store
            .groups
            .iter()
            .map(|(name, &builtin)| GroupSummary {
                name: name.clone(),
                builtin,
            })
            .collect();
        groups.sort_by(|left, right| {
            let rank = |name: &str| match name {
                "admin" => 0_u8,
                "member" => 1_u8,
                _ => 2_u8,
            };
            rank(&left.name)
                .cmp(&rank(&right.name))
                .then_with(|| left.name.cmp(&right.name))
        });
        groups
    }

    pub(crate) fn replace_groups(&mut self, groups: Vec<GroupSummaryInput>) {
        self.store.groups.clear();
        for group in groups {
            self.store.groups.insert(group.name, group.builtin);
        }
        self.core_dirty = true;
    }

    pub(crate) fn theme_catalog(&self) -> ThemeCatalog {
        self.store
            .theme_catalog
            .clone()
            .unwrap_or_else(default_theme_catalog)
    }

    pub(crate) fn set_theme_catalog(
        &mut self,
        workspace_default_id: Option<String>,
        themes_json: String,
    ) {
        self.store.theme_catalog = Some(ThemeCatalog {
            workspace_default_id,
            themes_json,
        });
        self.core_dirty = true;
    }

    pub(crate) fn my_appearance(&self) -> UserAppearance {
        self.store
            .my_appearance
            .clone()
            .unwrap_or_else(default_user_appearance)
    }

    pub(crate) fn set_my_appearance(&mut self, appearance: &UserAppearance) {
        self.store.my_appearance = Some(appearance.clone());
        self.core_dirty = true;
    }

    pub(crate) fn clear_private_caches(
        &mut self,
        clear_theme_catalog: bool,
        keep_public_document_ids: &HashSet<String>,
    ) {
        self.store.uploaded_blobs.clear();
        self.store.users.clear();
        self.store.groups.clear();
        self.store.document_activities.clear();
        self.store.user_activity_pages.clear();
        self.store.user_document_pages.clear();
        self.store.user_favorites.clear();
        self.store.user_view_preferences.clear();
        self.store.my_appearance = None;
        self.store.plugin_catalog = None;
        if clear_theme_catalog {
            self.store.theme_catalog = None;
        }
        let keep: HashSet<String> = keep_public_document_ids
            .iter()
            .map(|id| canonical_document_id(id))
            .collect();
        self.store
            .document_automations
            .retain(|doc_id, _| keep.contains(&canonical_document_id(doc_id)));
        if self.search_index.is_loaded() {
            for evicted in self.search_index.retain_docs(&keep) {
                self.dirty_search_docs.remove(&evicted);
                self.deleted_search_docs.insert(evicted);
            }
        } else {
            let evicted: Vec<String> = self
                .store
                .search_docs
                .keys()
                .filter(|doc_id| !keep.contains(*doc_id))
                .cloned()
                .collect();
            for doc_id in evicted {
                self.store.search_docs.remove(&doc_id);
                self.dirty_search_docs.remove(&doc_id);
                self.deleted_search_docs.insert(doc_id);
            }
        }
        self.core_dirty = true;
    }

    pub(crate) fn update_my_appearance(
        &mut self,
        patch_json: &str,
    ) -> Result<UserAppearance, String> {
        let parsed: JsonValue = serde_json::from_str(patch_json)
            .map_err(|error| format!("Invalid appearance patch JSON: {error}"))?;
        let Some(patch) = parsed.as_object() else {
            return Err("Appearance patch must be a JSON object".to_string());
        };
        let mut current = self.my_appearance();
        if let Some(selection) = patch.get("theme_selection")
            && !selection.is_null()
        {
            let Some(selection) = selection.as_str() else {
                return Err("Invalid theme_selection".to_string());
            };
            if !matches!(selection, "default" | "installed" | "custom") {
                return Err("Invalid theme_selection".to_string());
            }
            current.theme_selection = selection.to_string();
        }
        if let Some(installation_id) = patch.get("theme_installation_id")
            && !installation_id.is_null()
        {
            if let Some(id) = installation_id.as_str() {
                current.theme_installation_id = Some(id.to_string());
            } else {
                return Err("Invalid theme_installation_id".to_string());
            }
        }
        if current.theme_selection != "installed" {
            current.theme_installation_id = None;
        }
        if let Some(options) = patch.get("theme_options")
            && !options.is_null()
        {
            if !options.is_object() {
                return Err("Invalid theme_options".to_string());
            }
            current.theme_options_json =
                serde_json::to_string(options).map_err(|error| error.to_string())?;
        }
        if let Some(custom_theme) = patch.get("custom_theme") {
            if custom_theme.is_null() {
                current.custom_theme_json = None;
            } else if custom_theme.is_object() {
                current.custom_theme_json =
                    Some(serde_json::to_string(custom_theme).map_err(|error| error.to_string())?);
            } else {
                return Err("Invalid custom_theme".to_string());
            }
        }
        self.set_my_appearance(&current);
        Ok(current)
    }

    pub(crate) fn plugin_catalog(&self) -> PluginCatalog {
        self.store
            .plugin_catalog
            .clone()
            .unwrap_or_else(default_plugin_catalog)
    }

    pub(crate) fn set_plugin_catalog(&mut self, plugins_json: String) {
        self.store.plugin_catalog = Some(PluginCatalog { plugins_json });
        self.core_dirty = true;
    }

    pub(crate) fn document_automations(&self, document_id: &str) -> Vec<DocumentAutomationStatus> {
        let id = canonical_document_id(document_id);
        self.store
            .document_automations
            .get(&id)
            .cloned()
            .unwrap_or_default()
    }

    pub(crate) fn set_document_automations(
        &mut self,
        document_id: &str,
        statuses_json: &str,
    ) -> Result<(), String> {
        let id = canonical_document_id(document_id);
        let statuses: Vec<DocumentAutomationStatus> = serde_json::from_str(statuses_json)
            .map_err(|error| format!("Invalid automation status JSON: {error}"))?;
        self.store.document_automations.insert(id, statuses);
        self.core_dirty = true;
        Ok(())
    }

    pub(crate) fn document_activity(&self, document_id: &str) -> Result<DocumentActivity, String> {
        let id = canonical_document_id(document_id);
        self.store
            .document_activities
            .get(&id)
            .cloned()
            .ok_or_else(|| "Document activity is not cached offline.".to_string())
    }

    pub(crate) fn set_document_activity(
        &mut self,
        document_id: &str,
        activity_json: &str,
    ) -> Result<(), String> {
        let id = canonical_document_id(document_id);
        let activity: DocumentActivity = serde_json::from_str(activity_json)
            .map_err(|error| format!("Invalid document activity JSON: {error}"))?;
        self.store.document_activities.insert(id, activity);
        self.core_dirty = true;
        Ok(())
    }

    pub(crate) fn user_activity(
        &self,
        user_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<UserActivityPage, String> {
        let cursor_key = before.unwrap_or("");
        let Some(stored) = self
            .store
            .user_activity_pages
            .get(&(user_id.to_owned(), cursor_key.to_owned()))
        else {
            return Err(if before.is_some() {
                "Older activity pages are not cached offline.".to_string()
            } else {
                "This profile is not cached offline.".to_string()
            });
        };
        let mut page = stored.clone();
        if limit > 0 && page.items.len() > limit {
            page.items.truncate(limit);
            page.next_cursor = None;
        }
        Ok(page)
    }

    pub(crate) fn set_user_activity_page(
        &mut self,
        user_id: &str,
        before: Option<&str>,
        page_json: &str,
    ) -> Result<(), String> {
        let page: UserActivityPage = serde_json::from_str(page_json)
            .map_err(|error| format!("Invalid user activity page JSON: {error}"))?;
        let cursor_key = before.unwrap_or("");
        if before.is_none() {
            self.store
                .user_activity_pages
                .retain(|(uid, _), _| uid != user_id);
        }
        self.store
            .user_activity_pages
            .insert((user_id.to_owned(), cursor_key.to_owned()), page);
        self.core_dirty = true;
        Ok(())
    }

    pub(crate) fn user_documents(
        &self,
        user_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<DocumentPage, String> {
        let cursor_key = before.unwrap_or("");
        let Some(stored) = self
            .store
            .user_document_pages
            .get(&(user_id.to_owned(), cursor_key.to_owned()))
        else {
            return Err(if before.is_some() {
                "Older created-page lists are not cached offline.".to_string()
            } else {
                "This profile is not cached offline.".to_string()
            });
        };
        let mut page = stored.clone();
        if limit > 0 && page.items.len() > limit {
            page.items.truncate(limit);
            page.next_cursor = None;
        }
        Ok(page)
    }

    pub(crate) fn set_user_documents_page(
        &mut self,
        user_id: &str,
        before: Option<&str>,
        page_json: &str,
    ) -> Result<(), String> {
        let page: DocumentPage = serde_json::from_str(page_json)
            .map_err(|error| format!("Invalid user documents page JSON: {error}"))?;
        let cursor_key = before.unwrap_or("");
        if before.is_none() {
            self.store
                .user_document_pages
                .retain(|(uid, _), _| uid != user_id);
        }
        self.store
            .user_document_pages
            .insert((user_id.to_owned(), cursor_key.to_owned()), page);
        self.core_dirty = true;
        Ok(())
    }

    pub(crate) fn update_document_properties(
        &mut self,
        id: &str,
        properties_json: &str,
    ) -> Result<Document, String> {
        let parsed: JsonValue = serde_json::from_str(properties_json)
            .map_err(|error| format!("Invalid properties JSON: {error}"))?;
        let Some(mut updates) = parsed.as_object().cloned() else {
            return Err("Properties must be a JSON object".to_string());
        };
        if updates.is_empty() {
            return Err("At least one property is required".to_string());
        }
        if updates.keys().any(|key| key.trim().is_empty()) {
            return Err("Property names must not be empty".to_string());
        }
        if let Some(folder_value) = updates.get("folder").filter(|value| !value.is_null()) {
            let Some(normalized) = folder_value.as_str().and_then(normalize_folder_key) else {
                return Err("Invalid folder key".to_string());
            };
            updates.insert("folder".to_string(), JsonValue::from(normalized));
        }
        if let Some(width_value) = updates.get("width")
            && width_value
                .as_str()
                .and_then(DocumentWidth::parse)
                .is_none()
        {
            return Err(
                "Invalid document width; expected \"thin\", \"wide\", or \"full\"".to_string(),
            );
        }
        let canonical = canonical_document_id(id);
        let Some(existing) = self.store.documents.get(&canonical) else {
            return Err("Not found".to_string());
        };
        if existing.deleted_at.is_some() {
            return Err("Not found".to_string());
        }
        let existing_id = existing.id.clone();
        let created_at = existing.created_at.clone();
        let updated_at = existing.updated_at.clone();
        let deleted_at = existing.deleted_at.clone();
        let deleted_by = existing.deleted_by.clone();
        let mut merged = match serde_json::from_str::<JsonValue>(&existing.properties) {
            Ok(JsonValue::Object(map)) => map,
            _ => serde_json::Map::new(),
        };
        for (key, value) in updates {
            merged.insert(key, value);
        }
        let next_properties = JsonValue::Object(merged).to_string();
        let next_input = DocumentInput {
            id: existing_id.clone(),
            created_at,
            updated_at,
            deleted_at,
            deleted_by,
            properties: next_properties,
        };
        self.upsert_document(next_input);
        self.store
            .documents
            .get(&existing_id)
            .map(StoredDocument::to_document)
            .ok_or_else(|| "Not found".to_string())
    }

    pub(crate) fn add_blob_reference(
        &mut self,
        blob_id: &str,
        document_id: &str,
    ) -> Result<(), String> {
        let canonical_blob = canonical_document_id(blob_id);
        let canonical_doc = canonical_document_id(document_id);
        let Some(existing) = self.document(&canonical_blob) else {
            return Ok(());
        };
        let Ok(JsonValue::Object(mut props)) =
            serde_json::from_str::<JsonValue>(&existing.properties)
        else {
            return Ok(());
        };
        if props.get("content_type").and_then(JsonValue::as_str) != Some(BLOB_CONTENT_TYPE) {
            return Ok(());
        }
        let mut referrers: Vec<String> = props
            .get("referrers")
            .and_then(JsonValue::as_array)
            .map_or_default(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(canonical_document_id))
                    .collect()
            });
        if referrers.iter().any(|entry| entry == &canonical_doc) {
            return Ok(());
        }
        if referrers.len() >= MAX_BLOB_REFERRERS {
            return Err(format!(
                "A file can be used by at most {MAX_BLOB_REFERRERS} documents"
            ));
        }
        referrers.push(canonical_doc);
        props.insert("referrers".to_string(), json!(referrers));
        self.upsert_document(DocumentInput {
            id: existing.id,
            created_at: existing.created_at,
            updated_at: existing.updated_at,
            deleted_at: existing.deleted_at,
            deleted_by: existing.deleted_by,
            properties: JsonValue::Object(props).to_string(),
        });
        Ok(())
    }

    pub(crate) fn prune_caches(
        &mut self,
        keep_document_ids: Option<&HashSet<String>>,
        deleted_user_ids: &HashSet<String>,
    ) {
        let canonical_keep = keep_document_ids.map(|keep| {
            keep.iter()
                .map(|id| canonical_document_id(id))
                .collect::<HashSet<_>>()
        });
        if let Some(keep) = canonical_keep.as_ref() {
            self.store
                .document_automations
                .retain(|doc_id, _| keep.contains(&canonical_document_id(doc_id)));
            self.store
                .document_activities
                .retain(|doc_id, _| keep.contains(&canonical_document_id(doc_id)));
            if self.search_index.is_loaded() {
                for evicted in self.search_index.retain_docs(keep) {
                    self.dirty_search_docs.remove(&evicted);
                    self.deleted_search_docs.insert(evicted);
                }
            } else {
                let evicted: Vec<String> = self
                    .store
                    .search_docs
                    .keys()
                    .filter(|doc_id| !keep.contains(&canonical_document_id(doc_id)))
                    .cloned()
                    .collect();
                for doc_id in evicted {
                    self.store.search_docs.remove(&doc_id);
                    self.dirty_search_docs.remove(&doc_id);
                    self.deleted_search_docs.insert(doc_id);
                }
            }
        }
        if !deleted_user_ids.is_empty() {
            self.store.uploaded_blobs.retain(|_, row| {
                row.owner_id
                    .as_deref()
                    .is_none_or(|owner| !deleted_user_ids.contains(owner))
            });
            let deleted_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            for (user_id, user) in &mut self.store.users {
                if deleted_user_ids.contains(user_id) {
                    if user.deleted_at.is_none() {
                        user.deleted_at = Some(deleted_at.clone());
                    }
                    user.groups.clear();
                }
            }
            self.store
                .relations
                .retain(|(subject_id, _, _), _| !deleted_user_ids.contains(subject_id));
            self.store
                .user_activity_pages
                .retain(|(user_id, _), _| !deleted_user_ids.contains(user_id));
            self.store
                .user_document_pages
                .retain(|(user_id, _), _| !deleted_user_ids.contains(user_id));
            self.access_dirty = true;
            self.relations_dirty = true;
        }
        if let Some(keep) = canonical_keep.as_ref() {
            for page in self.store.user_activity_pages.values_mut() {
                page.items
                    .retain(|entry| keep.contains(&canonical_document_id(&entry.document.id)));
            }
            for page in self.store.user_document_pages.values_mut() {
                page.items
                    .retain(|doc| keep.contains(&canonical_document_id(&doc.id)));
            }
        }
        self.core_dirty = true;
    }

    pub(crate) fn folder_property_schemas(&self) -> Vec<FolderPropertySchema> {
        self.store
            .folder_property_schemas
            .values()
            .map(|schema| FolderPropertySchema {
                folder_key: schema.folder_key.clone(),
                entries_json: schema.entries_json.clone(),
                version: schema.version.to_string(),
                updated_at: schema.updated_at.clone(),
            })
            .collect()
    }

    pub(crate) fn folder_property_schema(
        &self,
        folder_key: &str,
    ) -> Result<ResolvedFolderPropertySchema, String> {
        let normalized =
            normalize_folder_key(folder_key).ok_or_else(|| "Invalid folder key".to_string())?;
        let records: Vec<FolderPropertySchemaRecord> = self
            .store
            .folder_property_schemas
            .values()
            .map(|schema| {
                let entries: Vec<PropertySchemaEntry> =
                    serde_json::from_str(&schema.entries_json).unwrap_or_default();
                FolderPropertySchemaRecord {
                    folder_key: schema.folder_key.clone(),
                    entries,
                    version: schema.version,
                    updated_at: schema.updated_at.clone(),
                }
            })
            .collect();
        let resolved = resolve_folder_property_schema(&normalized, &records);
        Ok(ResolvedFolderPropertySchema {
            folder_key: resolved.folder_key,
            version: resolved.version.to_string(),
            effective_version: resolved.effective_version.to_string(),
            own_entries_json: serde_json::to_string(&resolved.own_entries)
                .unwrap_or_else(|_| "[]".to_string()),
            inherited_entries_json: serde_json::to_string(&resolved.inherited_entries)
                .unwrap_or_else(|_| "[]".to_string()),
            effective_entries_json: serde_json::to_string(&resolved.effective_entries)
                .unwrap_or_else(|_| "[]".to_string()),
        })
    }

    pub(crate) fn replace_folder_property_schemas(
        &mut self,
        schemas: Vec<FolderPropertySchemaInput>,
    ) -> Result<(), String> {
        self.store.folder_property_schemas.clear();
        for schema in schemas {
            self.upsert_folder_property_schema(schema)?;
        }
        self.core_dirty = true;
        Ok(())
    }

    pub(crate) fn upsert_folder_property_schema(
        &mut self,
        schema: FolderPropertySchemaInput,
    ) -> Result<(), String> {
        let folder_key = normalize_folder_key(&schema.folder_key)
            .ok_or_else(|| "Invalid folder key".to_string())?;
        let version = schema
            .version
            .parse::<i64>()
            .ok()
            .and_then(|value| u64::try_from(value.max(0)).ok())
            .unwrap_or(0);
        self.store.folder_property_schemas.insert(
            folder_key.clone(),
            StoredFolderPropertySchema {
                folder_key,
                entries_json: schema.entries_json,
                version,
                updated_at: schema.updated_at,
            },
        );
        self.core_dirty = true;
        Ok(())
    }

    pub(crate) fn update_document_properties_summary_json(
        &mut self,
        id: &str,
        properties_json: &str,
    ) -> Result<String, String> {
        let updated = self.update_document_properties(id, properties_json)?;
        let Some(stored) = self.store.documents.get(&updated.id) else {
            return Err("Not found".to_string());
        };
        let mut out = String::with_capacity(stored.properties.len() + 192);
        write_document_summary_json(&mut out, stored);
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn query_documents_summary_json(
        &mut self,
        folder: Option<&str>,
        filter_rules_json: Option<&str>,
        search: Option<&str>,
        offline_only: bool,
        sort_by: Option<&str>,
        sort_dir: Option<&str>,
        group_by: Option<&str>,
        cursor: Option<&str>,
        limit: Option<i32>,
        include_snippets: bool,
        include_subfolders: bool,
        snippet_limit: Option<i32>,
    ) -> Result<String, String> {
        let (out_prefix, next_cursor) = {
            let (items, next_cursor) = self.collect_query_documents(
                folder,
                filter_rules_json,
                search,
                offline_only,
                sort_by,
                sort_dir,
                group_by,
                cursor,
                limit,
            )?;
            let mut out = String::with_capacity(items.len() * 384 + 128);
            out.push_str(r#"{"items":["#);
            for (idx, stored) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_document_summary_json(&mut out, stored);
            }
            (out, next_cursor)
        };
        let mut out = out_prefix;
        let snippets = if include_snippets && let Some(query) = search.filter(|q| !q.is_empty()) {
            let hits = self.search_documents(
                query,
                folder,
                include_subfolders,
                offline_only,
                snippet_limit,
            )?;
            let mut map = BTreeMap::new();
            for hit in hits {
                if let Some(snippet) = hit.snippet {
                    map.insert(hit.document.id, snippet);
                }
            }
            Some(map)
        } else {
            None
        };
        out.push_str(r#"],"next_cursor":"#);
        match next_cursor {
            Some(c) => push_json_str(&mut out, &c),
            None => out.push_str("null"),
        }
        if let Some(snippets) = snippets {
            out.push_str(r#","snippets":"#);
            let encoded = serde_json::to_string(&snippets).unwrap_or_else(|_| "{}".to_string());
            out.push_str(&encoded);
        }
        out.push('}');
        Ok(out)
    }

    pub(crate) fn search_documents_summary_json(
        &mut self,
        query: &str,
        folder: Option<&str>,
        include_subfolders: bool,
        offline_only: bool,
        limit: Option<i32>,
        can_read: impl Fn(&str) -> bool,
    ) -> Result<String, String> {
        let hits = self.search_documents(query, folder, include_subfolders, offline_only, limit)?;
        let mut out = String::with_capacity(hits.len() * 512 + 32);
        out.push('[');
        let mut wrote = false;
        for hit in hits {
            if !can_read(&hit.document.id) {
                continue;
            }
            if wrote {
                out.push(',');
            }
            wrote = true;
            out.push_str(r#"{"document":"#);
            if let Some(stored) = self.store.documents.get(&hit.document.id) {
                write_document_summary_json(&mut out, stored);
            } else {
                out.push_str(r#"{"id":"#);
                push_json_str(&mut out, &hit.document.id);
                out.push_str(r#","created_at":"#);
                push_json_str(&mut out, &hit.document.created_at);
                out.push_str(r#","updated_at":"#);
                push_json_str(&mut out, &hit.document.updated_at);
                out.push_str(r#","deleted_at":null,"deleted_by":null,"properties":"#);
                push_raw_json_or(&mut out, &hit.document.properties, "{}");
                out.push('}');
            }
            out.push_str(r#","snippet":"#);
            match hit.snippet {
                Some(s) => push_json_str(&mut out, &s),
                None => out.push_str("null"),
            }
            out.push_str(r#","matched_in_title":"#);
            out.push_str(if hit.matched_in_title {
                "true"
            } else {
                "false"
            });
            out.push_str(r#","matched_in_content":"#);
            out.push_str(if hit.matched_in_content {
                "true"
            } else {
                "false"
            });
            out.push_str(r#","score":"#);
            out.push_str(&hit.score.to_string());
            out.push('}');
        }
        out.push(']');
        Ok(out)
    }

    pub(crate) fn theme_catalog_json(&self) -> String {
        let cat = self.store.theme_catalog.as_ref();
        let mut out = String::with_capacity(cat.map_or(64, |c| c.themes_json.len() + 64));
        out.push_str(r#"{"workspace_default_id":"#);
        match cat.and_then(|c| c.workspace_default_id.as_deref()) {
            Some(id) => push_json_str(&mut out, id),
            None => out.push_str("null"),
        }
        out.push_str(r#","themes":"#);
        match cat {
            Some(c) => push_raw_json_or(&mut out, &c.themes_json, "[]"),
            None => out.push_str("[]"),
        }
        out.push('}');
        out
    }

    pub(crate) fn my_appearance_json(&self) -> String {
        let app = self.store.my_appearance.as_ref();
        let mut out = String::with_capacity(256);
        out.push_str(r#"{"theme_selection":"#);
        let selection = match app.map(|a| a.theme_selection.as_str()) {
            Some("installed") => "installed",
            Some("custom") => "custom",
            _ => "default",
        };
        push_json_str(&mut out, selection);
        out.push_str(r#","theme_installation_id":"#);
        match app.and_then(|a| a.theme_installation_id.as_deref()) {
            Some(id) => push_json_str(&mut out, id),
            None => out.push_str("null"),
        }
        out.push_str(r#","theme_options":"#);
        match app {
            Some(a) => push_raw_json_or(&mut out, &a.theme_options_json, "{}"),
            None => out.push_str("{}"),
        }
        out.push_str(r#","custom_theme":"#);
        match app.and_then(|a| a.custom_theme_json.as_deref()) {
            Some(raw) => push_raw_json_or(&mut out, raw, "null"),
            None => out.push_str("null"),
        }
        out.push('}');
        out
    }

    pub(crate) fn plugin_catalog_json(&self) -> String {
        let cat = self.store.plugin_catalog.as_ref();
        let mut out = String::with_capacity(cat.map_or(32, |c| c.plugins_json.len() + 32));
        out.push_str(r#"{"plugins":"#);
        match cat {
            Some(c) => push_raw_json_or(&mut out, &c.plugins_json, "[]"),
            None => out.push_str("[]"),
        }
        out.push('}');
        out
    }

    pub(crate) fn folder_property_schemas_json(&self) -> String {
        let mut out = String::with_capacity(self.store.folder_property_schemas.len() * 256 + 16);
        out.push('[');
        for (idx, schema) in self.store.folder_property_schemas.values().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            out.push_str(r#"{"folder_key":"#);
            push_json_str(&mut out, &schema.folder_key);
            out.push_str(r#","entries":"#);
            push_raw_json_or(&mut out, &schema.entries_json, "[]");
            out.push_str(r#","version":"#);
            out.push_str(&schema.version.to_string());
            out.push_str(r#","updated_at":"#);
            push_json_str(&mut out, &schema.updated_at);
            out.push('}');
        }
        out.push(']');
        out
    }

    pub(crate) fn document_activity_json(&self, document_id: &str) -> Option<String> {
        let id = canonical_document_id(document_id);
        let activity = self.store.document_activities.get(&id)?;
        serde_json::to_string(activity).ok()
    }

    pub(crate) fn document_automations_json(&self, document_id: &str) -> String {
        let id = canonical_document_id(document_id);
        let Some(items) = self.store.document_automations.get(&id) else {
            return "[]".to_string();
        };
        let mut out = String::with_capacity(items.len() * 256 + 16);
        out.push('[');
        for (idx, item) in items.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            out.push_str(r#"{"automation":"#);
            push_json_str(&mut out, &item.automation);
            out.push_str(r#","every_minutes":"#);
            match item.every_minutes {
                Some(v) => out.push_str(&v.to_string()),
                None => out.push_str("null"),
            }
            out.push_str(r#","next_run_at":"#);
            match item.next_run_at.as_deref() {
                Some(v) => push_json_str(&mut out, v),
                None => out.push_str("null"),
            }
            out.push_str(r#","schedule_error":"#);
            match item.schedule_error.as_deref() {
                Some(v) => push_json_str(&mut out, v),
                None => out.push_str("null"),
            }
            out.push_str(r#","anchor_at":"#);
            match item.anchor_at.as_deref() {
                Some(v) => push_json_str(&mut out, v),
                None => out.push_str("null"),
            }
            out.push_str(r#","last_run_at":"#);
            match item.last_run_at.as_deref() {
                Some(v) => push_json_str(&mut out, v),
                None => out.push_str("null"),
            }
            out.push_str(r#","last_result":"#);
            match item.last_result_json.as_deref() {
                Some(v) => push_raw_json_or(&mut out, v, "null"),
                None => out.push_str("null"),
            }
            out.push_str(r#","plugin_triggers":"#);
            let triggers =
                serde_json::to_string(&item.plugin_triggers).unwrap_or_else(|_| "[]".to_string());
            out.push_str(&triggers);
            out.push('}');
        }
        out.push(']');
        out
    }
}
