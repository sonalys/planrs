use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};

use authz::{
    Engine, MemoryStore, Model, Object as AuthzObject, RelationshipTuple, Subject as AuthzSubject,
    Tuple as AuthzTuple,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use planrs_api::{DocumentId, ObjectId, SubjectId};

/// Relation names used by the access model. Direct tuples only use the grant
/// relations; `can_read` and `can_write` are computed and never stored.
pub mod relation {
    pub const OWNER: &str = "owner";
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
///
/// Each check is a subject → relation → resource question. Planrs already
/// filters relations down to the current principal, so the resolver feeds the
/// engine a single synthetic subject (`user:current`) and asks whether that
/// subject can read or write an object. The extra relations encode the
/// precedence planrs has always used:
///
/// * a local relation wins over inherited folder/parent access,
/// * the nearest folder relation wins,
/// * a document's folder takes precedence over its parent document, and
/// * a private document ignores inherited access unless the owner shares it.
///
/// The `legacy` relation is reserved for parentless checklist documents that
/// authenticated users can still edit. `owner` records the author and only
/// grants access while `private` is set; it also authorizes sharing.
pub const AUTH_MODEL: &str = r#"model
  schema 1.1

type user

type folder
  relations
    define parent: [folder]
    define viewer: [user]
    define editor: [user]
    define blocked: [user]
    define local_any: viewer or editor or blocked
    define can_read: ((viewer or editor) or (parent->can_read but not local_any)) but not blocked
    define can_write: (editor or (parent->can_write but not local_any)) but not blocked

type document
  relations
    define folder: [folder]
    define parent: [document]
    define owner: [user]
    define private: [user]
    define viewer: [user]
    define editor: [user]
    define blocked: [user]
    define legacy: [user]
    define local_any: viewer or editor or blocked
    define folder_read: folder->can_read
    define folder_write: folder->can_write
    define parent_read: parent->can_read
    define parent_write: parent->can_write
    define can_read: ((viewer or editor or (owner and private)) or (((folder_read or parent_read) but not private) but not local_any)) but not blocked
    define can_write: ((editor or (owner and private)) or (((folder_write or (parent_write but not folder_read)) but not private) but not local_any) or (legacy but not folder_read but not local_any but not private)) but not blocked
"#;

/// The subject used for every tuple in the per-principal snapshot.
const PRINCIPAL_TYPE: &str = "user";
const PRINCIPAL_ID: &str = "current";

/// Relation used internally for legacy parentless checklist documents.
const LEGACY: &str = "legacy";

fn authz_model() -> &'static Model {
    static MODEL: OnceLock<Model> = OnceLock::new();
    MODEL.get_or_init(|| {
        Model::parse(AUTH_MODEL).expect("the embedded authorization model is valid")
    })
}

fn principal() -> AuthzSubject {
    AuthzSubject::new(PRINCIPAL_TYPE, PRINCIPAL_ID)
}

fn normalize_folder(key: &str) -> String {
    key.trim_matches('/').to_string()
}

/// Folder keys are free-form; `authz` tuples reserve `#` for usersets and `*`
/// for wildcards. Escape those (and `%`, so the mapping stays reversible)
/// before a folder key enters the snapshot.
fn folder_id(key: &str) -> String {
    let mut id = String::with_capacity(key.len());
    for character in key.chars() {
        match character {
            '%' => id.push_str("%25"),
            '#' => id.push_str("%23"),
            '*' => id.push_str("%2A"),
            _ => id.push(character),
        }
    }
    id
}

fn folder_parent_tuples(key: &str) -> Vec<RelationshipTuple> {
    AccessControl::folder_chain(key)
        .windows(2)
        .map(|pair| {
            RelationshipTuple::new(
                format!("{}:{}", object::FOLDER, folder_id(&pair[1])),
                relation::PARENT,
                format!("{}:{}", object::FOLDER, folder_id(&pair[0])),
            )
        })
        .collect()
}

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
    #[serde(default)]
    pub private: bool,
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
            private: properties
                .get("private")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }
}

/// Shared relationship-based authorization engine.
///
/// The server builds this from authoritative database rows before handling a
/// request. The WASM client builds it from its offline cache for optimistic UI
/// gating. The server remains the enforcement point.
///
/// Resolution is delegated to [`authz::Engine`]. The engine is built from a
/// snapshot of the already-filtered effective relations, mapped onto a single
/// synthetic subject, so the same graph resolver runs in the browser and on
/// the server.
pub struct AccessControl {
    role: Role,
    /// First access relation per object after the caller's user/role grants
    /// are merged. User grants come first, so an explicit user relation wins
    /// over the role relation for the same object. Ownership is tracked
    /// separately because it is a marker, not an access grant.
    direct: HashMap<(String, String), String>,
    /// Documents the current principal owns.
    owners: HashSet<String>,
    documents: HashMap<DocumentId, DocumentMeta>,
    engine: Engine,
}

