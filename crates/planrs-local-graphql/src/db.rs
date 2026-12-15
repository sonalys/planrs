use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, SecondsFormat, Utc};
use gluesql::core::data::Key;
use gluesql::prelude::{Glue, MemoryStorage, Payload, Value};
use planrs_api::search::{DocumentSearchScorer, SEARCH_DOC_MARKER_PREFIX, SearchTagKind};
use planrs_api::{
    BlobKindFilter, CollectionFilterGroup, DEFAULT_SNIPPET_MAX_CHARS, DocumentGroupBy, DocumentId,
    DocumentQueryCursor, DocumentSortBy, FolderPropertySchemaRecord, MAX_USER_VIEW_PREFERENCES,
    ObjectId, ParsedSearchQuery, PropertySchemaEntry, QueryOrdering, SearchableDocument,
    SearchableUser, SortDirection, SubjectId, UserId, UserViewPreferenceRecord, clamp_blob_limit,
    clamp_document_search_limit, clamp_query_limit, compare_documents, cursor_for_document,
    expand_search_query_tags, extract_search_snippet_resolved, format_blob_cursor, is_after_cursor,
    is_standalone_workspace_page, matches_blob_search, matches_collection_filter,
    parse_blob_cursor, parse_blob_kind, parse_blob_search_tokens, parse_document_search_query,
    resolve_folder_property_schema, validate_favorites,
};
use planrs_auth::{
    AccessControl, AccessRelation as AuthAccessRelation, BLOB_CONTENT_TYPE, MAX_BLOB_REFERRERS,
    WORKSPACE_FOLDER, parent_folder_key, resolve_inherited_relations, valid_folder_key,
};
use serde_json::{Value as JsonValue, json};

use crate::search_index::{CandidateKind, LocalSearchIndex};
use crate::{
    AccessRelation, DirectoryUser, DirectoryUserInput, Document, DocumentActivity,
    DocumentAutomationStatus, DocumentInput, DocumentPage, DocumentSearchHit, FolderPropertySchema,
    FolderPropertySchemaInput, GroupSummary, GroupSummaryInput, LocalUploadedBlobMeta,
    PluginCatalog, RelationInput, ResolvedFolderPropertySchema, SNAPSHOT_VERSION, SearchChunkInput,
    ThemeCatalog, UploadedBlob, UploadedBlobInput, UploadedBlobPage, UserActivityPage,
    UserAppearance, UserFavorite, UserFavoriteInput, UserViewPreference, UserViewPreferenceInput,
    migrations,
};

pub(crate) fn normalize_folder_key(key: &str) -> Option<String> {
    valid_folder_key(key)
}

fn canonical_document_id(id: &str) -> String {
    DocumentId::parse(id).map_or_else(|_| id.to_string(), |parsed| parsed.to_string())
}

const CACHE_KEY_THEME_CATALOG: &str = "theme_catalog";
const CACHE_KEY_MY_APPEARANCE: &str = "my_appearance";
const CACHE_KEY_PLUGIN_CATALOG: &str = "plugin_catalog";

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

#[derive(Clone)]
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

fn uploaded_blob_from_row(row: &[Value]) -> Option<StoredUploadedBlob> {
    let name = row.get(2).and_then(text).filter(|value| !value.is_empty());
    Some(StoredUploadedBlob {
        id: text(row.first()?)?,
        owner_id: row.get(1).and_then(text).filter(|value| !value.is_empty()),
        name,
        media_type: row
            .get(3)
            .and_then(text)
            .unwrap_or_else(|| "application/octet-stream".to_string()),
        size: row.get(4).and_then(int_i32).unwrap_or(0).max(0),
        sha256: row.get(5).and_then(text).unwrap_or_default(),
        created_at: row.get(6).and_then(text).unwrap_or_default(),
        width: row.get(7).and_then(int_i32).and_then(valid_dimension),
        height: row.get(8).and_then(int_i32).and_then(valid_dimension),
    })
}

fn valid_dimension(value: i32) -> Option<i32> {
    (1..=100_000).contains(&value).then_some(value)
}

fn parse_timestamp_strict(iso: &str) -> Option<DateTime<Utc>> {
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

fn opt_str_value(value: Option<String>) -> Value {
    value.map_or(Value::Null, Value::Str)
}

fn str_ref(value: &Value) -> Option<&str> {
    match value {
        Value::Str(text) => Some(text.as_str()),
        _ => None,
    }
}

fn skip_json_value(bytes: &[u8], mut i: usize) -> Option<usize> {
    let len = bytes.len();
    if i >= len {
        return None;
    }
    match bytes[i] {
        b'"' => {
            i += 1;
            while i < len {
                match bytes[i] {
                    b'\\' => i += 2,
                    b'"' => return Some(i + 1),
                    b if b < 0x20 => return None,
                    _ => i += 1,
                }
            }
            None
        }
        b'{' | b'[' => {
            let mut depth = 0usize;
            while i < len {
                match bytes[i] {
                    b'"' => {
                        i += 1;
                        while i < len {
                            match bytes[i] {
                                b'\\' => i += 2,
                                b'"' => {
                                    i += 1;
                                    break;
                                }
                                b if b < 0x20 => return None,
                                _ => i += 1,
                            }
                        }
                    }
                    b'{' | b'[' => {
                        depth += 1;
                        i += 1;
                    }
                    b'}' | b']' => {
                        depth = depth.checked_sub(1)?;
                        i += 1;
                        if depth == 0 {
                            return Some(i);
                        }
                    }
                    _ => i += 1,
                }
            }
            None
        }
        _ => {
            let start = i;
            while i < len
                && !matches!(bytes[i], b',' | b'}' | b']')
                && !bytes[i].is_ascii_whitespace()
            {
                i += 1;
            }
            (i > start).then_some(i)
        }
    }
}

enum FastJsonStr<'a> {
    Found(&'a str),
    Missing,
    Fallback,
}

fn fast_json_top_level_str<'a>(json: &'a str, target_key: &str) -> FastJsonStr<'a> {
    let bytes = json.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let skip_ws = |idx: &mut usize| {
        while *idx < len && bytes[*idx].is_ascii_whitespace() {
            *idx += 1;
        }
    };
    skip_ws(&mut i);
    if i >= len || bytes[i] != b'{' {
        return FastJsonStr::Fallback;
    }
    i += 1;
    let mut found: Option<&'a str> = None;
    loop {
        skip_ws(&mut i);
        if i >= len {
            return FastJsonStr::Fallback;
        }
        if bytes[i] == b'}' {
            i += 1;
            skip_ws(&mut i);
            return if i == len {
                found.map_or(FastJsonStr::Missing, FastJsonStr::Found)
            } else {
                FastJsonStr::Fallback
            };
        }
        if bytes[i] != b'"' {
            return FastJsonStr::Fallback;
        }
        i += 1;
        let key_start = i;
        while i < len && bytes[i] != b'"' {
            if bytes[i] == b'\\' || bytes[i] < 0x20 {
                return FastJsonStr::Fallback;
            }
            i += 1;
        }
        if i >= len {
            return FastJsonStr::Fallback;
        }
        let key = &json[key_start..i];
        i += 1;
        skip_ws(&mut i);
        if i >= len || bytes[i] != b':' {
            return FastJsonStr::Fallback;
        }
        i += 1;
        skip_ws(&mut i);
        if i >= len {
            return FastJsonStr::Fallback;
        }
        if key == target_key {
            if bytes[i] == b'"' {
                i += 1;
                let val_start = i;
                while i < len && bytes[i] != b'"' {
                    if bytes[i] == b'\\' || bytes[i] < 0x20 {
                        return FastJsonStr::Fallback;
                    }
                    i += 1;
                }
                if i >= len {
                    return FastJsonStr::Fallback;
                }
                found = Some(&json[val_start..i]);
                i += 1;
            } else {
                found = None;
                let Some(next) = skip_json_value(bytes, i) else {
                    return FastJsonStr::Fallback;
                };
                i = next;
            }
        } else {
            let Some(next) = skip_json_value(bytes, i) else {
                return FastJsonStr::Fallback;
            };
            i = next;
        }
        skip_ws(&mut i);
        if i >= len {
            return FastJsonStr::Fallback;
        }
        match bytes[i] {
            b',' => i += 1,
            b'}' => {
                i += 1;
                skip_ws(&mut i);
                return if i == len {
                    found.map_or(FastJsonStr::Missing, FastJsonStr::Found)
                } else {
                    FastJsonStr::Fallback
                };
            }
            _ => return FastJsonStr::Fallback,
        }
    }
}

fn document_to_storage_row(document: DocumentInput) -> (Key, Vec<Value>) {
    let key = Key::Str(document.id.clone());
    let row = vec![
        Value::Str(document.id),
        Value::Str(document.created_at),
        Value::Str(document.updated_at),
        opt_str_value(document.deleted_at),
        opt_str_value(document.deleted_by),
        Value::Str(document.properties),
    ];
    (key, row)
}

