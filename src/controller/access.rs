//! Who may do what: the principal of a request and the access checks
//! built on the relation model.

use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    auth::{ADMIN_GROUP, AccessControl, AccessLevel, DocumentMeta, Principal},
    ports::repository::{
        DocumentId, DocumentSummary, RepositoryError, RepositoryResult, SubjectId,
    },
};
use axum::{
    extract::Extension,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, PoisonError},
};
use tokio::sync::OnceCell;

/// Per-request memoized effective relations for one principal.
///
/// Concurrent resolvers within one request share a single `OnceCell` load so
/// multi-field queries read `access_relations` at most once. Any mutation that
/// may change grants calls [`Self::invalidate`] to swap in a fresh cell so
/// later reads never observe stale grants.
#[derive(Default)]
pub(crate) struct RelationsMemo {
    cell: Mutex<Arc<OnceCell<Vec<crate::auth::AccessRelation>>>>,
}

impl RelationsMemo {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    async fn get_or_load(
        &self,
        state: &AppState,
        principal: &AccessPrincipal,
    ) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
        let cell = {
            let guard = self.cell.lock().unwrap_or_else(PoisonError::into_inner);
            Arc::clone(&guard)
        };
        let relations = cell
            .get_or_try_init(|| {
                effective_relations_for(state, &principal.subject_id, &principal.principal)
            })
            .await?;
        Ok(relations.clone())
    }

    pub(crate) fn invalidate(&self) {
        let mut guard = self.cell.lock().unwrap_or_else(PoisonError::into_inner);
        *guard = Arc::new(OnceCell::new());
    }
}

#[derive(Clone)]
pub(crate) struct AccessPrincipal {
    pub(crate) subject_id: SubjectId,
    pub(crate) principal: Principal,
    relations_memo: Option<Arc<RelationsMemo>>,
}

impl AccessPrincipal {
    pub(crate) fn authenticated(subject_id: SubjectId, groups: Vec<String>) -> Self {
        Self {
            subject_id,
            principal: Principal::authenticated(groups),
            relations_memo: None,
        }
    }

    pub(crate) fn public() -> Self {
        Self {
            subject_id: SubjectId::public(),
            principal: Principal::Public,
            relations_memo: None,
        }
    }

    pub(crate) fn is_public(&self) -> bool {
        self.principal.is_public()
    }

    pub(crate) fn auth_principal(&self) -> Principal {
        self.principal.clone()
    }

    /// Enables per-request memoization of [`effective_relations`] on this
    /// principal (and clones that share the same request context).
    #[must_use]
    pub(crate) fn with_relations_memo(mut self) -> Self {
        self.relations_memo = Some(Arc::new(RelationsMemo::new()));
        self
    }

    /// Drops any memoized effective relations so subsequent reads query
    /// storage again after a grant or ownership change.
    pub(crate) fn invalidate_relations(&self) {
        if let Some(memo) = &self.relations_memo {
            memo.invalidate();
        }
    }

    pub(super) fn from_extension(user: Option<&Extension<AuthenticatedUser>>) -> Self {
        match user {
            Some(Extension(user)) => Self::from_user(user),
            None => Self::public(),
        }
    }

    pub(super) fn from_user(user: &AuthenticatedUser) -> Self {
        Self::authenticated(SubjectId::user(user.user_id), user.groups.clone())
    }
}

pub(crate) fn valid_object_type(object_type: &str) -> bool {
    matches!(object_type, "document" | "folder")
}

/// Normalizes and validates a folder key: a path of at most `MAX_ANCESTORS`
/// UUID segments without leading or trailing slashes (`FR-WORKSPACE-005`,
/// `FR-WORKSPACE-007`).
pub(crate) fn normalize_folder_key(key: &str) -> Option<String> {
    crate::auth::valid_folder_key(key)
}

