//! Unified local workspace core.
//!
//! One WebAssembly module owns the CRDT documents, the portable SQL
//! projection, the access model, and the GraphQL engine. JavaScript only
//! supplies network updates, opaque snapshots, and UI queries.

use std::collections::{HashMap, HashSet};

use planrs_api::{
    AccessRelation as ApiAccessRelation, DocumentId, DocumentSummary as ApiDocumentSummary,
};
use planrs_auth::{AccessControl, DocumentMeta, Role};
use planrs_local_graphql::{DocumentInput, LocalGraphql, RelationInput};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::crdt::CrdtDocument;

/// Leading bytes of a core snapshot. They sit outside the codec, so bytes in
/// any other layout are refused before anything is decoded.
const CORE_SNAPSHOT_MAGIC: &[u8] = b"planrs-core\0";

/// Version of the layout that follows the magic bytes. Raise it when
/// [`CoreSnapshot`] or its codec changes. The snapshot is a cache of server
/// state, so an older one is discarded, not migrated.
const CORE_SNAPSHOT_VERSION: u32 = 2;

pub struct WorkspaceCore {
    graphql: LocalGraphql,
    documents: HashMap<String, CrdtDocument>,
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
            graphql: LocalGraphql::new(),
            documents: HashMap::new(),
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

    pub fn execute(&self, query: &str, variables_json: &str) -> String {
        self.graphql.execute(query, variables_json, None)
    }

    pub fn apply_update(&mut self, document_id: &str, update: &[u8]) -> Result<bool, String> {
        let document = self.documents.entry(document_id.to_string()).or_default();
        document
            .apply_update(update)
            .map_err(|error| error.to_string())?;
        let properties = document
            .get_properties()
            .map_err(|error| error.to_string())?;
        let existing = self.graphql.document(document_id)?;
        // The CRDT property map only contains user-owned keys (structural keys
        // such as content_type/folder live in the projection). Merge so an
        // update never drops the imported structural properties.
        let mut merged = existing
            .as_ref()
            .and_then(|document| serde_json::from_str::<Value>(&document.properties).ok())
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        for (key, value) in properties {
            merged.insert(key, value);
        }
        let properties_json = Value::Object(merged).to_string();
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
            let mut document = CrdtDocument::default();
            if document.apply_update(&state).is_err() {
                return false;
            }
            documents.insert(id, document);
        }
        self.graphql = graphql;
        self.documents = documents;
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
mod wasm {
    use wasm_bindgen::prelude::*;

    fn js_error(error: impl std::fmt::Display) -> JsValue {
        JsValue::from_str(&error.to_string())
    }

    #[wasm_bindgen]
    pub struct WorkspaceCore {
        inner: super::WorkspaceCore,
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
}