fn document_from_row(row: &[Value]) -> Option<Document> {
    Some(Document::from_parts(
        text(row.first()?)?,
        row.get(1).and_then(text).unwrap_or_default(),
        row.get(2).and_then(text).unwrap_or_default(),
        row.get(3).and_then(text),
        row.get(4).and_then(text),
        row.get(5)
            .and_then(text)
            .unwrap_or_else(|| "{}".to_string()),
    ))
}

fn document_matches(document: &Document, filter: &BTreeMap<String, String>) -> bool {
    let parsed: JsonValue =
        serde_json::from_str(&document.properties).unwrap_or_else(|_| json!({}));
    filter.iter().all(|(key, expected)| {
        parsed
            .get(key)
            .and_then(JsonValue::as_str)
            .is_some_and(|actual| actual == expected)
    })
}

pub(crate) struct LocalDatabase {
    glue: Glue<MemoryStorage>,
    access_dirty: bool,
    relations_dirty: bool,
    search_index: LocalSearchIndex,
}

impl LocalDatabase {
    pub(crate) fn new() -> Self {
        let mut glue = Glue::new(MemoryStorage::default());
        if let Err(error) = migrations::migrate(&mut glue) {
            panic!("local schema migration failed: {error}");
        }
        let mut search_index = LocalSearchIndex::default();
        search_index.mark_loaded();
        Self {
            glue,
            access_dirty: false,
            relations_dirty: false,
            search_index,
        }
    }

    pub(crate) fn from_snapshot(snapshot: &[u8]) -> Result<Self, String> {
        let (version, storage): (u32, MemoryStorage) =
            postcard::from_bytes(snapshot).map_err(|error| error.to_string())?;
        if version != SNAPSHOT_VERSION {
            return Err(format!(
                "local graphql snapshot version {version} is not supported"
            ));
        }
        let mut glue = Glue::new(storage);
        migrations::migrate(&mut glue)?;
        Ok(Self {
            glue,
            access_dirty: false,
            relations_dirty: false,
            search_index: LocalSearchIndex::default(),
        })
    }

    fn ensure_search_index_loaded(&mut self) -> Result<(), String> {
        if self.search_index.is_loaded() {
            return Ok(());
        }
        let chunk_rows = self.select_rows(
            "SELECT document_id, chunk_key, chunk_text \
             FROM document_search_chunks",
        )?;
        let mut chunks_by_doc: HashMap<String, BTreeMap<String, String>> = HashMap::new();
        for row in chunk_rows {
            let Some(doc_id) = row.first().and_then(text) else {
                continue;
            };
            let Some(chunk_key) = row.get(1).and_then(text) else {
                continue;
            };
            let chunk_text = row.get(2).and_then(text).unwrap_or_default();
            if chunk_text.is_empty() {
                continue;
            }
            chunks_by_doc
                .entry(canonical_document_id(&doc_id))
                .or_default()
                .insert(chunk_key, chunk_text);
        }
        let rows = self.select_rows(
            "SELECT document_id, title_text, offline_available \
             FROM document_search_index",
        )?;
        for row in rows {
            let Some(doc_id) = row.first().and_then(text) else {
                continue;
            };
            let canonical = canonical_document_id(&doc_id);
            let title_text = row.get(1).and_then(text).unwrap_or_default();
            let offline_available = row.get(2).and_then(int_i64).unwrap_or(0) != 0;
            let chunks = chunks_by_doc.remove(&canonical).unwrap_or_default();
            self.search_index
                .replace_doc(canonical, title_text, &chunks, offline_available);
        }
        self.search_index.mark_loaded();
        Ok(())
    }

    pub(crate) fn replace_document_search_chunks(
        &mut self,
        document_id: &str,
        title_text: &str,
        chunks: &BTreeMap<String, String>,
        offline_available: bool,
    ) -> Result<(), String> {
        self.ensure_search_index_loaded()?;
        let canonical = canonical_document_id(document_id);
        let offline_flag = i64::from(offline_available);
        let old_chunk_keys: Vec<String> = self
            .search_index
            .get(&canonical)
            .map_or_default(|entry| entry.chunk_keys().map(str::to_owned).collect());
        if let Some(table) = self.glue.storage.items.get_mut("document_search_index") {
            table.rows.insert(
                Key::Str(canonical.clone()),
                vec![
                    Value::Str(canonical.clone()),
                    Value::Str(title_text.to_owned()),
                    Value::I64(offline_flag),
                ],
            );
        }
        if let Some(table) = self.glue.storage.items.get_mut("document_search_chunks") {
            for old_key in old_chunk_keys {
                table
                    .rows
                    .remove(&Key::Str(format!("{canonical}|{old_key}")));
            }
            for (chunk_key, chunk_text) in chunks {
                if chunk_text.is_empty() {
                    continue;
                }
                let key = format!("{canonical}|{chunk_key}");
                table.rows.insert(
                    Key::Str(key.clone()),
                    vec![
                        Value::Str(key),
                        Value::Str(canonical.clone()),
                        Value::Str(chunk_key.clone()),
                        Value::Str(chunk_text.clone()),
                    ],
                );
            }
        }
        self.search_index
            .replace_doc(canonical, title_text.to_owned(), chunks, offline_available);
        Ok(())
    }

    pub(crate) fn patch_document_search_chunks(
        &mut self,
        document_id: &str,
        title_text: &str,
        upserts: &[(String, String)],
        deletes: &[String],
        offline_available: bool,
    ) -> Result<(), String> {
        self.ensure_search_index_loaded()?;
        let canonical = canonical_document_id(document_id);
        let offline_flag = i64::from(offline_available);
        if let Some(table) = self.glue.storage.items.get_mut("document_search_index") {
            table.rows.insert(
                Key::Str(canonical.clone()),
                vec![
                    Value::Str(canonical.clone()),
                    Value::Str(title_text.to_owned()),
                    Value::I64(offline_flag),
                ],
            );
        }
        if let Some(table) = self.glue.storage.items.get_mut("document_search_chunks") {
            for chunk_key in deletes {
                table
                    .rows
                    .remove(&Key::Str(format!("{canonical}|{chunk_key}")));
            }
            for (chunk_key, chunk_text) in upserts {
                let key = format!("{canonical}|{chunk_key}");
                if chunk_text.is_empty() {
                    table.rows.remove(&Key::Str(key));
                } else {
                    table.rows.insert(
                        Key::Str(key.clone()),
                        vec![
                            Value::Str(key),
                            Value::Str(canonical.clone()),
                            Value::Str(chunk_key.clone()),
                            Value::Str(chunk_text.clone()),
                        ],
                    );
                }
            }
        }
        self.search_index
            .patch_doc(&canonical, title_text, upserts, deletes, offline_available);
        Ok(())
    }

    pub(crate) fn replace_document_search_chunks_inputs(
        &mut self,
        document_id: &str,
        title_text: &str,
        chunks: Vec<SearchChunkInput>,
        offline_available: bool,
    ) -> Result<(), String> {
        let map: BTreeMap<String, String> = chunks
            .into_iter()
            .filter(|chunk| !chunk.chunk_key.is_empty() && !chunk.chunk_text.is_empty())
            .map(|chunk| (chunk.chunk_key, chunk.chunk_text))
            .collect();
        self.replace_document_search_chunks(document_id, title_text, &map, offline_available)
    }

