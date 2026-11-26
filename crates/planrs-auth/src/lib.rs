use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use planrs_api::{DocumentId, ObjectId, SubjectId};

/// Relation names used by the access model. Direct tuples only use the grant
/// relations; `can_read` and `can_write` are computed and never stored.
pub mod relation {
    pub const VIEWER: &str = "viewer";
    pub const EDITOR: &str = "editor";
    pub const BLOCKED: &str = "blocked";
    pub const CAN_READ: &str = "can_read";
    pub const CAN_WRITE: &str = "can_write";
    pub const PARENT: &str = "parent";
    pub const FOLDER: &str = "folder";
}

pub mod object {
    pub const DOCUMENT: &str = "document";
    pub const FOLDER: &str = "folder";
}

/// Wildcard subject used for public/link access tuples.
pub const PUBLIC_SUBJECT: &str = "*";

/// The authorization model this engine implements. It is kept in the shared
/// core so the server and the offline WASM client resolve the same graph.
/// Public/link grants use the wildcard subject `user:*`.
pub const AUTH_MODEL: &str = r#"model
  schema 1.1

type user
# Public grants use the wildcard subject "user:*".

type folder
  relations
    define parent: [folder]
    define viewer: [user]
    define editor: [user]
    define blocked: [user]
    define can_read: (viewer or editor or parent->can_read) but not blocked
    define can_write: (editor or parent->can_write) but not blocked

type document
  relations
    define folder: [folder]
    define parent: [document]
    define viewer: [user]
    define editor: [user]
    define blocked: [user]
    define can_read: (viewer or editor or folder->can_read or parent->can_read) but not blocked
    define can_write: (editor or folder->can_write or parent->can_write) but not blocked
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    Member,
    Public,
}

impl Role {
    pub fn parse(value: &str) -> Self {
        if value.eq_ignore_ascii_case("admin") {
            Self::Admin
        } else if value.eq_ignore_ascii_case("public") {
            Self::Public
        } else {
            Self::Member
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Member => "member",
            Self::Public => "public",
        }
    }

    pub fn is_admin(self) -> bool {
        matches!(self, Self::Admin)
    }

