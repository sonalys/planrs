mod credentials;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, OnceLock},
};

use authz::{
    CompiledModel, Engine, MemoryStore, Object as AuthzObject, RelationshipTuple,
    Subject as AuthzSubject, Tuple as AuthzTuple,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use planrs_api::{DocumentId, ObjectId, SubjectId};

pub use credentials::{local_credential_verifier, sha256_hex, verify_local_credential};

/// Relation names used by the access model. Direct tuples only use the grant
/// relations; `can_read` and `can_write` are computed and never stored.
pub mod relation {
    pub const OWNER: &str = "owner";
    pub const VIEWER: &str = "viewer";
    pub const EDITOR: &str = "editor";
    pub const ADMIN: &str = "admin";
    /// Links the workspace root folder and the workspace index to the system
    /// resource, so `admin` there reaches them. Structural, never stored.
    pub const WORKSPACE: &str = "workspace";
    pub const CAN_READ: &str = "can_read";
    pub const CAN_WRITE: &str = "can_write";
    pub const CAN_CREATE: &str = "can_create";
    pub const PARENT: &str = "parent";
    pub const FOLDER: &str = "folder";
    /// Links a blob document to a document that refers to it, whose readers
    /// read the blob (`FR-BLOB-022`). Structural, never stored.
    pub const REFERRER: &str = "referrer";
}

pub mod object {
    pub const DOCUMENT: &str = "document";
    pub const FOLDER: &str = "folder";
    pub const SYSTEM: &str = "system";
}

/// The single system resource that carries workspace-wide capabilities.
pub const WORKSPACE_SYSTEM: &str = "workspace";

/// The workspace root folder key. Every folder key is a path of UUID
/// segments starting here (`FR-WORKSPACE-005`); only this tree is linked to
/// the workspace system resource.
pub const WORKSPACE_FOLDER: &str = "0190a000-0000-7000-8000-000000000001";

/// Built-in administrator group name (DR-0094).
pub const ADMIN_GROUP: &str = "admin";

/// Built-in default member group name (DR-0094).
pub const MEMBER_GROUP: &str = "member";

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
/// Relations only grant access; there is no deny relation. A direct grant on a
/// document takes precedence over access inherited from its folder or parent,
/// so a direct viewer cannot gain extra write access from an inherited editor.
///
/// `owner` records the author and always grants access. The `legacy` relation
/// is reserved for parentless checklist documents that authenticated users can
/// still edit. Workspace-wide management capabilities live on the system
/// resource, so admins also need relation grants rather than code bypasses.
/// One `admin` tuple on the system resource (`group:admin` on
/// `system:workspace`) is the whole of an administrator's grant (DR-0094):
/// the workspace root folder and the workspace index are linked to it, so it
/// also writes the tree and the index.
///
/// Folder `editor` carries both capabilities: it can create new documents in
/// the folder and edit existing ones. The separate `can_create` relation keeps
/// the creation capability explicit so the server and the client can gate
/// creation without implying folder write access for future grant types.
///
/// A blob document is read through the documents that refer to it
/// (`referrer`, `FR-BLOB-022`): whoever reads one of them reads the blob,
/// like an inherited grant. It never passes on write access.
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
    define viewer: [user]
    define editor: [user]
    define can_read: viewer or editor or parent->can_read or workspace->admin
    define can_write: editor or parent->can_write or workspace->admin
    define can_create: editor or parent->can_create or workspace->admin

type document
  relations
    define folder: [folder]
    define parent: [document]
    define referrer: [document]
    define workspace: [system]
    define owner: [user]
    define viewer: [user]
    define editor: [user]
    define legacy: [user]
    define index_admin: workspace->admin
    define direct: owner or viewer or editor or legacy
    define direct_write: owner or editor or legacy or index_admin
    define folder_read: folder->can_read
    define folder_write: folder->can_write
    define parent_read: parent->can_read
    define parent_write: parent->can_write
    define referrer_read: referrer->can_read
    define inherited_read: folder_read or parent_read
    define inherited_write: folder_write or parent_write
    define can_read: direct or inherited_read or referrer_read
    define can_write: direct_write or (inherited_write but not direct)
";

/// How many ancestors of a document take part in an access decision. It is
/// the number of parent hops the engine resolves before it gives up, so a
/// caller that loads the chain itself (the server, one query per ancestor)
/// stops where a caller that holds every document (the offline client) does.
pub const MAX_ANCESTORS: usize = 25;

/// The subject used for every tuple in the per-principal snapshot.
const PRINCIPAL_TYPE: &str = "user";
const PRINCIPAL_ID: &str = "current";

/// Content type of the one document that lists the workspace's pages.
const WORKSPACE_INDEX: &str = "workspace-index";

/// Content type of a document that holds an uploaded blob's metadata
/// (`FR-BLOB-007`). Such a document is read-only for everyone
/// (`FR-BLOB-020`, DR-0042).
pub const BLOB_CONTENT_TYPE: &str = "blob";

/// The `state` of a blob document whose bytes have not been uploaded yet
/// (`FR-BLOB-019`). Only the server sets it.
pub const BLOB_PENDING: &str = "pending";

/// The `state` of a blob document whose bytes are stored (`FR-BLOB-007`). A
/// blob document without a `state` counts as stored.
pub const BLOB_STORED: &str = "stored";

/// How many documents a blob document is read through at most
/// (`FR-BLOB-022`). Each one is resolved with its ancestors, so this bounds
/// the work of one access check; referrers past it are ignored.
pub const MAX_BLOB_REFERRERS: usize = 64;

/// Relation used internally for legacy parentless checklist documents.
const LEGACY: &str = "legacy";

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

fn principal() -> AuthzSubject {
    AuthzSubject::new(PRINCIPAL_TYPE, PRINCIPAL_ID)
}

fn normalize_folder(key: &str) -> String {
    key.trim_matches('/').to_string()
}

/// A folder key is a path of at most [`MAX_ANCESTORS`] UUID segments
/// (`FR-WORKSPACE-005`, `FR-WORKSPACE-007`). Leading and trailing slashes are
/// trimmed; legacy name-based or overly deep keys are rejected at the
/// authorization boundary.
pub fn valid_folder_key(key: &str) -> Option<String> {
    let key = normalize_folder(key);
    if key.is_empty() {
        return None;
    }
    let mut segments = 0_usize;
    for segment in key.split('/') {
        segments += 1;
        if segments > MAX_ANCESTORS || DocumentId::parse(segment).is_err() {
            return None;
        }
    }
    Some(key)
}

/// Before a folder key enters the authorization snapshot, escape characters
/// that `authz` tuples reserve for usersets and wildcards. App folder keys are
/// UUID paths today, so this is defensive for arbitrary legacy keys.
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

/// The system resource as a tuple subject.
fn workspace_system() -> String {
    format!("{}:{WORKSPACE_SYSTEM}", object::SYSTEM)
}

/// Who an [`AccessControl`] instance evaluates permissions for (DR-0094).
///
/// An authenticated user carries the set of workspace groups they belong to;
/// public link visitors carry no group memberships and are read-only.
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
    /// The documents a blob document is read through (`FR-BLOB-022`). Only
    /// a blob document's are used: anyone who writes another document can
    /// write any property of it.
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

    /// The documents this one is read through: the first
    /// [`MAX_BLOB_REFERRERS`] referrers of a blob document, none for any
    /// other document.
    pub fn blob_referrers(&self) -> &[DocumentId] {
        if self.content_type == BLOB_CONTENT_TYPE {
            &self.referrers[..self.referrers.len().min(MAX_BLOB_REFERRERS)]
        } else {
            &[]
        }
    }
}

