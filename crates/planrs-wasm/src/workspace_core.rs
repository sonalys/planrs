//! Unified local workspace core.
//!
//! One WebAssembly module owns the CRDT documents, the portable SQL
//! projection, the access model, and the GraphQL engine. JavaScript only
//! supplies network updates, opaque snapshots, and UI queries.

use std::collections::{HashMap, HashSet, hash_map::Entry};

use planrs_api::{
    AccessRelation as ApiAccessRelation, DocumentId, DocumentSummary as ApiDocumentSummary,
};
use planrs_auth::{AccessControl, DocumentMeta, Role};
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
const CORE_SNAPSHOT_VERSION: u32 = 4;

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
    role: Role,
    offline_set: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct CoreSnapshot {
    version: u32,
    graphql: Vec<u8>,
    documents: Vec<(String, Vec<u8>)>,
    relations: Vec<ApiAccessRelation>,
    role: String,
    offline_set: Vec<String>,
}

impl WorkspaceCore {
    pub fn new() -> Self {
        Self {
            pages_by_id: PAGES_BY_ID,
            graphql: LocalGraphql::new(),
            documents: HashMap::new(),
            rows_replaced: HashSet::new(),
            relations: Vec::new(),
            access: AccessControl::new(Role::Member, Vec::new(), []),
            role: Role::Member,
            offline_set: Vec::new(),
        }
    }

    pub fn import_workspace(
        &mut self,
        documents_json: &str,
        relations_json: &str,
        role: &str,
        offline_set_json: &str,
    ) -> Result<(), String> {
        let documents: Vec<ApiDocumentSummary> =
            serde_json::from_str(documents_json).map_err(|error| error.to_string())?;
        let relations: Vec<ApiAccessRelation> =
            serde_json::from_str(relations_json).map_err(|error| error.to_string())?;
        let offline_set: Vec<String> = if offline_set_json.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(offline_set_json).map_err(|error| error.to_string())?
        };
        let role = Role::parse(role);
        let filtered = filter_documents(&documents, &offline_set);
        // Drop local CRDT state for documents that disappeared from the
        // server projection (for example after the 30-day trash purge) or that
        // are no longer part of the offline set. Pending edits are stored
        // separately and replayed when the socket reconnects.
        let live_documents = filtered
            .iter()
            .map(|document| document.id.to_string())
            .collect::<HashSet<_>>();
        self.documents.retain(|id, _| live_documents.contains(id));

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

        // The projection answers document and folder queries only. Other
        // grants (a workspace admin's `system` relation, or a relation kind
        // this build does not know) still feed the access model below; the
        // projection refuses them, and passing one here would fail the whole
        // import and leave the offline workspace unloaded.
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
        self.role = role;
        self.offline_set = offline_set;
        self.rebuild_access()?;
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

    pub fn execute(&self, query: &str, variables_json: &str) -> String {
        self.graphql.execute(query, variables_json, None)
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
            role: self.role.as_str().to_string(),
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
        self.role = Role::parse(&snapshot.role);
        self.offline_set = snapshot.offline_set;
        self.rebuild_access().is_ok()
    }

    pub fn can_read(&self, document_id: &str) -> bool {
        DocumentId::parse(document_id).is_ok_and(|id| self.access.can_read_document_id(id))
    }

