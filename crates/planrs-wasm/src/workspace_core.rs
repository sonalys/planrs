use std::collections::{BTreeMap, HashMap, HashSet, hash_map::Entry};
use std::sync::Mutex;

use planrs_api::{AccessRelation as ApiAccessRelation, DocumentId, UserId};
use planrs_auth::{AccessControl, MAX_ANCESTORS, MEMBER_GROUP, Principal};
use planrs_local_graphql::{
    Document as GraphqlDocument, DocumentInput, LocalGraphql, RelationInput, UserFavoriteInput,
    UserViewPreferenceInput,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};

use planrs_crdt::{CrdtDocument, PAGES_BY_ID, STRUCTURAL_PROPERTY_KEYS, SearchTextUpdate};
const BLOB_ROW_KEYS: [&str; 7] = [
    "referrers",
    "path",
    "state",
    "media_type",
    "size",
    "sha256",
    "name",
];
const CORE_SNAPSHOT_MAGIC: &[u8] = b"planrs-core\0";
const CORE_SNAPSHOT_VERSION: u32 = 7;
const MAX_CACHED_DOCUMENTS: usize = 16;

struct AccessState {
    access: AccessControl,
    trashed: HashSet<DocumentId>,
    stale: bool,
}

pub struct WorkspaceCore {
    pages_by_id: bool,
    graphql: LocalGraphql,
    documents: HashMap<String, CrdtDocument>,
    document_lru: HashMap<String, u64>,
    lru_clock: u64,
    rows_replaced: HashSet<String>,
    relations: Vec<ApiAccessRelation>,
    graphql_relations_stale: bool,
    access_state: Mutex<AccessState>,
    principal: Principal,
    offline_set: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct CoreSnapshotHeader {
    version: u32,
    documents: Vec<(String, Vec<u8>)>,
    relations: Vec<ApiAccessRelation>,
    groups: Option<Vec<String>>,
    offline_set: Vec<String>,
}

#[derive(Serialize)]
struct CoreSnapshotHeaderRef<'a> {
    version: u32,
    documents: &'a [(String, Vec<u8>)],
    relations: &'a [ApiAccessRelation],
    groups: Option<&'a [String]>,
    offline_set: &'a [String],
}

#[derive(Deserialize)]
struct RawDocumentImport {
    id: DocumentId,
    created_at: String,
    updated_at: String,
    #[serde(default)]
    deleted_at: Option<String>,
    #[serde(default)]
    deleted_by: Option<UserId>,
    properties: Box<RawValue>,
}

#[derive(Deserialize, Default)]
struct ParentOnly {
    #[serde(default)]
    parent: Option<Value>,
}

fn extract_parent_id(properties_json: &str) -> Option<DocumentId> {
    serde_json::from_str::<ParentOnly>(properties_json)
        .ok()
        .and_then(|row| row.parent)
        .and_then(|val| val.as_str().and_then(|s| DocumentId::parse(s).ok()))
}

impl WorkspaceCore {
    pub fn new() -> Self {
        let principal = Principal::authenticated([MEMBER_GROUP]);
        Self {
            pages_by_id: PAGES_BY_ID,
            graphql: LocalGraphql::new(),
            documents: HashMap::new(),
            document_lru: HashMap::new(),
            lru_clock: 0,
            rows_replaced: HashSet::new(),
            relations: Vec::new(),
            graphql_relations_stale: false,
            access_state: Mutex::new(AccessState {
                access: AccessControl::for_principal(principal.clone(), Vec::new(), []),
                trashed: HashSet::new(),
                stale: false,
            }),
            principal,
            offline_set: Vec::new(),
        }
    }

