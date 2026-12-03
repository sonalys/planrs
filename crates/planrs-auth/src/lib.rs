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
    pub const ADMIN: &str = "admin";
    /// A role's level when it does not administer the workspace (DR-0039).
    pub const MEMBER: &str = "member";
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
/// One `admin` tuple on the system resource is the whole of an administrator's
/// grant (DR-0039): the workspace root folder and the workspace index are
/// linked to it, so it also writes the tree and the index.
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
    define member: [user]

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
    define can_read: direct or ((inherited_read or referrer_read) but not direct)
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

/// A folder key is a path of UUID segments. Keys that still contain names are
/// rejected by the authorization boundary so stale caches or old relations
/// cannot keep name-based grants alive.
fn valid_folder_key(key: &str) -> Option<String> {
    let key = normalize_folder(key);
    if key.is_empty()
        || !key
            .split('/')
            .all(|segment| DocumentId::parse(segment).is_ok())
    {
        return None;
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

fn folder_parent_tuples(key: &str) -> Vec<RelationshipTuple> {
    let chain = AccessControl::folder_chain(key);
    let mut tuples: Vec<RelationshipTuple> = chain
        .windows(2)
        .map(|pair| {
            RelationshipTuple::new(
                format!("{}:{}", object::FOLDER, folder_id(&pair[1])),
                relation::PARENT,
                format!("{}:{}", object::FOLDER, folder_id(&pair[0])),
            )
        })
        .collect();
    if chain.last().is_some_and(|root| root == WORKSPACE_FOLDER) {
        tuples.push(RelationshipTuple::new(
            workspace_system(),
            relation::WORKSPACE,
            format!("{}:{}", object::FOLDER, folder_id(WORKSPACE_FOLDER)),
        ));
    }
    tuples
}

/// The system resource as a tuple subject.
fn workspace_system() -> String {
    format!("{}:{WORKSPACE_SYSTEM}", object::SYSTEM)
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    role: Role,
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
        let engine = build_engine(role, relations, &documents);
        Self {
            role,
            documents,
            engine,
        }
    }

    fn system_admin(&self) -> bool {
        // Public link visitors never hold workspace management capabilities,
        // even if a legacy tuple targets the public wildcard.
        !self.role.is_public()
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
        let context = folder_parent_tuples(&key);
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
        if self.document_access_with_engine(blob).can_read() {
            return AccessLevel::Read;
        }
        let readable_referrer = referrers_in(blob, &self.documents).any(|referrer| {
            self.documents.get(&referrer).is_some_and(|referrer| {
                // Blob documents never refer to anything; not following
                // them also keeps this from recursing.
                referrer.content_type != BLOB_CONTENT_TYPE
                    && self.document_access_with_engine(referrer).can_read()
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
        if self.role.is_public() {
            return false;
        }
        let Some(key) = valid_folder_key(key) else {
            return false;
        };
        self.check(
            &principal(),
            relation::CAN_CREATE,
            &AuthzObject::new(object::FOLDER, folder_id(&key)),
            &folder_parent_tuples(&key),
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
        if !self.role.is_public() && self.check(subject, relation::CAN_WRITE, object, context) {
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

    /// Contextual tuples for the document's own folder and parent links. The
    /// engine's snapshot already contains links for documents known at
    /// construction; these also cover a document supplied directly to
    /// [`AccessControl::document_access`].
    fn document_context(&self, document: &DocumentMeta) -> Vec<RelationshipTuple> {
        let mut context = Vec::new();
        let id = document.id.to_string();
        let inherits = !is_workspace_index(document);
        if inherits && let Some(folder) = document.folder.as_deref() {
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
        if inherits
            && let Some(parent) = document.parent.as_deref()
            && let Ok(parent_id) = DocumentId::parse(parent)
            && self
                .documents
                .get(&parent_id)
                .is_some_and(|parent| !is_workspace_index(parent))
        {
            context.push(RelationshipTuple::new(
                format!("{}:{parent_id}", object::DOCUMENT),
                relation::PARENT,
                format!("{}:{id}", object::DOCUMENT),
            ));
        }
        for referrer in referrers_in(document, &self.documents) {
            context.push(RelationshipTuple::new(
                format!("{}:{referrer}", object::DOCUMENT),
                relation::REFERRER,
                format!("{}:{id}", object::DOCUMENT),
            ));
        }
        if !self.role.is_public() {
            // System pages and legacy checklist items are represented as
            // ordinary grants so the resolver has no special cases.
            if is_workspace_index(document) {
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
            if document.content_type == "checklist"
                && document.parent.is_none()
                && document.folder.is_none()
            {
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
            role = %role.as_str(),
            relations = relations.len(),
            documents = documents.len()
        )
    )
)]
#[expect(
    clippy::expect_used,
    reason = "the model is a compile-time constant covered by tests"
)]
fn build_engine(
    role: Role,
    relations: Vec<AccessRelation>,
    documents: &HashMap<DocumentId, DocumentMeta>,
) -> Engine {
    let subject = principal();
    let mut store = MemoryStore::new();
    let mut folders: HashSet<String> = HashSet::new();

    for relation in relations {
        // Public link visitors never hold a workspace-wide capability, even
        // through a stray tuple on the system resource.
        if role.is_public() && relation.object_type == object::SYSTEM {
            continue;
        }
        if relation.object_type == object::FOLDER {
            folders.insert(normalize_folder(relation.object_id.as_str()));
        }
        let object_id = if relation.object_type == object::FOLDER {
            folder_id(&normalize_folder(relation.object_id.as_str()))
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
        if !role.is_public() && is_workspace_index(document) {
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
        if !role.is_public()
            && document.content_type == "checklist"
            && document.parent.is_none()
            && document.folder.is_none()
        {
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

    for folder in folders {
        if folder.is_empty() {
            continue;
        }
        let chain = AccessControl::folder_chain(&folder);
        for pair in chain.windows(2) {
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::FOLDER, folder_id(&pair[1])),
                relation::PARENT,
                AuthzObject::new(object::FOLDER, folder_id(&pair[0])),
            ));
        }
        // The workspace root belongs to the workspace, so `admin` on the
        // workspace reaches the whole tree (FR-ACCESS-005).
        if chain.last().is_some_and(|root| root == WORKSPACE_FOLDER) {
            store.insert(AuthzTuple::new(
                AuthzSubject::new(object::SYSTEM, WORKSPACE_SYSTEM),
                relation::WORKSPACE,
                AuthzObject::new(object::FOLDER, folder_id(WORKSPACE_FOLDER)),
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
    hex(&digest)
}

/// The SHA-256 digest of `input` as lowercase hex. Bearer credentials (session
/// tokens, invitation codes) are stored in this form, never as issued, so a
/// copy of the store cannot be replayed. They are long random strings, which
/// is why a plain digest is enough for them and would not be for a password.
pub fn sha256_hex(input: &[u8]) -> String {
    hex(&Sha256::digest(input))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(
        String::with_capacity(bytes.len() * 2),
        |mut output, byte| {
            // Writing to a `String` cannot fail.
            let _ = write!(output, "{byte:02x}");
            output
        },
    )
}

pub fn verify_local_credential(password: &str, salt: &str, verifier: &str) -> bool {
    local_credential_verifier(password, salt) == verifier
}

#[cfg(target_arch = "wasm32")]
#[allow(
    unreachable_pub,
    reason = "wasm-bindgen exports must be `pub`, wherever the module sits"
)]
mod wasm {
    use super::{AUTH_MODEL, AccessControl, AccessRelation, DocumentId, DocumentMeta, Role};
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
        ) -> Result<Self, JsValue> {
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

        #[wasm_bindgen(js_name = canCreateFolder)]
        pub fn can_create_folder(&self, key: &str) -> bool {
            self.inner.can_create_folder(key)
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