    pub fn can_write(&self, document_id: &str) -> bool {
        DocumentId::parse(document_id).is_ok_and(|id| self.access.can_write_document_id(id))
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
        for document in documents {
            let properties: Value = serde_json::from_str(&document.properties)
                .unwrap_or_else(|_| Value::Object(serde_json::Map::new()));
            let id = DocumentId::parse(&document.id).map_err(|error| error.to_string())?;
            metas.push(DocumentMeta::from_properties(id, &properties));
        }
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
        self.access = AccessControl::new(self.role, relations, metas);
        Ok(())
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
/// or `owner` grant on a document or folder, where only documents have owners
/// and the public subject only reads.
fn projection_accepts(relation: &ApiAccessRelation) -> bool {
    let public = relation.subject_id.is_public();
    match (relation.object_type.as_str(), relation.relation.as_str()) {
        ("document" | "folder", "viewer") => true,
        ("document" | "folder", "editor") | ("document", "owner") => !public,
        _ => false,
    }
}

fn filter_documents(
    documents: &[ApiDocumentSummary],
    offline_set: &[String],
) -> Vec<ApiDocumentSummary> {
    if offline_set.is_empty() {
        return documents.to_vec();
    }
    let by_id = documents
        .iter()
        .map(|document| (document.id, document))
        .collect::<HashMap<_, _>>();
    let mut keep = offline_set
        .iter()
        .filter_map(|id| DocumentId::parse(id).ok())
        .collect::<HashSet<_>>();
    for id in offline_set {
        let Some(id) = DocumentId::parse(id).ok() else {
            continue;
        };
        let mut current = by_id.get(&id).copied();
        let mut depth = 0;
        while let Some(document) = current {
            if depth >= 16 {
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
        .filter(|document| keep.contains(&document.id))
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
            role: &str,
            offline_set_json: &str,
        ) -> Result<(), JsValue> {
            self.inner
                .import_workspace(documents_json, relations_json, role, offline_set_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = execute)]
        pub fn execute(&self, query: &str, variables_json: &str) -> String {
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
mod tests {
    use super::*;
    use planrs_api::{SubjectId, UserId};
    use serde_json::json;

    const ROOT_FOLDER: &str = "0190a000-0000-7000-8000-000000000001";
    const PROJECTS_FOLDER: &str = concat!(
        "0190a000-0000-7000-8000-000000000001",
        "/0190a000-0000-7000-8000-000000000002"
    );

    fn document(id: DocumentId, content_type: &str) -> ApiDocumentSummary {
        ApiDocumentSummary {
            id,
            created_at: "2026-11-26T00:00:00Z".to_string(),
            updated_at: "2026-11-26T00:00:00Z".to_string(),
            deleted_at: None,
            deleted_by: None,
            properties: json!({
                "title": format!("Title {id}"),
                "content_type": content_type,
                "folder": ROOT_FOLDER
            }),
        }
    }

    // FR-SYNC-003
    #[test]
    fn core_imports_a_workspace_whose_relations_include_a_system_grant() {
        let mut core = WorkspaceCore::new();
        let page = DocumentId::new();
        let documents = vec![document(page, "page")];
        let admin = SubjectId::user(UserId::new());
        let relations = vec![
            ApiAccessRelation {
                subject_id: admin.clone(),
                object_type: "system".to_string(),
                object_id: "planrs".into(),
                relation: "admin".to_string(),
            },
            // A relation kind this build does not know.
            ApiAccessRelation {
                subject_id: admin.clone(),
                object_type: "folder".to_string(),
                object_id: ROOT_FOLDER.into(),
                relation: "commenter".to_string(),
            },
            ApiAccessRelation {
                subject_id: admin,
                object_type: "document".to_string(),
                object_id: page.to_string().as_str().into(),
                relation: "owner".to_string(),
            },
        ];

        core.import_workspace(
            &serde_json::to_string(&documents).unwrap(),
            &serde_json::to_string(&relations).unwrap(),
            "admin",
            "[]",
        )
        .unwrap();

        assert!(core.can_write(&page.to_string()));
    }

    #[test]
    fn core_exposes_folder_create_permission() {
        let mut core = WorkspaceCore::new();
        let documents = vec![document(DocumentId::new(), "page")];
        let relations = vec![ApiAccessRelation {
            subject_id: SubjectId::user(UserId::new()),
            object_type: "folder".to_string(),
            object_id: ROOT_FOLDER.into(),
            relation: "editor".to_string(),
        }];
        core.import_workspace(
            &serde_json::to_string(&documents).unwrap(),
            &serde_json::to_string(&relations).unwrap(),
            "member",
            "[]",
        )
        .unwrap();

        assert!(core.can_create_folder(ROOT_FOLDER));
        assert!(core.can_create_folder(PROJECTS_FOLDER));
        assert!(!core.can_create_folder(""));
    }

    #[test]
    fn core_owns_crdt_storage_access_and_graphql() {
        let mut core = WorkspaceCore::new();
        let doc_a = DocumentId::new();
        let doc_b = DocumentId::new();
        let documents = vec![document(doc_a, "page"), document(doc_b, "table")];
        let relations = vec![ApiAccessRelation {
            subject_id: SubjectId::user(UserId::new()),
            object_type: "document".to_string(),
            object_id: doc_a.to_string().into(),
            relation: "viewer".to_string(),
        }];
        core.import_workspace(
            &serde_json::to_string(&documents).unwrap(),
            &serde_json::to_string(&relations).unwrap(),
            "member",
            "[]",
        )
        .unwrap();

        assert!(core.can_read(&doc_a.to_string()));
        assert!(!core.can_write(&doc_a.to_string()));
        assert!(!core.can_read(&doc_b.to_string()));

        let listed = core.execute("{ documents { items { id } } }", "");
        assert!(listed.contains(&doc_a.to_string()), "{listed}");
        assert!(listed.contains(&doc_b.to_string()), "{listed}");

        let mut crdt = CrdtDocument::default();
        crdt.set_property("title", &json!("Updated title")).unwrap();
        core.apply_update(&doc_a.to_string(), &crdt.encode_state())
            .unwrap();
        let document_query = format!("{{ document(id: \"{doc_a}\") {{ title }} }}");
        let updated = core.execute(&document_query, "");
        assert!(updated.contains("Updated title"), "{updated}");

        let snapshot = core.snapshot().unwrap();
        let mut restored = WorkspaceCore::new();
        assert!(restored.restore(&snapshot));
        let updated = restored.execute(&document_query, "");
        assert!(updated.contains("Updated title"), "{updated}");
        assert!(restored.can_read(&doc_a.to_string()));
        assert!(!restored.can_read(&doc_b.to_string()));

        // Bytes in any other layout are refused and leave the core as it was:
        // an empty blob, a snapshot of an earlier format (no magic prefix),
        // and a truncated one.
        for foreign in [
            &[][..],
            &[1, 0, 0, 0, 9, 9][..],
            &snapshot[..snapshot.len() / 2],
        ] {
            assert!(!restored.restore(foreign));
            assert!(restored.can_read(&doc_a.to_string()));
        }

        let offline = vec![document(doc_a, "page"), document(doc_b, "page")];
        let mut scoped = WorkspaceCore::new();
        let offline_set = serde_json::to_string(&[doc_a.to_string()]).unwrap();
        scoped
            .import_workspace(
                &serde_json::to_string(&offline).unwrap(),
                "[]",
                "member",
                &offline_set,
            )
            .unwrap();
        let listed = scoped.execute("{ documents { items { id } } }", "");
        assert!(listed.contains(&doc_a.to_string()), "{listed}");
        assert!(!listed.contains(&doc_b.to_string()), "{listed}");

        // Re-importing the server projection drops local CRDT state for
        // documents that no longer exist (for example after a trash purge).
        let mut pruned = WorkspaceCore::new();
        pruned
            .import_workspace(
                &serde_json::to_string(&documents).unwrap(),
                "[]",
                "member",
                "[]",
            )
            .unwrap();
        let mut crdt_b = CrdtDocument::default();
        crdt_b
            .set_property("title", &json!("Removed later"))
            .unwrap();
        pruned
            .apply_update(&doc_b.to_string(), &crdt_b.encode_state())
            .unwrap();
        assert!(pruned.documents.contains_key(&doc_b.to_string()));
        let mut crdt_a = CrdtDocument::default();
        crdt_a.set_property("title", &json!("Kept")).unwrap();
        pruned
            .apply_update(&doc_a.to_string(), &crdt_a.encode_state())
            .unwrap();
        pruned
            .import_workspace(
                &serde_json::to_string(&[document(doc_a, "page")]).unwrap(),
                "[]",
                "member",
                "[]",
            )
            .unwrap();
        assert!(pruned.documents.contains_key(&doc_a.to_string()));
        assert!(!pruned.documents.contains_key(&doc_b.to_string()));
    }

    fn row(core: &WorkspaceCore, id: DocumentId) -> Value {
        serde_json::from_str(
            &core
                .graphql
                .document(&id.to_string())
                .unwrap()
                .unwrap()
                .properties,
        )
        .unwrap()
    }

    fn imported(documents: &[ApiDocumentSummary]) -> WorkspaceCore {
        let mut core = WorkspaceCore::new();
        core.import_workspace(
            &serde_json::to_string(documents).unwrap(),
            "[]",
            "member",
            "[]",
        )
        .unwrap();
        core
    }

    /// The update `edit` makes on `document`.
    fn edit(document: &mut CrdtDocument, edit: impl FnOnce(&mut CrdtDocument)) -> Vec<u8> {
        document.enable_update_recording();
        document.take_recorded_update().unwrap();
        edit(document);
        document.take_recorded_update().unwrap()
    }

    // FR-SYNC-003 (DR-0068 6a-3a): a change of the properties rebuilds the
    // row from the keys only it holds and the properties the document
    // reads, so a property removed leaves the row; an update that changes
    // no property leaves the row as it is.
    #[test]
    fn a_property_removed_leaves_the_row() {
        let page = DocumentId::new();
        let mut core = imported(&[document(page, "page")]);
        // Properties by name: a page read by id is the test below.
        core.pages_by_id = false;
        let mut crdt = CrdtDocument::default();
        crdt.set_property("title", &json!("Plan")).unwrap();
        crdt.set_property("Status", &json!("Open")).unwrap();
        core.apply_update(&page.to_string(), &crdt.encode_state())
            .unwrap();
        assert_eq!(
            row(&core, page),
            json!({
                "title": "Plan",
                "Status": "Open",
                "content_type": "page",
                "folder": ROOT_FOLDER
            })
        );
        let update = edit(&mut crdt, |crdt| crdt.remove_property("Status").unwrap());
        core.apply_update(&page.to_string(), &update).unwrap();
        assert_eq!(
            row(&core, page),
            json!({ "title": "Plan", "content_type": "page", "folder": ROOT_FOLDER })
        );
        let update = edit(&mut crdt, |crdt| {
            crdt.define_shape("page".into(), std::collections::BTreeMap::new())
                .unwrap();
        });
        core.graphql
            .upsert_document(DocumentInput {
                id: page.to_string(),
                created_at: "2026-11-26T00:00:00Z".into(),
                updated_at: "2026-11-26T00:00:00Z".into(),
                deleted_at: None,
                deleted_by: None,
                properties: json!({ "title": "Kept", "content_type": "page" }).to_string(),
            })
            .unwrap();
        core.apply_update(&page.to_string(), &update).unwrap();
        assert_eq!(
            row(&core, page),
            json!({ "title": "Kept", "content_type": "page" })
        );
    }

    // FR-SYNC-003 (DR-0068 6a-3a): a blob's `referrers` and `path`, which
    // only its row holds, stay when its properties change.
    #[test]
    fn a_rebuilt_row_keeps_the_keys_only_the_row_holds() {
        let blob = DocumentId::new();
        let mut summary = document(blob, "blob");
        summary.properties["referrers"] = json!([ROOT_FOLDER]);
        summary.properties["path"] = json!("ab12");
        summary.properties["media_type"] = json!("image/png");
        summary.properties["size"] = json!(3);
        let mut core = imported(&[summary]);
        let mut crdt = CrdtDocument::default();
        crdt.set_property("title", &json!("photo.png")).unwrap();
        core.apply_update(&blob.to_string(), &crdt.encode_state())
            .unwrap();
        assert_eq!(
            row(&core, blob),
            json!({
                "title": "photo.png",
                "content_type": "blob",
                "folder": ROOT_FOLDER,
                "referrers": [ROOT_FOLDER],
                "path": "ab12",
                "media_type": "image/png",
                "size": 3
            })
        );
    }

    // FR-SYNC-003 (DR-0068 6a-3a): another document's row keeps only the
    // structural keys, so a `path` its document removed leaves the row.
    #[test]
    fn a_rebuilt_row_keeps_a_blobs_keys_only_for_a_blob() {
        let page = DocumentId::new();
        let mut summary = document(page, "page");
        summary.properties["path"] = json!("stale");
        summary.properties["referrers"] = json!([ROOT_FOLDER]);
        let mut core = imported(&[summary]);
        let mut crdt = CrdtDocument::default();
        crdt.set_property("path", &json!("a/b")).unwrap();
        core.apply_update(&page.to_string(), &crdt.encode_state())
            .unwrap();
        assert_eq!(row(&core, page)["path"], json!("a/b"));
        assert!(row(&core, page).get("referrers").is_none());
        let update = edit(&mut crdt, |crdt| crdt.remove_property("path").unwrap());
        core.apply_update(&page.to_string(), &update).unwrap();
        assert_eq!(
            row(&core, page),
            json!({ "content_type": "page", "folder": ROOT_FOLDER })
        );
    }

    // FR-SYNC-003 (DR-0068 6a-3a): an import replaces the rows of the
    // documents the core holds; the next update of one rebuilds its row
    // from the document, even one that changes no property.
    #[test]
    fn an_import_makes_the_next_update_rebuild_the_row() {
        let page = DocumentId::new();
        let mut core = imported(&[document(page, "page")]);
        core.pages_by_id = false;
        let mut crdt = CrdtDocument::default();
        crdt.set_property("title", &json!("Plan")).unwrap();
        crdt.set_property("Status", &json!("Open")).unwrap();
        core.apply_update(&page.to_string(), &crdt.encode_state())
            .unwrap();
        let mut stale = document(page, "page");
        stale.properties["Gone"] = json!("x");
        core.import_workspace(
            &serde_json::to_string(&[stale]).unwrap(),
            "[]",
            "member",
            "[]",
        )
        .unwrap();
        assert_eq!(row(&core, page)["Gone"], json!("x"));
        let update = edit(&mut crdt, |crdt| {
            crdt.define_shape("page".into(), std::collections::BTreeMap::new())
                .unwrap();
        });
        core.apply_update(&page.to_string(), &update).unwrap();
        let rebuilt = json!({
            "title": "Plan",
            "Status": "Open",
            "content_type": "page",
            "folder": ROOT_FOLDER
        });
        assert_eq!(row(&core, page), rebuilt);
        assert!(core.rows_replaced.is_empty());
    }

    // FR-PROP-094, FR-PROP-101 (DR-0068 6a-3a): with pages read by id, a
    // page's document is declared from its row's content type, here and
    // when restored, and its row holds the projection; any other
    // document keeps its properties by name. On since the switch (6a-3c).
    #[test]
    fn a_page_is_declared_from_its_row_and_its_row_holds_the_projection() {
        let page = DocumentId::new();
        let table = DocumentId::new();
        let mut core = imported(&[document(page, "page"), document(table, "table")]);
        assert!(core.pages_by_id);
        let mut crdt = CrdtDocument::default();
        crdt.set_property("title", &json!("Plan")).unwrap();
        crdt.set_property("Old", &json!("by name")).unwrap();
        crdt.declare_page(&page.to_string()).unwrap();
        let id = crdt
            .create_property(&page.to_string(), "Status", &json!("Open"), 1)
            .unwrap();
        core.apply_update(&page.to_string(), &crdt.encode_state())
            .unwrap();
        core.apply_update(&table.to_string(), &crdt.encode_state())
            .unwrap();
        assert_eq!(
            row(&core, page),
            json!({
                "title": "Plan",
                "Status": "Open",
                "content_type": "page",
                "folder": ROOT_FOLDER
            })
        );
        assert_eq!(row(&core, table)["Old"], json!("by name"));
        let update = edit(&mut crdt, |crdt| {
            crdt.rename_property(&id, "State").unwrap();
        });
        core.apply_update(&page.to_string(), &update).unwrap();
        assert_eq!(row(&core, page)["State"], json!("Open"));
        assert!(row(&core, page).get("Status").is_none());

        let mut restored = WorkspaceCore::new();
        restored.pages_by_id = true;
        assert!(restored.restore(&core.snapshot().unwrap()));
        assert!(restored.documents[&page.to_string()].reads_properties_by_id());
        assert!(!restored.documents[&table.to_string()].reads_properties_by_id());
        let mut dark = WorkspaceCore::new();
        dark.pages_by_id = false;
        assert!(dark.restore(&core.snapshot().unwrap()));
        assert!(!dark.documents[&page.to_string()].reads_properties_by_id());
    }

    // FR-PROP-094, FR-PROP-101 (DR-0068 6a-3b): an import that changes a
    // held document's content type declares it again from its row as it is
    // now, keeping its state; its next update rebuilds the row from it.
    #[test]
    fn an_import_that_changes_a_content_type_declares_the_document_again() {
        let id = DocumentId::new();
        let page_id = id.to_string();
        let mut core = WorkspaceCore::new();
        core.pages_by_id = true;
        let import = |core: &mut WorkspaceCore, content_type: &str| {
            core.import_workspace(
                &serde_json::to_string(&[document(id, content_type)]).unwrap(),
                "[]",
                "member",
                "[]",
            )
            .unwrap();
        };
        import(&mut core, "note");
        let mut device = CrdtDocument::default();
        device.declare_page(&page_id).unwrap();
        let status = device
            .create_property(&page_id, "Status", &json!("Open"), 10)
            .unwrap();
        core.apply_update(&page_id, &device.encode_state()).unwrap();
        assert!(!core.documents[&page_id].reads_properties_by_id());
        assert!(row(&core, id).get("Status").is_none());

        import(&mut core, "page");
        assert!(core.documents[&page_id].reads_properties_by_id());
        let update = edit(&mut device, |device| {
            device.set_property_value(&status, &json!("Done")).unwrap();
        });
        core.apply_update(&page_id, &update).unwrap();
        assert_eq!(row(&core, id)["Status"], json!("Done"));

        import(&mut core, "note");
        assert!(!core.documents[&page_id].reads_properties_by_id());
    }

    // FR-PROP-094, FR-PROP-092, FR-PROP-101 (DR-0068 6a-3b): the cases the
    // server's PostgreSQL tests prove, here for parity: with pages read by
    // id, a rename moves the row's key, a removal drops it, of two
    // properties carrying one name the oldest is in the row, and a table
    // row keeps its properties by name.
    #[test]
    fn a_page_read_by_id_holds_the_projection_in_its_row_as_the_server_lists_it() {
        let page = DocumentId::new();
        let table_row = DocumentId::new();
        let mut core = WorkspaceCore::new();
        core.pages_by_id = true;
        core.import_workspace(
            &serde_json::to_string(&[document(page, "page"), document(table_row, "page")]).unwrap(),
            "[]",
            "member",
            "[]",
        )
        .unwrap();
        let page_id = page.to_string();
        let mut device = CrdtDocument::default();
        device.set_property("title", &json!("Plan")).unwrap();
        device.declare_page(&page_id).unwrap();
        let status = device
            .create_property(&page_id, "Status", &json!("Open"), 10)
            .unwrap();
        core.apply_update(&page_id, &device.encode_state()).unwrap();
        assert_eq!(row(&core, page)["Status"], json!("Open"));

        let update = edit(&mut device, |device| {
            device.rename_property(&status, "State").unwrap();
        });
        core.apply_update(&page_id, &update).unwrap();
        assert_eq!(row(&core, page)["State"], json!("Open"));
        assert!(row(&core, page).get("Status").is_none());

        let update = edit(&mut device, |device| {
            device.remove_property_by_id(&status).unwrap();
        });
        core.apply_update(&page_id, &update).unwrap();
        assert!(row(&core, page).get("State").is_none());

        let mut other = CrdtDocument::restore(&device.encode_state(), &[]).unwrap();
        other.declare_page(&page_id).unwrap();
        let newer = edit(&mut device, |device| {
            device
                .create_property(&page_id, "Due", &json!("newer"), 30)
                .unwrap();
        });
        let older = edit(&mut other, |other| {
            let was = other
                .create_property(&page_id, "Was", &json!("older"), 20)
                .unwrap();
            other.rename_property(&was, "Due").unwrap();
        });
        core.apply_update(&page_id, &newer).unwrap();
        core.apply_update(&page_id, &older).unwrap();
        assert_eq!(row(&core, page)["Due"], json!("older"));
        assert_eq!(
            row(&core, page),
            json!({
                "title": "Plan",
                "Due": "older",
                "content_type": "page",
                "folder": ROOT_FOLDER
            })
        );

        let mut table_device = CrdtDocument::default();
        table_device
            .set_property("source", &json!(ROOT_FOLDER))
            .unwrap();
        table_device.set_property("Done", &json!(true)).unwrap();
        core.apply_update(&table_row.to_string(), &table_device.encode_state())
            .unwrap();
        assert_eq!(row(&core, table_row)["Done"], json!(true));
    }
}
