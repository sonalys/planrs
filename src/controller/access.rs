//! Who may do what: the principal of a request and the access checks
//! built on the relation model.

use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    auth::{AccessControl, AccessLevel, DocumentMeta, Role},
    ports::repository::{DocumentId, DocumentSummary, RepositoryResult, SubjectId},
};
use axum::{
    extract::Extension,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::collections::{HashMap, HashSet};

#[derive(Clone)]
pub(super) struct AccessPrincipal {
    pub(super) subject_id: SubjectId,
    pub(super) role: Role,
    pub(super) role_name: String,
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

pub(super) fn valid_object_type(object_type: &str) -> bool {
    matches!(object_type, "document" | "folder")
}

/// Folder keys are stable paths of UUID segments. The fixed workspace root is
/// the first segment; descendants append UUID segments.
pub(super) fn valid_folder_key(key: &str) -> bool {
    let trimmed = key.trim_matches('/');
    !trimmed.is_empty()
        && trimmed
            .split('/')
            .all(|segment| DocumentId::parse(segment).is_ok())
}

pub(super) fn folder_access(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> AccessLevel {
    AccessControl::new(principal.role, relations.to_vec(), []).folder_access(key)
}

/// Folder `editor` is the create permission: it allows adding documents to the
/// folder and is inherited by descendant folder keys.
pub(super) fn can_create_in_folder(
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

pub(super) async fn can_manage_workspace(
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
pub(super) async fn can_manage_relations(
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

pub(super) async fn effective_relations(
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
    let document_meta = DocumentMeta::from_properties(document.id, &document.properties);
    let relations = effective_relations(state, principal).await?;
    let parent = document_meta.parent.clone();
    let referrers = document_meta.blob_referrers().to_vec();
    let mut documents = vec![document_meta];
    let mut visited = HashSet::from([document.id]);
    push_ancestors(state, parent, &mut visited, &mut documents).await?;
    // A blob document is read through the documents that refer to it
    // (`FR-BLOB-022`), so each of them is resolved like a parent: with its
    // own chain of ancestors. Documents shared by several chains are loaded
    // once, and `planrs_auth::MAX_BLOB_REFERRERS` bounds how many chains a
    // blob has.
    for referrer in referrers {
        if !visited.insert(referrer) {
            continue;
        }
        let Some(summary) = state
            .dependencies
            .document_repository
            .get_document_summary(referrer)
            .await?
        else {
            continue;
        };
        let meta = DocumentMeta::from_properties(summary.id, &summary.properties);
        let parent = meta.parent.clone();
        documents.push(meta);
        push_ancestors(state, parent, &mut visited, &mut documents).await?;
    }
    let control = AccessControl::new(principal.role, relations, documents.clone());
    Ok((control, documents))
}

/// Loads the chain of ancestors that starts at `parent` into `documents`,
/// skipping documents already `visited`.
async fn push_ancestors(
    state: &AppState,
    mut parent: Option<String>,
    visited: &mut HashSet<DocumentId>,
    documents: &mut Vec<DocumentMeta>,
) -> RepositoryResult<()> {
    let mut depth = 0;
    while let Some(parent_id) = parent.take() {
        // The same bound the access model resolves to, so the server and the
        // offline client agree on where inheritance stops.
        if depth >= crate::auth::MAX_ANCESTORS {
            break;
        }
        let Ok(parent_uuid) = DocumentId::parse(&parent_id) else {
            break;
        };
        if !visited.insert(parent_uuid) {
            break;
        }
        let Some(parent_document) = state
            .dependencies
            .document_repository
            .get_document_summary(parent_uuid)
            .await?
        else {
            break;
        };
        let meta = DocumentMeta::from_properties(parent_document.id, &parent_document.properties);
        parent.clone_from(&meta.parent);
        documents.push(meta);
        depth += 1;
    }
    Ok(())
}

#[tracing::instrument(name = "access.document_control", skip_all)]
pub(super) async fn document_access_control(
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
pub(super) async fn document_access(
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
    // Soft-deleted pages stay readable for restore/history, but never writable.
    if document.deleted_at.is_some() {
        return Ok(if access.can_read() {
            AccessLevel::Read
        } else {
            AccessLevel::None
        });
    }
    Ok(access)
}

/// Soft-deleted pages stay readable for restore/history, but never writable.
pub(super) fn effective_access(access: AccessLevel, deleted: bool) -> AccessLevel {
    if deleted && access.can_read() {
        AccessLevel::Read
    } else if deleted {
        AccessLevel::None
    } else {
        access
    }
}

#[tracing::instrument(
    name = "access.document_by_id",
    skip_all,
    fields(document_id = %document_id)
)]
pub(super) async fn document_access_by_id(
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
pub(super) async fn filter_readable_documents(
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
        control.can_read_document(&DocumentMeta::from_properties(
            document.id,
            &document.properties,
        ))
    });
    Ok(documents)
}