/// Folder `editor` is the create permission: it allows adding documents to the
/// folder and is inherited by descendant folder keys.
pub(crate) fn can_create_in_folder(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> bool {
    AccessControl::for_principal(principal.auth_principal(), relations.to_vec(), [])
        .can_create_folder(key)
}

/// Subjects whose direct tuples compose `principal`'s effective grants.
fn principal_subjects(subject_id: &SubjectId, principal: &Principal) -> Vec<SubjectId> {
    let mut subjects = Vec::with_capacity(1 + principal.groups().len());
    subjects.push(subject_id.clone());
    if !principal.is_public() {
        for group in principal.groups() {
            subjects.push(SubjectId::group(group));
        }
    }
    subjects
}

/// Targeted lookup for `system:workspace#admin` (`FR-ACCESS-005`, DR-0094)
/// without loading every grant the principal holds.
pub(crate) async fn can_manage_workspace(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<bool> {
    if principal.is_public() {
        return Ok(false);
    }
    let mut subjects = vec![principal.subject_id.clone()];
    if principal.principal.has_group(ADMIN_GROUP) {
        subjects.push(SubjectId::group(ADMIN_GROUP));
    }
    state
        .dependencies
        .access_repository
        .has_relation(
            &subjects,
            crate::auth::object::SYSTEM,
            crate::auth::WORKSPACE_SYSTEM,
            crate::auth::relation::ADMIN,
        )
        .await
}

pub(super) async fn workspace_admin_capability(
    state: &AppState,
    user: &AuthenticatedUser,
) -> Result<bool, Box<Response>> {
    let principal = AccessPrincipal::from_user(user);
    can_manage_workspace(state, &principal)
        .await
        .map_err(|error| {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to evaluate workspace capability"
            );
            Box::new(StatusCode::INTERNAL_SERVER_ERROR.into_response())
        })
}

/// Evaluates `principal`'s access to a single `summary` by fetching only the
/// relations attached to `summary`, its parent chain, their ancestor folders,
/// and `system:workspace` (avoiding a full `list_subjects_relations` scan
/// during `can_manage_relations` checks).
async fn targeted_document_access(
    state: &AppState,
    principal: &AccessPrincipal,
    summary: &DocumentSummary,
) -> RepositoryResult<AccessLevel> {
    let meta = DocumentMeta::from_properties(summary.id, &summary.properties);
    let known = KnownDocuments::prefetch(
        state,
        principal,
        std::slice::from_ref(summary),
        std::slice::from_ref(&meta),
    )
    .await?;
    let chain = known.chain(meta.clone());
    let doc_ids: Vec<String> = chain.iter().map(|doc| doc.id.to_string()).collect();
    let mut folder_keys = Vec::new();
    let mut seen_folders = HashSet::new();
    for doc in &chain {
        if let Some(folder) = doc
            .folder
            .as_deref()
            .and_then(crate::auth::valid_folder_key)
        {
            for segment in AccessControl::folder_chain(&folder) {
                if seen_folders.insert(segment.clone()) {
                    folder_keys.push(segment);
                }
            }
        }
    }
    let (doc_relations, folder_relations, system_relations) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_object_relations_for("document", &doc_ids),
        async {
            if folder_keys.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .access_repository
                    .list_object_relations_for("folder", &folder_keys)
                    .await
            }
        },
        state
            .dependencies
            .access_repository
            .list_object_relations("system", crate::auth::WORKSPACE_SYSTEM),
    )?;
    let subjects: HashSet<SubjectId> =
        principal_subjects(&principal.subject_id, &principal.principal)
            .into_iter()
            .collect();
    let relations: Vec<crate::auth::AccessRelation> = doc_relations
        .into_iter()
        .chain(folder_relations)
        .chain(system_relations)
        .filter(|relation| {
            relation.subject_id.is_inherit() || subjects.contains(&relation.subject_id)
        })
        .collect();
    let control = AccessControl::for_principal(principal.auth_principal(), relations, chain);
    Ok(control.document_access(&meta))
}

/// Admins can manage any folder grant, and can manage document sharing when
/// they own the document or hold write access to it (excluding private or
/// read-only documents that removed admin access, `FR-GRAPHQL-002`, DR-0103).
/// Document owners can always manage sharing on their own documents.
pub(crate) async fn can_manage_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    object_type: &str,
    object_id: &str,
) -> RepositoryResult<bool> {
    if principal.is_public() {
        return Ok(false);
    }
    if object_type != "document" {
        return can_manage_workspace(state, principal).await;
    }
    let (is_admin, direct) = tokio::try_join!(
        can_manage_workspace(state, principal),
        state.dependencies.access_repository.get_relation(
            &principal.subject_id,
            object_type,
            object_id,
        ),
    )?;
    if direct.as_deref() == Some("owner") {
        return Ok(true);
    }
    if !is_admin {
        return Ok(false);
    }
    let Ok(document_id) = DocumentId::parse(object_id) else {
        // Let the caller return its `Invalid document id` validation error.
        return Ok(true);
    };
    let Some(summary) = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await?
    else {
        // Let the caller return its `Document not found` validation error.
        return Ok(true);
    };
    Ok(targeted_document_access(state, principal, &summary)
        .await?
        .can_write())
}

/// Document ids for which `relations` holds a direct positive grant (`owner`,
/// `viewer`, or `editor`). Only those documents' `inherit = none` policy rows
/// may enter a principal's relation snapshot (`FR-ACCESS-019`, DR-0103).
pub(super) fn direct_readable_document_ids(
    relations: &[crate::auth::AccessRelation],
) -> Vec<DocumentId> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for relation in relations {
        if relation.object_type == crate::auth::object::DOCUMENT
            && matches!(
                relation.relation.as_str(),
                crate::auth::relation::OWNER
                    | crate::auth::relation::VIEWER
                    | crate::auth::relation::EDITOR
            )
            && let Ok(id) = DocumentId::parse(relation.object_id.as_str())
            && seen.insert(id)
        {
            ids.push(id);
        }
    }
    ids
}

