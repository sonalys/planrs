use std::collections::{HashMap, HashSet, hash_map::Entry};

use planrs_api::{
    AccessRelation as ApiAccessRelation, DocumentId, DocumentSummary as ApiDocumentSummary,
};
use planrs_auth::{AccessControl, DocumentMeta, MAX_ANCESTORS, MEMBER_GROUP, Principal};
use planrs_local_graphql::{
    Document as GraphqlDocument, DocumentInput, LocalGraphql, RelationInput,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
const CORE_SNAPSHOT_VERSION: u32 = 6;
const MAX_CACHED_DOCUMENTS: usize = 16;

pub struct WorkspaceCore {
    pages_by_id: bool,
    graphql: LocalGraphql,
    documents: HashMap<String, CrdtDocument>,
    document_lru: HashMap<String, u64>,
    lru_clock: u64,
    rows_replaced: HashSet<String>,
    relations: Vec<ApiAccessRelation>,
    access: AccessControl,
    trashed: HashSet<DocumentId>,
    principal: Principal,
    offline_set: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct CoreSnapshot {
    version: u32,
    graphql: Vec<u8>,
    documents: Vec<(String, Vec<u8>)>,
    relations: Vec<ApiAccessRelation>,
    groups: Option<Vec<String>>,
    offline_set: Vec<String>,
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
            access: AccessControl::for_principal(principal.clone(), Vec::new(), []),
            trashed: HashSet::new(),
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
        let documents: Vec<ApiDocumentSummary> =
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
        let filtered = filter_documents(&documents, &offline_set, !is_public);
        let live_documents = filtered
            .iter()
            .map(|document| document.id.to_string())
            .collect::<HashSet<_>>();
        self.documents.retain(|id, _| live_documents.contains(id));
        self.document_lru
            .retain(|id, _| live_documents.contains(id));

        if is_public {
            self.graphql
                .clear_private_caches(was_authenticated, &live_documents)?;
        } else {
            let all_document_ids = documents
                .iter()
                .map(|document| document.id.to_string())
                .collect::<HashSet<_>>();
            self.graphql.prune_document_caches(&all_document_ids)?;
        }

        let document_inputs = filtered
            .iter()
            .map(|document| DocumentInput {
                id: document.id.to_string(),
                created_at: document.created_at.clone(),
                updated_at: document.updated_at.clone(),
                deleted_at: document.deleted_at.clone(),
                deleted_by: document.deleted_by.map(|id| id.to_string()),
                properties: serde_json::to_string(&document.properties)
                    .unwrap_or_else(|_| "{}".to_string()),
            })
            .collect::<Vec<_>>();
        self.graphql.replace_documents(document_inputs)?;
        self.rows_replaced = self.documents.keys().cloned().collect();
        self.redeclare_documents()?;
        let relation_inputs = relations
            .iter()
            .filter(|relation| projection_accepts(relation))
            .map(|relation| RelationInput {
                subject_id: relation.subject_id.to_string(),
                object_type: relation.object_type.clone(),
                object_id: relation.object_id.to_string(),
                relation: relation.relation.clone(),
            })
            .collect::<Vec<_>>();
        self.graphql.replace_relations(relation_inputs)?;

        self.relations = relations;
        self.principal = principal;
        self.offline_set = offline_set;
        let mut metas = Vec::with_capacity(filtered.len());
        let mut trashed = HashSet::new();
        for document in &filtered {
            let is_trashed = document.deleted_at.is_some();
            if is_trashed {
                trashed.insert(document.id);
                if is_public {
                    continue;
                }
            }
            metas.push(DocumentMeta::from_properties(
                document.id,
                &document.properties,
            ));
        }
        self.rebuild_access_from_metas(metas, trashed);
        let _ = self.graphql.take_access_dirty();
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

    pub fn execute(&mut self, query: &str, variables_json: &str) -> String {
        let output = self.graphql.execute(query, variables_json, None);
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
        }
        if access_dirty {
            let _ = self.rebuild_access();
        }
        output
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
        let title_text = row
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                document.get_properties().ok().and_then(|props| {
                    props
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
            })
            .unwrap_or_default();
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

    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        let snapshot = CoreSnapshot {
            version: CORE_SNAPSHOT_VERSION,
            graphql: self.graphql.snapshot()?,
            documents: Vec::new(),
            relations: self.relations.clone(),
            groups: match &self.principal {
                Principal::Authenticated(groups) => Some(groups.clone()),
                Principal::Public => None,
            },
            offline_set: self.offline_set.clone(),
        };
        let payload = postcard::to_allocvec(&snapshot).map_err(|error| error.to_string())?;
        Ok([CORE_SNAPSHOT_MAGIC, &payload].concat())
    }

    pub fn restore(&mut self, snapshot: &[u8]) -> bool {
        let Some(payload) = snapshot.strip_prefix(CORE_SNAPSHOT_MAGIC) else {
            return false;
        };
        let Ok(snapshot) = postcard::from_bytes::<CoreSnapshot>(payload) else {
            return false;
        };
        if snapshot.version != CORE_SNAPSHOT_VERSION {
            return false;
        }
        let Ok(graphql) = LocalGraphql::restore(&snapshot.graphql) else {
            return false;
        };
        let mut documents = HashMap::new();
        let mut document_lru = HashMap::new();
        let mut lru_clock = 0u64;
        for (id, state) in snapshot.documents.into_iter().take(MAX_CACHED_DOCUMENTS) {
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
        self.relations = snapshot.relations;
        self.principal = match snapshot.groups {
            Some(groups) => Principal::authenticated(groups),
            None => Principal::Public,
        };
        self.offline_set = snapshot.offline_set;
        self.rebuild_access().is_ok()
    }

    pub fn can_read(&self, document_id: &str) -> bool {
        let Ok(id) = DocumentId::parse(document_id) else {
            return false;
        };
        if self.trashed.contains(&id) && self.principal.is_public() {
            return false;
        }
        self.access.can_read_document_id(id)
    }

    pub fn can_write(&self, document_id: &str) -> bool {
        let Ok(id) = DocumentId::parse(document_id) else {
            return false;
        };
        if self.trashed.contains(&id) {
            return false;
        }
        self.access.can_write_document_id(id)
    }

    pub fn can_read_folder(&self, key: &str) -> bool {
        self.access.can_read_folder(key)
    }

    pub fn can_write_folder(&self, key: &str) -> bool {
        self.access.can_write_folder(key)
    }

    pub fn can_create_folder(&self, key: &str) -> bool {
        self.access.can_create_folder(key)
    }

    fn rebuild_access(&mut self) -> Result<(), String> {
        let documents = self.graphql.all_documents()?;
        let mut metas = Vec::with_capacity(documents.len());
        let mut trashed = HashSet::new();
        for document in documents {
            let id = DocumentId::parse(&document.id).map_err(|error| error.to_string())?;
            let is_trashed = document.deleted_at.is_some();
            if is_trashed {
                trashed.insert(id);
                if self.principal.is_public() {
                    continue;
                }
            }
            let properties: Value = serde_json::from_str(&document.properties)
                .unwrap_or_else(|_| Value::Object(serde_json::Map::new()));
            metas.push(DocumentMeta::from_properties(id, &properties));
        }
        self.rebuild_access_from_metas(metas, trashed);
        let _ = self.graphql.take_access_dirty();
        Ok(())
    }

    fn rebuild_access_from_metas(
        &mut self,
        metas: Vec<DocumentMeta>,
        trashed: HashSet<DocumentId>,
    ) {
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
        self.trashed = trashed;
        self.access = AccessControl::for_principal(self.principal.clone(), relations, metas);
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

fn filter_documents(
    documents: &[ApiDocumentSummary],
    offline_set: &[String],
    keep_trashed: bool,
) -> Vec<ApiDocumentSummary> {
    if offline_set.is_empty() {
        return documents
            .iter()
            .filter(|document| keep_trashed || document.deleted_at.is_none())
            .cloned()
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
            let parent = document
                .properties
                .get("parent")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(parent_id) = DocumentId::parse(parent).ok() else {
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
        .filter(|document| {
            keep.contains(&document.id) && (keep_trashed || document.deleted_at.is_none())
        })
        .cloned()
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

        #[wasm_bindgen(js_name = documentState)]
        pub fn document_state(&self, document_id: &str) -> Vec<u8> {
            self.inner.document_state(document_id)
        }

        #[wasm_bindgen(js_name = snapshot)]
        pub fn snapshot(&self) -> Result<Vec<u8>, JsValue> {
            self.inner.snapshot().map_err(js_error)
        }

        #[wasm_bindgen(js_name = restore)]
        pub fn restore(&mut self, snapshot: &[u8]) -> bool {
            self.inner.restore(snapshot)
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