    pub fn is_public(self) -> bool {
        matches!(self, Self::Public)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum AccessLevel {
    None,
    Read,
    Write,
}

impl AccessLevel {
    pub fn can_read(self) -> bool {
        self >= Self::Read
    }

    pub fn can_write(self) -> bool {
        self == Self::Write
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessRelation {
    pub subject_id: SubjectId,
    pub object_type: String,
    pub object_id: ObjectId,
    pub relation: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DocumentMeta {
    pub id: DocumentId,
    #[serde(default)]
    pub content_type: String,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
}

impl DocumentMeta {
    pub fn from_properties(id: DocumentId, properties: &Value) -> Self {
        Self {
            id,
            content_type: properties
                .get("content_type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            folder: properties
                .get("folder")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            parent: properties
                .get("parent")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        }
    }
}

/// Shared relationship-based authorization engine.
///
/// The server builds this from authoritative database rows before handling a
/// request. The WASM client builds it from its offline cache for optimistic UI
/// gating. The server remains the enforcement point.
pub struct AccessControl {
    role: Role,
    relations: Vec<AccessRelation>,
    documents: HashMap<DocumentId, DocumentMeta>,
}

impl AccessControl {
    pub fn new(
        role: Role,
        relations: Vec<AccessRelation>,
        documents: impl IntoIterator<Item = DocumentMeta>,
    ) -> Self {
        Self {
            role,
            relations,
            documents: documents
                .into_iter()
                .map(|document| (document.id, document))
                .collect(),
        }
    }

    pub fn is_admin(&self) -> bool {
        self.role.is_admin()
    }

    pub fn can_manage_users(&self) -> bool {
        self.is_admin()
    }

    pub fn can_manage_folders(&self) -> bool {
        self.is_admin()
    }

    pub fn can_share(&self) -> bool {
        self.is_admin()
    }

    pub fn relation_access(relation: &str) -> AccessLevel {
        match relation {
            relation::VIEWER => AccessLevel::Read,
            relation::EDITOR => AccessLevel::Write,
            _ => AccessLevel::None,
        }
    }

    pub fn folder_chain(key: &str) -> Vec<String> {
        let mut chain = Vec::new();
        let mut current = key.trim_matches('/');
        while !current.is_empty() {
            chain.push(current.to_string());
            let Some((parent, _)) = current.rsplit_once('/') else {
                break;
            };
            current = parent;
        }
        chain
    }

    pub fn folder_access(&self, key: &str) -> AccessLevel {
        if self.is_admin() {
            return AccessLevel::Write;
        }
        for folder in Self::folder_chain(key) {
            if let Some(relation) = self.relations.iter().find(|relation| {
                relation.object_type == object::FOLDER && relation.object_id.as_str() == folder
            }) {
                return Self::relation_access(&relation.relation);
            }
        }
        AccessLevel::None
    }

    pub fn document_access(&self, document: &DocumentMeta) -> AccessLevel {
        self.document_access_inner(document, &mut HashSet::new())
    }

    pub fn document_access_by_id(&self, id: DocumentId) -> AccessLevel {
        match self.documents.get(&id) {
            Some(document) => self.document_access(document),
            None => AccessLevel::None,
        }
    }

    fn document_access_inner(
        &self,
        document: &DocumentMeta,
        visited: &mut HashSet<DocumentId>,
    ) -> AccessLevel {
        if self.is_admin() {
            return AccessLevel::Write;
        }
        if !visited.insert(document.id) {
            return AccessLevel::None;
        }
        if document.content_type == "workspace-index" {
            return if self.role.is_public() {
                AccessLevel::None
            } else {
                AccessLevel::Read
            };
        }
        if let Some(relation) = self.relations.iter().find(|relation| {
            relation.object_type == object::DOCUMENT
                && relation.object_id.as_str() == document.id.to_string()
        }) {
            return Self::relation_access(&relation.relation);
        }
        if let Some(folder) = document.folder.as_deref() {
            let access = self.folder_access(folder);
            if access != AccessLevel::None {
                return access;
            }
        }
        if let Some(parent) = document.parent.as_deref() {
            let parent_id = DocumentId::parse(parent).ok();
            if let Some(parent_document) =
                parent_id.and_then(|parent_id| self.documents.get(&parent_id))
            {
                return self.document_access_inner(parent_document, visited);
            }
            return AccessLevel::None;
        }
        // Legacy checklist child documents predate the parent property. They
        // are not listed directly and are only useful through a page.
        if document.content_type == "checklist" && !self.role.is_public() {
            return AccessLevel::Write;
        }
        AccessLevel::None
    }

    pub fn can_read_document(&self, document: &DocumentMeta) -> bool {
        self.document_access(document).can_read()
    }

    pub fn can_write_document(&self, document: &DocumentMeta) -> bool {
        self.document_access(document).can_write()
    }

    pub fn has_document(&self, id: DocumentId) -> bool {
        self.documents.contains_key(&id)
    }

    pub fn can_read_document_id(&self, id: DocumentId) -> bool {
        self.document_access_by_id(id).can_read()
    }

    pub fn can_write_document_id(&self, id: DocumentId) -> bool {
        self.document_access_by_id(id).can_write()
    }

    pub fn can_read_folder(&self, key: &str) -> bool {
        self.folder_access(key).can_read()
    }

    pub fn can_write_folder(&self, key: &str) -> bool {
        self.folder_access(key).can_write()
    }
}

/// Device-local credential verifier for cached offline sign-in. This is not
/// the server password hash; the API still verifies the real bcrypt hash when
/// a session is created or refreshed.
pub fn local_credential_verifier(password: &str, salt: &str) -> String {
    let mut digest = Sha256::digest(format!("{salt}:{password}").as_bytes()).to_vec();
    for _ in 0..20_000 {
        digest = Sha256::digest(&digest).to_vec();
    }
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn verify_local_credential(password: &str, salt: &str, verifier: &str) -> bool {
    local_credential_verifier(password, salt) == verifier
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use wasm_bindgen::prelude::*;

    fn js_error(error: impl std::fmt::Display) -> JsValue {
        JsValue::from_str(&error.to_string())
    }

    #[wasm_bindgen(js_name = authModel)]
    pub fn auth_model() -> String {
        AUTH_MODEL.to_string()
    }

    #[wasm_bindgen]
    pub struct WasmAccessControl {
        inner: AccessControl,
    }

    #[wasm_bindgen]
    impl WasmAccessControl {
        #[wasm_bindgen(constructor)]
        pub fn new(
            role: &str,
            relations_json: &str,
            documents_json: &str,
        ) -> Result<WasmAccessControl, JsValue> {
            let relations: Vec<AccessRelation> =
                serde_json::from_str(relations_json).map_err(js_error)?;
            let documents: Vec<DocumentMeta> =
                serde_json::from_str(documents_json).map_err(js_error)?;
            Ok(Self {
                inner: AccessControl::new(Role::parse(role), relations, documents),
            })
        }

        #[wasm_bindgen(js_name = isAdmin)]
        pub fn is_admin(&self) -> bool {
            self.inner.is_admin()
        }

        #[wasm_bindgen(js_name = canManageUsers)]
        pub fn can_manage_users(&self) -> bool {
            self.inner.can_manage_users()
        }

        #[wasm_bindgen(js_name = canManageFolders)]
        pub fn can_manage_folders(&self) -> bool {
            self.inner.can_manage_folders()
        }

        #[wasm_bindgen(js_name = canShare)]
        pub fn can_share(&self) -> bool {
            self.inner.can_share()
        }

        #[wasm_bindgen(js_name = canReadDocument)]
        pub fn can_read_document(&self, document_json: &str) -> Result<bool, JsValue> {
            let document: DocumentMeta = serde_json::from_str(document_json).map_err(js_error)?;
            Ok(self.inner.can_read_document(&document))
        }

        #[wasm_bindgen(js_name = canWriteDocument)]
        pub fn can_write_document(&self, document_json: &str) -> Result<bool, JsValue> {
            let document: DocumentMeta = serde_json::from_str(document_json).map_err(js_error)?;
            Ok(self.inner.can_write_document(&document))
        }

        #[wasm_bindgen(js_name = hasDocument)]
        pub fn has_document(&self, id: &str) -> bool {
            DocumentId::parse(id).is_ok_and(|id| self.inner.has_document(id))
        }

        #[wasm_bindgen(js_name = canReadDocumentById)]
        pub fn can_read_document_by_id(&self, id: &str) -> bool {
            DocumentId::parse(id).is_ok_and(|id| self.inner.can_read_document_id(id))
        }

        #[wasm_bindgen(js_name = canWriteDocumentById)]
        pub fn can_write_document_by_id(&self, id: &str) -> bool {
            DocumentId::parse(id).is_ok_and(|id| self.inner.can_write_document_id(id))
        }

        #[wasm_bindgen(js_name = canReadFolder)]
        pub fn can_read_folder(&self, key: &str) -> bool {
            self.inner.can_read_folder(key)
        }

        #[wasm_bindgen(js_name = canWriteFolder)]
        pub fn can_write_folder(&self, key: &str) -> bool {
            self.inner.can_write_folder(key)
        }
    }

    /// Device-local credential verifier for cached offline sign-in. This is
    /// not the server password hash; the API still verifies the real bcrypt
    /// hash when a session is created or refreshed.
    #[wasm_bindgen(js_name = localCredentialVerifier)]
    pub fn local_credential_verifier_wasm(password: &str, salt: &str) -> String {
        super::local_credential_verifier(password, salt)
    }

    #[wasm_bindgen(js_name = verifyLocalCredential)]
    pub fn verify_local_credential_wasm(password: &str, salt: &str, verifier: &str) -> bool {
        super::verify_local_credential(password, salt, verifier)
    }
}