/// Loads `inherit = none` policy rows for all documents in `metas` and their
/// ancestor folders that are not already present in `relations`, appending
/// them in place (`FR-ACCESS-017`, `FR-ACCESS-019`, DR-0103).
pub(crate) async fn append_inheritance_breaks_for_metas(
    state: &AppState,
    metas: &[DocumentMeta],
    relations: &mut Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<()> {
    let mut known_docs: HashSet<DocumentId> = HashSet::new();
    let mut known_folders: HashSet<String> = HashSet::new();
    for relation in relations.iter() {
        if !relation.subject_id.is_inherit() || relation.relation != crate::auth::relation::NONE {
            continue;
        }
        if relation.object_type == crate::auth::object::DOCUMENT {
            if let Ok(id) = DocumentId::parse(relation.object_id.as_str()) {
                known_docs.insert(id);
            }
        } else if relation.object_type == crate::auth::object::FOLDER
            && let Some(folder) = crate::auth::valid_folder_key(relation.object_id.as_str())
        {
            known_folders.insert(folder);
        }
    }
    let mut doc_ids = Vec::new();
    let mut folder_keys = Vec::new();
    for meta in metas {
        if known_docs.insert(meta.id) {
            doc_ids.push(meta.id);
        }
        if let Some(folder) = meta
            .folder
            .as_deref()
            .and_then(crate::auth::valid_folder_key)
        {
            for segment in AccessControl::folder_chain(&folder) {
                if segment != crate::auth::WORKSPACE_FOLDER && known_folders.insert(segment.clone())
                {
                    folder_keys.push(segment);
                }
            }
        }
    }
    if doc_ids.is_empty() && folder_keys.is_empty() {
        return Ok(());
    }
    let breaks = state
        .dependencies
        .access_repository
        .list_inheritance_breaks(&doc_ids, &folder_keys)
        .await?;
    relations.extend(breaks);
    Ok(())
}

/// User-specific grants plus grants addressed to every workspace group the
/// user belongs to, along with principal-relevant subfolder inheritance breaks
/// and `inherit = none` rows for documents the principal directly holds a
/// positive grant on (never disclosing private document ids the principal
/// cannot read, `FR-MEMBER-013`, `FR-ACCESS-019`, DR-0103).
pub(super) async fn effective_relations_for(
    state: &AppState,
    subject_id: &SubjectId,
    principal: &Principal,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    let subjects = principal_subjects(subject_id, principal);
    let (mut relations, all_folder_breaks) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_subjects_relations(&subjects),
        state
            .dependencies
            .access_repository
            .list_folder_inheritance_breaks(),
    )?;
    let direct_docs = direct_readable_document_ids(&relations);
    if !direct_docs.is_empty() {
        let doc_breaks = state
            .dependencies
            .access_repository
            .list_inheritance_breaks(&direct_docs, &[])
            .await?;
        relations.extend(doc_breaks);
    }
    relations.extend(crate::auth::principal_relevant_folder_breaks(
        principal,
        &relations,
        &all_folder_breaks,
    ));
    Ok(relations)
}

pub(crate) async fn effective_relations(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    if let Some(memo) = &principal.relations_memo {
        return memo.get_or_load(state, principal).await;
    }
    effective_relations_for(state, &principal.subject_id, &principal.principal).await
}