impl AccessControl {
    pub fn new(
        role: Role,
        relations: Vec<AccessRelation>,
        documents: impl IntoIterator<Item = DocumentMeta>,
    ) -> Self {
        let documents: HashMap<DocumentId, DocumentMeta> = documents
            .into_iter()
            .map(|document| (document.id, document))
            .collect();
        let mut direct: HashMap<(String, String), String> = HashMap::new();
        let mut owners = HashSet::new();
        for relation in relations {
            let object_id = relation.object_id.to_string();
            if relation.relation == relation::OWNER {
                if relation.object_type == object::DOCUMENT {
                    owners.insert(object_id);
                }
                continue;
            }
            direct
                .entry((relation.object_type, object_id))
                .or_insert(relation.relation);
        }
        let engine = build_engine(role, &documents, &direct, &owners);
        Self {
            role,
            direct,
            owners,
            documents,
            engine,
        }
    }

    fn is_owner(&self, document_id: &str) -> bool {
        self.owners.contains(document_id)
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
        let key = normalize_folder(key);
        if key.is_empty() {
            return AccessLevel::None;
        }
        let subject = principal();
        let context = folder_parent_tuples(&key);
        let object = AuthzObject::new(object::FOLDER, folder_id(&key));
        self.access(&subject, &object, &context)
    }

    pub fn document_access(&self, document: &DocumentMeta) -> AccessLevel {
        if self.is_admin() {
            return AccessLevel::Write;
        }
        // The workspace index is not grantable: authenticated users can always
        // read it, while public guests never can.
        if document.content_type == "workspace-index" {
            return if self.role.is_public() {
                AccessLevel::None
            } else {
                AccessLevel::Read
            };
        }
        // The owner of a private document always keeps access, even if a role
        // or folder grant would otherwise deny or downgrade it.
        if document.private && self.is_owner(&document.id.to_string()) {
            return AccessLevel::Write;
        }
        // A direct document relation wins over folder and parent inheritance.
        // `blocked` is a relation too, and stops resolution immediately.
        if let Some(relation) = self.direct_relation(object::DOCUMENT, &document.id.to_string()) {
            return Self::relation_access(relation);
        }
        let access = self.document_access_with_engine(document);
        if access != AccessLevel::None {
            return access;
        }
        // Legacy checklist child documents predate the parent property. They
        // are not listed directly and are only useful through a page.
        if document.parent.is_none()
            && document.content_type == "checklist"
            && !self.role.is_public()
        {
            return AccessLevel::Write;
        }
        access
    }