    pub fn import_workspace(
        &mut self,
        documents_json: &str,
        relations_json: &str,
        groups_json: &str,
        offline_set_json: &str,
    ) -> Result<(), String> {
        let documents: Vec<RawDocumentImport> =
            serde_json::from_str(documents_json).map_err(|error| error.to_string())?;
        let relations: Vec<ApiAccessRelation> =
            serde_json::from_str(relations_json).map_err(|error| error.to_string())?;
        let groups: Option<Vec<String>> =
            serde_json::from_str(groups_json).map_err(|error| error.to_string())?;
        let offline_set: Vec<String> = if offline_set_json.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(offline_set_json).map_err(|error| error.to_string())?
        };
        let principal = match groups {
            Some(groups) => Principal::authenticated(groups),
            None => Principal::Public,
        };
        let is_public = principal.is_public();
        let was_authenticated = !self.principal.is_public();
        let keep_indices = filter_document_indices(&documents, &offline_set, !is_public);
        let all_kept = keep_indices.len() == documents.len();
        let mut keep_mask = if all_kept {
            Vec::new()
        } else {
            let mut mask = vec![false; documents.len()];
            for idx in &keep_indices {
                mask[*idx] = true;
            }
            mask
        };
        let needs_all_ids = !is_public && !all_kept && self.graphql.has_document_caches();
        let mut skipped_ids = if needs_all_ids {
            Vec::with_capacity(documents.len() - keep_indices.len())
        } else {
            Vec::new()
        };
        let mut document_inputs = Vec::with_capacity(keep_indices.len());
        for (idx, document) in documents.into_iter().enumerate() {
            if !all_kept && !keep_mask[idx] {
                if needs_all_ids {
                    skipped_ids.push(document.id.to_string());
                }
                continue;
            }
            document_inputs.push(DocumentInput {
                id: document.id.to_string(),
                created_at: document.created_at,
                updated_at: document.updated_at,
                deleted_at: document.deleted_at,
                deleted_by: document.deleted_by.map(|id| id.to_string()),
                properties: document.properties.get().to_owned(),
            });
        }
        keep_mask.clear();
        let needs_live_set = is_public || !self.documents.is_empty();
        let live_documents = if needs_live_set {
            document_inputs
                .iter()
                .map(|document| document.id.clone())
                .collect::<HashSet<_>>()
        } else {
            HashSet::new()
        };
        if !self.documents.is_empty() {
            self.documents.retain(|id, _| live_documents.contains(id));
            self.document_lru
                .retain(|id, _| live_documents.contains(id));
        }

        if is_public {
            self.graphql
                .clear_private_caches(was_authenticated, &live_documents)?;
        } else if self.graphql.has_document_caches() {
            let mut all_document_ids = if needs_live_set {
                live_documents
            } else {
                document_inputs
                    .iter()
                    .map(|document| document.id.clone())
                    .collect::<HashSet<_>>()
            };
            all_document_ids.extend(skipped_ids);
            self.graphql.prune_document_caches(&all_document_ids)?;
        }