/// Builds an [`AccessControl`] plus the exact document/ancestor metadata it was
/// evaluated with. WebSocket subscriptions keep that metadata so relation
/// changes can be re-evaluated in memory without new queries.
#[tracing::instrument(
    name = "access.document_context",
    skip_all,
    fields(document_id = %document.id)
)]
pub(super) async fn document_access_context(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<(AccessControl, Vec<DocumentMeta>)> {
    let (control, mut chains) =
        document_access_contexts(state, principal, std::slice::from_ref(document)).await?;
    let chain = chains.pop().ok_or_else(|| {
        RepositoryError::storage("Failed to resolve document access")(
            "no access context for the document".to_string(),
        )
    })?;
    Ok((control, chain))
}

/// The metadata [`document_access_context`] finds for each of `documents`,
/// in order, and one [`AccessControl`] that decides access to all of them.
/// The member's grants are read once, and the ancestors and blob referrers
/// of all the documents are read a level at a time, one query per level, so
/// the queries grow with the depth of the deepest chain and not with how
/// many documents there are (`NFR-WS-005`).
///
/// The control is built once, over every chain, as the offline client
/// builds one over every document it holds: building it costs as much as
/// the grants, and one per document made a batch cost the number of
/// documents times the grants. The engine stops after `MAX_ANCESTORS`
/// parent hops whatever it holds, so documents of other chains change no
/// decision.
async fn build_access_contexts(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: &[DocumentSummary],
    metas: Vec<DocumentMeta>,
    known: &KnownDocuments,
    mut relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<(AccessControl, Vec<Vec<DocumentMeta>>)> {
    let mut chains = Vec::with_capacity(metas.len());
    let mut held = HashMap::new();
    for (summary, meta) in documents.iter().zip(metas) {
        let chain = if principal.is_public() && summary.deleted_at.is_some() {
            // FR-TRASH-005: a trashed document is never visible to public
            // principals, and must not enter `held` where a live child or blob
            // in the same batch could inherit from it.
            vec![meta]
        } else {
            let chain = known.chain(meta);
            for meta in &chain {
                held.entry(meta.id).or_insert_with(|| meta.clone());
            }
            chain
        };
        chains.push(chain);
    }
    let held_metas: Vec<DocumentMeta> = held.into_values().collect();
    append_inheritance_breaks_for_metas(state, &held_metas, &mut relations).await?;
    let control = AccessControl::for_principal(principal.auth_principal(), relations, held_metas);
    Ok((control, chains))
}

/// [`document_access_contexts`] using effective `relations` already loaded by
/// the caller (for example, fetched in parallel with document summaries).
#[tracing::instrument(
    name = "access.document_contexts",
    skip_all,
    fields(documents = documents.len())
)]
pub(super) async fn document_access_contexts_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: &[DocumentSummary],
    relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<(AccessControl, Vec<Vec<DocumentMeta>>)> {
    if documents.is_empty() {
        return Ok((
            AccessControl::for_principal(principal.auth_principal(), Vec::new(), []),
            Vec::new(),
        ));
    }
    let metas: Vec<DocumentMeta> = documents
        .iter()
        .map(|document| DocumentMeta::from_properties(document.id, &document.properties))
        .collect();
    let known = KnownDocuments::prefetch(state, principal, documents, &metas).await?;
    build_access_contexts(state, principal, documents, metas, &known, relations).await
}

#[tracing::instrument(
    name = "access.document_contexts",
    skip_all,
    fields(documents = documents.len())
)]
pub(super) async fn document_access_contexts(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: &[DocumentSummary],
) -> RepositoryResult<(AccessControl, Vec<Vec<DocumentMeta>>)> {
    if documents.is_empty() {
        return Ok((
            AccessControl::for_principal(principal.auth_principal(), Vec::new(), []),
            Vec::new(),
        ));
    }
    let metas: Vec<DocumentMeta> = documents
        .iter()
        .map(|document| DocumentMeta::from_properties(document.id, &document.properties))
        .collect();
    let (relations, known) = tokio::try_join!(
        effective_relations(state, principal),
        KnownDocuments::prefetch(state, principal, documents, &metas),
    )?;
    build_access_contexts(state, principal, documents, metas, &known, relations).await
}

/// The parent a document names, if it is a document id.
fn parent_id(meta: &DocumentMeta) -> Option<DocumentId> {
    meta.parent
        .as_deref()
        .and_then(|parent| DocumentId::parse(parent).ok())
}

/// Documents read for access checks, by id; `None` for an id that names no
/// document (or a trashed document hidden from a public principal).
struct KnownDocuments(HashMap<DocumentId, Option<DocumentMeta>>);

impl KnownDocuments {
    /// `documents`, and every document their chains can reach, fetched in one
    /// bounded recursive query: each document's parents up to `MAX_ANCESTORS`,
    /// and each of a blob's referrers with its own parents up to
    /// `MAX_ANCESTORS`.
    ///
    /// For public principals, trashed ancestors and trashed blob referrers are
    /// omitted so a trashed page never grants public access (`FR-TRASH-005`).
    async fn prefetch(
        state: &AppState,
        principal: &AccessPrincipal,
        summaries: &[DocumentSummary],
        documents: &[DocumentMeta],
    ) -> RepositoryResult<Self> {
        let public = principal.is_public();
        let mut known: HashMap<DocumentId, Option<DocumentMeta>> = summaries
            .iter()
            .zip(documents)
            .map(|(summary, meta)| {
                let visible = !(public && summary.deleted_at.is_some());
                (meta.id, visible.then(|| meta.clone()))
            })
            .collect();
        let mut roots: Vec<DocumentId> = Vec::new();
        let mut seen_roots: HashSet<DocumentId> = HashSet::new();
        for (summary, meta) in summaries.iter().zip(documents) {
            if public && summary.deleted_at.is_some() {
                continue;
            }
            if let Some(parent) = parent_id(meta)
                && !known.contains_key(&parent)
                && seen_roots.insert(parent)
            {
                roots.push(parent);
            }
            for &referrer in meta.blob_referrers() {
                if !known.contains_key(&referrer) && seen_roots.insert(referrer) {
                    roots.push(referrer);
                }
            }
        }
        if !roots.is_empty() {
            let fetched = state
                .dependencies
                .document_repository
                .get_document_summaries_with_ancestors(&roots, crate::auth::MAX_ANCESTORS)
                .await?;
            for id in roots {
                known.insert(id, None);
            }
            for summary in fetched {
                if public && summary.deleted_at.is_some() {
                    known.insert(summary.id, None);
                } else {
                    known.insert(
                        summary.id,
                        Some(DocumentMeta::from_properties(
                            summary.id,
                            &summary.properties,
                        )),
                    );
                }
            }
        }
        Ok(Self(known))
    }

