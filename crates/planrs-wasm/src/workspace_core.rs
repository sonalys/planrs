//! Unified local workspace core.
//!
//! One WebAssembly module owns the CRDT documents, the portable SQL
//! projection, the access model, and the GraphQL engine. JavaScript only
//! supplies network updates, opaque snapshots, and UI queries.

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

use planrs_crdt::{CrdtDocument, PAGES_BY_ID, STRUCTURAL_PROPERTY_KEYS};

/// The keys of a blob's row that only the row holds, kept when the row is
/// rebuilt from the document beside the structural keys: who refers to it
/// and what the server recorded of its bytes (`FR-BLOB-004`,
/// `FR-BLOB-007`). Another document's row keeps only the structural keys.
const BLOB_ROW_KEYS: [&str; 7] = [
    "referrers",
    "path",
    "state",
    "media_type",
    "size",
    "sha256",
    "name",
];

/// Leading bytes of a core snapshot. They sit outside the codec, so bytes in
/// any other layout are refused before anything is decoded.
const CORE_SNAPSHOT_MAGIC: &[u8] = b"planrs-core\0";

/// Version of the layout that follows the magic bytes. Raise it when
/// [`CoreSnapshot`] or its codec changes. The snapshot is a cache of server
/// state, so an older one is discarded, not migrated.
const CORE_SNAPSHOT_VERSION: u32 = 5;

pub struct WorkspaceCore {
    /// Whether a page's document is declared one, reading its properties by
    /// id (DR-0068 (l)): [`PAGES_BY_ID`], which a test turns on for a core
    /// of its own.
    pages_by_id: bool,
    graphql: LocalGraphql,
    documents: HashMap<String, CrdtDocument>,
    /// The documents held whose rows an import replaced since their last
    /// update: the next update rebuilds the row from the document, whatever
    /// it changed.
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
        // Drop local CRDT state for documents that disappeared from the
        // server projection (for example after the 30-day trash purge) or that
        // are no longer part of the offline set. Pending edits are stored
        // separately and replayed when the socket reconnects.
        let live_documents = filtered
            .iter()
            .map(|document| document.id.to_string())
            .collect::<HashSet<_>>();
        self.documents.retain(|id, _| live_documents.contains(id));

        if is_public {
            // FR-THEME-020, FR-GRAPHQL-030, FR-GRAPHQL-034, FR-PLUGIN-070,
            // FR-AUTO-025: public mode must never serve a prior authenticated
            // principal's directories, preferences, plugin catalog, or private
            // document metadata.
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
        // Every row was replaced by the server's: the next update of a
        // document held rebuilds its row from it, even one that changes no
        // property.
        self.rows_replaced = self.documents.keys().cloned().collect();
        self.redeclare_documents()?;

        // The projection stores document/folder grants plus non-public system
        // workspace admin grants so offline relation reads preserve admin status
        // (`FR-ACCESS-016`). Unknown future relation kinds still feed the
        // access model below without failing the import (`FR-SYNC-003`).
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
                // FR-TRASH-005: trashed documents are invisible to public
                // principals and must not grant blob/child read access.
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

    /// Builds again, from its state, each document held whose declaration
    /// its row no longer gives (DR-0068 6a-3b): a row whose content type
    /// changed is declared as it is now, or no longer.
    fn redeclare_documents(&mut self) -> Result<(), String> {
        for (id, document) in &mut self.documents {
            let row = row_properties(self.graphql.document(id)?.as_ref());
            if new_document(self.pages_by_id, id, &row)?.declared_page() == document.declared_page()
            {
                continue;
            }
            // Its own state, so applied as it is, unchecked.
            let mut fresh = CrdtDocument::rebuild(&document.encode_state());
            fresh
                .declare_from_row(
                    self.pages_by_id,
                    id,
                    row.get("content_type").and_then(Value::as_str),
                )
                .map_err(|error| error.to_string())?;
            // The row is rebuilt at the next update (`rows_replaced`).
            fresh.take_properties_changed();
            *document = fresh;
        }
        Ok(())
    }

    pub fn execute(&mut self, query: &str, variables_json: &str) -> String {
        let output = self.graphql.execute(query, variables_json, None);
        let (access_dirty, relations_dirty) = self.graphql.take_access_dirty();
        if relations_dirty && let Ok(rows) = self.graphql.all_relations() {
            // Keep any non-projected future relation kinds from `import_workspace`,
            // while replacing projected rows with the mutated GraphQL table.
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
        let document = match self.documents.entry(document_id.to_string()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                entry.insert(new_document(self.pages_by_id, document_id, &row)?)
            }
        };
        document
            .apply_update(update)
            .map_err(|error| error.to_string())?;
        // The row is rebuilt only when the properties changed, or an import
        // replaced it: the keys only the row holds (the structural keys, a
        // blob's referrers and metadata), then the properties as the
        // document reads them by name, so a property removed or renamed
        // leaves the row (DR-0068 6a-3a).
        let changed = document.take_properties_changed();
        let replaced = self.rows_replaced.remove(document_id);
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
        Ok(true)
    }

    pub fn document_state(&self, document_id: &str) -> Vec<u8> {
        self.documents
            .get(document_id)
            .map_or_default(CrdtDocument::encode_state)
    }

    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        let snapshot = CoreSnapshot {
            version: CORE_SNAPSHOT_VERSION,
            graphql: self.graphql.snapshot()?,
            documents: self
                .documents
                .iter()
                .map(|(id, document)| (id.clone(), document.encode_state()))
                .collect(),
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
        for (id, state) in snapshot.documents {
            let row = row_properties(graphql.document(&id).ok().flatten().as_ref());
            let Ok(mut document) = new_document(self.pages_by_id, &id, &row) else {
                return false;
            };
            if document.apply_update(&state).is_err() {
                return false;
            }
            // The row already holds what the state reads.
            document.take_properties_changed();
            documents.insert(id, document);
        }
        self.graphql = graphql;
        self.documents = documents;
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

/// The properties a document's row in the projection holds; none when it
/// has no row or they are no JSON object.
fn row_properties(document: Option<&GraphqlDocument>) -> serde_json::Map<String, Value> {
    match document.and_then(|document| serde_json::from_str(&document.properties).ok()) {
        Some(Value::Object(row)) => row,
        _ => serde_json::Map::new(),
    }
}

/// A new copy of the document `id`: declared the page it is when
/// `pages_by_id` and its row's content type is `page` (DR-0068 (l)), so its
/// properties are read by id while it holds no `source`; any other
/// document keeps its properties by name (FR-PROP-101).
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

/// Whether the local projection stores this relation: a `viewer`, `editor`,
/// `owner`, or `none` relation on a document or folder (including
/// `inherit = none`, where only documents have owners and the public subject
/// only reads or revokes), or a non-public `system` admin grant so offline
/// relation queries preserve workspace admin status (`FR-ACCESS-016`,
/// `FR-ACCESS-017`, `FR-ACCESS-018`, DR-0103).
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
    // FR-SYNC-020, FR-REL-050 (DR-0111): keep trashed rows for authenticated
    // principals regardless of the active rotating offline set so offline
    // `documents(trashed: true)` queries paginate through `WorkspaceCore`.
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