        self.graphql.replace_documents(document_inputs)?;
        if self.documents.is_empty() {
            self.rows_replaced.clear();
        } else {
            self.rows_replaced = self.documents.keys().cloned().collect();
            self.redeclare_documents()?;
        }
        self.graphql.clear_relations()?;
        self.relations = relations;
        self.graphql_relations_stale = !self.relations.is_empty();
        self.principal = principal;
        self.offline_set = offline_set;
        self.mark_access_stale();
        let _ = self.graphql.take_access_dirty();
        self.graphql.mark_core_dirty();
        Ok(())
    }
    fn redeclare_documents(&mut self) -> Result<(), String> {
        for (id, document) in &mut self.documents {
            let row = row_properties(self.graphql.document(id)?.as_ref());
            if new_document(self.pages_by_id, id, &row)?.declared_page() == document.declared_page()
            {
                continue;
            }
            let mut fresh = CrdtDocument::rebuild(&document.encode_state());
            fresh
                .declare_from_row(
                    self.pages_by_id,
                    id,
                    row.get("content_type").and_then(Value::as_str),
                )
                .map_err(|error| error.to_string())?;
            fresh.take_properties_changed();
            *document = fresh;
        }
        Ok(())
    }

    fn ensure_graphql_relations_synced(&mut self) {
        if !self.graphql_relations_stale {
            return;
        }
        let relation_inputs = self
            .relations
            .iter()
            .filter(|relation| projection_accepts(relation))
            .map(|relation| RelationInput {
                subject_id: relation.subject_id.to_string(),
                object_type: relation.object_type.clone(),
                object_id: relation.object_id.to_string(),
                relation: relation.relation.clone(),
            })
            .collect::<Vec<_>>();
        let was_core_dirty = self.graphql.take_core_dirty();
        if self.graphql.replace_relations(relation_inputs).is_ok() {
            let _ = self.graphql.take_access_dirty();
            let _ = self.graphql.take_core_dirty();
            if was_core_dirty {
                self.graphql.mark_core_dirty();
            }
            self.graphql_relations_stale = false;
        } else if was_core_dirty {
            self.graphql.mark_core_dirty();
        }
    }

    pub fn execute(&mut self, query: &str, variables_json: &str) -> String {
        if self.graphql_relations_stale
            && (query.contains("elation") || query.contains("pruneCaches"))
        {
            self.ensure_graphql_relations_synced();
        }
        let output = self.graphql.execute(query, variables_json, None);
        self.sync_after_mutation();
        output
    }

    fn sync_after_mutation(&mut self) {
        let (access_dirty, relations_dirty) = self.graphql.take_access_dirty();
        if relations_dirty && let Ok(rows) = self.graphql.all_relations() {
            let unprojected: Vec<ApiAccessRelation> = self
                .relations
                .iter()
                .filter(|relation| !projection_accepts(relation))
                .cloned()
                .collect();
            let mut next = rows
                .into_iter()
                .filter_map(|row| {
                    let subject_id = planrs_api::SubjectId::parse(&row.subject_id).ok()?;
                    Some(ApiAccessRelation {
                        subject_id,
                        object_type: row.object_type,
                        object_id: planrs_api::ObjectId::from(row.object_id),
                        relation: row.relation,
                    })
                })
                .collect::<Vec<_>>();
            next.extend(unprojected);
            self.relations = next;
            self.graphql_relations_stale = false;
        }
        if access_dirty || relations_dirty {
            self.mark_access_stale();
        }
    }

    pub fn apply_update(&mut self, document_id: &str, update: &[u8]) -> Result<bool, String> {
        let existing = self.graphql.document(document_id)?;
        let row = row_properties(existing.as_ref());
        let is_new = !self.documents.contains_key(document_id);
        self.touch_document_lru(document_id);
        let document = match self.documents.entry(document_id.to_string()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                entry.insert(new_document(self.pages_by_id, document_id, &row)?)
            }
        };
        document
            .apply_update(update)
            .map_err(|error| error.to_string())?;
        let changed = document.take_properties_changed();
        let replaced = self.rows_replaced.remove(document_id);
        let search_update = if is_new || replaced {
            Some(SearchTextUpdate::Replace(document.extract_search_chunks()))
        } else {
            document.take_search_text_update()
        };
        let properties_json = if changed || replaced {
            let properties = document
                .get_properties()
                .map_err(|error| error.to_string())?;
            let blob = row.get("content_type").and_then(Value::as_str) == Some("blob");
            let mut next: serde_json::Map<String, Value> = row
                .into_iter()
                .filter(|(key, _)| {
                    STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str())
                        || (blob && BLOB_ROW_KEYS.contains(&key.as_str()))
                })
                .collect();
            next.extend(
                properties
                    .into_iter()
                    .filter(|(key, _)| !STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str())),
            );
            Value::Object(next).to_string()
        } else {
            existing
                .as_ref()
                .map_or_else(|| "{}".to_string(), |document| document.properties.clone())
        };
        let now = chrono::Utc::now().to_rfc3339();
        let created_at = existing
            .as_ref()
            .map_or_else(|| now.clone(), |document| document.created_at.clone());
        let title_text = serde_json::from_str::<Value>(&properties_json)
            .ok()
            .and_then(|value| {
                value
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        self.graphql.upsert_document(DocumentInput {
            id: document_id.to_string(),
            created_at,
            updated_at: now,
            deleted_at: existing
                .as_ref()
                .and_then(|document| document.deleted_at.clone()),
            deleted_by: existing
                .as_ref()
                .and_then(|document| document.deleted_by.clone()),
            properties: properties_json,
        })?;
        match search_update {
            Some(SearchTextUpdate::Replace(chunks)) => {
                self.graphql.replace_document_search_chunks(
                    document_id,
                    &title_text,
                    &chunks,
                    true,
                )?;
            }
            Some(SearchTextUpdate::Patch(delta)) => {
                self.graphql.patch_document_search_chunks(
                    document_id,
                    &title_text,
                    &delta.upserts,
                    &delta.deletes,
                    true,
                )?;
            }
            None => {}
        }
        Ok(true)
    }

    pub fn index_document_state(
        &mut self,
        document_id: &str,
        state: &[u8],
        offline_available: bool,
    ) -> Result<bool, String> {
        self.index_document_state_inner(document_id, state, offline_available, false)
    }

    pub fn reset_document_state(
        &mut self,
        document_id: &str,
        state: &[u8],
        offline_available: bool,
    ) -> Result<bool, String> {
        self.index_document_state_inner(document_id, state, offline_available, true)
    }

    fn index_document_state_inner(
        &mut self,
        document_id: &str,
        state: &[u8],
        offline_available: bool,
        replace_empty_properties: bool,
    ) -> Result<bool, String> {
        self.documents.remove(document_id);
        self.document_lru.remove(document_id);
        self.rows_replaced.remove(document_id);
        let existing = self.graphql.document(document_id)?;
        let row = row_properties(existing.as_ref());
        let document = if state.is_empty() {
            new_document(self.pages_by_id, document_id, &row)?
        } else {
            let mut doc = CrdtDocument::restore(state, &[]).map_err(|error| error.to_string())?;
            doc.declare_from_row(
                self.pages_by_id,
                document_id,
                row.get("content_type").and_then(Value::as_str),
            )
            .map_err(|error| error.to_string())?;
            doc
        };
        let crdt_props = (!state.is_empty())
            .then(|| document.get_properties().ok())
            .flatten();
        let title_text = if let Some(props) =
            crdt_props.filter(|props| !props.is_empty() || replace_empty_properties)
        {
            let blob = row.get("content_type").and_then(Value::as_str) == Some("blob");
            let mut merged: serde_json::Map<String, Value> = row
                .iter()
                .filter(|(key, _)| {
                    STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str())
                        || (blob && BLOB_ROW_KEYS.contains(&key.as_str()))
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            for (key, value) in props {
                if !STRUCTURAL_PROPERTY_KEYS.contains(&key.as_str()) {
                    merged.insert(key, value);
                }
            }
            let title = merged
                .get("title")
                .and_then(Value::as_str)
                .map_or_default(str::to_owned);
            if let Some(existing_doc) = existing.as_ref()
                && merged != row
            {
                let merged_json = Value::Object(merged).to_string();
                self.graphql.upsert_document(DocumentInput {
                    id: existing_doc.id.clone(),
                    created_at: existing_doc.created_at.clone(),
                    updated_at: chrono::Utc::now().to_rfc3339(),
                    deleted_at: existing_doc.deleted_at.clone(),
                    deleted_by: existing_doc.deleted_by.clone(),
                    properties: merged_json,
                })?;
                self.sync_after_mutation();
            }
            title
        } else {
            row.get("title")
                .and_then(Value::as_str)
                .map_or_default(str::to_owned)
        };
        let chunks = document.extract_search_chunks();
        self.graphql.replace_document_search_chunks(
            document_id,
            &title_text,
            &chunks,
            offline_available,
        )?;
        Ok(true)
    }

    pub fn document_state(&self, document_id: &str) -> Vec<u8> {
        self.documents
            .get(document_id)
            .map_or_default(CrdtDocument::encode_state)
    }

    fn touch_document_lru(&mut self, document_id: &str) {
        self.lru_clock = self.lru_clock.wrapping_add(1);
        let tick = self.lru_clock;
        if let Some(slot) = self.document_lru.get_mut(document_id) {
            *slot = tick;
            return;
        }
        while self.documents.len() >= MAX_CACHED_DOCUMENTS {
            let Some(evict_id) = self
                .document_lru
                .iter()
                .min_by_key(|(_, stamp)| **stamp)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.document_lru.remove(&evict_id);
            self.documents.remove(&evict_id);
            self.rows_replaced.remove(&evict_id);
        }
        self.document_lru.insert(document_id.to_owned(), tick);
    }

    fn encode_snapshot(&self, include_search: bool) -> Result<Vec<u8>, String> {
        let header = CoreSnapshotHeaderRef {
            version: CORE_SNAPSHOT_VERSION,
            documents: &[],
            relations: &self.relations,
            groups: match &self.principal {
                Principal::Authenticated(groups) => Some(groups.as_slice()),
                Principal::Public => None,
            },
            offline_set: &self.offline_set,
        };
        let mut out = Vec::with_capacity(CORE_SNAPSHOT_MAGIC.len() + 65_536);
        out.extend_from_slice(CORE_SNAPSHOT_MAGIC);
        let out = postcard::to_extend(&header, out).map_err(|error| error.to_string())?;
        self.graphql
            .write_workspace_snapshot_into(out, include_search)
    }

    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        self.encode_snapshot(true)
    }

    pub fn snapshot_core(&self) -> Result<Vec<u8>, String> {
        self.encode_snapshot(false)
    }

    pub fn take_core_dirty(&self) -> bool {
        self.graphql.take_core_dirty()
    }

    pub fn take_dirty_search_changes_packed(&self) -> Result<Vec<u8>, String> {
        let (upserts, deletes) = self.graphql.take_dirty_search_changes()?;
        if upserts.is_empty() && deletes.is_empty() {
            return Ok(Vec::new());
        }
        let mut total = 8usize;
        for (id, bytes) in &upserts {
            total += 8 + id.len() + bytes.len();
        }
        for id in &deletes {
            total += 4 + id.len();
        }
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(
            &u32::try_from(upserts.len())
                .unwrap_or(u32::MAX)
                .to_le_bytes(),
        );
        for (id, bytes) in upserts {
            out.extend_from_slice(&u32::try_from(id.len()).unwrap_or(u32::MAX).to_le_bytes());
            out.extend_from_slice(id.as_bytes());
            out.extend_from_slice(&u32::try_from(bytes.len()).unwrap_or(u32::MAX).to_le_bytes());
            out.extend_from_slice(&bytes);
        }
        out.extend_from_slice(
            &u32::try_from(deletes.len())
                .unwrap_or(u32::MAX)
                .to_le_bytes(),
        );
        for id in deletes {
            out.extend_from_slice(&u32::try_from(id.len()).unwrap_or(u32::MAX).to_le_bytes());
            out.extend_from_slice(id.as_bytes());
        }
        Ok(out)
    }

    pub fn restore_search_doc(&self, doc_id: &str, bytes: &[u8]) -> bool {
        self.graphql.restore_search_doc(doc_id, bytes).is_ok()
    }

    pub fn restore(&mut self, snapshot: &[u8]) -> bool {
        let Some(payload) = snapshot.strip_prefix(CORE_SNAPSHOT_MAGIC) else {
            return false;
        };
        let Ok((header, graphql_bytes)) = postcard::take_from_bytes::<CoreSnapshotHeader>(payload)
        else {
            return false;
        };
        if header.version != CORE_SNAPSHOT_VERSION {
            return false;
        }
        let Ok((graphql, _)) = LocalGraphql::restore_prefix(graphql_bytes) else {
            return false;
        };
        let mut documents = HashMap::new();
        let mut document_lru = HashMap::new();
        let mut lru_clock = 0u64;
        for (id, state) in header.documents.into_iter().take(MAX_CACHED_DOCUMENTS) {
            let row = row_properties(graphql.document(&id).ok().flatten().as_ref());
            let Ok(mut document) = CrdtDocument::restore(&state, &[]) else {
                return false;
            };
            if document
                .declare_from_row(
                    self.pages_by_id,
                    &id,
                    row.get("content_type").and_then(Value::as_str),
                )
                .is_err()
            {
                return false;
            }
            document.take_properties_changed();
            lru_clock = lru_clock.wrapping_add(1);
            document_lru.insert(id.clone(), lru_clock);
            documents.insert(id, document);
        }
        self.graphql = graphql;
        self.documents = documents;
        self.document_lru = document_lru;
        self.lru_clock = lru_clock;
        self.rows_replaced.clear();
        self.relations = header.relations;
        self.graphql_relations_stale = !self.relations.is_empty();
        self.principal = match header.groups {
            Some(groups) => Principal::authenticated(groups),
            None => Principal::Public,
        };
        self.offline_set = header.offline_set;
        self.mark_access_stale();
        true
    }

    fn mark_access_stale(&self) {
        if let Ok(mut guard) = self.access_state.lock() {
            guard.stale = true;
        }
    }

    fn with_access<R>(&self, f: impl FnOnce(&AccessState) -> R) -> R {
        let mut guard = self
            .access_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.stale
            && let Ok((metas, trashed)) = self
                .graphql
                .document_metas_for_access(self.principal.is_public())
        {
            let relations = self
                .relations
                .iter()
                .map(|relation| planrs_auth::AccessRelation {
                    subject_id: relation.subject_id.clone(),
                    object_type: relation.object_type.clone(),
                    object_id: relation.object_id.clone(),
                    relation: relation.relation.clone(),
                })
                .collect::<Vec<_>>();
            guard.trashed = trashed;
            guard.access = AccessControl::for_principal(self.principal.clone(), relations, metas);
            guard.stale = false;
        }
        f(&guard)
    }

    pub fn can_read(&self, document_id: &str) -> bool {
        let Ok(id) = DocumentId::parse(document_id) else {
            return false;
        };
        self.with_access(|state| {
            if state.trashed.contains(&id) && self.principal.is_public() {
                return false;
            }
            state.access.can_read_document_id(id)
        })
    }

    pub fn can_write(&self, document_id: &str) -> bool {
        let Ok(id) = DocumentId::parse(document_id) else {
            return false;
        };
        self.with_access(|state| {
            if state.trashed.contains(&id) {
                return false;
            }
            state.access.can_write_document_id(id)
        })
    }

    pub fn can_read_folder(&self, key: &str) -> bool {
        self.with_access(|state| state.access.can_read_folder(key))
    }

    pub fn can_write_folder(&self, key: &str) -> bool {
        self.with_access(|state| state.access.can_write_folder(key))
    }

    pub fn can_create_folder(&self, key: &str) -> bool {
        self.with_access(|state| state.access.can_create_folder(key))
    }

    pub fn documents_fast(
        &self,
        filter_json: &str,
        before: Option<&str>,
        limit: i32,
        trashed: bool,
    ) -> Result<String, String> {
        let filter: BTreeMap<String, String> = if filter_json.is_empty() || filter_json == "{}" {
            BTreeMap::new()
        } else {
            serde_json::from_str(filter_json).map_err(|error| error.to_string())?
        };
        let clamped = usize::try_from(limit.clamp(1, 500)).unwrap_or(50);
        self.graphql
            .documents_summary_json(&filter, before, clamped, trashed)
    }

    pub fn document_fast(&self, id: &str) -> Result<Option<String>, String> {
        self.graphql.document_summary_json(id)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn query_documents_fast(
        &self,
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
        self.graphql.query_documents_summary_json(
            folder,
            filter_rules_json,
            search,
            offline_only,
            sort_by,
            sort_dir,
            group_by,
            cursor,
            limit,
            include_snippets,
            include_subfolders,
            snippet_limit,
        )
    }

    pub fn search_documents_fast(
        &self,
        query: &str,
        folder: Option<&str>,
        include_subfolders: bool,
        offline_only: bool,
        limit: Option<i32>,
    ) -> Result<String, String> {
        let is_public = self.principal.is_public();
        self.with_access(|state| {
            self.graphql.search_documents_summary_json(
                query,
                folder,
                include_subfolders,
                offline_only,
                limit,
                |doc_id| {
                    let Ok(id) = DocumentId::parse(doc_id) else {
                        return false;
                    };
                    if state.trashed.contains(&id) && is_public {
                        return false;
                    }
                    state.access.can_read_document_id(id)
                },
            )
        })
    }

    pub fn update_document_properties_fast(
        &mut self,
        id: &str,
        properties_json: &str,
    ) -> Result<String, String> {
        let out = self
            .graphql
            .update_document_properties_summary_json(id, properties_json)?;
        self.sync_after_mutation();
        Ok(out)
    }

    pub fn theme_catalog_fast(&self) -> Result<String, String> {
        self.graphql.theme_catalog_json()
    }

    pub fn my_appearance_fast(&self) -> Result<String, String> {
        self.graphql.my_appearance_json()
    }

    pub fn plugin_catalog_fast(&self) -> Result<String, String> {
        self.graphql.plugin_catalog_json()
    }

    pub fn folder_property_schemas_fast(&self) -> Result<String, String> {
        self.graphql.folder_property_schemas_json()
    }

    pub fn document_activity_fast(&self, id: &str) -> Result<Option<String>, String> {
        self.graphql.document_activity_json(id)
    }

    pub fn document_automations_fast(&self, id: &str) -> Result<String, String> {
        self.graphql.document_automations_json(id)
    }

    pub fn set_my_view_preference_fast(
        &self,
        scope_key: String,
        view_mode: String,
        sort_by: String,
        sort_dir: String,
        group_by: String,
    ) -> Result<String, String> {
        let saved = self
            .graphql
            .set_my_view_preference(&UserViewPreferenceInput {
                scope_key,
                view_mode,
                sort_by,
                sort_dir,
                group_by,
            })?;
        serde_json::to_string(&saved).map_err(|error| error.to_string())
    }

    pub fn set_my_favorites_fast(&self, items_json: &str) -> Result<String, String> {
        let items: Vec<UserFavoriteInput> =
            serde_json::from_str(items_json).map_err(|error| error.to_string())?;
        let saved = self.graphql.set_my_favorites(items)?;
        serde_json::to_string(&saved).map_err(|error| error.to_string())
    }

    pub fn replace_document_search_chunks_fast(
        &self,
        document_id: &str,
        title_text: &str,
        chunks_json: &str,
        offline_available: bool,
    ) -> Result<(), String> {
        let chunks: BTreeMap<String, String> =
            serde_json::from_str(chunks_json).map_err(|error| error.to_string())?;
        self.graphql.replace_document_search_chunks(
            document_id,
            title_text,
            &chunks,
            offline_available,
        )
    }

    pub fn sync_offline_available_documents_fast(&self, ids_json: &str) -> Result<String, String> {
        let ids: Vec<String> = serde_json::from_str(ids_json).map_err(|error| error.to_string())?;
        let missing = self.graphql.sync_offline_available_documents(&ids)?;
        serde_json::to_string(&missing).map_err(|error| error.to_string())
    }
}

impl Default for WorkspaceCore {
    fn default() -> Self {
        Self::new()
    }
}
fn row_properties(document: Option<&GraphqlDocument>) -> serde_json::Map<String, Value> {
    match document.and_then(|document| serde_json::from_str(&document.properties).ok()) {
        Some(Value::Object(row)) => row,
        _ => serde_json::Map::new(),
    }
}
fn new_document(
    pages_by_id: bool,
    id: &str,
    row: &serde_json::Map<String, Value>,
) -> Result<CrdtDocument, String> {
    let mut document = CrdtDocument::default();
    document
        .declare_from_row(
            pages_by_id,
            id,
            row.get("content_type").and_then(Value::as_str),
        )
        .map_err(|error| error.to_string())?;
    Ok(document)
}
fn projection_accepts(relation: &ApiAccessRelation) -> bool {
    let public = relation.subject_id.is_public();
    if relation.subject_id.is_inherit() {
        return matches!(relation.object_type.as_str(), "document" | "folder")
            && relation.relation == "none";
    }
    match (relation.object_type.as_str(), relation.relation.as_str()) {
        ("document" | "folder", "viewer" | "none") => true,
        ("document" | "folder", "editor") | ("document", "owner") | ("system", "admin") => !public,
        _ => false,
    }
}

fn filter_document_indices(
    documents: &[RawDocumentImport],
    offline_set: &[String],
    keep_trashed: bool,
) -> Vec<usize> {
    if offline_set.is_empty() {
        return documents
            .iter()
            .enumerate()
            .filter(|(_, document)| keep_trashed || document.deleted_at.is_none())
            .map(|(idx, _)| idx)
            .collect();
    }
    let by_id = documents
        .iter()
        .map(|document| (document.id, document))
        .collect::<HashMap<_, _>>();
    let mut keep = offline_set
        .iter()
        .filter_map(|id| DocumentId::parse(id).ok())
        .collect::<HashSet<_>>();
    if keep_trashed {
        for document in documents {
            if document.deleted_at.is_some() {
                keep.insert(document.id);
            }
        }
    }
    for id in offline_set {
        let Some(id) = DocumentId::parse(id).ok() else {
            continue;
        };
        let mut current = by_id.get(&id).copied();
        let mut depth = 0;
        while let Some(document) = current {
            if depth >= MAX_ANCESTORS {
                break;
            }
            let Some(parent_id) = extract_parent_id(document.properties.get()) else {
                break;
            };
            if !keep.insert(parent_id) {
                break;
            }
            current = by_id.get(&parent_id).copied();
            depth += 1;
        }
    }
    documents
        .iter()
        .enumerate()
        .filter(|(_, document)| {
            keep.contains(&document.id) && (keep_trashed || document.deleted_at.is_none())
        })
        .map(|(idx, _)| idx)
        .collect()
}

#[cfg(target_arch = "wasm32")]
pub mod wasm {
    use wasm_bindgen::prelude::*;

    use crate::js_error;

    #[wasm_bindgen]
    pub struct WorkspaceCore {
        inner: super::WorkspaceCore,
    }

    impl Default for WorkspaceCore {
        fn default() -> Self {
            Self::new()
        }
    }

    #[wasm_bindgen]
    impl WorkspaceCore {
        #[wasm_bindgen(constructor)]
        pub fn new() -> Self {
            Self {
                inner: super::WorkspaceCore::new(),
            }
        }

        #[wasm_bindgen(js_name = importWorkspace)]
        pub fn import_workspace(
            &mut self,
            documents_json: &str,
            relations_json: &str,
            groups_json: &str,
            offline_set_json: &str,
        ) -> Result<(), JsValue> {
            self.inner
                .import_workspace(
                    documents_json,
                    relations_json,
                    groups_json,
                    offline_set_json,
                )
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = execute)]
        pub fn execute(&mut self, query: &str, variables_json: &str) -> String {
            self.inner.execute(query, variables_json)
        }

        #[wasm_bindgen(js_name = applyUpdate)]
        pub fn apply_update(&mut self, document_id: &str, update: &[u8]) -> Result<bool, JsValue> {
            self.inner
                .apply_update(document_id, update)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = indexDocumentState)]
        pub fn index_document_state(
            &mut self,
            document_id: &str,
            state: &[u8],
            offline_available: bool,
        ) -> Result<bool, JsValue> {
            self.inner
                .index_document_state(document_id, state, offline_available)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = resetDocumentState)]
        pub fn reset_document_state(
            &mut self,
            document_id: &str,
            state: &[u8],
            offline_available: bool,
        ) -> Result<bool, JsValue> {
            self.inner
                .reset_document_state(document_id, state, offline_available)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = documentState)]
        pub fn document_state(&self, document_id: &str) -> Vec<u8> {
            self.inner.document_state(document_id)
        }

        #[wasm_bindgen(js_name = snapshot)]
        pub fn snapshot(&self) -> Result<Vec<u8>, JsValue> {
            self.inner.snapshot().map_err(js_error)
        }

        #[wasm_bindgen(js_name = snapshotCore)]
        pub fn snapshot_core(&self) -> Result<Vec<u8>, JsValue> {
            self.inner.snapshot_core().map_err(js_error)
        }

        #[wasm_bindgen(js_name = takeCoreDirty)]
        pub fn take_core_dirty(&self) -> bool {
            self.inner.take_core_dirty()
        }

        #[wasm_bindgen(js_name = takeDirtySearchChangesPacked)]
        pub fn take_dirty_search_changes_packed(&self) -> Result<Vec<u8>, JsValue> {
            self.inner
                .take_dirty_search_changes_packed()
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = restoreSearchDoc)]
        pub fn restore_search_doc(&self, doc_id: &str, bytes: &[u8]) -> bool {
            self.inner.restore_search_doc(doc_id, bytes)
        }

        #[wasm_bindgen(js_name = restore)]
        pub fn restore(&mut self, snapshot: &[u8]) -> bool {
            self.inner.restore(snapshot)
        }

        #[allow(clippy::needless_pass_by_value)]
        #[wasm_bindgen(js_name = documentsFast)]
        pub fn documents_fast(
            &self,
            filter_json: &str,
            before: Option<String>,
            limit: i32,
            trashed: bool,
        ) -> Result<String, JsValue> {
            self.inner
                .documents_fast(filter_json, before.as_deref(), limit, trashed)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = documentFast)]
        pub fn document_fast(&self, id: &str) -> Result<Option<String>, JsValue> {
            self.inner.document_fast(id).map_err(js_error)
        }

        #[allow(clippy::too_many_arguments, clippy::needless_pass_by_value)]
        #[wasm_bindgen(js_name = queryDocumentsFast)]
        pub fn query_documents_fast(
            &self,
            folder: Option<String>,
            filter_rules_json: Option<String>,
            search: Option<String>,
            offline_only: bool,
            sort_by: Option<String>,
            sort_dir: Option<String>,
            group_by: Option<String>,
            cursor: Option<String>,
            limit: Option<i32>,
            include_snippets: bool,
            include_subfolders: bool,
            snippet_limit: Option<i32>,
        ) -> Result<String, JsValue> {
            self.inner
                .query_documents_fast(
                    folder.as_deref(),
                    filter_rules_json.as_deref(),
                    search.as_deref(),
                    offline_only,
                    sort_by.as_deref(),
                    sort_dir.as_deref(),
                    group_by.as_deref(),
                    cursor.as_deref(),
                    limit,
                    include_snippets,
                    include_subfolders,
                    snippet_limit,
                )
                .map_err(js_error)
        }

        #[allow(clippy::needless_pass_by_value)]
        #[wasm_bindgen(js_name = searchDocumentsFast)]
        pub fn search_documents_fast(
            &self,
            query: &str,
            folder: Option<String>,
            include_subfolders: bool,
            offline_only: bool,
            limit: Option<i32>,
        ) -> Result<String, JsValue> {
            self.inner
                .search_documents_fast(
                    query,
                    folder.as_deref(),
                    include_subfolders,
                    offline_only,
                    limit,
                )
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = updateDocumentPropertiesFast)]
        pub fn update_document_properties_fast(
            &mut self,
            id: &str,
            properties_json: &str,
        ) -> Result<String, JsValue> {
            self.inner
                .update_document_properties_fast(id, properties_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = themeCatalogFast)]
        pub fn theme_catalog_fast(&self) -> Result<String, JsValue> {
            self.inner.theme_catalog_fast().map_err(js_error)
        }

        #[wasm_bindgen(js_name = myAppearanceFast)]
        pub fn my_appearance_fast(&self) -> Result<String, JsValue> {
            self.inner.my_appearance_fast().map_err(js_error)
        }

        #[wasm_bindgen(js_name = pluginCatalogFast)]
        pub fn plugin_catalog_fast(&self) -> Result<String, JsValue> {
            self.inner.plugin_catalog_fast().map_err(js_error)
        }

        #[wasm_bindgen(js_name = folderPropertySchemasFast)]
        pub fn folder_property_schemas_fast(&self) -> Result<String, JsValue> {
            self.inner.folder_property_schemas_fast().map_err(js_error)
        }

        #[wasm_bindgen(js_name = documentActivityFast)]
        pub fn document_activity_fast(&self, id: &str) -> Result<Option<String>, JsValue> {
            self.inner.document_activity_fast(id).map_err(js_error)
        }

        #[wasm_bindgen(js_name = documentAutomationsFast)]
        pub fn document_automations_fast(&self, id: &str) -> Result<String, JsValue> {
            self.inner.document_automations_fast(id).map_err(js_error)
        }

        #[wasm_bindgen(js_name = setMyViewPreferenceFast)]
        pub fn set_my_view_preference_fast(
            &self,
            scope_key: String,
            view_mode: String,
            sort_by: String,
            sort_dir: String,
            group_by: String,
        ) -> Result<String, JsValue> {
            self.inner
                .set_my_view_preference_fast(scope_key, view_mode, sort_by, sort_dir, group_by)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = setMyFavoritesFast)]
        pub fn set_my_favorites_fast(&self, items_json: &str) -> Result<String, JsValue> {
            self.inner
                .set_my_favorites_fast(items_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = replaceDocumentSearchChunksFast)]
        pub fn replace_document_search_chunks_fast(
            &self,
            document_id: &str,
            title_text: &str,
            chunks_json: &str,
            offline_available: bool,
        ) -> Result<(), JsValue> {
            self.inner
                .replace_document_search_chunks_fast(
                    document_id,
                    title_text,
                    chunks_json,
                    offline_available,
                )
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = syncOfflineAvailableDocumentsFast)]
        pub fn sync_offline_available_documents_fast(
            &self,
            ids_json: &str,
        ) -> Result<String, JsValue> {
            self.inner
                .sync_offline_available_documents_fast(ids_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = canRead)]
        pub fn can_read(&self, document_id: &str) -> bool {
            self.inner.can_read(document_id)
        }

        #[wasm_bindgen(js_name = canWrite)]
        pub fn can_write(&self, document_id: &str) -> bool {
            self.inner.can_write(document_id)
        }

        #[wasm_bindgen(js_name = canReadFolder)]
        pub fn can_read_folder(&self, key: &str) -> bool {
            self.inner.can_read_folder(key)
        }

        #[wasm_bindgen(js_name = canWriteFolder)]
        pub fn can_write_folder(&self, key: &str) -> bool {
            self.inner.can_write_folder(key)
        }

        #[wasm_bindgen(js_name = canCreateFolder)]
        pub fn can_create_folder(&self, key: &str) -> bool {
            self.inner.can_create_folder(key)
        }
    }
}

#[cfg(test)]
mod tests;