    /// `document` with its chain of ancestors and, for a blob, each
    /// referrer with its own chain (`FR-BLOB-022`): the metadata an access
    /// decision on it is made with, in the order reading them one at a time
    /// finds them. Documents shared by several chains appear once, and
    /// `planrs_auth::MAX_BLOB_REFERRERS` bounds how many chains a blob has.
    fn chain(&self, document: DocumentMeta) -> Vec<DocumentMeta> {
        let parent = document.parent.clone();
        let referrers = document.blob_referrers().to_vec();
        let mut visited = HashSet::from([document.id]);
        let mut documents = vec![document];
        self.push_ancestors(parent, &mut visited, &mut documents);
        for referrer in referrers {
            if !visited.insert(referrer) {
                continue;
            }
            let Some(meta) = self.get(referrer) else {
                continue;
            };
            let parent = meta.parent.clone();
            documents.push(meta);
            self.push_ancestors(parent, &mut visited, &mut documents);
        }
        documents
    }

    /// Adds the chain of ancestors that starts at `parent` to `documents`,
    /// up to a document already `visited`.
    fn push_ancestors(
        &self,
        mut parent: Option<String>,
        visited: &mut HashSet<DocumentId>,
        documents: &mut Vec<DocumentMeta>,
    ) {
        let mut depth = 0;
        while let Some(parent_id) = parent.take() {
            // The same bound the access model resolves to, so the server and
            // the offline client agree on where inheritance stops.
            if depth >= crate::auth::MAX_ANCESTORS {
                break;
            }
            let Ok(parent_uuid) = DocumentId::parse(&parent_id) else {
                break;
            };
            if !visited.insert(parent_uuid) {
                break;
            }
            let Some(meta) = self.get(parent_uuid) else {
                break;
            };
            parent.clone_from(&meta.parent);
            documents.push(meta);
            depth += 1;
        }
    }

    /// The prefetched document `id`, if it exists and is visible to this
    /// principal.
    fn get(&self, id: DocumentId) -> Option<DocumentMeta> {
        self.0.get(&id).and_then(Option::as_ref).cloned()
    }
}