    pub(crate) fn patch_document_search_chunks_inputs(
        &mut self,
        document_id: &str,
        title_text: &str,
        upserts: Vec<SearchChunkInput>,
        deletes: &[String],
        offline_available: bool,
    ) -> Result<(), String> {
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
        )
    }

    pub(crate) fn delete_document_search_index(&mut self, document_id: &str) -> Result<(), String> {
        self.ensure_search_index_loaded()?;
        let canonical = canonical_document_id(document_id);
        let old_chunk_keys: Vec<String> = self
            .search_index
            .get(&canonical)
            .map_or_default(|entry| entry.chunk_keys().map(str::to_owned).collect());
        if let Some(table) = self.glue.storage.items.get_mut("document_search_index") {
            table.rows.remove(&Key::Str(canonical.clone()));
        }
        if let Some(table) = self.glue.storage.items.get_mut("document_search_chunks") {
            for old_key in old_chunk_keys {
                table
                    .rows
                    .remove(&Key::Str(format!("{canonical}|{old_key}")));
            }
        }
        self.search_index.remove(&canonical);
        Ok(())
    }

    pub(crate) fn sync_offline_available_documents(
        &mut self,
        document_ids: &[String],
    ) -> Result<Vec<String>, String> {
        self.ensure_search_index_loaded()?;
        let available: HashSet<String> = document_ids
            .iter()
            .map(|id| canonical_document_id(id))
            .collect();
        let rows =
            self.select_rows("SELECT document_id, offline_available FROM document_search_index")?;
        for row in rows {
            let Some(doc_id) = row.first().and_then(text) else {
                continue;
            };
            let canonical = canonical_document_id(&doc_id);
            let current = row.get(1).and_then(int_i64).unwrap_or(0) != 0;
            let desired = available.contains(&canonical);
            if current != desired {
                self.glue
                    .execute_with_params(
                        "UPDATE document_search_index SET offline_available = $1 \
                         WHERE document_id = $2",
                        gluesql::params![i64::from(desired), doc_id],
                    )
                    .map_err(|error| error.to_string())?;
            }
        }
        self.search_index.set_offline_available(&available);
        let mut missing: Vec<String> = available
            .into_iter()
            .filter(|id| !self.search_index.contains(id))
            .collect();
        missing.sort();
        Ok(missing)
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
    }

    pub(crate) fn snapshot(&self) -> Result<Vec<u8>, String> {
        postcard::to_allocvec(&(SNAPSHOT_VERSION, &self.glue.storage))
            .map_err(|error| error.to_string())
    }

    pub(crate) fn documents(
        &mut self,
        filter: &BTreeMap<String, String>,
        before: Option<&str>,
        limit: usize,
        trashed: bool,
    ) -> Result<DocumentPage, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        let mut documents = rows
            .iter()
            .filter_map(|row| document_from_row(row))
            .filter(|document| document.deleted_at.is_some() == trashed)
            .filter(|document| document_matches(document, filter))
            .filter(|document| before.is_none_or(|before| document.id.as_str() < before))
            .collect::<Vec<_>>();
        let has_more = documents.len() > limit;
        documents.truncate(limit);
        let next_cursor = has_more
            .then(|| documents.last().map(|document| document.id.clone()))
            .flatten();
        Ok(DocumentPage {
            items: documents,
            next_cursor,
        })
    }

    fn collect_doc_titles(&self) -> HashMap<DocumentId, String> {
        let mut doc_titles = HashMap::new();
        if let Some(table) = self.glue.storage.items.get("documents") {
            for row in table.rows.values() {
                if row
                    .get(3)
                    .is_some_and(|value| !matches!(value, Value::Null))
                {
                    continue;
                }
                let Some(id_str) = row.first().and_then(str_ref) else {
                    continue;
                };
                let Ok(id) = DocumentId::parse(id_str) else {
                    continue;
                };
                let props_str = row.get(5).and_then(str_ref).unwrap_or("{}");
                match fast_json_top_level_str(props_str, "title") {
                    FastJsonStr::Found(title) => {
                        let trimmed = title.trim();
                        if !trimmed.is_empty() {
                            doc_titles.insert(id, trimmed.to_owned());
                        }
                    }
                    FastJsonStr::Missing => {}
                    FastJsonStr::Fallback => {
                        let props: JsonValue =
                            serde_json::from_str(props_str).unwrap_or_else(|_| json!({}));
                        if let Some(title) = props
                            .get("title")
                            .and_then(JsonValue::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        {
                            doc_titles.insert(id, title.to_owned());
                        }
                    }
                }
            }
        }
        doc_titles
    }

    fn expand_local_search(
        &mut self,
        parsed: &mut ParsedSearchQuery,
        doc_titles: &HashMap<DocumentId, String>,
    ) -> Result<HashMap<UserId, String>, String> {
        let has_users = self
            .glue
            .storage
            .items
            .get("users")
            .is_some_and(|table| !table.rows.is_empty());
        let has_groups = self
            .glue
            .storage
            .items
            .get("groups")
            .is_some_and(|table| !table.rows.is_empty());
        let users = if has_users { self.users()? } else { Vec::new() };
        let groups = if has_groups {
            self.groups()?
        } else {
            Vec::new()
        };
        let parsed_users: Vec<(UserId, DirectoryUser)> = users
            .into_iter()
            .filter_map(|user| UserId::parse(&user.id).ok().map(|id| (id, user)))
            .collect();
        let searchable_users: Vec<SearchableUser<'_>> = parsed_users
            .iter()
            .map(|(id, user)| SearchableUser {
                id: *id,
                username: &user.username,
                first_name: user.first_name.as_deref(),
                last_name: user.last_name.as_deref(),
                groups: &user.groups,
            })
            .collect();
        let group_names: Vec<&str> = groups.iter().map(|group| group.name.as_str()).collect();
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
        Ok(parsed_users
            .into_iter()
            .map(|(id, user)| (id, user.username))
            .collect())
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
        struct Candidate {
            doc: Document,
            id: DocumentId,
            created_at: DateTime<Utc>,
            updated_at: DateTime<Utc>,
            title: Option<String>,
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
            return Ok(DocumentPage {
                items: Vec::new(),
                next_cursor: None,
            });
        }

        if offline_only || parsed_search.is_some() {
            self.ensure_search_index_loaded()?;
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
            let _ = self.expand_local_search(parsed, &doc_titles)?;
            if parsed.has_unresolvable_tag() {
                return Ok(DocumentPage {
                    items: Vec::new(),
                    next_cursor: None,
                });
            }
        }
        let indexed_candidates = parsed_search
            .as_ref()
            .map(|query| self.search_index.candidates(query, offline_only));

        let mut candidates: Vec<Candidate> = Vec::new();
        let mut scorer = DocumentSearchScorer::default();
        let mut body_buf = String::new();
        if let Some(table) = self.glue.storage.items.get("documents") {
            for row in table.rows.values() {
                if row
                    .get(3)
                    .is_some_and(|value| !matches!(value, Value::Null))
                {
                    continue;
                }
                let Some(id_str) = row.first().and_then(str_ref) else {
                    continue;
                };
                let Ok(id) = DocumentId::parse(id_str) else {
                    continue;
                };
                let canonical = id.to_string();
                let slot = self.search_index.slot_of(&canonical);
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
                let props_str = row.get(5).and_then(str_ref).unwrap_or("{}");
                if let Some(expected_folder) = folder.as_deref()
                    && !props_str.contains(expected_folder)
                    && !props_str.contains('\\')
                {
                    continue;
                }
                let pre_matched_search = if candidate_kind == Some(CandidateKind::TitleOnly)
                    && let Some(parsed) = &parsed_search
                {
                    match fast_json_top_level_str(props_str, "title") {
                        FastJsonStr::Found(doc_title) => {
                            if scorer.score(parsed, doc_title, "").is_none() {
                                continue;
                            }
                            true
                        }
                        FastJsonStr::Missing => {
                            if scorer.score(parsed, "", "").is_none() {
                                continue;
                            }
                            true
                        }
                        FastJsonStr::Fallback => false,
                    }
                } else {
                    false
                };
                let props: JsonValue =
                    serde_json::from_str(props_str).unwrap_or_else(|_| json!({}));
                if !is_standalone_workspace_page(&props) {
                    continue;
                }
                if let Some(expected_folder) = folder.as_deref()
                    && props.get("folder").and_then(JsonValue::as_str) != Some(expected_folder)
                {
                    continue;
                }
                let title = props
                    .get("title")
                    .and_then(JsonValue::as_str)
                    .map(str::to_string);
                if !pre_matched_search && let Some(parsed) = &parsed_search {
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
                    if scorer
                        .score(parsed, title.as_deref().unwrap_or(""), body)
                        .is_none()
                    {
                        continue;
                    }
                }
                let created_at_str = row.get(1).and_then(str_ref).unwrap_or_default();
                let updated_at_str = row.get(2).and_then(str_ref).unwrap_or_default();
                let created_at = parse_timestamp(created_at_str);
                let updated_at = parse_timestamp(updated_at_str);
                if let Some(group) = &filter
                    && !matches_collection_filter(&props, created_at, updated_at, group)
                {
                    continue;
                }
                if let Some(cur) = &parsed_cursor
                    && !is_after_cursor(ordering, cur, id, created_at, updated_at, title.as_deref())
                {
                    continue;
                }
                let Some(doc) = document_from_row(row) else {
                    continue;
                };
                candidates.push(Candidate {
                    doc,
                    id,
                    created_at,
                    updated_at,
                    title,
                });
            }
        }

        candidates.sort_by(|left, right| {
            compare_documents(
                ordering,
                left.id,
                left.created_at,
                left.updated_at,
                left.title.as_deref(),
                right.id,
                right.created_at,
                right.updated_at,
                right.title.as_deref(),
            )
        });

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
                        last.title.as_deref(),
                    )
                    .format()
                })
            })
            .flatten();

        Ok(DocumentPage {
            items: candidates.into_iter().map(|c| c.doc).collect(),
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

        self.ensure_search_index_loaded()?;
        let mut doc_titles: Option<HashMap<DocumentId, String>> = parsed
            .tags
            .iter()
            .any(|tag| tag.kind == SearchTagKind::Reference)
            .then(|| self.collect_doc_titles());
        let empty_titles = HashMap::new();
        let user_names =
            self.expand_local_search(&mut parsed, doc_titles.as_ref().unwrap_or(&empty_titles))?;
        if parsed.has_unresolvable_tag() {
            return Ok(Vec::new());
        }
        let indexed_candidates = self.search_index.candidates(&parsed, offline_only);

        let mut hits: Vec<(DateTime<Utc>, DocumentSearchHit)> = Vec::new();
        let mut scorer = DocumentSearchScorer::default();
        let mut body_buf = String::new();
        if let Some(table) = self.glue.storage.items.get("documents") {
            for row in table.rows.values() {
                if row
                    .get(3)
                    .is_some_and(|value| !matches!(value, Value::Null))
                {
                    continue;
                }
                let Some(id_str) = row.first().and_then(str_ref) else {
                    continue;
                };
                let Ok(id) = DocumentId::parse(id_str) else {
                    continue;
                };
                let canonical = id.to_string();
                let slot = self.search_index.slot_of(&canonical);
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
                let props_str = row.get(5).and_then(str_ref).unwrap_or("{}");
                if let Some(expected_folder) = folder.as_deref()
                    && !props_str.contains(expected_folder)
                    && !props_str.contains('\\')
                {
                    continue;
                }
                let pre_scored = if kind == CandidateKind::TitleOnly {
                    match fast_json_top_level_str(props_str, "title") {
                        FastJsonStr::Found(doc_title) => {
                            let Some(rank) = scorer.score(&parsed, doc_title, "") else {
                                continue;
                            };
                            Some(rank)
                        }
                        FastJsonStr::Missing => {
                            let Some(rank) = scorer.score(&parsed, "", "") else {
                                continue;
                            };
                            Some(rank)
                        }
                        FastJsonStr::Fallback => None,
                    }
                } else {
                    None
                };
                let props: JsonValue =
                    serde_json::from_str(props_str).unwrap_or_else(|_| json!({}));
                if !is_standalone_workspace_page(&props) {
                    continue;
                }
                let doc_folder = props
                    .get("folder")
                    .and_then(JsonValue::as_str)
                    .unwrap_or_default();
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
                let title = props
                    .get("title")
                    .and_then(JsonValue::as_str)
                    .unwrap_or_default();
                let (rank, snippet) = if let Some(rank) = pre_scored {
                    (rank, None)
                } else {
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
                    (rank, snippet)
                };
                let Some(doc) = document_from_row(row) else {
                    continue;
                };
                let updated_at = parse_timestamp(&doc.updated_at);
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

    pub(crate) fn my_favorites(&mut self) -> Result<Vec<UserFavorite>, String> {
        let rows = self.select_rows(
            "SELECT target_type, target_id, position FROM user_favorites ORDER BY position ASC",
        )?;
        let mut items: Vec<UserFavorite> = rows
            .into_iter()
            .filter_map(|row| {
                Some(UserFavorite {
                    target_type: text(row.first()?)?,
                    target_id: text(row.get(1)?)?,
                    position: row.get(2).and_then(int_i32).unwrap_or(0),
                })
            })
            .collect();
        items.sort_by_key(|entry| entry.position);
        Ok(items)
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
        self.glue
            .execute("DELETE FROM user_favorites")
            .map_err(|error| error.to_string())?;
        for entry in &validated {
            let key = format!("{}|{}", entry.target_type, entry.target_id);
            self.glue
                .execute_with_params(
                    "INSERT INTO user_favorites (key, target_type, target_id, position) \
                     VALUES ($1, $2, $3, $4)",
                    gluesql::params![
                        key,
                        entry.target_type.clone(),
                        entry.target_id.clone(),
                        i64::from(entry.position)
                    ],
                )
                .map_err(|error| error.to_string())?;
        }
        Ok(validated
            .into_iter()
            .map(|entry| UserFavorite {
                target_type: entry.target_type,
                target_id: entry.target_id,
                position: entry.position,
            })
            .collect())
    }

    pub(crate) fn my_view_preferences(&mut self) -> Result<Vec<UserViewPreference>, String> {
        let rows = self.select_rows(
            "SELECT scope_key, view_mode, sort_by, sort_dir, group_by \
             FROM user_view_preferences ORDER BY scope_key ASC",
        )?;
        let mut prefs: Vec<UserViewPreference> = rows
            .into_iter()
            .filter_map(|row| {
                Some(UserViewPreference {
                    scope_key: text(row.first()?)?,
                    view_mode: text(row.get(1)?)?,
                    sort_by: text(row.get(2)?)?,
                    sort_dir: text(row.get(3)?)?,
                    group_by: text(row.get(4)?)?,
                })
            })
            .collect();
        prefs.sort_by(|left, right| left.scope_key.cmp(&right.scope_key));
        Ok(prefs)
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
        let existing = self.my_view_preferences()?;
        if !existing
            .iter()
            .any(|pref| pref.scope_key == record.scope_key)
            && existing.len() >= MAX_USER_VIEW_PREFERENCES
        {
            return Err(format!(
                "At most {MAX_USER_VIEW_PREFERENCES} view preferences may be saved"
            ));
        }
        self.glue
            .execute_with_params(
                "DELETE FROM user_view_preferences WHERE scope_key = $1",
                gluesql::params![record.scope_key.clone()],
            )
            .map_err(|error| error.to_string())?;
        let out = UserViewPreference {
            scope_key: record.scope_key,
            view_mode: record.view_mode.as_str().to_string(),
            sort_by: record.sort_by.as_str().to_string(),
            sort_dir: record.sort_dir.as_str().to_string(),
            group_by: record.group_by.as_str().to_string(),
        };
        self.glue
            .execute_with_params(
                "INSERT INTO user_view_preferences \
                     (scope_key, view_mode, sort_by, sort_dir, group_by) \
                 VALUES ($1, $2, $3, $4, $5)",
                gluesql::params![
                    out.scope_key.clone(),
                    out.view_mode.clone(),
                    out.sort_by.clone(),
                    out.sort_dir.clone(),
                    out.group_by.clone()
                ],
            )
            .map_err(|error| error.to_string())?;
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
            deduped.insert(record.scope_key.clone(), record);
        }
        if deduped.len() > MAX_USER_VIEW_PREFERENCES {
            return Err(format!(
                "At most {MAX_USER_VIEW_PREFERENCES} view preferences may be saved"
            ));
        }
        self.glue
            .execute("DELETE FROM user_view_preferences")
            .map_err(|error| error.to_string())?;
        for record in deduped.into_values() {
            self.glue
                .execute_with_params(
                    "INSERT INTO user_view_preferences \
                         (scope_key, view_mode, sort_by, sort_dir, group_by) \
                     VALUES ($1, $2, $3, $4, $5)",
                    gluesql::params![
                        record.scope_key,
                        record.view_mode.as_str().to_string(),
                        record.sort_by.as_str().to_string(),
                        record.sort_dir.as_str().to_string(),
                        record.group_by.as_str().to_string()
                    ],
                )
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn document(&mut self, id: &str) -> Result<Option<Document>, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| document_from_row(row))
            .find(|document| document.id == id))
    }

    pub(crate) fn all_documents(&mut self) -> Result<Vec<Document>, String> {
        let rows = self.select_rows(
            "SELECT id, created_at, updated_at, deleted_at, deleted_by, properties \
             FROM documents ORDER BY id DESC",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| document_from_row(row))
            .collect())
    }

    pub(crate) fn relations(
        &mut self,
        subject_id: Option<&str>,
        object_type: Option<&str>,
        object_id: Option<&str>,
    ) -> Result<Vec<AccessRelation>, String> {
        let rows = self.select_rows(
            "SELECT subject_id, object_type, object_id, relation \
             FROM relations ORDER BY subject_id, object_type, object_id",
        )?;
        Ok(rows
            .into_iter()
            .filter_map(|row| {
                Some(AccessRelation {
                    subject_id: text(row.first()?)?,
                    object_type: text(row.get(1)?)?,
                    object_id: text(row.get(2)?)?,
                    relation: text(row.get(3)?)?,
                })
            })
            .filter(|relation| {
                subject_id.is_none_or(|value| relation.subject_id == value)
                    && object_type.is_none_or(|value| relation.object_type == value)
                    && object_id.is_none_or(|value| relation.object_id == value)
            })
            .collect())
    }

    pub(crate) fn inherited_relations(
        &mut self,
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
            let Some(document) = self.document(object_id)? else {
                return Ok(Vec::new());
            };
            let properties: JsonValue =
                serde_json::from_str(&document.properties).unwrap_or_else(|_| json!({}));
            properties
                .get("folder")
                .and_then(JsonValue::as_str)
                .and_then(valid_folder_key)
                .map_or_default(|folder| AccessControl::folder_chain(&folder))
        };
        if chain.is_empty() {
            return Ok(Vec::new());
        }
        let to_auth = |rows: Vec<AccessRelation>| -> Vec<AuthAccessRelation> {
            rows.into_iter()
                .filter_map(|row| {
                    let subject_id = SubjectId::parse(&row.subject_id).ok()?;
                    Some(AuthAccessRelation {
                        subject_id,
                        object_type: row.object_type,
                        object_id: ObjectId::from(row.object_id),
                        relation: row.relation,
                    })
                })
                .collect()
        };
        let folder_rows = to_auth(self.relations(None, Some("folder"), None)?);
        let system_rows = to_auth(self.relations(None, Some("system"), None)?);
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

    fn sync_indexed_title(&mut self, canonical: &str, properties: &str) {
        if !self.search_index.contains(canonical) {
            return;
        }
        let title_text = serde_json::from_str::<JsonValue>(properties)
            .ok()
            .and_then(|value| {
                value
                    .get("title")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned)
            });
        let Some(title) = title_text else {
            return;
        };
        if let Some(table) = self.glue.storage.items.get_mut("document_search_index")
            && let Some(values) = table.rows.get_mut(&Key::Str(canonical.to_owned()))
            && let Some(slot) = values.get_mut(1)
        {
            *slot = Value::Str(title.clone());
        }
        self.search_index.update_title_if_present(canonical, &title);
    }

    pub(crate) fn upsert_document(&mut self, document: DocumentInput) -> Result<(), String> {
        let canonical = canonical_document_id(&document.id);
        let properties_copy = document.properties.clone();
        let (key, row) = document_to_storage_row(document);
        if let Some(table) = self.glue.storage.items.get_mut("documents") {
            table.rows.insert(key, row);
        }
        if !self.search_index.is_loaded() {
            let has_indexed = self
                .glue
                .storage
                .items
                .get("document_search_index")
                .is_some_and(|table| !table.rows.is_empty());
            if has_indexed {
                self.ensure_search_index_loaded()?;
            } else {
                self.search_index.mark_loaded();
            }
        }
        if !self.search_index.is_empty() {
            self.sync_indexed_title(&canonical, &properties_copy);
        }
        self.access_dirty = true;
        Ok(())
    }

    pub(crate) fn upsert_documents(&mut self, documents: Vec<DocumentInput>) -> Result<(), String> {
        for document in documents {
            self.upsert_document(document)?;
        }
        Ok(())
    }

    pub(crate) fn replace_documents(
        &mut self,
        documents: Vec<DocumentInput>,
    ) -> Result<(), String> {
        if !self.search_index.is_loaded() {
            let has_indexed = self
                .glue
                .storage
                .items
                .get("document_search_index")
                .is_some_and(|table| !table.rows.is_empty());
            if has_indexed {
                self.ensure_search_index_loaded()?;
            } else {
                self.search_index.mark_loaded();
            }
        }
        let sync_titles = !self.search_index.is_empty();
        let mut title_updates: Vec<(String, String)> = Vec::new();
        if let Some(table) = self.glue.storage.items.get_mut("documents") {
            table.rows.clear();
            for document in documents {
                if sync_titles {
                    let canonical = canonical_document_id(&document.id);
                    if self.search_index.contains(&canonical) {
                        title_updates.push((canonical, document.properties.clone()));
                    }
                }
                let (key, row) = document_to_storage_row(document);
                table.rows.insert(key, row);
            }
        }
        for (canonical, properties) in title_updates {
            self.sync_indexed_title(&canonical, &properties);
        }
        self.access_dirty = true;
        Ok(())
    }

    pub(crate) fn delete_document(&mut self, id: &str) -> Result<(), String> {
        if let Some(table) = self.glue.storage.items.get_mut("documents") {
            table.rows.remove(&Key::Str(id.to_owned()));
        }
        self.delete_document_search_index(id)?;
        self.access_dirty = true;
        Ok(())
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
        if relation == "owner" && object_type != "document" {
            return Err("Only documents have owners".to_string());
        }
        if relation != "owner"
            && self
                .relations(Some(subject_id), Some(object_type), Some(&object_id))?
                .iter()
                .any(|existing| existing.relation == "owner")
        {
            return Err("Transfer ownership instead of removing or demoting the owner".to_string());
        }
        if relation == "owner" {
            self.glue
                .execute_with_params(
                    "DELETE FROM relations \
                     WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
                    gluesql::params![object_type, object_id.as_str()],
                )
                .map_err(|error| error.to_string())?;
        }
        self.write_relation(subject_id, object_type, &object_id, relation)
    }

    fn write_relation(
        &mut self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Result<(), String> {
        let key = format!("{subject_id}|{object_type}|{object_id}");
        self.glue
            .execute_with_params(
                "DELETE FROM relations WHERE key = $1",
                gluesql::params![key.clone()],
            )
            .map_err(|error| error.to_string())?;
        if !relation.is_empty() {
            self.glue
                .execute_with_params(
                    "INSERT INTO relations (key, subject_id, object_type, object_id, relation) \
                     VALUES ($1, $2, $3, $4, $5)",
                    gluesql::params![key, subject_id, object_type, object_id, relation],
                )
                .map_err(|error| error.to_string())?;
        }
        self.access_dirty = true;
        self.relations_dirty = true;
        Ok(())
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
            if relation_value == "owner" && relation.object_type != "document" {
                return Err("Only documents have owners".to_string());
            }
            let object_id = if relation.object_type == "folder" {
                normalize_folder_key(&relation.object_id).unwrap_or(relation.object_id)
            } else {
                canonical_document_id(&relation.object_id)
            };
            prepared.push((
                relation.subject_id,
                relation.object_type,
                object_id,
                relation_value,
            ));
        }

        self.glue
            .execute("DELETE FROM relations")
            .map_err(|error| error.to_string())?;
        self.access_dirty = true;
        self.relations_dirty = true;
        for (subject_id, object_type, object_id, relation_value) in prepared {
            if relation_value == "owner" {
                self.glue
                    .execute_with_params(
                        "DELETE FROM relations \
                         WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
                        gluesql::params![object_type.as_str(), object_id.as_str()],
                    )
                    .map_err(|error| error.to_string())?;
            }
            self.write_relation(&subject_id, &object_type, &object_id, &relation_value)?;
        }
        Ok(())
    }

    pub(crate) fn uploaded_blobs(
        &mut self,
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

        let mut rows = self
            .all_uploaded_blobs()?
            .into_iter()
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
            .collect::<Vec<_>>();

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
                    id: row.id,
                    name: row.name,
                    media_type: row.media_type,
                    size: row.size,
                    sha256: row.sha256,
                    created_at: row.created_at,
                })
                .collect(),
            next_cursor,
        })
    }

    pub(crate) fn uploaded_blob_meta(
        &mut self,
        id: &str,
    ) -> Result<Option<LocalUploadedBlobMeta>, String> {
        let canonical = canonical_document_id(id);
        let payloads = self
            .glue
            .execute_with_params(
                "SELECT id, owner_id, width, height FROM uploaded_blobs WHERE id = $1",
                gluesql::params![canonical.as_str()],
            )
            .map_err(|error| error.to_string())?;
        for payload in payloads {
            if let Payload::Select { rows, .. } = payload
                && let Some(row) = rows.first()
            {
                let Some(row_id) = row.first().and_then(text) else {
                    return Ok(None);
                };
                return Ok(Some(LocalUploadedBlobMeta {
                    id: row_id,
                    owner_id: row.get(1).and_then(text).filter(|value| !value.is_empty()),
                    width: row.get(2).and_then(int_i32).and_then(valid_dimension),
                    height: row.get(3).and_then(int_i32).and_then(valid_dimension),
                }));
            }
        }
        Ok(None)
    }

    pub(crate) fn upsert_uploaded_blobs(
        &mut self,
        blobs: Vec<UploadedBlobInput>,
    ) -> Result<(), String> {
        if blobs.is_empty() {
            return Ok(());
        }
        let mut existing: HashMap<String, StoredUploadedBlob> = self
            .all_uploaded_blobs()?
            .into_iter()
            .map(|row| (row.id.clone(), row))
            .collect();
        for blob in blobs {
            let id = canonical_document_id(&blob.id);
            let prior = existing.get(&id);
            let stored = self.write_uploaded_blob(&id, blob, prior, None)?;
            existing.insert(id, stored);
        }
        Ok(())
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
        let existing = self.all_uploaded_blobs()?;
        let mut prior_by_id: HashMap<String, StoredUploadedBlob> = existing
            .iter()
            .map(|row| (row.id.clone(), row.clone()))
            .collect();

        let mut keep_ids = HashSet::with_capacity(blobs.len());
        let mut oldest: Option<(DateTime<Utc>, String)> = None;
        for blob in blobs {
            let id = canonical_document_id(&blob.id);
            keep_ids.insert(id.clone());
            let stored = self.write_uploaded_blob(&id, blob, prior_by_id.get(&id), Some(owner))?;
            if has_more && let Some(created_ts) = parse_timestamp_strict(&stored.created_at) {
                let key = (created_ts, id.clone());
                if oldest.as_ref().is_none_or(|current| key < *current) {
                    oldest = Some(key);
                }
            }
            prior_by_id.insert(id, stored);
        }

        for row in &existing {
            if row.owner_id.as_deref() != Some(owner) {
                continue;
            }
            if kind == BlobKindFilter::Image && !is_image_media_type(&row.media_type) {
                continue;
            }
            if keep_ids.contains(&row.id) {
                continue;
            }
            let should_delete = if !has_more {
                true
            } else if let Some((oldest_ts, oldest_id)) = &oldest {
                (parse_timestamp(&row.created_at), row.id.as_str())
                    >= (*oldest_ts, oldest_id.as_str())
            } else {
                false
            };
            if should_delete {
                self.glue
                    .execute_with_params(
                        "DELETE FROM uploaded_blobs WHERE id = $1",
                        gluesql::params![row.id.as_str()],
                    )
                    .map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    }

    fn all_uploaded_blobs(&mut self) -> Result<Vec<StoredUploadedBlob>, String> {
        let rows = self.select_rows(
            "SELECT id, owner_id, name, media_type, size, sha256, created_at, width, height \
             FROM uploaded_blobs",
        )?;
        Ok(rows
            .iter()
            .filter_map(|row| uploaded_blob_from_row(row))
            .collect())
    }

    fn write_uploaded_blob(
        &mut self,
        id: &str,
        incoming: UploadedBlobInput,
        prior: Option<&StoredUploadedBlob>,
        fallback_owner: Option<&str>,
    ) -> Result<StoredUploadedBlob, String> {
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
        let size_i32 = incoming.size.max(0);
        let size = i64::from(size_i32);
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
        let width_i32 = dims.map(|(w, _)| w);
        let height_i32 = dims.map(|(_, h)| h);
        let width = width_i32.map(i64::from);
        let height = height_i32.map(i64::from);

        self.glue
            .execute_with_params(
                "DELETE FROM uploaded_blobs WHERE id = $1",
                gluesql::params![id],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO uploaded_blobs \
                    (id, owner_id, name, media_type, size, sha256, created_at, width, height) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
                gluesql::params![
                    id,
                    owner_id.clone(),
                    name.clone(),
                    media_type.clone(),
                    size,
                    sha256.clone(),
                    created_at.clone(),
                    width,
                    height
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(StoredUploadedBlob {
            id: id.to_string(),
            owner_id,
            name,
            media_type,
            size: size_i32,
            sha256,
            created_at,
            width: width_i32,
            height: height_i32,
        })
    }

    pub(crate) fn users(&mut self) -> Result<Vec<DirectoryUser>, String> {
        let rows = self.select_rows(
            "SELECT id, username, groups_json, first_name, last_name, avatar_url \
             FROM users ORDER BY username, id",
        )?;
        Ok(rows
            .into_iter()
            .filter_map(|row| {
                let groups_json = row
                    .get(2)
                    .and_then(text)
                    .unwrap_or_else(|| "[]".to_string());
                let groups = serde_json::from_str::<Vec<String>>(&groups_json).unwrap_or_default();
                Some(DirectoryUser {
                    id: text(row.first()?)?,
                    username: row.get(1).and_then(text).unwrap_or_default(),
                    groups,
                    first_name: row.get(3).and_then(text),
                    last_name: row.get(4).and_then(text),
                    avatar_url: row.get(5).and_then(text),
                })
            })
            .collect())
    }

    pub(crate) fn replace_users(&mut self, users: Vec<DirectoryUserInput>) -> Result<(), String> {
        self.glue
            .execute("DELETE FROM users")
            .map_err(|error| error.to_string())?;
        for user in users {
            let groups_json =
                serde_json::to_string(&user.groups).unwrap_or_else(|_| "[]".to_string());
            self.glue
                .execute_with_params(
                    "DELETE FROM users WHERE id = $1",
                    gluesql::params![user.id.clone()],
                )
                .map_err(|error| error.to_string())?;
            self.glue
                .execute_with_params(
                    "INSERT INTO users (id, username, groups_json, first_name, last_name, avatar_url) \
                     VALUES ($1, $2, $3, $4, $5, $6)",
                    gluesql::params![
                        user.id,
                        user.username,
                        groups_json,
                        user.first_name,
                        user.last_name,
                        user.avatar_url
                    ],
                )
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn groups(&mut self) -> Result<Vec<GroupSummary>, String> {
        let rows = self.select_rows("SELECT name, builtin FROM groups")?;
        let mut groups: Vec<GroupSummary> = rows
            .into_iter()
            .filter_map(|row| {
                Some(GroupSummary {
                    name: text(row.first()?)?,
                    builtin: row.get(1).and_then(text).as_deref() == Some("1"),
                })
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
        Ok(groups)
    }

    pub(crate) fn replace_groups(&mut self, groups: Vec<GroupSummaryInput>) -> Result<(), String> {
        self.glue
            .execute("DELETE FROM groups")
            .map_err(|error| error.to_string())?;
        for group in groups {
            let builtin = if group.builtin { "1" } else { "0" };
            self.glue
                .execute_with_params(
                    "DELETE FROM groups WHERE name = $1",
                    gluesql::params![group.name.clone()],
                )
                .map_err(|error| error.to_string())?;
            self.glue
                .execute_with_params(
                    "INSERT INTO groups (name, builtin) VALUES ($1, $2)",
                    gluesql::params![group.name, builtin],
                )
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    fn read_singleton(&mut self, key: &str) -> Result<Option<String>, String> {
        let rows = self.select_rows("SELECT key, payload FROM singleton_cache")?;
        Ok(rows.into_iter().find_map(|row| {
            if row.first().and_then(text).as_deref() == Some(key) {
                row.get(1).and_then(text)
            } else {
                None
            }
        }))
    }

    fn write_singleton(&mut self, key: &str, payload: &str) -> Result<(), String> {
        self.glue
            .execute_with_params(
                "DELETE FROM singleton_cache WHERE key = $1",
                gluesql::params![key],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO singleton_cache (key, payload) VALUES ($1, $2)",
                gluesql::params![key, payload],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn delete_singleton(&mut self, key: &str) -> Result<(), String> {
        self.glue
            .execute_with_params(
                "DELETE FROM singleton_cache WHERE key = $1",
                gluesql::params![key],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) fn theme_catalog(&mut self) -> Result<ThemeCatalog, String> {
        let Some(raw) = self.read_singleton(CACHE_KEY_THEME_CATALOG)? else {
            return Ok(default_theme_catalog());
        };
        Ok(serde_json::from_str(&raw).unwrap_or_else(|_| default_theme_catalog()))
    }

    pub(crate) fn set_theme_catalog(
        &mut self,
        workspace_default_id: Option<String>,
        themes_json: String,
    ) -> Result<(), String> {
        let catalog = ThemeCatalog {
            workspace_default_id,
            themes_json,
        };
        let payload = serde_json::to_string(&catalog).map_err(|error| error.to_string())?;
        self.write_singleton(CACHE_KEY_THEME_CATALOG, &payload)
    }

    pub(crate) fn my_appearance(&mut self) -> Result<UserAppearance, String> {
        let Some(raw) = self.read_singleton(CACHE_KEY_MY_APPEARANCE)? else {
            return Ok(default_user_appearance());
        };
        Ok(serde_json::from_str(&raw).unwrap_or_else(|_| default_user_appearance()))
    }

    pub(crate) fn set_my_appearance(&mut self, appearance: &UserAppearance) -> Result<(), String> {
        let payload = serde_json::to_string(appearance).map_err(|error| error.to_string())?;
        self.write_singleton(CACHE_KEY_MY_APPEARANCE, &payload)
    }

    pub(crate) fn clear_private_caches(
        &mut self,
        clear_theme_catalog: bool,
        keep_public_document_ids: &HashSet<String>,
    ) -> Result<(), String> {
        for sql in [
            "DELETE FROM uploaded_blobs",
            "DELETE FROM users",
            "DELETE FROM groups",
            "DELETE FROM document_activities",
            "DELETE FROM user_activity_pages",
            "DELETE FROM user_document_pages",
            "DELETE FROM user_favorites",
            "DELETE FROM user_view_preferences",
        ] {
            self.glue.execute(sql).map_err(|error| error.to_string())?;
        }
        self.delete_singleton(CACHE_KEY_MY_APPEARANCE)?;
        self.delete_singleton(CACHE_KEY_PLUGIN_CATALOG)?;
        if clear_theme_catalog {
            self.delete_singleton(CACHE_KEY_THEME_CATALOG)?;
        }
        let keep: HashSet<String> = keep_public_document_ids
            .iter()
            .map(|id| canonical_document_id(id))
            .collect();
        for table in [
            "document_automations",
            "document_search_index",
            "document_search_chunks",
        ] {
            let rows = self.select_rows(&format!("SELECT document_id FROM {table}"))?;
            let evicted: HashSet<String> = rows
                .into_iter()
                .filter_map(|row| row.first().and_then(text))
                .filter(|doc_id| !keep.contains(&canonical_document_id(doc_id)))
                .collect();
            for doc_id in evicted {
                self.glue
                    .execute_with_params(
                        format!("DELETE FROM {table} WHERE document_id = $1"),
                        gluesql::params![doc_id.as_str()],
                    )
                    .map_err(|error| error.to_string())?;
                if table == "document_search_index" {
                    self.search_index.remove(&canonical_document_id(&doc_id));
                }
            }
        }
        Ok(())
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
        let mut current = self.my_appearance()?;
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
        self.set_my_appearance(&current)?;
        Ok(current)
    }

    pub(crate) fn plugin_catalog(&mut self) -> Result<PluginCatalog, String> {
        let Some(raw) = self.read_singleton(CACHE_KEY_PLUGIN_CATALOG)? else {
            return Ok(default_plugin_catalog());
        };
        Ok(serde_json::from_str(&raw).unwrap_or_else(|_| default_plugin_catalog()))
    }

    pub(crate) fn set_plugin_catalog(&mut self, plugins_json: String) -> Result<(), String> {
        let catalog = PluginCatalog { plugins_json };
        let payload = serde_json::to_string(&catalog).map_err(|error| error.to_string())?;
        self.write_singleton(CACHE_KEY_PLUGIN_CATALOG, &payload)
    }

    pub(crate) fn document_automations(
        &mut self,
        document_id: &str,
    ) -> Result<Vec<DocumentAutomationStatus>, String> {
        let id = canonical_document_id(document_id);
        let rows = self.select_rows("SELECT document_id, payload FROM document_automations")?;
        let raw = rows.into_iter().find_map(|row| {
            if row.first().and_then(text).as_deref() == Some(id.as_str()) {
                row.get(1).and_then(text)
            } else {
                None
            }
        });
        let Some(raw) = raw else {
            return Ok(Vec::new());
        };
        Ok(serde_json::from_str(&raw).unwrap_or_default())
    }

    pub(crate) fn set_document_automations(
        &mut self,
        document_id: &str,
        statuses_json: &str,
    ) -> Result<(), String> {
        let id = canonical_document_id(document_id);
        let statuses: Vec<DocumentAutomationStatus> = serde_json::from_str(statuses_json)
            .map_err(|error| format!("Invalid automation status JSON: {error}"))?;
        let normalized = serde_json::to_string(&statuses).map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "DELETE FROM document_automations WHERE document_id = $1",
                gluesql::params![id.clone()],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO document_automations (document_id, payload) VALUES ($1, $2)",
                gluesql::params![id, normalized],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) fn document_activity(
        &mut self,
        document_id: &str,
    ) -> Result<DocumentActivity, String> {
        let id = canonical_document_id(document_id);
        let rows = self.select_rows("SELECT document_id, payload FROM document_activities")?;
        let raw = rows.into_iter().find_map(|row| {
            if row.first().and_then(text).as_deref() == Some(id.as_str()) {
                row.get(1).and_then(text)
            } else {
                None
            }
        });
        let Some(raw) = raw else {
            return Err("Document activity is not cached offline.".to_string());
        };
        serde_json::from_str(&raw)
            .map_err(|_| "Document activity is not cached offline.".to_string())
    }

    pub(crate) fn set_document_activity(
        &mut self,
        document_id: &str,
        activity_json: &str,
    ) -> Result<(), String> {
        let id = canonical_document_id(document_id);
        let activity: DocumentActivity = serde_json::from_str(activity_json)
            .map_err(|error| format!("Invalid document activity JSON: {error}"))?;
        let normalized = serde_json::to_string(&activity).map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "DELETE FROM document_activities WHERE document_id = $1",
                gluesql::params![id.clone()],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO document_activities (document_id, payload) VALUES ($1, $2)",
                gluesql::params![id, normalized],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) fn user_activity(
        &mut self,
        user_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<UserActivityPage, String> {
        let cursor_key = before.unwrap_or("");
        let rows =
            self.select_rows("SELECT user_id, cursor_key, payload FROM user_activity_pages")?;
        let raw = rows.into_iter().find_map(|row| {
            if row.first().and_then(text).as_deref() == Some(user_id)
                && row.get(1).and_then(text).as_deref() == Some(cursor_key)
            {
                row.get(2).and_then(text)
            } else {
                None
            }
        });
        let Some(raw) = raw else {
            return Err(if before.is_some() {
                "Older activity pages are not cached offline.".to_string()
            } else {
                "This profile is not cached offline.".to_string()
            });
        };
        let mut page: UserActivityPage = serde_json::from_str(&raw)
            .map_err(|_| "This profile is not cached offline.".to_string())?;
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
        let normalized = serde_json::to_string(&page).map_err(|error| error.to_string())?;
        let cursor_key = before.unwrap_or("");
        if before.is_none() {
            self.glue
                .execute_with_params(
                    "DELETE FROM user_activity_pages WHERE user_id = $1",
                    gluesql::params![user_id],
                )
                .map_err(|error| error.to_string())?;
        }
        let key = format!("{user_id}|{cursor_key}");
        self.glue
            .execute_with_params(
                "DELETE FROM user_activity_pages WHERE key = $1",
                gluesql::params![key.clone()],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO user_activity_pages (key, user_id, cursor_key, payload) \
                 VALUES ($1, $2, $3, $4)",
                gluesql::params![key, user_id, cursor_key, normalized],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub(crate) fn user_documents(
        &mut self,
        user_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<DocumentPage, String> {
        let cursor_key = before.unwrap_or("");
        let rows =
            self.select_rows("SELECT user_id, cursor_key, payload FROM user_document_pages")?;
        let raw = rows.into_iter().find_map(|row| {
            if row.first().and_then(text).as_deref() == Some(user_id)
                && row.get(1).and_then(text).as_deref() == Some(cursor_key)
            {
                row.get(2).and_then(text)
            } else {
                None
            }
        });
        let Some(raw) = raw else {
            return Err(if before.is_some() {
                "Older created-page lists are not cached offline.".to_string()
            } else {
                "This profile is not cached offline.".to_string()
            });
        };
        let mut page: DocumentPage = serde_json::from_str(&raw)
            .map_err(|_| "This profile is not cached offline.".to_string())?;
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
        let normalized = serde_json::to_string(&page).map_err(|error| error.to_string())?;
        let cursor_key = before.unwrap_or("");
        if before.is_none() {
            self.glue
                .execute_with_params(
                    "DELETE FROM user_document_pages WHERE user_id = $1",
                    gluesql::params![user_id],
                )
                .map_err(|error| error.to_string())?;
        }
        let key = format!("{user_id}|{cursor_key}");
        self.glue
            .execute_with_params(
                "DELETE FROM user_document_pages WHERE key = $1",
                gluesql::params![key.clone()],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO user_document_pages (key, user_id, cursor_key, payload) \
                 VALUES ($1, $2, $3, $4)",
                gluesql::params![key, user_id, cursor_key, normalized],
            )
            .map_err(|error| error.to_string())?;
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
        let canonical = canonical_document_id(id);
        let Some(existing) = self.document(&canonical)? else {
            return Err("Not found".to_string());
        };
        if existing.deleted_at.is_some() {
            return Err("Not found".to_string());
        }
        let mut merged = match serde_json::from_str::<JsonValue>(&existing.properties) {
            Ok(JsonValue::Object(map)) => map,
            _ => serde_json::Map::new(),
        };
        for (key, value) in updates {
            merged.insert(key, value);
        }
        let next_properties = JsonValue::Object(merged).to_string();
        let next_input = DocumentInput {
            id: existing.id.clone(),
            created_at: existing.created_at.clone(),
            updated_at: existing.updated_at.clone(),
            deleted_at: existing.deleted_at,
            deleted_by: existing.deleted_by,
            properties: next_properties.clone(),
        };
        self.upsert_document(next_input)?;
        Ok(Document::from_parts(
            existing.id,
            existing.created_at,
            existing.updated_at,
            None,
            None,
            next_properties,
        ))
    }

    pub(crate) fn add_blob_reference(
        &mut self,
        blob_id: &str,
        document_id: &str,
    ) -> Result<(), String> {
        let canonical_blob = canonical_document_id(blob_id);
        let canonical_doc = canonical_document_id(document_id);
        let Some(existing) = self.document(&canonical_blob)? else {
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
        })
    }

    pub(crate) fn prune_caches(
        &mut self,
        keep_document_ids: Option<&HashSet<String>>,
        deleted_user_ids: &HashSet<String>,
    ) -> Result<(), String> {
        let canonical_keep = keep_document_ids.map(|keep| {
            keep.iter()
                .map(|id| canonical_document_id(id))
                .collect::<HashSet<_>>()
        });
        if let Some(keep) = canonical_keep.as_ref() {
            for table in [
                "document_automations",
                "document_activities",
                "document_search_index",
                "document_search_chunks",
            ] {
                let rows = self.select_rows(&format!("SELECT document_id FROM {table}"))?;
                let evicted: HashSet<String> = rows
                    .into_iter()
                    .filter_map(|row| row.first().and_then(text))
                    .filter(|doc_id| !keep.contains(&canonical_document_id(doc_id)))
                    .collect();
                for doc_id in evicted {
                    self.glue
                        .execute_with_params(
                            format!("DELETE FROM {table} WHERE document_id = $1"),
                            gluesql::params![doc_id.as_str()],
                        )
                        .map_err(|error| error.to_string())?;
                    if table == "document_search_index" {
                        self.search_index.remove(&canonical_document_id(&doc_id));
                    }
                }
            }
        }
        if !deleted_user_ids.is_empty() {
            for user_id in deleted_user_ids {
                for sql in [
                    "DELETE FROM uploaded_blobs WHERE owner_id = $1",
                    "DELETE FROM users WHERE id = $1",
                    "DELETE FROM relations WHERE subject_id = $1",
                    "DELETE FROM user_activity_pages WHERE user_id = $1",
                    "DELETE FROM user_document_pages WHERE user_id = $1",
                ] {
                    self.glue
                        .execute_with_params(sql, gluesql::params![user_id.as_str()])
                        .map_err(|error| error.to_string())?;
                }
            }
            self.access_dirty = true;
            self.relations_dirty = true;
            let activity_rows =
                self.select_rows("SELECT document_id, payload FROM document_activities")?;
            for row in activity_rows {
                let (Some(doc_id), Some(payload)) =
                    (row.first().and_then(text), row.get(1).and_then(text))
                else {
                    continue;
                };
                if let Ok(mut activity) = serde_json::from_str::<DocumentActivity>(&payload) {
                    let mut changed = false;
                    for person in [
                        &mut activity.author,
                        &mut activity.last_editor,
                        &mut activity.deleted_by,
                    ]
                    .into_iter()
                    .flatten()
                    {
                        if deleted_user_ids.contains(&person.id) && person.username.is_some() {
                            person.username = None;
                            changed = true;
                        }
                    }
                    if changed {
                        let next_payload =
                            serde_json::to_string(&activity).map_err(|error| error.to_string())?;
                        self.glue
                            .execute_with_params(
                                "UPDATE document_activities SET payload = $1 WHERE document_id = $2",
                                gluesql::params![next_payload, doc_id],
                            )
                            .map_err(|error| error.to_string())?;
                    }
                }
            }
        }
        if let Some(keep) = canonical_keep.as_ref() {
            let activity_rows = self
                .select_rows("SELECT key, user_id, cursor_key, payload FROM user_activity_pages")?;
            for row in activity_rows {
                let (Some(key), Some(payload)) =
                    (row.first().and_then(text), row.get(3).and_then(text))
                else {
                    continue;
                };
                if let Ok(mut page) = serde_json::from_str::<UserActivityPage>(&payload) {
                    let before_len = page.items.len();
                    page.items
                        .retain(|entry| keep.contains(&canonical_document_id(&entry.document.id)));
                    if page.items.len() != before_len {
                        let next_payload =
                            serde_json::to_string(&page).map_err(|error| error.to_string())?;
                        self.glue
                            .execute_with_params(
                                "UPDATE user_activity_pages SET payload = $1 WHERE key = $2",
                                gluesql::params![next_payload, key],
                            )
                            .map_err(|error| error.to_string())?;
                    }
                }
            }
            let document_rows = self
                .select_rows("SELECT key, user_id, cursor_key, payload FROM user_document_pages")?;
            for row in document_rows {
                let (Some(key), Some(payload)) =
                    (row.first().and_then(text), row.get(3).and_then(text))
                else {
                    continue;
                };
                if let Ok(mut page) = serde_json::from_str::<DocumentPage>(&payload) {
                    let before_len = page.items.len();
                    page.items
                        .retain(|doc| keep.contains(&canonical_document_id(&doc.id)));
                    if page.items.len() != before_len {
                        let next_payload =
                            serde_json::to_string(&page).map_err(|error| error.to_string())?;
                        self.glue
                            .execute_with_params(
                                "UPDATE user_document_pages SET payload = $1 WHERE key = $2",
                                gluesql::params![next_payload, key],
                            )
                            .map_err(|error| error.to_string())?;
                    }
                }
            }
        }
        Ok(())
    }
    pub(crate) fn folder_property_schemas(&mut self) -> Result<Vec<FolderPropertySchema>, String> {
        let rows = self.select_rows(
            "SELECT folder_key, schema_json, version, updated_at \
             FROM folder_property_schemas ORDER BY folder_key ASC",
        )?;
        let mut schemas = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(folder_key) = row.first().and_then(text) else {
                continue;
            };
            let entries_json = row
                .get(1)
                .and_then(text)
                .unwrap_or_else(|| "[]".to_string());
            let version = row
                .get(2)
                .and_then(int_i64)
                .and_then(|value| u64::try_from(value).ok())
                .unwrap_or(0);
            let updated_at = row.get(3).and_then(text).unwrap_or_default();
            schemas.push(FolderPropertySchema {
                folder_key,
                entries_json,
                version: version.to_string(),
                updated_at,
            });
        }
        Ok(schemas)
    }

    pub(crate) fn folder_property_schema(
        &mut self,
        folder_key: &str,
    ) -> Result<ResolvedFolderPropertySchema, String> {
        let normalized =
            normalize_folder_key(folder_key).ok_or_else(|| "Invalid folder key".to_string())?;
        let stored = self.folder_property_schemas()?;
        let records: Vec<FolderPropertySchemaRecord> = stored
            .into_iter()
            .map(|schema| {
                let entries: Vec<PropertySchemaEntry> =
                    serde_json::from_str(&schema.entries_json).unwrap_or_default();
                let version = schema.version.parse::<u64>().unwrap_or(0);
                FolderPropertySchemaRecord {
                    folder_key: schema.folder_key,
                    entries,
                    version,
                    updated_at: schema.updated_at,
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
        self.glue
            .execute("DELETE FROM folder_property_schemas")
            .map_err(|error| error.to_string())?;
        for schema in schemas {
            self.upsert_folder_property_schema(schema)?;
        }
        Ok(())
    }

    pub(crate) fn upsert_folder_property_schema(
        &mut self,
        schema: FolderPropertySchemaInput,
    ) -> Result<(), String> {
        let folder_key = normalize_folder_key(&schema.folder_key)
            .ok_or_else(|| "Invalid folder key".to_string())?;
        let version = schema.version.parse::<i64>().unwrap_or(0).max(0);
        self.glue
            .execute_with_params(
                "DELETE FROM folder_property_schemas WHERE folder_key = $1",
                gluesql::params![folder_key.as_str()],
            )
            .map_err(|error| error.to_string())?;
        self.glue
            .execute_with_params(
                "INSERT INTO folder_property_schemas (folder_key, schema_json, version, updated_at) \
                 VALUES ($1, $2, $3, $4)",
                gluesql::params![folder_key, schema.entries_json, version, schema.updated_at],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn select_rows(&mut self, sql: &str) -> Result<Vec<Vec<Value>>, String> {
        let payloads = self.glue.execute(sql).map_err(|error| error.to_string())?;
        let mut rows = Vec::new();
        for payload in payloads {
            if let Payload::Select { rows: selected, .. } = payload {
                rows.extend(selected);
            }
        }
        Ok(rows)
    }
}

fn text(value: &Value) -> Option<String> {
    match value {
        Value::Str(value) => Some(value.clone()),
        Value::I64(value) => Some(value.to_string()),
        _ => None,
    }
}

fn int_i32(value: &Value) -> Option<i32> {
    match value {
        Value::I64(value) => i32::try_from(*value).ok(),
        _ => None,
    }
}

fn int_i64(value: &Value) -> Option<i64> {
    match value {
        Value::I64(value) => Some(*value),
        _ => None,
    }
}
