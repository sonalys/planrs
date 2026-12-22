mod credentials;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock, PoisonError},
};

use authz::{
    CheckMemo, CompiledModel, Engine, MemoryStore, Object as AuthzObject, RelationshipTuple,
    Subject as AuthzSubject, Tuple as AuthzTuple,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use planrs_api::{DocumentId, ObjectId, SubjectId};

pub use credentials::{local_credential_verifier, sha256_hex, verify_local_credential};
pub mod relation {
    pub const OWNER: &str = "owner";
    pub const VIEWER: &str = "viewer";
    pub const EDITOR: &str = "editor";
    pub const ADMIN: &str = "admin";
    pub const NONE: &str = "none";
    pub const WORKSPACE: &str = "workspace";
    pub const CAN_READ: &str = "can_read";
    pub const CAN_WRITE: &str = "can_write";
    pub const CAN_CREATE: &str = "can_create";
    pub const IS_OWNER: &str = "is_owner";
    pub const PARENT: &str = "parent";
    pub const FOLDER: &str = "folder";
    pub const REFERRER: &str = "referrer";
}

pub mod object {
    pub const DOCUMENT: &str = "document";
    pub const FOLDER: &str = "folder";
    pub const SYSTEM: &str = "system";
}
pub const WORKSPACE_SYSTEM: &str = "workspace";
pub const WORKSPACE_FOLDER: &str = "0190a000-0000-7000-8000-000000000001";
pub const ADMIN_GROUP: &str = "admin";
pub const MEMBER_GROUP: &str = "member";
pub const PUBLIC_SUBJECT: &str = "*";
pub const AUTH_MODEL: &str = r"model
  schema 1.1

type user

type system
  relations
    define admin: [user]

type folder
  relations
    define parent: [folder]
    define workspace: [system]
    define owner: [user]
    define viewer: [user]
    define editor: [user]
    define none: [user]
    define user_override: [user]
    define user_blocked: [user]
    define direct: owner or viewer or editor or none or user_override
    define direct_read: owner or viewer or editor or workspace->admin
    define direct_write: owner or editor or workspace->admin
    define direct_create: owner or editor or workspace->admin
    define inherited_read: parent->can_read
    define inherited_write: parent->can_write
    define inherited_create: parent->can_create
    define inherited_owner: parent->is_owner
    define can_read: (direct_read or (inherited_read but not direct)) but not (none or user_blocked)
    define can_write: (direct_write or (inherited_write but not direct)) but not (none or user_blocked)
    define can_create: (direct_create or (inherited_create but not direct)) but not (none or user_blocked)
    define is_owner: (owner or (inherited_owner but not direct)) but not (none or user_blocked)

type document
  relations
    define folder: [folder]
    define parent: [document]
    define referrer: [document]
    define workspace: [system]
    define owner: [user]
    define viewer: [user]
    define editor: [user]
    define none: [user]
    define legacy: [user]
    define user_override: [user]
    define user_blocked: [user]
    define index_admin: workspace->admin
    define direct: owner or viewer or editor or none or legacy or user_override
    define direct_read: owner or viewer or editor or legacy or index_admin
    define direct_write: owner or editor or legacy or index_admin
    define folder_read: folder->can_read
    define folder_write: folder->can_write
    define folder_owner: folder->is_owner
    define parent_read: parent->can_read
    define parent_write: parent->can_write
    define parent_owner: parent->is_owner
    define referrer_read: referrer->can_read
    define inherited_read: folder_read or parent_read
    define inherited_write: folder_write or parent_write
    define inherited_owner: folder_owner or parent_owner
    define can_read: (direct_read or (inherited_read but not direct) or referrer_read) but not (none or user_blocked)
    define can_write: (direct_write or (inherited_write but not direct)) but not (none or user_blocked)
    define is_owner: (owner or (inherited_owner but not direct)) but not (none or user_blocked)
";
pub const MAX_ANCESTORS: usize = 25;
const PRINCIPAL_TYPE: &str = "user";
const SELF_SUBJECT_ID: &str = "self";
const PUBLIC_SUBJECT_ID: &str = "public";
const GROUP_SUBJECT_PREFIX: &str = "group:";
const WORKSPACE_INDEX: &str = "workspace-index";
pub const USER_PROFILE_CONTENT_TYPE: &str = "user-profile";
pub const BLOB_CONTENT_TYPE: &str = "blob";
pub const BLOB_PENDING: &str = "pending";
pub const BLOB_STORED: &str = "stored";
pub const MAX_BLOB_REFERRERS: usize = 64;
const LEGACY: &str = "legacy";
const USER_OVERRIDE: &str = "user_override";
const USER_BLOCKED: &str = "user_blocked";

#[expect(
    clippy::expect_used,
    reason = "the model is a compile-time constant covered by tests"
)]
fn compiled_model() -> Arc<CompiledModel> {
    static MODEL: OnceLock<Arc<CompiledModel>> = OnceLock::new();
    Arc::clone(MODEL.get_or_init(|| {
        Arc::new(
            CompiledModel::parse(AUTH_MODEL).expect("the embedded authorization model is valid"),
        )
    }))
}

fn self_subject() -> AuthzSubject {
    AuthzSubject::new(PRINCIPAL_TYPE, SELF_SUBJECT_ID)
}

fn public_subject() -> AuthzSubject {
    AuthzSubject::new(PRINCIPAL_TYPE, PUBLIC_SUBJECT_ID)
}

fn group_subject(group: &str) -> AuthzSubject {
    AuthzSubject::new(PRINCIPAL_TYPE, format!("{GROUP_SUBJECT_PREFIX}{group}"))
}
pub fn parent_folder_key(key: &str) -> Option<String> {
    let key = valid_folder_key(key)?;
    key.rsplit_once('/').map(|(parent, _)| parent.to_string())
}

