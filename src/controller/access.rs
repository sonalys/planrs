//! Who may do what: the principal of a request and the access checks
//! built on the relation model.

use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    auth::{AccessControl, AccessLevel, DocumentMeta, Role},
    ports::repository::{
        DocumentId, DocumentSummary, RepositoryError, RepositoryResult, SubjectId,
    },
};
use axum::{
    extract::Extension,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::collections::{HashMap, HashSet};

#[derive(Clone)]
pub(crate) struct AccessPrincipal {
    pub(crate) subject_id: SubjectId,
    pub(crate) role: Role,
    pub(crate) role_name: String,
}

impl AccessPrincipal {
    pub(super) fn from_extension(user: Option<&Extension<AuthenticatedUser>>) -> Self {
        match user {
            Some(Extension(user)) => Self::from_user(user),
            None => Self {
                subject_id: SubjectId::public(),
                role: Role::Public,
                role_name: Role::Public.as_str().to_string(),
            },
        }
    }

    pub(super) fn from_user(user: &AuthenticatedUser) -> Self {
        Self {
            subject_id: SubjectId::user(user.user_id),
            role: Role::parse(&user.role),
            role_name: user.role.clone(),
        }
    }
}

pub(crate) fn valid_object_type(object_type: &str) -> bool {
    matches!(object_type, "document" | "folder")
}

/// Folder keys are stable paths of UUID segments. The fixed workspace root is
/// the first segment; descendants append UUID segments.
pub(crate) fn valid_folder_key(key: &str) -> bool {
    let trimmed = key.trim_matches('/');
    !trimmed.is_empty()
        && trimmed
            .split('/')
            .all(|segment| DocumentId::parse(segment).is_ok())
}

pub(crate) fn folder_access(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> AccessLevel {
    AccessControl::new(principal.role, relations.to_vec(), []).folder_access(key)
}

/// Folder `editor` is the create permission: it allows adding documents to the
/// folder and is inherited by descendant folder keys.
pub(crate) fn can_create_in_folder(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> bool {
    AccessControl::new(principal.role, relations.to_vec(), []).can_create_folder(key)
}

/// Builds the principal's relation snapshot without document metadata. Used
/// for workspace-wide capabilities so checks go through the same `ReBAC` engine
/// as document access.
async fn principal_control(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<AccessControl> {
    let relations = effective_relations(state, principal).await?;
    Ok(AccessControl::new(principal.role, relations, []))
}

pub(crate) async fn can_manage_workspace(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<bool> {
    Ok(principal_control(state, principal)
        .await?
        .can_manage_folders())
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

/// Admins can manage any grant. Document owners can manage grants on their own
/// documents; folder sharing stays admin-only.
pub(crate) async fn can_manage_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    object_type: &str,
    object_id: &str,
) -> RepositoryResult<bool> {
    if principal.role.is_public() {
        return Ok(false);
    }
    let workspace_admin = can_manage_workspace(state, principal).await?;
    if object_type != "document" {
        return Ok(workspace_admin);
    }
    let relation = state
        .dependencies
        .access_repository
        .get_relation(&principal.subject_id, object_type, object_id)
        .await?;
    Ok(workspace_admin || relation.as_deref() == Some("owner"))
}

/// User-specific grants plus grants addressed to the user's workspace role.
pub(super) async fn effective_relations_for(
    state: &AppState,
    subject_id: &SubjectId,
    role: Role,
    role_name: &str,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    let mut relations = state
        .dependencies
        .access_repository
        .list_subject_relations(subject_id)
        .await?;
    if !role.is_public() && !role_name.is_empty() {
        relations.extend(
            state
                .dependencies
                .access_repository
                .list_subject_relations(&SubjectId::role(role_name))
                .await?,
        );
    }
    Ok(relations)
}

pub(crate) async fn effective_relations(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    effective_relations_for(
        state,
        &principal.subject_id,
        principal.role,
        &principal.role_name,
    )
    .await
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
            AccessControl::new(principal.role, Vec::new(), []),
            Vec::new(),
        ));
    }
    let relations = effective_relations(state, principal).await?;
    let metas: Vec<DocumentMeta> = documents
        .iter()
        .map(|document| DocumentMeta::from_properties(document.id, &document.properties))
        .collect();
    let mut known = KnownDocuments::prefetch(state, &metas).await?;
    let mut chains = Vec::with_capacity(metas.len());
    let mut held = HashMap::new();
    for meta in metas {
        let chain = known.chain(state, meta).await?;
        for meta in &chain {
            held.entry(meta.id).or_insert_with(|| meta.clone());
        }
        chains.push(chain);
    }
    let control = AccessControl::new(principal.role, relations, held.into_values());
    Ok((control, chains))
}

/// The parent a document names, if it is a document id.
fn parent_id(meta: &DocumentMeta) -> Option<DocumentId> {
    meta.parent
        .as_deref()
        .and_then(|parent| DocumentId::parse(parent).ok())
}

/// Documents read for access checks, by id; `None` for an id that names no
/// document.
struct KnownDocuments(HashMap<DocumentId, Option<DocumentMeta>>);

impl KnownDocuments {
    /// `documents`, and every document their chains can reach, read a level
    /// at a time: each document's parents up to `MAX_ANCESTORS`, and each
    /// of a blob's referrers with its own parents up to `MAX_ANCESTORS`.
    /// That is every document [`Self::chain`] can look up; it may be a few
    /// more where two chains meet, which costs rows, not queries.
    async fn prefetch(state: &AppState, documents: &[DocumentMeta]) -> RepositoryResult<Self> {
        /// Records that `id` is to be read with `steps` parents after it.
        fn reach(level: &mut HashMap<DocumentId, usize>, id: DocumentId, steps: usize) {
            let entry = level.entry(id).or_insert(steps);
            *entry = (*entry).max(steps);
        }
        let mut known: HashMap<DocumentId, Option<DocumentMeta>> = documents
            .iter()
            .map(|meta| (meta.id, Some(meta.clone())))
            .collect();
        let mut level = HashMap::new();
        for meta in documents {
            if let (Some(parent), Some(steps)) =
                (parent_id(meta), crate::auth::MAX_ANCESTORS.checked_sub(1))
            {
                reach(&mut level, parent, steps);
            }
            for referrer in meta.blob_referrers() {
                reach(&mut level, *referrer, crate::auth::MAX_ANCESTORS);
            }
        }
        // The most parent steps each document was followed with; a later
        // level that reaches it with no more has nothing to add.
        let mut followed: HashMap<DocumentId, usize> = HashMap::new();
        while !level.is_empty() {
            let unread: Vec<DocumentId> = level
                .keys()
                .filter(|id| !known.contains_key(id))
                .copied()
                .collect();
            if !unread.is_empty() {
                let summaries = state
                    .dependencies
                    .document_repository
                    .get_document_summaries(&unread)
                    .await?;
                for id in unread {
                    known.insert(id, None);
                }
                for summary in summaries {
                    known.insert(
                        summary.id,
                        Some(DocumentMeta::from_properties(
                            summary.id,
                            &summary.properties,
                        )),
                    );
                }
            }
            let mut next = HashMap::new();
            for (id, steps) in level {
                if followed.get(&id).is_some_and(|done| *done >= steps) {
                    continue;
                }
                followed.insert(id, steps);
                if let (Some(steps), Some(Some(meta))) = (steps.checked_sub(1), known.get(&id))
                    && let Some(parent) = parent_id(meta)
                {
                    reach(&mut next, parent, steps);
                }
            }
            level = next;
        }
        Ok(Self(known))
    }

    /// `document` with its chain of ancestors and, for a blob, each
    /// referrer with its own chain (`FR-BLOB-022`): the metadata an access
    /// decision on it is made with, in the order reading them one at a time
    /// finds them. Documents shared by several chains appear once, and
    /// `planrs_auth::MAX_BLOB_REFERRERS` bounds how many chains a blob has.
    async fn chain(
        &mut self,
        state: &AppState,
        document: DocumentMeta,
    ) -> RepositoryResult<Vec<DocumentMeta>> {
        let parent = document.parent.clone();
        let referrers = document.blob_referrers().to_vec();
        let mut visited = HashSet::from([document.id]);
        let mut documents = vec![document];
        self.push_ancestors(state, parent, &mut visited, &mut documents)
            .await?;
        for referrer in referrers {
            if !visited.insert(referrer) {
                continue;
            }
            let Some(meta) = self.get(state, referrer).await? else {
                continue;
            };
            let parent = meta.parent.clone();
            documents.push(meta);
            self.push_ancestors(state, parent, &mut visited, &mut documents)
                .await?;
        }
        Ok(documents)
    }

    /// Adds the chain of ancestors that starts at `parent` to `documents`,
    /// up to a document already `visited`.
    async fn push_ancestors(
        &mut self,
        state: &AppState,
        mut parent: Option<String>,
        visited: &mut HashSet<DocumentId>,
        documents: &mut Vec<DocumentMeta>,
    ) -> RepositoryResult<()> {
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
            let Some(meta) = self.get(state, parent_uuid).await? else {
                break;
            };
            parent.clone_from(&meta.parent);
            documents.push(meta);
            depth += 1;
        }
        Ok(())
    }

    /// The document `id`, read now if the prefetch did not reach it.
    async fn get(
        &mut self,
        state: &AppState,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentMeta>> {
        if let Some(meta) = self.0.get(&id) {
            return Ok(meta.clone());
        }
        let meta = state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await?
            .map(|summary| DocumentMeta::from_properties(summary.id, &summary.properties));
        self.0.insert(id, meta.clone());
        Ok(meta)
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

/// How many documents one blob access check loads at most; past it, the
/// referrers not yet decided grant nothing.
const MAX_BLOB_ACCESS_LOOKUPS: usize = 256;

/// Access to a blob document, deciding as early as it can: on the blob's
/// own grants first, then one referrer at a time, so reading an image
/// usually loads one referrer chain instead of all of them. It decides as
/// `AccessControl::document_access` does with every chain loaded: read
/// through the owner, a direct grant, or any readable referrer, and never
/// write (`FR-BLOB-020`, `FR-BLOB-022`).
async fn blob_access(
    state: &AppState,
    principal: &AccessPrincipal,
    blob: DocumentMeta,
) -> RepositoryResult<AccessLevel> {
    let relations = effective_relations(state, principal).await?;
    let referrers = blob.blob_referrers().to_vec();
    let own = AccessControl::new(principal.role, relations.clone(), vec![blob.clone()]);
    if own.document_access(&blob).can_read() {
        return Ok(AccessLevel::Read);
    }
    // Documents loaded so far, shared by every referrer's chain, and a bound
    // on how many one check loads: anyone who knows a blob's id can ask, and
    // a blob may name 64 referrers with 25 ancestors each.
    let mut loaded: HashMap<DocumentId, Option<DocumentMeta>> = HashMap::new();
    let mut lookups = 0_usize;
    for referrer in referrers {
        if referrer == blob.id {
            continue;
        }
        let mut documents = vec![blob.clone()];
        let mut next = Some(referrer);
        let mut visited = HashSet::from([blob.id]);
        // The referrer itself, then up to `MAX_ANCESTORS` parents.
        while let Some(id) = next.take() {
            if documents.len() > crate::auth::MAX_ANCESTORS + 1 || !visited.insert(id) {
                break;
            }
            let meta = if let Some(meta) = loaded.get(&id) {
                meta.clone()
            } else {
                if lookups >= MAX_BLOB_ACCESS_LOOKUPS {
                    return Ok(AccessLevel::None);
                }
                lookups += 1;
                let meta = state
                    .dependencies
                    .document_repository
                    .get_document_summary(id)
                    .await?
                    .map(|summary| DocumentMeta::from_properties(summary.id, &summary.properties));
                loaded.insert(id, meta.clone());
                meta
            };
            let Some(meta) = meta else { break };
            next = meta
                .parent
                .as_deref()
                .and_then(|parent| DocumentId::parse(parent).ok());
            documents.push(meta);
        }
        if documents.len() == 1 {
            continue;
        }
        let control = AccessControl::new(principal.role, relations.clone(), documents);
        if control.document_access(&blob).can_read() {
            return Ok(AccessLevel::Read);
        }
    }
    Ok(AccessLevel::None)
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
pub(super) fn effective_access(
    principal: &AccessPrincipal,
    access: AccessLevel,
    deleted: bool,
) -> AccessLevel {
    if deleted {
        if !principal.role.is_public() && access.can_read() {
            AccessLevel::Read
        } else {
            AccessLevel::None
        }
    } else {
        access
    }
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
    let Some(document) = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await?
    else {
        return Ok(None);
    };
    Ok(Some(document_access(state, principal, &document).await?))
}

/// Filters documents the principal is allowed to read using the same relation
/// grants as every other access check.
#[tracing::instrument(name = "access.filter_documents", skip_all)]
pub(crate) async fn filter_readable_documents(
    state: &AppState,
    principal: &AccessPrincipal,
    mut documents: Vec<DocumentSummary>,
) -> RepositoryResult<Vec<DocumentSummary>> {
    let relations = effective_relations(state, principal).await?;
    let control = AccessControl::new(
        principal.role,
        relations,
        documents
            .iter()
            .map(|document| DocumentMeta::from_properties(document.id, &document.properties)),
    );
    documents.retain(|document| {
        if document.deleted_at.is_some() && principal.role.is_public() {
            return false;
        }
        control.can_read_document(&DocumentMeta::from_properties(
            document.id,
            &document.properties,
        ))
    });
    Ok(documents)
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

        let principal = AccessPrincipal {
            subject_id: SubjectId::user(UserId::new()),
            role: Role::Member,
            role_name: Role::Member.as_str().to_string(),
        };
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