    pub fn document_access_by_id(&self, id: DocumentId) -> AccessLevel {
        match self.documents.get(&id) {
            Some(document) => self.document_access(document),
            None => AccessLevel::None,
        }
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

    fn direct_relation(&self, object_type: &str, object_id: &str) -> Option<&str> {
        self.direct
            .get(&(object_type.to_string(), object_id.to_string()))
            .map(String::as_str)
    }

    fn document_access_with_engine(&self, document: &DocumentMeta) -> AccessLevel {
        let subject = principal();
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.access(&subject, &object, &context)
    }

    fn access(
        &self,
        subject: &AuthzSubject,
        object: &AuthzObject,
        context: &[RelationshipTuple],
    ) -> AccessLevel {
        if self.check(subject, relation::CAN_WRITE, object, context) {
            AccessLevel::Write
        } else if self.check(subject, relation::CAN_READ, object, context) {
            AccessLevel::Read
        } else {
            AccessLevel::None
        }
    }

    fn check(
        &self,
        subject: &AuthzSubject,
        relation: &str,
        object: &AuthzObject,
        context: &[RelationshipTuple],
    ) -> bool {
        // A depth/cycle overrun is a denial, matching the previous resolver's
        // behavior for cyclic and very deep inheritance chains.
        self.engine
            .check_with_tuples(subject, relation, object, context)
            .unwrap_or(false)
    }

    /// Contextual tuples for the document's own folder and parent links. The
    /// engine's snapshot already contains links for documents known at
    /// construction; these also cover a document supplied directly to
    /// [`AccessControl::document_access`].
    fn document_context(&self, document: &DocumentMeta) -> Vec<RelationshipTuple> {
        let mut context = Vec::new();
        let id = document.id.to_string();
        if let Some(folder) = document.folder.as_deref() {
            let folder = normalize_folder(folder);
            if !folder.is_empty() {
                context.push(RelationshipTuple::new(
                    format!("{}:{}", object::FOLDER, folder_id(&folder)),
                    relation::FOLDER,
                    format!("{}:{id}", object::DOCUMENT),
                ));
                context.extend(folder_parent_tuples(&folder));
            }
        }
        if let Some(parent) = document.parent.as_deref()
            && let Ok(parent_id) = DocumentId::parse(parent)
            && self.documents.contains_key(&parent_id)
        {
            context.push(RelationshipTuple::new(
                format!("{}:{parent_id}", object::DOCUMENT),
                relation::PARENT,
                format!("{}:{id}", object::DOCUMENT),
            ));
        }
        if document.private {
            context.push(RelationshipTuple::new(
                principal().to_string_form(),
                "private",
                format!("{}:{id}", object::DOCUMENT),
            ));
        }
        context
    }
}

/// Builds the per-principal snapshot consumed by the authorization engine.
///
/// Every effective relation is assigned to the synthetic principal subject.
/// The snapshot also carries folder parent links, document folder/parent
/// links, and the synthetic relations that preserve planrs-specific rules for
/// the workspace index and legacy checklist documents.
fn build_engine(
    role: Role,
    documents: &HashMap<DocumentId, DocumentMeta>,
    direct: &HashMap<(String, String), String>,
    owners: &HashSet<String>,
) -> Engine {
    let subject = principal();
    let mut store = MemoryStore::new();
    let mut folders: HashSet<String> = HashSet::new();

    for document_id in owners {
        store.insert(AuthzTuple::new(
            subject.clone(),
            relation::OWNER,
            AuthzObject::new(object::DOCUMENT, document_id),
        ));
    }

    for ((object_type, object_id), relation) in direct {
        if object_type == object::FOLDER {
            folders.insert(normalize_folder(object_id));
        }
        if object_type == object::DOCUMENT
            && DocumentId::parse(object_id)
                .ok()
                .and_then(|id| documents.get(&id))
                .is_some_and(|document| document.content_type == "workspace-index")
        {
            // The index is not grantable; a synthetic relation is added below.
            continue;
        }
        let relation = match relation.as_str() {
            relation::VIEWER | relation::EDITOR | relation::BLOCKED => relation.clone(),
            // Direct relations are constrained by the database, but treating
            // an unknown relation as a block preserves the old "first relation
            // decides" behavior if one ever slips through.
            _ => relation::BLOCKED.to_string(),
        };
        let object_id = if object_type == object::FOLDER {
            folder_id(object_id)
        } else {
            object_id.clone()
        };
        store.insert(AuthzTuple::new(
            subject.clone(),
            relation,
            AuthzObject::new(object_type, object_id),
        ));
    }

    for document in documents.values() {
        let id = document.id.to_string();
        match document.content_type.as_str() {
            "workspace-index" => {
                if !role.is_public() {
                    store.insert(AuthzTuple::new(
                        subject.clone(),
                        relation::VIEWER,
                        AuthzObject::new(object::DOCUMENT, &id),
                    ));
                }
                // The index ignores folder and parent inheritance entirely.
                continue;
            }
            "checklist"
                if document.parent.is_none()
                    && !role.is_public()
                    && !direct.contains_key(&(object::DOCUMENT.to_string(), id.clone())) =>
            {
                store.insert(AuthzTuple::new(
                    subject.clone(),
                    LEGACY,
                    AuthzObject::new(object::DOCUMENT, &id),
                ));
            }
            _ => {}
        }

        if document.private {
            store.insert(AuthzTuple::new(
                subject.clone(),
                "private",
                AuthzObject::new(object::DOCUMENT, &id),
            ));
        }

        if let Some(folder) = document.folder.as_deref() {
            let folder = normalize_folder(folder);
            if !folder.is_empty() {
                folders.insert(folder.clone());
                store.insert(AuthzTuple::new(
                    AuthzSubject::new(object::FOLDER, folder_id(&folder)),
                    relation::FOLDER,
                    AuthzObject::new(object::DOCUMENT, id.clone()),
                ));
            }
        }

        if let Some(parent) = document.parent.as_deref()
            && let Ok(parent_id) = DocumentId::parse(parent)
            && documents.contains_key(&parent_id)
        {
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::DOCUMENT, parent_id.to_string()),
                relation::PARENT,
                AuthzObject::new(object::DOCUMENT, id),
            ));
        }
    }

    for folder in folders {
        if folder.is_empty() {
            continue;
        }
        for pair in AccessControl::folder_chain(&folder).windows(2) {
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::FOLDER, folder_id(&pair[1])),
                relation::PARENT,
                AuthzObject::new(object::FOLDER, folder_id(&pair[0])),
            ));
        }
    }

    Engine::with_store(authz_model().clone(), store.shared())
        .expect("the embedded authorization snapshot is valid")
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