fn normalize_folder(key: &str) -> String {
    key.trim_matches('/').to_string()
}
pub fn valid_folder_key(key: &str) -> Option<String> {
    let key = normalize_folder(key);
    if key.is_empty() {
        return None;
    }
    let mut canonical = Vec::new();
    for segment in key.split('/') {
        if canonical.len() >= MAX_ANCESTORS {
            return None;
        }
        canonical.push(DocumentId::parse(segment).ok()?.to_string());
    }
    Some(canonical.join("/"))
}
fn folder_id(key: &str) -> String {
    if !key.bytes().any(|byte| matches!(byte, b'%' | b'#' | b'*')) {
        return key.to_string();
    }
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
fn workspace_system() -> String {
    format!("{}:{WORKSPACE_SYSTEM}", object::SYSTEM)
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Principal {
    Authenticated(Vec<String>),
    Public,
}

impl Principal {
    pub fn authenticated<I, S>(groups: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut normalized = groups
            .into_iter()
            .map(Into::into)
            .filter(|group| !group.is_empty())
            .collect::<Vec<_>>();
        normalized.sort();
        normalized.dedup();
        Self::Authenticated(normalized)
    }

    pub fn is_public(&self) -> bool {
        matches!(self, Self::Public)
    }

    pub fn groups(&self) -> &[String] {
        match self {
            Self::Authenticated(groups) => groups,
            Self::Public => &[],
        }
    }

    pub fn has_group(&self, name: &str) -> bool {
        self.groups().iter().any(|group| group == name)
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessRelation {
    pub subject_id: SubjectId,
    pub object_type: String,
    pub object_id: ObjectId,
    pub relation: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentMeta {
    pub id: DocumentId,
    #[serde(default)]
    pub content_type: String,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub referrers: Vec<DocumentId>,
}

impl DocumentMeta {
    pub fn from_properties(id: DocumentId, properties: &Value) -> Self {
        let content_type = properties
            .get("content_type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let referrers = if content_type == BLOB_CONTENT_TYPE {
            blob_referrers(properties)
        } else {
            Vec::new()
        };
        Self {
            id,
            content_type,
            folder: properties
                .get("folder")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            parent: properties
                .get("parent")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            referrers,
        }
    }
    pub fn blob_referrers(&self) -> &[DocumentId] {
        if self.content_type == BLOB_CONTENT_TYPE {
            &self.referrers[..self.referrers.len().min(MAX_BLOB_REFERRERS)]
        } else {
            &[]
        }
    }
}
pub fn blob_referrers(properties: &Value) -> Vec<DocumentId> {
    properties
        .get("referrers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter_map(|id| DocumentId::parse(id).ok())
        .collect()
}
#[derive(Default)]
struct AccessDecisionCache {
    memo: CheckMemo,
    folder_read: HashMap<String, bool>,
    folder_write: HashMap<String, bool>,
    folder_access: HashMap<String, AccessLevel>,
}

pub struct AccessControl {
    principal: Principal,
    subjects: Vec<AuthzSubject>,
    documents: HashMap<DocumentId, DocumentMeta>,
    stored_folders: HashSet<String>,
    isolated_folders: HashSet<String>,
    isolated_documents: HashSet<DocumentId>,
    special_documents: HashSet<DocumentId>,
    doc_folders: HashMap<DocumentId, String>,
    engine: Engine,
    cache: Mutex<AccessDecisionCache>,
}

impl AccessControl {
    pub fn new(
        groups: &[String],
        relations: Vec<AccessRelation>,
        documents: impl IntoIterator<Item = DocumentMeta>,
    ) -> Self {
        Self::for_principal(
            Principal::authenticated(groups.iter().cloned()),
            relations,
            documents,
        )
    }

    pub fn public(
        relations: Vec<AccessRelation>,
        documents: impl IntoIterator<Item = DocumentMeta>,
    ) -> Self {
        Self::for_principal(Principal::Public, relations, documents)
    }

    pub fn for_principal(
        principal: Principal,
        relations: Vec<AccessRelation>,
        documents: impl IntoIterator<Item = DocumentMeta>,
    ) -> Self {
        let documents: HashMap<DocumentId, DocumentMeta> = documents
            .into_iter()
            .map(|document| (document.id, document))
            .collect();
        let built = build_engine(&principal, relations, &documents);
        Self {
            principal,
            subjects: built.subjects,
            documents,
            stored_folders: built.stored_folders,
            isolated_folders: built.isolated_folders,
            isolated_documents: built.isolated_documents,
            special_documents: built.special_documents,
            doc_folders: built.doc_folders,
            engine: built.engine,
            cache: Mutex::new(AccessDecisionCache::default()),
        }
    }

    fn system_admin(&self) -> bool {
        !self.principal.is_public()
            && self.check_any(
                relation::ADMIN,
                &AuthzObject::new(object::SYSTEM, WORKSPACE_SYSTEM),
                &[],
            )
    }

    pub fn is_admin(&self) -> bool {
        self.system_admin()
    }

    pub fn can_manage_users(&self) -> bool {
        self.system_admin()
    }

    pub fn can_manage_folders(&self) -> bool {
        self.system_admin()
    }

    pub fn can_share(&self) -> bool {
        self.system_admin()
    }

    pub fn relation_access(relation: &str) -> AccessLevel {
        match relation {
            relation::VIEWER => AccessLevel::Read,
            relation::EDITOR | relation::OWNER => AccessLevel::Write,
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

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.folder_access",
            level = "trace",
            skip_all,
            fields(folder = %key)
        )
    )]
    pub fn folder_access(&self, key: &str) -> AccessLevel {
        let Some(key) = valid_folder_key(key) else {
            return AccessLevel::None;
        };
        if self.stored_folders.contains(&key) || self.isolated_folders.contains(&key) {
            return self.cached_folder_access(&key);
        }
        let context = self.folder_context(&key);
        let object = AuthzObject::new(object::FOLDER, folder_id(&key));
        self.access(&object, &context)
    }

    pub fn document_access(&self, document: &DocumentMeta) -> AccessLevel {
        if document.content_type == BLOB_CONTENT_TYPE {
            return self.blob_access(document);
        }
        self.document_access_with_engine(document)
    }
    fn blob_access(&self, blob: &DocumentMeta) -> AccessLevel {
        if self.document_can_read_with_engine(blob) {
            return AccessLevel::Read;
        }
        let readable_referrer = referrers_in(blob, &self.documents).any(|referrer| {
            self.documents.get(&referrer).is_some_and(|referrer| {
                referrer.content_type != BLOB_CONTENT_TYPE
                    && self.document_can_read_with_engine(referrer)
            })
        });
        if readable_referrer {
            AccessLevel::Read
        } else {
            AccessLevel::None
        }
    }

    pub fn document_access_by_id(&self, id: DocumentId) -> AccessLevel {
        match self.documents.get(&id) {
            Some(document) => self.document_access(document),
            None => AccessLevel::None,
        }
    }

    pub fn can_read_document(&self, document: &DocumentMeta) -> bool {
        if document.content_type == BLOB_CONTENT_TYPE {
            return self.blob_access(document).can_read();
        }
        self.document_can_read_with_engine(document)
    }

    pub fn can_write_document(&self, document: &DocumentMeta) -> bool {
        if self.principal.is_public() || document.content_type == BLOB_CONTENT_TYPE {
            return false;
        }
        self.document_can_write_with_engine(document)
    }

    pub fn has_document(&self, id: DocumentId) -> bool {
        self.documents.contains_key(&id)
    }

    pub fn can_read_document_id(&self, id: DocumentId) -> bool {
        self.documents
            .get(&id)
            .is_some_and(|document| self.can_read_document(document))
    }

    pub fn can_write_document_id(&self, id: DocumentId) -> bool {
        self.documents
            .get(&id)
            .is_some_and(|document| self.can_write_document(document))
    }

    pub fn is_document_owner(&self, document: &DocumentMeta) -> bool {
        if self.principal.is_public() || document.content_type == BLOB_CONTENT_TYPE {
            return false;
        }
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.check_any(relation::IS_OWNER, &object, &context)
    }

    pub fn is_document_owner_by_id(&self, id: DocumentId) -> bool {
        self.documents
            .get(&id)
            .is_some_and(|document| self.is_document_owner(document))
    }

    pub fn is_folder_owner(&self, key: &str) -> bool {
        if self.principal.is_public() {
            return false;
        }
        let Some(key) = valid_folder_key(key) else {
            return false;
        };
        let context = self.folder_context(&key);
        self.check_any(
            relation::IS_OWNER,
            &AuthzObject::new(object::FOLDER, folder_id(&key)),
            &context,
        )
    }

    pub fn can_read_folder(&self, key: &str) -> bool {
        let Some(key) = valid_folder_key(key) else {
            return false;
        };
        if self.stored_folders.contains(&key) || self.isolated_folders.contains(&key) {
            return self.cached_folder_can_read(&key);
        }
        let context = self.folder_context(&key);
        self.check_any(
            relation::CAN_READ,
            &AuthzObject::new(object::FOLDER, folder_id(&key)),
            &context,
        )
    }

    pub fn can_write_folder(&self, key: &str) -> bool {
        if self.principal.is_public() {
            return false;
        }
        let Some(key) = valid_folder_key(key) else {
            return false;
        };
        if self.stored_folders.contains(&key) || self.isolated_folders.contains(&key) {
            return self.cached_folder_can_write(&key);
        }
        let context = self.folder_context(&key);
        self.check_any(
            relation::CAN_WRITE,
            &AuthzObject::new(object::FOLDER, folder_id(&key)),
            &context,
        )
    }
    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.folder_create",
            level = "trace",
            skip_all,
            fields(folder = %key)
        )
    )]
    pub fn can_create_folder(&self, key: &str) -> bool {
        if self.principal.is_public() {
            return false;
        }
        let Some(key) = valid_folder_key(key) else {
            return false;
        };
        let context = self.folder_context(&key);
        self.check_any(
            relation::CAN_CREATE,
            &AuthzObject::new(object::FOLDER, folder_id(&key)),
            &context,
        )
    }

    fn cached_folder_can_read(&self, key: &str) -> bool {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(&allowed) = cache.folder_read.get(key) {
            return allowed;
        }
        let object = AuthzObject::new(object::FOLDER, folder_id(key));
        let allowed = self.check_any_with_memo(relation::CAN_READ, &object, &mut cache.memo);
        cache.folder_read.insert(key.to_string(), allowed);
        allowed
    }

    fn cached_folder_can_write(&self, key: &str) -> bool {
        if self.principal.is_public() {
            return false;
        }
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(&allowed) = cache.folder_write.get(key) {
            return allowed;
        }
        let object = AuthzObject::new(object::FOLDER, folder_id(key));
        let allowed = self.check_any_with_memo(relation::CAN_WRITE, &object, &mut cache.memo);
        cache.folder_write.insert(key.to_string(), allowed);
        allowed
    }

    fn cached_folder_access(&self, key: &str) -> AccessLevel {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(&level) = cache.folder_access.get(key) {
            return level;
        }
        let object = AuthzObject::new(object::FOLDER, folder_id(key));
        let can_write = if self.principal.is_public() {
            false
        } else if let Some(&allowed) = cache.folder_write.get(key) {
            allowed
        } else {
            let allowed = self.check_any_with_memo(relation::CAN_WRITE, &object, &mut cache.memo);
            cache.folder_write.insert(key.to_string(), allowed);
            allowed
        };
        let level = if can_write {
            AccessLevel::Write
        } else {
            let can_read = if let Some(&allowed) = cache.folder_read.get(key) {
                allowed
            } else {
                let allowed =
                    self.check_any_with_memo(relation::CAN_READ, &object, &mut cache.memo);
                cache.folder_read.insert(key.to_string(), allowed);
                allowed
            };
            if can_read {
                AccessLevel::Read
            } else {
                AccessLevel::None
            }
        };
        cache.folder_access.insert(key.to_string(), level);
        level
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.document_access",
            level = "trace",
            skip_all,
            fields(document_id = %document.id, content_type = %document.content_type)
        )
    )]
    fn document_access_with_engine(&self, document: &DocumentMeta) -> AccessLevel {
        if self.documents.get(&document.id) == Some(document)
            && !self.special_documents.contains(&document.id)
        {
            return match self.doc_folders.get(&document.id) {
                Some(folder) => self.cached_folder_access(folder),
                None => AccessLevel::None,
            };
        }
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.access(&object, &context)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.document_read",
            level = "trace",
            skip_all,
            fields(document_id = %document.id, content_type = %document.content_type)
        )
    )]
    fn document_can_read_with_engine(&self, document: &DocumentMeta) -> bool {
        if self.documents.get(&document.id) == Some(document)
            && !self.special_documents.contains(&document.id)
        {
            return match self.doc_folders.get(&document.id) {
                Some(folder) => self.cached_folder_can_read(folder),
                None => false,
            };
        }
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.check_any(relation::CAN_READ, &object, &context)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.document_write",
            level = "trace",
            skip_all,
            fields(document_id = %document.id, content_type = %document.content_type)
        )
    )]
    fn document_can_write_with_engine(&self, document: &DocumentMeta) -> bool {
        if self.documents.get(&document.id) == Some(document)
            && !self.special_documents.contains(&document.id)
        {
            return match self.doc_folders.get(&document.id) {
                Some(folder) => self.cached_folder_can_write(folder),
                None => false,
            };
        }
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.check_any(relation::CAN_WRITE, &object, &context)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.access",
            level = "trace",
            skip_all,
            fields(
                object_type = %object.type_name,
                object_id = %object.id,
                contextual_tuples = context.len()
            )
        )
    )]
    fn access(&self, object: &AuthzObject, context: &[RelationshipTuple]) -> AccessLevel {
        if !self.principal.is_public() && self.check_any(relation::CAN_WRITE, object, context) {
            AccessLevel::Write
        } else if self.check_any(relation::CAN_READ, object, context) {
            AccessLevel::Read
        } else {
            AccessLevel::None
        }
    }

    fn check_any_with_memo(
        &self,
        relation: &str,
        object: &AuthzObject,
        memo: &mut CheckMemo,
    ) -> bool {
        self.subjects.iter().any(|subject| {
            self.engine
                .check_with_memo(subject, relation, object, memo)
                .unwrap_or(false)
        })
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.check",
            level = "trace",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object.type_name,
                object_id = %object.id,
                allowed = tracing::field::Empty
            )
        )
    )]
    fn check_any(
        &self,
        relation: &str,
        object: &AuthzObject,
        context: &[RelationshipTuple],
    ) -> bool {
        let allowed = if context.is_empty() {
            let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
            self.check_any_with_memo(relation, object, &mut cache.memo)
        } else {
            self.subjects.iter().any(|subject| {
                self.engine
                    .check_with_tuples(subject, relation, object, context)
                    .unwrap_or(false)
            })
        };
        #[cfg(not(target_arch = "wasm32"))]
        tracing::Span::current().record("allowed", allowed);
        allowed
    }
    fn folder_context(&self, key: &str) -> Vec<RelationshipTuple> {
        if self.stored_folders.contains(key) || self.isolated_folders.contains(key) {
            return Vec::new();
        }
        let chain = Self::folder_chain(key);
        let mut tuples = Vec::new();
        for (index, segment) in chain.iter().enumerate() {
            if self.stored_folders.contains(segment) || self.isolated_folders.contains(segment) {
                break;
            }
            if let Some(parent) = chain.get(index + 1) {
                tuples.push(RelationshipTuple::new(
                    format!("{}:{}", object::FOLDER, folder_id(parent)),
                    relation::PARENT,
                    format!("{}:{}", object::FOLDER, folder_id(segment)),
                ));
            } else if segment == WORKSPACE_FOLDER {
                tuples.push(RelationshipTuple::new(
                    workspace_system(),
                    relation::WORKSPACE,
                    format!("{}:{}", object::FOLDER, folder_id(WORKSPACE_FOLDER)),
                ));
            }
        }
        tuples
    }
    fn document_context(&self, document: &DocumentMeta) -> Vec<RelationshipTuple> {
        let stored = self.documents.get(&document.id);
        if stored == Some(document) {
            return Vec::new();
        }
        let mut context = Vec::new();
        let id = document.id.to_string();
        let is_index = is_workspace_index(document);
        let is_profile = is_user_profile(document);
        let isolated = self.isolated_documents.contains(&document.id);
        let inherits = !is_index && !is_profile && !isolated;
        let stored_is_index = stored.is_some_and(is_workspace_index);
        let stored_is_profile = stored.is_some_and(is_user_profile);
        let stored_inherits =
            stored.is_some() && !stored_is_index && !stored_is_profile && !isolated;
        if inherits && let Some(folder) = document.folder.as_deref().and_then(valid_folder_key) {
            let stored_folder = stored_inherits
                .then(|| {
                    stored
                        .and_then(|meta| meta.folder.as_deref())
                        .and_then(valid_folder_key)
                })
                .flatten();
            if stored_folder.as_deref() != Some(folder.as_str()) {
                context.push(RelationshipTuple::new(
                    format!("{}:{}", object::FOLDER, folder_id(&folder)),
                    relation::FOLDER,
                    format!("{}:{id}", object::DOCUMENT),
                ));
            }
            context.extend(self.folder_context(&folder));
        }
        if inherits
            && let Some(parent) = document.parent.as_deref()
            && let Ok(parent_id) = DocumentId::parse(parent)
            && self
                .documents
                .get(&parent_id)
                .is_some_and(|parent| !is_workspace_index(parent))
        {
            let stored_parent = stored_inherits
                .then(|| {
                    stored
                        .and_then(|meta| meta.parent.as_deref())
                        .and_then(|parent| DocumentId::parse(parent).ok())
                })
                .flatten();
            if stored_parent != Some(parent_id) {
                context.push(RelationshipTuple::new(
                    format!("{}:{parent_id}", object::DOCUMENT),
                    relation::PARENT,
                    format!("{}:{id}", object::DOCUMENT),
                ));
            }
        }
        let stored_referrers: HashSet<DocumentId> = if stored.is_some() && !stored_is_index {
            stored.map_or_default(|meta| referrers_in(meta, &self.documents).collect())
        } else {
            HashSet::new()
        };
        if !is_index {
            for referrer in referrers_in(document, &self.documents) {
                if !stored_referrers.contains(&referrer) {
                    context.push(RelationshipTuple::new(
                        format!("{}:{referrer}", object::DOCUMENT),
                        relation::REFERRER,
                        format!("{}:{id}", object::DOCUMENT),
                    ));
                }
            }
        }
        if !self.principal.is_public() {
            if is_index && !stored_is_index {
                context.push(RelationshipTuple::new(
                    self_subject().to_string_form(),
                    relation::VIEWER,
                    format!("{}:{id}", object::DOCUMENT),
                ));
                context.push(RelationshipTuple::new(
                    workspace_system(),
                    relation::WORKSPACE,
                    format!("{}:{id}", object::DOCUMENT),
                ));
            }
            if is_profile && !stored_is_profile {
                context.push(RelationshipTuple::new(
                    self_subject().to_string_form(),
                    relation::VIEWER,
                    format!("{}:{id}", object::DOCUMENT),
                ));
            }
            if is_legacy_checklist(document) && !stored.is_some_and(is_legacy_checklist) {
                context.push(RelationshipTuple::new(
                    self_subject().to_string_form(),
                    LEGACY,
                    format!("{}:{id}", object::DOCUMENT),
                ));
            }
        }
        context
    }
}