#[tracing::instrument(name = "access.document_control", skip_all)]
pub(crate) async fn document_access_control(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<AccessControl> {
    Ok(document_access_context(state, principal, document).await?.0)
}

/// Access to a blob document: decides on direct grants first (zero referrer
/// queries for owners and direct grants), then loads all referrers and their
/// ancestor chains in one bounded recursive query and evaluates once.
///
/// For public principals, trashed referrers and trashed ancestors are excluded
/// so a trashed page never leaks anonymous blob downloads (`FR-TRASH-005`).
async fn blob_access_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    blob: DocumentMeta,
    mut relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<AccessLevel> {
    append_inheritance_breaks_for_metas(state, std::slice::from_ref(&blob), &mut relations).await?;
    let own = AccessControl::for_principal(
        principal.auth_principal(),
        relations.clone(),
        vec![blob.clone()],
    );
    if own.can_read_document(&blob) {
        return Ok(AccessLevel::Read);
    }
    let mut seen = HashSet::from([blob.id]);
    let referrers: Vec<DocumentId> = blob
        .blob_referrers()
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    if referrers.is_empty() {
        return Ok(AccessLevel::None);
    }
    let summaries = state
        .dependencies
        .document_repository
        .get_document_summaries_with_ancestors(&referrers, crate::auth::MAX_ANCESTORS)
        .await?;
    let public = principal.is_public();
    let mut documents = Vec::with_capacity(summaries.len() + 1);
    documents.push(blob.clone());
    for summary in summaries {
        if public && summary.deleted_at.is_some() {
            continue;
        }
        documents.push(DocumentMeta::from_properties(
            summary.id,
            &summary.properties,
        ));
    }
    append_inheritance_breaks_for_metas(state, &documents, &mut relations).await?;
    let control = AccessControl::for_principal(principal.auth_principal(), relations, documents);
    if control.can_read_document(&blob) {
        Ok(AccessLevel::Read)
    } else {
        Ok(AccessLevel::None)
    }
}

async fn blob_access(
    state: &AppState,
    principal: &AccessPrincipal,
    blob: DocumentMeta,
) -> RepositoryResult<AccessLevel> {
    let relations = effective_relations(state, principal).await?;
    blob_access_with_relations(state, principal, blob, relations).await
}

#[tracing::instrument(name = "access.document", skip_all)]
pub(super) async fn document_access_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
    relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<AccessLevel> {
    let meta = DocumentMeta::from_properties(document.id, &document.properties);
    let access = if meta.content_type == crate::auth::BLOB_CONTENT_TYPE {
        blob_access_with_relations(state, principal, meta, relations).await?
    } else {
        document_access_contexts_with_relations(
            state,
            principal,
            std::slice::from_ref(document),
            relations,
        )
        .await?
        .0
        .document_access(&meta)
    };
    Ok(effective_access(
        principal,
        access,
        document.deleted_at.is_some(),
    ))
}

#[tracing::instrument(name = "access.document", skip_all)]
pub(crate) async fn document_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<AccessLevel> {
    let meta = DocumentMeta::from_properties(document.id, &document.properties);
    let access = if meta.content_type == crate::auth::BLOB_CONTENT_TYPE {
        blob_access(state, principal, meta).await?
    } else {
        document_access_control(state, principal, document)
            .await?
            .document_access(&meta)
    };
    Ok(effective_access(
        principal,
        access,
        document.deleted_at.is_some(),
    ))
}

/// Soft-deleted pages stay readable for restore/history to authenticated
/// principals, never writable, and never visible to unauthenticated public
/// principals (`FR-TRASH-001`, `FR-TRASH-005`).
pub(crate) fn effective_access(
    principal: &AccessPrincipal,
    access: AccessLevel,
    deleted: bool,
) -> AccessLevel {
    if deleted {
        if !principal.is_public() && access.can_read() {
            AccessLevel::Read
        } else {
            AccessLevel::None
        }
    } else {
        access
    }
}

/// Loads a document summary together with `principal`'s effective access level
/// in one lookup, avoiding duplicate `get_document_summary` queries.
#[tracing::instrument(
    name = "access.document_with_access",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn document_with_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<Option<(DocumentSummary, AccessLevel)>> {
    let (document, relations) = tokio::try_join!(
        state
            .dependencies
            .document_repository
            .get_document_summary(document_id),
        effective_relations(state, principal),
    )?;
    let Some(document) = document else {
        return Ok(None);
    };
    let access = document_access_with_relations(state, principal, &document, relations).await?;
    Ok(Some((document, access)))
}

#[tracing::instrument(
    name = "access.document_by_id",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn document_access_by_id(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<Option<AccessLevel>> {
    Ok(document_with_access(state, principal, document_id)
        .await?
        .map(|(_, access)| access))
}

/// Filters documents the principal is allowed to read using preloaded
/// effective relations, prefetching missing parent ancestors and blob
/// referrers in one bounded query so parent-inherited documents and
/// referrer-readable blobs are never dropped across pages (`FR-DOC-014`,
/// `FR-BLOB-022`).
#[tracing::instrument(name = "access.filter_documents", skip_all)]
pub(crate) async fn filter_readable_documents_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    mut documents: Vec<DocumentSummary>,
) -> RepositoryResult<Vec<DocumentSummary>> {
    if documents.is_empty() {
        return Ok(documents);
    }
    let public = principal.is_public();
    if public {
        // FR-TRASH-005: exclude trashed documents before constructing
        // `AccessControl` so a trashed parent in the same page cannot pass
        // public read access to a live child either.
        documents.retain(|document| document.deleted_at.is_none());
        if documents.is_empty() {
            return Ok(documents);
        }
    }
    let mut metas: Vec<DocumentMeta> = documents
        .iter()
        .map(|document| DocumentMeta::from_properties(document.id, &document.properties))
        .collect();
    let present: HashSet<DocumentId> = metas.iter().map(|meta| meta.id).collect();
    let mut missing_roots = Vec::new();
    let mut seen_missing = HashSet::new();
    for meta in &metas {
        if let Some(parent) = parent_id(meta)
            && !present.contains(&parent)
            && seen_missing.insert(parent)
        {
            missing_roots.push(parent);
        }
        for &referrer in meta.blob_referrers() {
            if !present.contains(&referrer) && seen_missing.insert(referrer) {
                missing_roots.push(referrer);
            }
        }
    }
    if !missing_roots.is_empty() {
        let ancestors = state
            .dependencies
            .document_repository
            .get_document_summaries_with_ancestors(&missing_roots, crate::auth::MAX_ANCESTORS)
            .await?;
        for summary in ancestors {
            if public && summary.deleted_at.is_some() {
                continue;
            }
            if !present.contains(&summary.id) {
                metas.push(DocumentMeta::from_properties(
                    summary.id,
                    &summary.properties,
                ));
            }
        }
    }
    let mut effective = relations.to_vec();
    append_inheritance_breaks_for_metas(state, &metas, &mut effective).await?;
    let control = AccessControl::for_principal(principal.auth_principal(), effective, metas);
    documents.retain(|document| control.can_read_document_id(document.id));
    Ok(documents)
}

/// Filters documents the principal is allowed to read using the same relation
/// grants as every other access check.
#[cfg(test)]
pub(crate) async fn filter_readable_documents(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: Vec<DocumentSummary>,
) -> RepositoryResult<Vec<DocumentSummary>> {
    let relations = effective_relations(state, principal).await?;
    filter_readable_documents_with_relations(state, principal, &relations, documents).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        adapters::memory::InMemoryDocumentRepository, auth::MAX_ANCESTORS,
        ports::repository::UserId, services::seed::WORKSPACE_FOLDER,
    };
    use serde_json::{Value, json};
    use std::sync::Arc;

    fn parent_of(summary: &DocumentSummary) -> Option<DocumentId> {
        summary
            .properties
            .get("parent")
            .and_then(Value::as_str)
            .and_then(|parent| DocumentId::parse(parent).ok())
    }

    async fn read(state: &AppState, id: DocumentId) -> Option<DocumentSummary> {
        state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .unwrap()
    }

    /// Adds the parents of `current` to `found`, up to `MAX_ANCESTORS`,
    /// ending at an id `looked_at` already holds.
    async fn walk_parents(
        state: &AppState,
        mut current: DocumentSummary,
        looked_at: &mut Vec<DocumentId>,
        found: &mut Vec<DocumentId>,
    ) {
        for _ in 0..MAX_ANCESTORS {
            let Some(parent) = parent_of(&current) else {
                return;
            };
            if looked_at.contains(&parent) {
                return;
            }
            looked_at.push(parent);
            let Some(summary) = read(state, parent).await else {
                return;
            };
            found.push(parent);
            current = summary;
        }
    }

    /// What reading `document` alone finds, one document at a time, written
    /// apart from `KnownDocuments`: the document, its parents, then each
    /// blob referrer with its parents. Every id is looked at once, also one
    /// that names no document.
    async fn walk(state: &AppState, document: &DocumentSummary) -> Vec<DocumentId> {
        let mut looked_at = vec![document.id];
        let mut found = vec![document.id];
        walk_parents(state, document.clone(), &mut looked_at, &mut found).await;
        let referrers = DocumentMeta::from_properties(document.id, &document.properties)
            .blob_referrers()
            .to_vec();
        for referrer in referrers {
            if looked_at.contains(&referrer) {
                continue;
            }
            looked_at.push(referrer);
            let Some(summary) = read(state, referrer).await else {
                continue;
            };
            found.push(referrer);
            walk_parents(state, summary, &mut looked_at, &mut found).await;
        }
        found
    }

    async fn create(state: &AppState, id: DocumentId, properties: Value) -> DocumentSummary {
        state
            .dependencies
            .document_repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap()
    }

    fn under(parent: DocumentId) -> Value {
        json!({ "content_type": "page", "parent": parent })
    }

    // NFR-WS-005: a batch reads the ancestors and blob referrers of all its
    // documents a level at a time, and each document gets the metadata, in
    // the order, that reading it alone one document at a time finds:
    // documents sharing a parent chain, a chain past `MAX_ANCESTORS`, a
    // cycle, a missing or unreadable parent, and blobs whose referrers'
    // chains meet.
    #[tokio::test]
    async fn batched_access_contexts_match_reading_each_document_alone() {
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let state = super::super::tests::test_state_with(documents.clone());
        let state = state.as_ref();

        let root = DocumentId::new();
        let (p1, p2) = (DocumentId::new(), DocumentId::new());
        let mut all = vec![
            create(
                state,
                root,
                json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }),
            )
            .await,
            create(state, p1, under(root)).await,
            create(state, p2, under(p1)).await,
        ];
        let mut entries = Vec::new();
        for _ in 0..4 {
            let entry = create(state, DocumentId::new(), under(p2)).await;
            entries.push(entry.id);
            all.push(entry);
        }
        let (x, y) = (DocumentId::new(), DocumentId::new());
        all.push(create(state, x, under(p2)).await);
        all.push(create(state, y, under(p1)).await);
        // A chain longer than the access model resolves.
        let deep: Vec<DocumentId> = (0..=30).map(|_| DocumentId::new()).collect();
        all.push(create(state, deep[0], json!({ "content_type": "page" })).await);
        for pair in deep.windows(2) {
            all.push(create(state, pair[1], under(pair[0])).await);
        }
        let (c1, c2) = (DocumentId::new(), DocumentId::new());
        all.push(create(state, c1, under(c2)).await);
        all.push(create(state, c2, under(c1)).await);
        let orphan = DocumentId::new();
        all.push(create(state, orphan, under(DocumentId::new())).await);
        let unreadable = DocumentId::new();
        all.push(
            create(
                state,
                unreadable,
                json!({ "content_type": "page", "parent": "not-a-document" }),
            )
            .await,
        );
        // Blobs whose referrers' chains meet each other's.
        let blob = DocumentId::new();
        all.push(
            create(
                state,
                blob,
                json!({
                    "content_type": "blob",
                    "referrers": [x, y, p1, DocumentId::new(), blob, deep[30]],
                }),
            )
            .await,
        );
        let meeting = DocumentId::new();
        all.push(
            create(
                state,
                meeting,
                json!({ "content_type": "blob", "referrers": [deep[10], deep[30]] }),
            )
            .await,
        );
        let placed = DocumentId::new();
        all.push(
            create(
                state,
                placed,
                json!({ "content_type": "blob", "parent": p2, "referrers": [entries[0], x] }),
            )
            .await,
        );

        let principal = AccessPrincipal::authenticated(
            SubjectId::user(UserId::new()),
            vec![crate::auth::MEMBER_GROUP.to_string()],
        );
        // Grants along the chains, so the decisions below differ.
        for (object, relation) in [(p2, "editor"), (deep[8], "viewer"), (x, "viewer")] {
            state
                .dependencies
                .access_repository
                .set_relation(
                    &principal.subject_id,
                    "document",
                    &object.to_string(),
                    relation,
                )
                .await
                .unwrap();
        }
        let before = documents.summary_reads();
        let (control, contexts) = document_access_contexts(state, &principal, &all)
            .await
            .unwrap();
        // One read per level, however many documents.
        assert!(
            documents.summary_reads() - before <= MAX_ANCESTORS + 1,
            "{} summary reads",
            documents.summary_reads() - before
        );
        assert_eq!(contexts.len(), all.len());
        let mut chains = HashMap::new();
        let mut decisions = HashSet::new();
        for (summary, metas) in all.iter().zip(&contexts) {
            let ids: Vec<DocumentId> = metas.iter().map(|meta| meta.id).collect();
            assert_eq!(ids, walk(state, summary).await, "{}", summary.id);
            for meta in metas {
                let stored = read(state, meta.id).await.unwrap();
                assert_eq!(
                    serde_json::to_value(meta).unwrap(),
                    serde_json::to_value(DocumentMeta::from_properties(
                        stored.id,
                        &stored.properties
                    ))
                    .unwrap()
                );
            }
            let (alone_control, alone) = document_access_context(state, &principal, summary)
                .await
                .unwrap();
            assert_eq!(
                alone.iter().map(|meta| meta.id).collect::<Vec<_>>(),
                ids,
                "{}",
                summary.id
            );
            // The one control of the batch decides as the document's own.
            let decision = control.document_access(&metas[0]);
            assert_eq!(
                decision,
                alone_control.document_access(&alone[0]),
                "{}",
                summary.id
            );
            decisions.insert(format!("{decision:?}"));
            chains.insert(summary.id, ids);
        }
        // Readable, writable, and neither all occur.
        assert_eq!(decisions.len(), 3, "{decisions:?}");

        // The orders themselves, so the walk above is pinned too.
        assert_eq!(chains[&entries[0]], [entries[0], p2, p1, root]);
        let mut expected = vec![deep[30]];
        expected.extend((5..30).rev().map(|index| deep[index]));
        assert_eq!(chains[&deep[30]], expected);
        assert_eq!(chains[&c1], [c1, c2]);
        assert_eq!(chains[&orphan], [orphan]);
        assert_eq!(chains[&unreadable], [unreadable]);
        let mut expected = vec![blob, x, p2, p1, root, y, deep[30]];
        expected.extend((5..30).rev().map(|index| deep[index]));
        assert_eq!(chains[&blob], expected);
        let mut expected = vec![meeting, deep[10]];
        expected.extend((0..10).rev().map(|index| deep[index]));
        expected.push(deep[30]);
        expected.extend((11..30).rev().map(|index| deep[index]));
        assert_eq!(chains[&meeting], expected);
        assert_eq!(chains[&placed], [placed, p2, p1, root, entries[0], x]);
    }
}