/// The valid document ids in a blob document's `referrers` property, in
/// order.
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
    principal: Principal,
    documents: HashMap<DocumentId, DocumentMeta>,
    /// Normalized folder keys whose outgoing `parent` (and `workspace`, for
    /// [`WORKSPACE_FOLDER`]) structural edges are already stored in `engine`.
    stored_folders: HashSet<String>,
    engine: Engine,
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
        let (engine, stored_folders) = build_engine(&principal, relations, &documents);
        Self {
            principal,
            documents,
            stored_folders,
            engine,
        }
    }

    fn system_admin(&self) -> bool {
        // Public link visitors never hold workspace management capabilities,
        // even if a legacy tuple targets the public wildcard.
        !self.principal.is_public()
            && self.check(
                &principal(),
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
        tracing::instrument(name = "rebac.folder_access", skip_all, fields(folder = %key))
    )]
    pub fn folder_access(&self, key: &str) -> AccessLevel {
        let Some(key) = valid_folder_key(key) else {
            return AccessLevel::None;
        };
        let subject = principal();
        let context = self.folder_context(&key);
        let object = AuthzObject::new(object::FOLDER, folder_id(&key));
        self.access(&subject, &object, &context)
    }

    pub fn document_access(&self, document: &DocumentMeta) -> AccessLevel {
        if document.content_type == BLOB_CONTENT_TYPE {
            return self.blob_access(document);
        }
        self.document_access_with_engine(document)
    }

    /// A blob document's access. Its properties are its blob's metadata,
    /// outside the CRDT: no one edits, moves, or retypes it, owners and
    /// administrators included (`FR-BLOB-020`, DR-0042).
    ///
    /// The engine resolves the `referrer` relation in one check, but the
    /// referrer hop comes on top of each referrer's own ancestors, so a
    /// referrer as deep as a document may be would exceed the engine's depth
    /// and fail the whole check, hiding the other referrers. When the engine
    /// does not grant reading, each referrer is therefore asked on its own:
    /// reading any of them is reading the blob (`FR-BLOB-022`).
    fn blob_access(&self, blob: &DocumentMeta) -> AccessLevel {
        if self.document_can_read_with_engine(blob) {
            return AccessLevel::Read;
        }
        let readable_referrer = referrers_in(blob, &self.documents).any(|referrer| {
            self.documents.get(&referrer).is_some_and(|referrer| {
                // Blob documents never refer to anything; not following
                // them also keeps this from recursing.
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

    pub fn can_read_folder(&self, key: &str) -> bool {
        let Some(key) = valid_folder_key(key) else {
            return false;
        };
        let context = self.folder_context(&key);
        self.check(
            &principal(),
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
        let context = self.folder_context(&key);
        self.check(
            &principal(),
            relation::CAN_WRITE,
            &AuthzObject::new(object::FOLDER, folder_id(&key)),
            &context,
        )
    }

    /// Whether the principal may create a new document in this folder.
    ///
    /// Folder `editor` grants creation as well as editing, and the capability
    /// is inherited by descendant folders. The dedicated check keeps creation
    /// independent from document write access so callers do not have to infer
    /// it from [`AccessLevel`].
    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(name = "rebac.folder_create", skip_all, fields(folder = %key))
    )]
    pub fn can_create_folder(&self, key: &str) -> bool {
        if self.principal.is_public() {
            return false;
        }
        let Some(key) = valid_folder_key(key) else {
            return false;
        };
        let context = self.folder_context(&key);
        self.check(
            &principal(),
            relation::CAN_CREATE,
            &AuthzObject::new(object::FOLDER, folder_id(&key)),
            &context,
        )
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.document_access",
            skip_all,
            fields(document_id = %document.id, content_type = %document.content_type)
        )
    )]
    fn document_access_with_engine(&self, document: &DocumentMeta) -> AccessLevel {
        let subject = principal();
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.access(&subject, &object, &context)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.document_read",
            skip_all,
            fields(document_id = %document.id, content_type = %document.content_type)
        )
    )]
    fn document_can_read_with_engine(&self, document: &DocumentMeta) -> bool {
        let subject = principal();
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.check(&subject, relation::CAN_READ, &object, &context)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.document_write",
            skip_all,
            fields(document_id = %document.id, content_type = %document.content_type)
        )
    )]
    fn document_can_write_with_engine(&self, document: &DocumentMeta) -> bool {
        let subject = principal();
        let object = AuthzObject::new(object::DOCUMENT, document.id.to_string());
        let context = self.document_context(document);
        self.check(&subject, relation::CAN_WRITE, &object, &context)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.access",
            skip_all,
            fields(
                object_type = %object.type_name,
                object_id = %object.id,
                contextual_tuples = context.len()
            )
        )
    )]
    fn access(
        &self,
        subject: &AuthzSubject,
        object: &AuthzObject,
        context: &[RelationshipTuple],
    ) -> AccessLevel {
        // Public link visitors are read-only even when a legacy `editor` grant
        // addresses the public wildcard. Server and WASM share this cap.
        if !self.principal.is_public() && self.check(subject, relation::CAN_WRITE, object, context)
        {
            AccessLevel::Write
        } else if self.check(subject, relation::CAN_READ, object, context) {
            AccessLevel::Read
        } else {
            AccessLevel::None
        }
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "rebac.check",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object.type_name,
                object_id = %object.id,
                allowed = tracing::field::Empty
            )
        )
    )]
    fn check(
        &self,
        subject: &AuthzSubject,
        relation: &str,
        object: &AuthzObject,
        context: &[RelationshipTuple],
    ) -> bool {
        // A depth/cycle overrun is a denial, matching the previous resolver's
        // behavior for cyclic and very deep inheritance chains.
        let allowed = self
            .engine
            .check_with_tuples(subject, relation, object, context)
            .unwrap_or(false);
        #[cfg(not(target_arch = "wasm32"))]
        tracing::Span::current().record("allowed", allowed);
        allowed
    }

    /// Contextual folder-hierarchy tuples for segments of `key` that are not
    /// already stored in `self.engine`. Stopping at the first stored segment
    /// avoids duplicating store tuples in contextual tuples (which would
    /// otherwise cause exponential re-traversal on deep folder paths).
    fn folder_context(&self, key: &str) -> Vec<RelationshipTuple> {
        if self.stored_folders.contains(key) {
            return Vec::new();
        }
        let chain = Self::folder_chain(key);
        let mut tuples = Vec::new();
        for (index, segment) in chain.iter().enumerate() {
            if self.stored_folders.contains(segment) {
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

    /// Contextual tuples for a document's own folder, parent, referrer, and
    /// synthetic links that are not already stored in `self.engine`.
    ///
    /// When `document` matches what was loaded into `self.documents` at
    /// construction, all of its structural edges are already in `MemoryStore`
    /// and this returns empty to avoid duplicating tuples.
    fn document_context(&self, document: &DocumentMeta) -> Vec<RelationshipTuple> {
        let stored = self.documents.get(&document.id);
        if stored == Some(document) {
            return Vec::new();
        }
        let mut context = Vec::new();
        let id = document.id.to_string();
        let inherits = !is_workspace_index(document);
        let stored_inherits = stored.is_some_and(|meta| !is_workspace_index(meta));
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
        let stored_referrers: HashSet<DocumentId> = if stored_inherits {
            stored.map_or_default(|meta| referrers_in(meta, &self.documents).collect())
        } else {
            HashSet::new()
        };
        if inherits {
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
            // System pages and legacy checklist items are represented as
            // ordinary grants so the resolver has no special cases.
            if is_workspace_index(document) && !stored.is_some_and(is_workspace_index) {
                context.push(RelationshipTuple::new(
                    principal().to_string_form(),
                    relation::VIEWER,
                    format!("{}:{id}", object::DOCUMENT),
                ));
                // Workspace administrators write the index (FR-ACCESS-005).
                context.push(RelationshipTuple::new(
                    workspace_system(),
                    relation::WORKSPACE,
                    format!("{}:{id}", object::DOCUMENT),
                ));
            }
            if is_legacy_checklist(document) && !stored.is_some_and(is_legacy_checklist) {
                context.push(RelationshipTuple::new(
                    principal().to_string_form(),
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

fn is_legacy_checklist(document: &DocumentMeta) -> bool {
    document.content_type == "checklist" && document.parent.is_none() && document.folder.is_none()
}

/// The referrers of a blob document that `documents` holds, and so can be
/// resolved. Like a parent, the workspace index passes nothing on: every
/// member reads it through a grant no other document inherits.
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

/// Builds the per-principal snapshot consumed by the authorization engine.
///
/// Every effective relation is assigned to the synthetic principal subject.
/// The snapshot also carries folder parent links, document folder/parent
/// links, and the synthetic relations that preserve planrs-specific rules for
/// the workspace index and legacy checklist documents.
#[cfg_attr(
    not(target_arch = "wasm32"),
    tracing::instrument(
        name = "rebac.build",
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
) -> (Engine, HashSet<String>) {
    let subject = principal();
    let mut store = MemoryStore::new();
    let mut folders: HashSet<String> = HashSet::new();

    for relation in relations {
        // Public link visitors never hold workspace-wide or group capabilities.
        if principal_info.is_public()
            && (relation.object_type == object::SYSTEM || relation.subject_id.is_group())
        {
            continue;
        }
        // Group grants apply only to groups the authenticated principal holds,
        // and only the built-in `admin` group can carry workspace admin
        // (DR-0094, FR-WORKSPACE-006, FR-MEMBER-013).
        if let Some(group) = relation.subject_id.group_name() {
            if !principal_info.has_group(group) {
                continue;
            }
            if relation.object_type == object::SYSTEM
                && relation.relation == relation::ADMIN
                && group != ADMIN_GROUP
            {
                continue;
            }
        }
        let object_id = if relation.object_type == object::FOLDER {
            let Some(folder) = valid_folder_key(relation.object_id.as_str()) else {
                continue;
            };
            let id = folder_id(&folder);
            folders.insert(folder);
            id
        } else {
            relation.object_id.to_string()
        };
        store.insert(AuthzTuple::new(
            subject.clone(),
            relation.relation,
            AuthzObject::new(relation.object_type, object_id),
        ));
    }

    for document in documents.values() {
        let id = document.id.to_string();
        if !principal_info.is_public() && is_workspace_index(document) {
            // Every authenticated user can read the workspace index. Writing
            // it requires an explicit editor/owner relation, or `admin` on
            // the workspace, which the index is linked to.
            store.insert(AuthzTuple::new(
                subject.clone(),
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
            // Parentless, folderless checklist items predate the parent
            // property. They are not listed directly and are only useful
            // through a page.
            store.insert(AuthzTuple::new(
                subject.clone(),
                LEGACY,
                AuthzObject::new(object::DOCUMENT, &id),
            ));
        }
        if is_workspace_index(document) {
            // The index does not inherit folder or parent access.
            continue;
        }

        if let Some(folder) = document.folder.as_deref().and_then(valid_folder_key) {
            let escaped = folder_id(&folder);
            folders.insert(folder);
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::FOLDER, escaped),
                relation::FOLDER,
                AuthzObject::new(object::DOCUMENT, id.clone()),
            ));
        }

        // Every member reads the index through a synthetic grant. That grant
        // is not one a child may inherit, so the index is never a parent.
        if let Some(parent) = document.parent.as_deref()
            && let Ok(parent_id) = DocumentId::parse(parent)
            && documents
                .get(&parent_id)
                .is_some_and(|parent| !is_workspace_index(parent))
        {
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::DOCUMENT, parent_id.to_string()),
                relation::PARENT,
                AuthzObject::new(object::DOCUMENT, id.clone()),
            ));
        }

        for referrer in referrers_in(document, documents) {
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
            if let Some(parent) = chain.get(index + 1) {
                store.insert(AuthzTuple::new(
                    AuthzSubject::new(object::FOLDER, folder_id(parent)),
                    relation::PARENT,
                    AuthzObject::new(object::FOLDER, folder_id(segment)),
                ));
            } else if segment == WORKSPACE_FOLDER {
                // The workspace root belongs to the workspace, so `admin` on the
                // workspace reaches the whole tree (FR-ACCESS-005).
                store.insert(AuthzTuple::new(
                    AuthzSubject::new(object::SYSTEM, WORKSPACE_SYSTEM),
                    relation::WORKSPACE,
                    AuthzObject::new(object::FOLDER, folder_id(WORKSPACE_FOLDER)),
                ));
            }
        }
    }

    let engine = Engine::with_compiled(compiled_model(), store);
    (engine, stored_folders)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::{ADMIN_GROUP, AccessControl, MEMBER_GROUP};

    #[test]
    fn access_control_instances_share_one_compiled_model() {
        let first = AccessControl::new(&[MEMBER_GROUP.to_string()], Vec::new(), Vec::new());
        let second = AccessControl::new(&[ADMIN_GROUP.to_string()], Vec::new(), Vec::new());
        assert!(Arc::ptr_eq(
            first.engine.compiled(),
            second.engine.compiled()
        ));
    }
}