fn is_workspace_index(document: &DocumentMeta) -> bool {
    document.content_type == WORKSPACE_INDEX
}

fn is_user_profile(document: &DocumentMeta) -> bool {
    document.content_type == USER_PROFILE_CONTENT_TYPE
}

fn is_legacy_checklist(document: &DocumentMeta) -> bool {
    document.content_type == "checklist" && document.parent.is_none() && document.folder.is_none()
}
fn referrers_in<'a>(
    document: &'a DocumentMeta,
    documents: &'a HashMap<DocumentId, DocumentMeta>,
) -> impl Iterator<Item = DocumentId> + 'a {
    document
        .blob_referrers()
        .iter()
        .copied()
        .filter(move |referrer| {
            *referrer != document.id
                && documents
                    .get(referrer)
                    .is_some_and(|referrer| !is_workspace_index(referrer))
        })
}

struct BuiltEngine {
    engine: Engine,
    subjects: Vec<AuthzSubject>,
    stored_folders: HashSet<String>,
    isolated_folders: HashSet<String>,
    isolated_documents: HashSet<DocumentId>,
    special_documents: HashSet<DocumentId>,
    doc_folders: HashMap<DocumentId, String>,
}
#[cfg_attr(
    not(target_arch = "wasm32"),
    tracing::instrument(
        name = "rebac.build",
        level = "trace",
        skip_all,
        fields(
            public = principal_info.is_public(),
            groups = principal_info.groups().len(),
            relations = relations.len(),
            documents = documents.len()
        )
    )
)]
fn build_engine(
    principal_info: &Principal,
    relations: Vec<AccessRelation>,
    documents: &HashMap<DocumentId, DocumentMeta>,
) -> BuiltEngine {
    let self_actor = self_subject();
    let public_actor = public_subject();
    let mut store = MemoryStore::with_capacity(relations.len() + documents.len() + 16);
    let mut folders: HashSet<String> = HashSet::new();
    let mut isolated_folders: HashSet<String> = HashSet::new();
    let mut isolated_documents: HashSet<DocumentId> = HashSet::new();
    let mut special_documents: HashSet<DocumentId> = HashSet::new();
    let mut doc_folders: HashMap<DocumentId, String> = HashMap::with_capacity(documents.len());
    let mut valid_folder_cache: HashMap<&str, Option<String>> = HashMap::new();
    let mut subjects: Vec<AuthzSubject> = if principal_info.is_public() {
        vec![public_actor.clone()]
    } else {
        vec![self_actor.clone()]
    };
    let mut seen_subjects: HashSet<AuthzSubject> = subjects.iter().cloned().collect();
    let mut user_direct_objects: Vec<(AuthzObject, bool)> = Vec::new();

    for relation in relations {
        if relation.subject_id.is_inherit() {
            if relation.relation != relation::NONE {
                continue;
            }
            if relation.object_type == object::DOCUMENT {
                if let Ok(doc_id) = DocumentId::parse(relation.object_id.as_str()) {
                    isolated_documents.insert(doc_id);
                    special_documents.insert(doc_id);
                }
            } else if relation.object_type == object::FOLDER
                && let Some(folder) = valid_folder_key(relation.object_id.as_str())
                && folder != WORKSPACE_FOLDER
            {
                folders.insert(folder.clone());
                isolated_folders.insert(folder);
            }
            continue;
        }
        if !matches!(
            relation.relation.as_str(),
            relation::OWNER
                | relation::VIEWER
                | relation::EDITOR
                | relation::ADMIN
                | relation::NONE
        ) {
            continue;
        }
        if principal_info.is_public()
            && (relation.object_type == object::SYSTEM || relation.subject_id.is_group())
        {
            continue;
        }
        let (actor, is_user_subject) = if let Some(group) = relation.subject_id.group_name() {
            if !principal_info.has_group(group) {
                continue;
            }
            if relation.object_type == object::SYSTEM
                && relation.relation == relation::ADMIN
                && group != ADMIN_GROUP
            {
                continue;
            }
            (group_subject(group), false)
        } else if relation.subject_id.is_public() {
            (public_actor.clone(), false)
        } else if principal_info.is_public() {
            continue;
        } else {
            (self_actor.clone(), true)
        };
        let object_id = if relation.object_type == object::FOLDER {
            let Some(folder) = valid_folder_key(relation.object_id.as_str()) else {
                continue;
            };
            let id = folder_id(&folder);
            folders.insert(folder);
            id
        } else {
            if relation.object_type == object::DOCUMENT
                && let Ok(doc_id) = DocumentId::parse(relation.object_id.as_str())
            {
                special_documents.insert(doc_id);
            }
            relation.object_id.to_string()
        };
        if seen_subjects.insert(actor.clone()) {
            subjects.push(actor.clone());
        }
        let object = AuthzObject::new(relation.object_type, object_id);
        if is_user_subject && matches!(object.type_name.as_str(), object::DOCUMENT | object::FOLDER)
        {
            user_direct_objects.push((object.clone(), relation.relation == relation::NONE));
        }
        store.insert(AuthzTuple::new(actor, relation.relation, object));
    }
    if !principal_info.is_public() {
        for (object, is_none) in user_direct_objects {
            for actor in &subjects {
                if *actor == self_actor {
                    continue;
                }
                store.insert(AuthzTuple::new(
                    actor.clone(),
                    USER_OVERRIDE,
                    object.clone(),
                ));
                if is_none {
                    store.insert(AuthzTuple::new(actor.clone(), USER_BLOCKED, object.clone()));
                }
            }
        }
    }

    for document in documents.values() {
        let id = document.id.to_string();
        if document.content_type == BLOB_CONTENT_TYPE {
            special_documents.insert(document.id);
        }
        if !principal_info.is_public() && is_workspace_index(document) {
            special_documents.insert(document.id);
            store.insert(AuthzTuple::new(
                self_actor.clone(),
                relation::VIEWER,
                AuthzObject::new(object::DOCUMENT, &id),
            ));
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::SYSTEM, WORKSPACE_SYSTEM),
                relation::WORKSPACE,
                AuthzObject::new(object::DOCUMENT, &id),
            ));
        }
        if !principal_info.is_public() && is_legacy_checklist(document) {
            special_documents.insert(document.id);
            store.insert(AuthzTuple::new(
                self_actor.clone(),
                LEGACY,
                AuthzObject::new(object::DOCUMENT, &id),
            ));
        }
        if !principal_info.is_public() && is_user_profile(document) {
            special_documents.insert(document.id);
            store.insert(AuthzTuple::new(
                self_actor.clone(),
                relation::VIEWER,
                AuthzObject::new(object::DOCUMENT, &id),
            ));
        }
        if is_workspace_index(document) || is_user_profile(document) {
            special_documents.insert(document.id);
            continue;
        }

        if !isolated_documents.contains(&document.id) {
            if let Some(raw_folder) = document.folder.as_deref() {
                let canonical = valid_folder_cache
                    .entry(raw_folder)
                    .or_insert_with(|| valid_folder_key(raw_folder))
                    .clone();
                if let Some(folder) = canonical {
                    let escaped = folder_id(&folder);
                    if !special_documents.contains(&document.id) {
                        doc_folders.insert(document.id, folder.clone());
                    }
                    folders.insert(folder);
                    store.insert(AuthzTuple::new(
                        AuthzSubject::new(object::FOLDER, escaped),
                        relation::FOLDER,
                        AuthzObject::new(object::DOCUMENT, id.clone()),
                    ));
                }
            }
            if let Some(parent) = document.parent.as_deref()
                && let Ok(parent_id) = DocumentId::parse(parent)
                && documents
                    .get(&parent_id)
                    .is_some_and(|parent| !is_workspace_index(parent))
            {
                special_documents.insert(document.id);
                doc_folders.remove(&document.id);
                store.insert(AuthzTuple::new(
                    AuthzSubject::new(object::DOCUMENT, parent_id.to_string()),
                    relation::PARENT,
                    AuthzObject::new(object::DOCUMENT, id.clone()),
                ));
            }
        }

        for referrer in referrers_in(document, documents) {
            special_documents.insert(document.id);
            doc_folders.remove(&document.id);
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::DOCUMENT, referrer.to_string()),
                relation::REFERRER,
                AuthzObject::new(object::DOCUMENT, id.clone()),
            ));
        }
    }

    let mut stored_folders = HashSet::new();
    for folder in folders {
        if folder.is_empty() {
            continue;
        }
        let chain = AccessControl::folder_chain(&folder);
        for (index, segment) in chain.iter().enumerate() {
            if !stored_folders.insert(segment.clone()) {
                break;
            }
            if isolated_folders.contains(segment) {
                break;
            }
            if let Some(parent) = chain.get(index + 1) {
                store.insert(AuthzTuple::new(
                    AuthzSubject::new(object::FOLDER, folder_id(parent)),
                    relation::PARENT,
                    AuthzObject::new(object::FOLDER, folder_id(segment)),
                ));
            } else if segment == WORKSPACE_FOLDER {
                store.insert(AuthzTuple::new(
                    AuthzSubject::new(object::SYSTEM, WORKSPACE_SYSTEM),
                    relation::WORKSPACE,
                    AuthzObject::new(object::FOLDER, folder_id(WORKSPACE_FOLDER)),
                ));
            }
        }
    }

    let engine = Engine::with_compiled(compiled_model(), store);
    BuiltEngine {
        engine,
        subjects,
        stored_folders,
        isolated_folders,
        isolated_documents,
        special_documents,
        doc_folders,
    }
}
pub fn resolve_inherited_relations(
    folder_chain: &[String],
    folder_relations: &[AccessRelation],
    system_relations: &[AccessRelation],
) -> Vec<AccessRelation> {
    let mut by_folder: HashMap<String, Vec<&AccessRelation>> = HashMap::new();
    for relation in folder_relations {
        if relation.object_type != object::FOLDER {
            continue;
        }
        let Some(folder) = valid_folder_key(relation.object_id.as_str()) else {
            continue;
        };
        by_folder.entry(folder).or_default().push(relation);
    }
    let mut resolved: HashMap<SubjectId, Option<(String, String)>> = HashMap::new();
    for raw_folder in folder_chain {
        let Some(folder) = valid_folder_key(raw_folder) else {
            continue;
        };
        let rows = by_folder.get(&folder).map_or(&[][..], Vec::as_slice);
        let mut breaks_inheritance = false;
        for row in rows {
            if row.subject_id.is_inherit() {
                if row.relation == relation::NONE && folder != WORKSPACE_FOLDER {
                    breaks_inheritance = true;
                }
                continue;
            }
            if resolved.contains_key(&row.subject_id) {
                continue;
            }
            match row.relation.as_str() {
                relation::NONE => {
                    resolved.insert(row.subject_id.clone(), None);
                }
                relation::OWNER => {
                    if !row.subject_id.is_public() {
                        resolved.insert(
                            row.subject_id.clone(),
                            Some((folder.clone(), relation::OWNER.to_string())),
                        );
                    }
                }
                relation::VIEWER | relation::EDITOR => {
                    let effective = if row.subject_id.is_public() {
                        relation::VIEWER
                    } else {
                        row.relation.as_str()
                    };
                    resolved.insert(
                        row.subject_id.clone(),
                        Some((folder.clone(), effective.to_string())),
                    );
                }
                _ => {}
            }
        }
        if folder == WORKSPACE_FOLDER {
            for sys in system_relations {
                if sys.object_type != object::SYSTEM
                    || sys.object_id.as_str() != WORKSPACE_SYSTEM
                    || sys.relation != relation::ADMIN
                {
                    continue;
                }
                let valid_admin = sys.subject_id.group_name() == Some(ADMIN_GROUP)
                    || sys.subject_id.user_id().is_some();
                if !valid_admin {
                    continue;
                }
                match resolved.get(&sys.subject_id) {
                    None => {
                        resolved.insert(
                            sys.subject_id.clone(),
                            Some((WORKSPACE_FOLDER.to_string(), relation::EDITOR.to_string())),
                        );
                    }
                    Some(Some((source_folder, rel)))
                        if source_folder == WORKSPACE_FOLDER && rel == relation::VIEWER =>
                    {
                        resolved.insert(
                            sys.subject_id.clone(),
                            Some((WORKSPACE_FOLDER.to_string(), relation::EDITOR.to_string())),
                        );
                    }
                    _ => {}
                }
            }
        }
        if breaks_inheritance {
            break;
        }
    }

    let mut result: Vec<AccessRelation> = resolved
        .into_iter()
        .filter_map(|(subject_id, entry)| {
            let (folder, relation) = entry?;
            Some(AccessRelation {
                subject_id,
                object_type: object::FOLDER.to_string(),
                object_id: ObjectId::folder(&folder),
                relation,
            })
        })
        .collect();
    result.sort_by(|left, right| {
        left.object_id
            .as_str()
            .cmp(right.object_id.as_str())
            .then_with(|| left.subject_id.as_str().cmp(right.subject_id.as_str()))
    });
    result
}
pub fn principal_relevant_folder_breaks(
    principal: &Principal,
    direct_relations: &[AccessRelation],
    all_folder_breaks: &[AccessRelation],
) -> Vec<AccessRelation> {
    if all_folder_breaks.is_empty() {
        return Vec::new();
    }
    let mut prefixes: HashSet<String> = HashSet::new();
    for relation in direct_relations {
        if relation.subject_id.is_inherit() {
            continue;
        }
        if principal.is_public() {
            if !relation.subject_id.is_public() {
                continue;
            }
        } else if let Some(group) = relation.subject_id.group_name()
            && !principal.has_group(group)
        {
            continue;
        }
        if relation.object_type == object::SYSTEM
            && relation.object_id.as_str() == WORKSPACE_SYSTEM
            && relation.relation == relation::ADMIN
            && !principal.is_public()
            && (relation.subject_id.group_name() == Some(ADMIN_GROUP)
                || relation.subject_id.user_id().is_some())
        {
            prefixes.insert(WORKSPACE_FOLDER.to_string());
            continue;
        }
        if relation.object_type == object::FOLDER
            && matches!(
                relation.relation.as_str(),
                relation::OWNER | relation::VIEWER | relation::EDITOR
            )
            && let Some(folder) = valid_folder_key(relation.object_id.as_str())
        {
            prefixes.insert(folder);
        }
    }
    if prefixes.is_empty() {
        return Vec::new();
    }
    let mut broken = HashSet::new();
    for brk in all_folder_breaks {
        if !brk.subject_id.is_inherit()
            || brk.object_type != object::FOLDER
            || brk.relation != relation::NONE
        {
            continue;
        }
        let Some(folder) = valid_folder_key(brk.object_id.as_str()) else {
            continue;
        };
        if folder != WORKSPACE_FOLDER {
            broken.insert(folder);
        }
    }
    let mut kept = Vec::new();
    for folder in &broken {
        let mut reachable = false;
        for ancestor in AccessControl::folder_chain(folder).into_iter().skip(1) {
            if prefixes.contains(&ancestor) {
                reachable = true;
                break;
            }
            if broken.contains(&ancestor) {
                break;
            }
        }
        if reachable {
            kept.push(AccessRelation {
                subject_id: SubjectId::inherit(),
                object_type: object::FOLDER.to_string(),
                object_id: ObjectId::folder(folder),
                relation: relation::NONE.to_string(),
            });
        }
    }
    kept.sort_by(|left, right| left.object_id.as_str().cmp(right.object_id.as_str()));
    kept
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use planrs_api::{DocumentId, ObjectId, SubjectId};

    use super::{
        ADMIN_GROUP, AccessControl, AccessLevel, AccessRelation, DocumentMeta, MAX_ANCESTORS,
        MEMBER_GROUP, USER_PROFILE_CONTENT_TYPE, WORKSPACE_FOLDER, WORKSPACE_SYSTEM, object,
        relation,
    };

    #[test]
    fn access_control_instances_share_one_compiled_model() {
        let first = AccessControl::new(&[MEMBER_GROUP.to_string()], Vec::new(), Vec::new());
        let second = AccessControl::new(&[ADMIN_GROUP.to_string()], Vec::new(), Vec::new());
        assert!(Arc::ptr_eq(
            first.engine.compiled(),
            second.engine.compiled()
        ));
    }

    #[test]
    fn folder_fast_path_respects_depth_cap_and_matches_fresh_checks() {
        let mut parts = vec![WORKSPACE_FOLDER.to_string()];
        for _ in 1..MAX_ANCESTORS {
            parts.push(DocumentId::new().to_string());
        }
        let deep_25 = parts.join("/");
        let deep_24 = parts[..MAX_ANCESTORS - 1].join("/");
        let doc_25 = DocumentMeta {
            id: DocumentId::new(),
            content_type: "page".to_string(),
            folder: Some(deep_25.clone()),
            parent: None,
            referrers: Vec::new(),
        };
        let doc_24 = DocumentMeta {
            id: DocumentId::new(),
            content_type: "page".to_string(),
            folder: Some(deep_24.clone()),
            parent: None,
            referrers: Vec::new(),
        };
        let admin_rel = vec![AccessRelation {
            subject_id: SubjectId::group(ADMIN_GROUP),
            object_type: object::SYSTEM.to_string(),
            object_id: ObjectId::parse(WORKSPACE_SYSTEM),
            relation: relation::ADMIN.to_string(),
        }];
        let control = AccessControl::new(
            &[ADMIN_GROUP.to_string()],
            admin_rel,
            vec![doc_25.clone(), doc_24.clone()],
        );
        assert_eq!(control.folder_access(&deep_25), AccessLevel::Write);
        assert_eq!(control.document_access(&doc_25), AccessLevel::Write);
        assert_eq!(control.folder_access(&deep_24), AccessLevel::Write);
        assert_eq!(control.document_access(&doc_24), AccessLevel::Write);
        assert!(control.can_read_document_id(doc_24.id));
        assert!(control.can_read_document_id(doc_25.id));
    }

    #[test]
    fn user_profile_document_is_writable_only_by_owner_and_readable_by_authenticated_members() {
        let profile_id = DocumentId::new();
        let profile = DocumentMeta {
            id: profile_id,
            content_type: USER_PROFILE_CONTENT_TYPE.to_string(),
            folder: Some(WORKSPACE_FOLDER.to_string()),
            parent: None,
            referrers: Vec::new(),
        };
        let owner_rel = AccessRelation {
            subject_id: SubjectId::user(planrs_api::UserId::new()),
            object_type: object::DOCUMENT.to_string(),
            object_id: ObjectId::document(profile_id),
            relation: relation::OWNER.to_string(),
        };
        let admin_rel = AccessRelation {
            subject_id: SubjectId::group(ADMIN_GROUP),
            object_type: object::SYSTEM.to_string(),
            object_id: ObjectId::parse(WORKSPACE_SYSTEM),
            relation: relation::ADMIN.to_string(),
        };

        let owner_control = AccessControl::new(
            &[MEMBER_GROUP.to_string()],
            vec![owner_rel],
            vec![profile.clone()],
        );
        assert_eq!(owner_control.document_access(&profile), AccessLevel::Write);

        let member_control = AccessControl::new(
            &[MEMBER_GROUP.to_string()],
            Vec::new(),
            vec![profile.clone()],
        );
        assert_eq!(member_control.document_access(&profile), AccessLevel::Read);

        let admin_control = AccessControl::new(
            &[ADMIN_GROUP.to_string(), MEMBER_GROUP.to_string()],
            vec![admin_rel],
            vec![profile.clone()],
        );
        assert_eq!(admin_control.document_access(&profile), AccessLevel::Read);

        let public_control = AccessControl::public(Vec::new(), vec![profile.clone()]);
        assert_eq!(public_control.document_access(&profile), AccessLevel::None);
    }
}
