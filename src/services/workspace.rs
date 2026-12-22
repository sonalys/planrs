use crate::{
    auth::{
        AccessControl, WORKSPACE_FOLDER, WORKSPACE_SYSTEM, parent_folder_key,
        resolve_inherited_relations,
    },
    controller::{
        access::{
            AccessPrincipal, can_manage_relations, can_manage_workspace, document_with_access,
            effective_relations, filter_readable_documents_with_relations, normalize_folder_key,
            valid_object_type,
        },
        error::{HandlerError, client_message},
        events::{publish_inheritance_change, publish_subject_relations},
        router::AppState,
    },
    ports::repository::{
        ClearOwnerOutcome, DeleteRelationOutcome, DocumentComment, DocumentId, DocumentMention,
        DocumentSummary, RepoDocumentQuery, RepoDocumentSearchQuery, SubjectId,
        UploadedBlobsQuery as RepoUploadedBlobsQuery, UserId,
        access::{BatchRelationChange, BatchRelationOutcome},
    },
};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64_URL;
use planrs_api::{
    AccessRelation as ApiAccessRelation, DEFAULT_SNIPPET_MAX_CHARS, DEFAULT_UPLOADED_BLOBS_LIMIT,
    DeleteRelationInput, DocumentQuery, DocumentQueryCursor, DocumentSearchHit,
    DocumentSearchQuery, DocumentSearchScore, DocumentSummary as ApiDocumentSummary,
    DocumentsQuery, MAX_UPLOADED_BLOBS_LIMIT, Page as ApiPage, ParsedSearchQuery, QueryOrdering,
    SearchTagKind, SearchableDocument, SearchableUser, SetRelationInput,
    UploadedBlobSummary as ApiUploadedBlobSummary, UploadedBlobsQuery,
    UserActivityEntry as ApiUserActivityEntry, UserCommentEntry as ApiUserCommentEntry,
    UserMentionEntry as ApiUserMentionEntry, UserPageQuery, WorkspaceBackend, WorkspaceError,
    clamp_document_search_limit, collect_search_markers, cursor_for_document,
    expand_search_query_tags, extract_search_snippet_resolved, format_blob_cursor,
    parse_blob_cursor, parse_blob_kind, parse_blob_search_tokens, parse_document_search_query,
    score_document_search,
};
use planrs_plugins::secrets::Sealed;
use serde::Serialize;
use sha2::{Digest as _, Sha256};
use std::collections::{HashMap, HashSet};

const DEFAULT_PAGE_SIZE: u32 = 50;

const MAX_PAGE_SIZE: u32 = 200;

#[derive(Serialize)]
pub(crate) struct ActivityPerson {
    pub(crate) id: String,
    pub(crate) username: Option<String>,
}

fn api_document_summary(document: DocumentSummary) -> ApiDocumentSummary {
    ApiDocumentSummary {
        id: document.id,
        created_at: document.created_at.to_rfc3339(),
        updated_at: document.updated_at.to_rfc3339(),
        deleted_at: document.deleted_at.map(|value| value.to_rfc3339()),
        deleted_by: document.deleted_by,
        properties: document.properties,
    }
}

fn api_relation(relation: crate::auth::AccessRelation) -> ApiAccessRelation {
    ApiAccessRelation {
        subject_id: relation.subject_id,
        object_type: relation.object_type,
        object_id: relation.object_id,
        relation: relation.relation,
    }
}

fn workspace_backend_error(error: impl Into<HandlerError>) -> WorkspaceError {
    match error.into() {
        HandlerError::Repository(error) if !error.is_caller_error() => WorkspaceError::Backend {
            message: client_message(error),
        },
        error => WorkspaceError::Invalid {
            message: error.into_client_message(),
        },
    }
}

fn workspace_invalid(message: &str) -> WorkspaceError {
    WorkspaceError::Invalid {
        message: message.to_string(),
    }
}

const SEALED_CURSOR_PREFIX: &str = "v1.";
const SEALED_CURSOR_MAX_LEN: usize = 4096;
const SEALED_CURSOR_NONCE_LEN: usize = 24;

fn query_cursor_scope_aad(
    ordering: QueryOrdering,
    folder: Option<&str>,
    filter: Option<&planrs_api::CollectionFilterGroup>,
    search: Option<&str>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{ordering:?}").as_bytes());
    hasher.update(b"\0");
    if let Some(folder) = folder {
        hasher.update(folder.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(filter) = filter
        && let Ok(serialized) = serde_json::to_vec(filter)
    {
        hasher.update(&serialized);
    }
    hasher.update(b"\0");
    if let Some(search) = search {
        hasher.update(search.as_bytes());
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn seal_query_cursor(
    key: &planrs_plugins::SecretKey,
    principal_aad: &str,
    scope_aad: &str,
    cursor: &DocumentQueryCursor,
) -> Result<String, WorkspaceError> {
    let plain = cursor.format();
    let sealed =
        key.encrypt(principal_aad, scope_aad, &plain)
            .map_err(|_| WorkspaceError::Backend {
                message: "Failed to encode query cursor".to_string(),
            })?;
    let mut raw = Vec::with_capacity(sealed.nonce.len() + sealed.ciphertext.len());
    raw.extend_from_slice(&sealed.nonce);
    raw.extend_from_slice(&sealed.ciphertext);
    Ok(format!("{SEALED_CURSOR_PREFIX}{}", BASE64_URL.encode(raw)))
}

fn open_query_cursor(
    key: &planrs_plugins::SecretKey,
    principal_aad: &str,
    scope_aad: &str,
    raw: &str,
    ordering: QueryOrdering,
) -> Result<DocumentQueryCursor, WorkspaceError> {
    if raw.len() > SEALED_CURSOR_MAX_LEN {
        return Err(workspace_invalid("Invalid document query cursor"));
    }
    let payload = raw
        .strip_prefix(SEALED_CURSOR_PREFIX)
        .ok_or_else(|| workspace_invalid("Invalid document query cursor"))?;
    let decoded = BASE64_URL
        .decode(payload)
        .map_err(|_| workspace_invalid("Invalid document query cursor"))?;
    if decoded.len() <= SEALED_CURSOR_NONCE_LEN {
        return Err(workspace_invalid("Invalid document query cursor"));
    }
    let (nonce, ciphertext) = decoded.split_at(SEALED_CURSOR_NONCE_LEN);
    let plain = key
        .decrypt(
            principal_aad,
            scope_aad,
            &Sealed {
                nonce: nonce.to_vec(),
                ciphertext: ciphertext.to_vec(),
            },
        )
        .map_err(|_| workspace_invalid("Invalid document query cursor"))?;
    DocumentQueryCursor::parse(&plain, ordering).map_err(workspace_invalid)
}

pub(crate) const MAX_PAGE_SCANS: usize = 16;

pub(crate) struct PageScan<T, C> {
    pub(crate) limit: usize,
    pub(crate) batch: u32,
    pub(crate) page: Vec<T>,
    pub(crate) before: Option<C>,
    pub(crate) next: Option<C>,
    pub(crate) scans: usize,
}

impl<T, C: Clone> PageScan<T, C> {
    pub(crate) fn new(limit: u32, before: Option<C>) -> Self {
        Self::new_with_min_batch(limit, before, 0)
    }

    pub(crate) fn new_with_min_batch(limit: u32, before: Option<C>, min_batch: u32) -> Self {
        Self {
            limit: usize::try_from(limit).unwrap_or(usize::MAX),
            batch: limit.saturating_mul(4).max(min_batch).saturating_add(1),
            page: Vec::new(),
            before,
            next: None,
            scans: 0,
        }
    }

    pub(crate) fn batch(&self) -> i64 {
        i64::from(self.batch)
    }

    pub(crate) fn before(&self) -> Option<C> {
        self.before.clone()
    }

    pub(crate) fn absorb(
        &mut self,
        fetched: usize,
        scanned_to: Option<C>,
        readable: Vec<T>,
        cursor: impl Fn(&T) -> C,
    ) -> bool {
        self.scans += 1;
        let Some(scanned_to) = scanned_to else {
            return true;
        };
        for row in readable {
            if self.page.len() == self.limit {
                self.next = self.page.last().map(&cursor);
                return true;
            }
            self.page.push(row);
        }
        if u32::try_from(fetched).is_ok_and(|fetched| fetched < self.batch) {
            return true;
        }
        self.before = Some(scanned_to);
        if self.scans >= MAX_PAGE_SCANS {
            self.next.clone_from(&self.before);
            return true;
        }
        false
    }

    pub(crate) fn finish(self) -> (Vec<T>, Option<C>) {
        (self.page, self.next)
    }
}

pub(crate) struct ServerWorkspaceBackend<'a> {
    pub(crate) state: &'a AppState,
    pub(crate) principal: &'a AccessPrincipal,
}

pub(crate) struct RelationChangeEffect {
    pub(crate) subjects: Vec<SubjectId>,
    pub(crate) inheritance_changed: bool,
    pub(crate) affected_document: Option<DocumentId>,
}

pub(crate) struct BatchRelationChangesEffect {
    pub(crate) subjects: Vec<SubjectId>,
    pub(crate) inheritance_changed: bool,
    pub(crate) affected_documents: Vec<DocumentId>,
}

pub(crate) struct RelationChangeBatchItem {
    pub(crate) subject_id: SubjectId,
    pub(crate) object_type: String,
    pub(crate) object_id: String,
    pub(crate) relation: Option<String>,
}

impl ServerWorkspaceBackend<'_> {
    pub(crate) async fn set_relation_quiet(
        &self,
        input: SetRelationInput,
    ) -> Result<RelationChangeEffect, WorkspaceError> {
        if !valid_object_type(&input.object_type) {
            return Err(workspace_invalid("Invalid object type"));
        }
        if input.object_id.as_str().trim().is_empty() {
            return Err(workspace_invalid("Invalid object id"));
        }
        let object_id = if input.object_type == "folder" {
            normalize_folder_key(input.object_id.as_str())
                .ok_or_else(|| workspace_invalid("Invalid folder key"))?
        } else {
            DocumentId::parse(input.object_id.as_str()).map_or_else(
                |_| input.object_id.as_str().to_string(),
                |id| id.to_string(),
            )
        };
        if !matches!(
            input.relation.as_str(),
            "viewer" | "editor" | "owner" | "none"
        ) {
            return Err(workspace_invalid("Invalid relation"));
        }
        if input.subject_id.is_inherit() {
            if !matches!(input.relation.as_str(), "none" | "owner") {
                return Err(workspace_invalid(
                    "Inheritance override only accepts 'none'",
                ));
            }
            if input.object_type == "folder" && object_id == WORKSPACE_FOLDER {
                return Err(workspace_invalid(
                    "The workspace root folder has no parent folder to inherit from",
                ));
            }
        }
        if input.subject_id.is_public() && !matches!(input.relation.as_str(), "viewer" | "none") {
            return Err(workspace_invalid("Public link access is read-only"));
        }
        if !can_manage_relations(self.state, self.principal, &input.object_type, &object_id)
            .await
            .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        if input.relation == "owner" {
            if input.subject_id.is_inherit() {
                let mut affected_document = None;
                if input.object_type == "folder" {
                    if object_id == WORKSPACE_FOLDER {
                        return Err(workspace_invalid(
                            "The workspace root folder has no parent folder to inherit from",
                        ));
                    }
                } else if input.object_type == "document" {
                    let document_id = DocumentId::parse(&object_id)
                        .map_err(|_| workspace_invalid("Invalid document id"))?;
                    let Some(document) = self
                        .state
                        .dependencies
                        .document_repository
                        .get_document_summary(document_id)
                        .await
                        .map_err(workspace_backend_error)?
                    else {
                        return Err(workspace_invalid("Document not found"));
                    };
                    if document
                        .properties
                        .get("content_type")
                        .and_then(serde_json::Value::as_str)
                        == Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
                    {
                        return Err(WorkspaceError::Unauthorized);
                    }
                    affected_document = Some(document_id);
                } else {
                    return Err(workspace_invalid("Only documents and folders have owners"));
                }
                let previous_owners = match self
                    .state
                    .dependencies
                    .access_repository
                    .clear_owner(&input.object_type, &object_id)
                    .await
                    .map_err(workspace_backend_error)?
                {
                    ClearOwnerOutcome::Isolated => {
                        return Err(workspace_invalid(
                            "Private items must have an explicit owner; switch to Inherit first",
                        ));
                    }
                    ClearOwnerOutcome::Cleared(previous) => previous,
                };
                self.principal.invalidate_relations();
                tracing::info!(
                    target: "audit",
                    event = "access.owner_cleared",
                    actor_id = %self.principal.subject_id,
                    object_type = %input.object_type,
                    object_id = %object_id,
                    "Cleared explicit owner to inherit"
                );
                return Ok(RelationChangeEffect {
                    subjects: previous_owners,
                    inheritance_changed: true,
                    affected_document,
                });
            }
            if input.object_type == "folder" {
                if object_id == WORKSPACE_FOLDER {
                    return Err(workspace_invalid(
                        "The workspace root folder cannot have an owner",
                    ));
                }
                let Some(owner_id) = input.subject_id.user_id() else {
                    return Err(workspace_invalid("A folder owner must be a user"));
                };
                let owner = self
                    .state
                    .dependencies
                    .user_repository
                    .get_user_by_id(owner_id)
                    .await
                    .map_err(workspace_backend_error)?;
                if owner.is_none() {
                    return Err(workspace_invalid("A folder owner must be an existing user"));
                }
            } else if input.object_type == "document" {
                let document_id = DocumentId::parse(&object_id)
                    .map_err(|_| workspace_invalid("Invalid document id"))?;
                let Some(owner_id) = input.subject_id.user_id() else {
                    return Err(workspace_invalid("A document owner must be a user"));
                };
                let (document, owner) = tokio::try_join!(
                    self.state
                        .dependencies
                        .document_repository
                        .get_document_summary(document_id),
                    self.state
                        .dependencies
                        .user_repository
                        .get_user_by_id(owner_id),
                )
                .map_err(workspace_backend_error)?;
                let Some(document) = document else {
                    return Err(workspace_invalid("Document not found"));
                };
                if document
                    .properties
                    .get("content_type")
                    .and_then(serde_json::Value::as_str)
                    == Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
                {
                    return Err(WorkspaceError::Unauthorized);
                }
                if owner.is_none() {
                    return Err(workspace_invalid(
                        "A document owner must be an existing user",
                    ));
                }
            } else {
                return Err(workspace_invalid("Only documents and folders have owners"));
            }
            let previous_owners = self
                .state
                .dependencies
                .access_repository
                .transfer_owner(&input.object_type, &object_id, &input.subject_id)
                .await
                .map_err(workspace_backend_error)?;
            self.principal.invalidate_relations();
            tracing::info!(
                target: "audit",
                event = "access.owner_transferred",
                actor_id = %self.principal.subject_id,
                subject_id = %input.subject_id,
                object_type = %input.object_type,
                object_id = %object_id,
                "Transferred ownership"
            );
            let mut affected = Vec::with_capacity(previous_owners.len() + 1);
            for previous in previous_owners {
                if previous != input.subject_id {
                    affected.push(previous);
                }
            }
            affected.push(input.subject_id);
            return Ok(RelationChangeEffect {
                subjects: affected,
                inheritance_changed: false,
                affected_document: None,
            });
        }
        let mut affected_document = None;
        if input.object_type == "document" {
            let document_id = DocumentId::parse(&object_id)
                .map_err(|_| workspace_invalid("Invalid document id"))?;
            let Some(document) = self
                .state
                .dependencies
                .document_repository
                .get_document_summary(document_id)
                .await
                .map_err(workspace_backend_error)?
            else {
                return Err(workspace_invalid("Document not found"));
            };
            if document
                .properties
                .get("content_type")
                .and_then(serde_json::Value::as_str)
                == Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
            {
                return Err(WorkspaceError::Unauthorized);
            }
            if input.subject_id.is_inherit() {
                affected_document = Some(document_id);
            }
        }
        if matches!(input.object_type.as_str(), "folder" | "document")
            && input.subject_id.is_inherit()
            && input.relation == "none"
        {
            let private_folder_owner = self
                .principal
                .subject_id
                .user_id()
                .map(|_| &self.principal.subject_id);
            let change = BatchRelationChange {
                subject_id: input.subject_id.clone(),
                object_type: input.object_type.clone(),
                object_id: object_id.clone(),
                relation: Some(input.relation.clone()),
            };
            match self
                .state
                .dependencies
                .access_repository
                .apply_non_owner_relation_changes(&[change], private_folder_owner)
                .await
                .map_err(workspace_backend_error)?
            {
                BatchRelationOutcome::ProtectedOwner => return Err(WorkspaceError::Unauthorized),
                BatchRelationOutcome::Applied { .. } => {}
            }
        } else {
            let updated = self
                .state
                .dependencies
                .access_repository
                .set_non_owner_relation(
                    &input.subject_id,
                    &input.object_type,
                    &object_id,
                    &input.relation,
                )
                .await
                .map_err(workspace_backend_error)?;
            if !updated {
                return Err(WorkspaceError::Unauthorized);
            }
        }
        self.principal.invalidate_relations();
        tracing::info!(
            target: "audit",
            event = "access.relation_set",
            actor_id = %self.principal.subject_id,
            subject_id = %input.subject_id,
            object_type = %input.object_type,
            object_id = %object_id,
            relation = %input.relation,
            "Set access relation"
        );
        let inheritance_changed = input.subject_id.is_inherit();
        Ok(RelationChangeEffect {
            subjects: if inheritance_changed {
                Vec::new()
            } else {
                vec![input.subject_id]
            },
            inheritance_changed,
            affected_document,
        })
    }

    pub(crate) async fn delete_relation_quiet(
        &self,
        input: DeleteRelationInput,
    ) -> Result<RelationChangeEffect, WorkspaceError> {
        if !valid_object_type(&input.object_type) {
            return Err(workspace_invalid("Invalid object type"));
        }
        if input.object_id.as_str().trim().is_empty() {
            return Err(workspace_invalid("Invalid object id"));
        }
        let object_id = if input.object_type == "folder" {
            normalize_folder_key(input.object_id.as_str())
                .ok_or_else(|| workspace_invalid("Invalid folder key"))?
        } else {
            DocumentId::parse(input.object_id.as_str()).map_or_else(
                |_| input.object_id.as_str().to_string(),
                |id| id.to_string(),
            )
        };
        if !can_manage_relations(self.state, self.principal, &input.object_type, &object_id)
            .await
            .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        if input.object_type == "document"
            && let Ok(document_id) = DocumentId::parse(&object_id)
            && let Some(document) = self
                .state
                .dependencies
                .document_repository
                .get_document_summary(document_id)
                .await
                .map_err(workspace_backend_error)?
            && document
                .properties
                .get("content_type")
                .and_then(serde_json::Value::as_str)
                == Some(crate::auth::USER_PROFILE_CONTENT_TYPE)
        {
            return Err(WorkspaceError::Unauthorized);
        }
        let relation_existed = match self
            .state
            .dependencies
            .access_repository
            .delete_non_owner_relation(&input.subject_id, &input.object_type, &object_id)
            .await
            .map_err(workspace_backend_error)?
        {
            DeleteRelationOutcome::ProtectedOwner => return Err(WorkspaceError::Unauthorized),
            DeleteRelationOutcome::Deleted => true,
            DeleteRelationOutcome::NotFound => false,
        };
        if relation_existed {
            self.principal.invalidate_relations();
        }
        tracing::info!(
            target: "audit",
            event = "access.relation_deleted",
            actor_id = %self.principal.subject_id,
            subject_id = %input.subject_id,
            object_type = %input.object_type,
            object_id = %object_id,
            relation_existed,
            "Deleted access relation"
        );
        let inheritance_changed = relation_existed && input.subject_id.is_inherit();
        let affected_document = if inheritance_changed && input.object_type == "document" {
            DocumentId::parse(&object_id).ok()
        } else {
            None
        };
        Ok(RelationChangeEffect {
            subjects: if !relation_existed || inheritance_changed {
                Vec::new()
            } else {
                vec![input.subject_id]
            },
            inheritance_changed,
            affected_document,
        })
    }

    pub(crate) async fn apply_non_owner_relation_changes_batch(
        &self,
        items: Vec<RelationChangeBatchItem>,
    ) -> Result<BatchRelationChangesEffect, WorkspaceError> {
        if items.is_empty() {
            return Ok(BatchRelationChangesEffect {
                subjects: Vec::new(),
                inheritance_changed: false,
                affected_documents: Vec::new(),
            });
        }

        let mut normalized = Vec::with_capacity(items.len());
        let mut unique_targets: Vec<(String, String)> = Vec::new();
        let mut seen_targets: HashSet<(String, String)> = HashSet::new();
        let mut required_doc_ids: Vec<DocumentId> = Vec::new();
        let mut seen_doc_ids: HashSet<DocumentId> = HashSet::new();

        for item in items {
            if !valid_object_type(&item.object_type) {
                return Err(workspace_invalid("Invalid object type"));
            }
            if item.object_id.trim().is_empty() {
                return Err(workspace_invalid("Invalid object id"));
            }
            let object_id = if item.object_type == "folder" {
                normalize_folder_key(&item.object_id)
                    .ok_or_else(|| workspace_invalid("Invalid folder key"))?
            } else {
                DocumentId::parse(&item.object_id)
                    .map_or_else(|_| item.object_id.clone(), |id| id.to_string())
            };
            if let Some(relation) = &item.relation {
                if !matches!(relation.as_str(), "viewer" | "editor" | "none") {
                    return Err(workspace_invalid("Invalid relation"));
                }
                if item.subject_id.is_inherit() {
                    if relation != "none" {
                        return Err(workspace_invalid(
                            "Inheritance override only accepts 'none'",
                        ));
                    }
                    if item.object_type == "folder" && object_id == WORKSPACE_FOLDER {
                        return Err(workspace_invalid(
                            "The workspace root folder has no parent folder to inherit from",
                        ));
                    }
                }
                if item.subject_id.is_public() && !matches!(relation.as_str(), "viewer" | "none") {
                    return Err(workspace_invalid("Public link access is read-only"));
                }
                if item.object_type == "document" {
                    let document_id = DocumentId::parse(&object_id)
                        .map_err(|_| workspace_invalid("Invalid document id"))?;
                    if seen_doc_ids.insert(document_id) {
                        required_doc_ids.push(document_id);
                    }
                }
            }
            let target_key = (item.object_type.clone(), object_id.clone());
            if seen_targets.insert(target_key.clone()) {
                unique_targets.push(target_key);
            }
            normalized.push(BatchRelationChange {
                subject_id: item.subject_id,
                object_type: item.object_type,
                object_id,
                relation: item.relation,
            });
        }

        for (object_type, object_id) in &unique_targets {
            if !can_manage_relations(self.state, self.principal, object_type, object_id)
                .await
                .map_err(workspace_backend_error)?
            {
                return Err(WorkspaceError::Unauthorized);
            }
        }

        if !required_doc_ids.is_empty() {
            let summaries = self
                .state
                .dependencies
                .document_repository
                .get_document_summaries(&required_doc_ids)
                .await
                .map_err(workspace_backend_error)?;
            let found_ids: HashSet<DocumentId> =
                summaries.into_iter().map(|summary| summary.id).collect();
            if required_doc_ids.iter().any(|id| !found_ids.contains(id)) {
                return Err(workspace_invalid("Document not found"));
            }
        }

        let private_folder_owner = self
            .principal
            .subject_id
            .user_id()
            .map(|_| &self.principal.subject_id);
        let deleted_keys = match self
            .state
            .dependencies
            .access_repository
            .apply_non_owner_relation_changes(&normalized, private_folder_owner)
            .await
            .map_err(workspace_backend_error)?
        {
            BatchRelationOutcome::ProtectedOwner => return Err(WorkspaceError::Unauthorized),
            BatchRelationOutcome::Applied { deleted_keys } => deleted_keys,
        };

        let deleted_set: HashSet<(SubjectId, String, String)> = deleted_keys.into_iter().collect();
        let any_mutated =
            normalized.iter().any(|change| change.relation.is_some()) || !deleted_set.is_empty();
        if any_mutated {
            self.principal.invalidate_relations();
        }

        let mut affected_subjects = Vec::new();
        let mut seen_subjects = HashSet::new();
        let mut inheritance_changed = false;
        let mut affected_documents = Vec::new();
        let mut seen_documents = HashSet::new();

        for change in normalized {
            if let Some(relation) = change.relation {
                tracing::info!(
                    target: "audit",
                    event = "access.relation_set",
                    actor_id = %self.principal.subject_id,
                    subject_id = %change.subject_id,
                    object_type = %change.object_type,
                    object_id = %change.object_id,
                    relation = %relation,
                    "Set access relation"
                );
                if change.subject_id.is_inherit() {
                    inheritance_changed = true;
                    if change.object_type == "document"
                        && let Ok(doc_id) = DocumentId::parse(&change.object_id)
                        && seen_documents.insert(doc_id)
                    {
                        affected_documents.push(doc_id);
                    }
                } else if seen_subjects.insert(change.subject_id.clone()) {
                    affected_subjects.push(change.subject_id);
                }
            } else {
                let relation_existed = deleted_set.contains(&(
                    change.subject_id.clone(),
                    change.object_type.clone(),
                    change.object_id.clone(),
                ));
                tracing::info!(
                    target: "audit",
                    event = "access.relation_deleted",
                    actor_id = %self.principal.subject_id,
                    subject_id = %change.subject_id,
                    object_type = %change.object_type,
                    object_id = %change.object_id,
                    relation_existed,
                    "Deleted access relation"
                );
                if relation_existed {
                    if change.subject_id.is_inherit() {
                        inheritance_changed = true;
                        if change.object_type == "document"
                            && let Ok(doc_id) = DocumentId::parse(&change.object_id)
                            && seen_documents.insert(doc_id)
                        {
                            affected_documents.push(doc_id);
                        }
                    } else if seen_subjects.insert(change.subject_id.clone()) {
                        affected_subjects.push(change.subject_id);
                    }
                }
            }
        }

        Ok(BatchRelationChangesEffect {
            subjects: affected_subjects,
            inheritance_changed,
            affected_documents,
        })
    }
    async fn expand_search_query(
        &self,
        parsed: &mut ParsedSearchQuery,
        relations: &[crate::auth::AccessRelation],
    ) -> Result<HashMap<UserId, String>, WorkspaceError> {
        let (users, groups) = if self.principal.is_public() {
            (Vec::new(), Vec::new())
        } else {
            tokio::try_join!(
                async {
                    self.state
                        .dependencies
                        .user_repository
                        .list_users_including_deleted()
                        .await
                        .map_err(workspace_backend_error)
                },
                async {
                    self.state
                        .dependencies
                        .user_repository
                        .list_groups()
                        .await
                        .map_err(workspace_backend_error)
                },
            )?
        };

        let mut readable_doc_titles: Vec<(DocumentId, String)> = Vec::new();
        let has_ref_tags = parsed
            .tags
            .iter()
            .any(|tag| tag.kind == SearchTagKind::Reference);
        if has_ref_tags {
            let mut explicit_ids: Vec<DocumentId> = Vec::new();
            let mut candidate_summaries: Vec<DocumentSummary> = Vec::new();
            let mut seen_candidate_ids: HashSet<DocumentId> = HashSet::new();
            for tag in &parsed.tags {
                if tag.kind != SearchTagKind::Reference {
                    continue;
                }
                let explicit = tag
                    .term
                    .strip_prefix("d:")
                    .and_then(|raw| DocumentId::parse(raw).ok())
                    .or_else(|| DocumentId::parse(&tag.term).ok());
                if let Some(did) = explicit {
                    if seen_candidate_ids.insert(did) {
                        explicit_ids.push(did);
                    }
                    continue;
                }
                if let Ok(Some(ref_query)) = parse_document_search_query(Some(&tag.term)) {
                    let found = self
                        .state
                        .dependencies
                        .document_repository
                        .search_documents(&RepoDocumentSearchQuery {
                            query: ref_query.clone(),
                            folder: None,
                            include_subfolders: true,
                            exclude_ids: Vec::new(),
                            limit: 50,
                        })
                        .await
                        .map_err(workspace_backend_error)?;
                    for candidate in found {
                        if score_document_search(&ref_query, &candidate.title_text, "").is_some()
                            && seen_candidate_ids.insert(candidate.document.id)
                        {
                            candidate_summaries.push(candidate.document);
                        }
                    }
                }
            }
            if !explicit_ids.is_empty() {
                let explicit_summaries = self
                    .state
                    .dependencies
                    .document_repository
                    .get_document_summaries(&explicit_ids)
                    .await
                    .map_err(workspace_backend_error)?;
                candidate_summaries.extend(
                    explicit_summaries
                        .into_iter()
                        .filter(|doc| doc.deleted_at.is_none()),
                );
            }
            if !candidate_summaries.is_empty() {
                let readable = filter_readable_documents_with_relations(
                    self.state,
                    self.principal,
                    relations,
                    candidate_summaries,
                )
                .await
                .map_err(workspace_backend_error)?;
                for doc in readable {
                    let title = doc
                        .properties
                        .get("title")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    readable_doc_titles.push((doc.id, title));
                }
            }
        }

        let searchable_users: Vec<SearchableUser<'_>> = users
            .iter()
            .map(|record| SearchableUser {
                id: record.summary.id,
                username: &record.summary.username,
                first_name: record.summary.profile.first_name.as_deref(),
                last_name: record.summary.profile.last_name.as_deref(),
                groups: if record.deleted_at.is_some() {
                    &[]
                } else {
                    &record.summary.groups
                },
            })
            .collect();
        let group_names: Vec<&str> = groups.iter().map(|group| group.name.as_str()).collect();
        let searchable_docs: Vec<SearchableDocument<'_>> = readable_doc_titles
            .iter()
            .map(|(id, title)| SearchableDocument {
                id: *id,
                title: title.as_str(),
            })
            .collect();
        expand_search_query_tags(
            parsed,
            &searchable_users,
            &group_names,
            &searchable_docs,
            self.principal.subject_id.user_id(),
        );
        let user_names = users
            .into_iter()
            .map(|record| (record.summary.id, record.summary.username))
            .collect();
        Ok(user_names)
    }
    pub(crate) async fn query_documents_with_snippets(
        &self,
        query: DocumentQuery,
        include_snippets: bool,
    ) -> Result<(ApiPage<ApiDocumentSummary>, Vec<(DocumentId, String)>), WorkspaceError> {
        let folder = query
            .folder
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| {
                normalize_folder_key(value).ok_or_else(|| workspace_invalid("Invalid folder key"))
            })
            .transpose()?;
        if let Some(filter) = &query.filter {
            filter.validate().map_err(|msg| workspace_invalid(&msg))?;
        }
        let mut parsed_search =
            parse_document_search_query(query.search.as_deref()).map_err(workspace_invalid)?;
        let ordering = QueryOrdering::resolve(query.group_by, query.sort_by, query.sort_dir);
        let cursor_aad_scope = query_cursor_scope_aad(
            ordering,
            folder.as_deref(),
            query.filter.as_ref(),
            parsed_search
                .as_ref()
                .map(|search| search.normalized.as_str()),
        );
        let cursor_aad_principal = format!("query-cursor:{}", self.principal.subject_id);
        let cursor = query
            .cursor
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(|raw| {
                open_query_cursor(
                    &self.state.cursor_key,
                    &cursor_aad_principal,
                    &cursor_aad_scope,
                    raw,
                    ordering,
                )
            })
            .transpose()?;
        let relations = effective_relations(self.state, self.principal)
            .await
            .map_err(workspace_backend_error)?;
        let has_positive_read = relations.iter().any(|rel| {
            AccessControl::relation_access(&rel.relation).can_read()
                || rel.relation == crate::auth::relation::ADMIN
        });
        if !has_positive_read {
            return Ok((
                ApiPage {
                    items: Vec::new(),
                    next_cursor: None,
                },
                Vec::new(),
            ));
        }
        let mut user_names: HashMap<UserId, String> = HashMap::new();
        if let Some(search) = parsed_search.as_mut() {
            user_names = self.expand_search_query(search, &relations).await?;
            if search.has_unresolvable_tag() {
                return Ok((
                    ApiPage {
                        items: Vec::new(),
                        next_cursor: None,
                    },
                    Vec::new(),
                ));
            }
        }
        let limit = query.limit.unwrap_or(DEFAULT_PAGE_SIZE).clamp(1, 200);
        let mut scan = PageScan::new_with_min_batch(limit, cursor, 100);
        let repo_query = |before: Option<DocumentQueryCursor>, batch: i64| RepoDocumentQuery {
            folder: folder.clone(),
            filter: query.filter.clone(),
            search: parsed_search.clone(),
            ordering,
            cursor: before,
            limit: batch,
        };
        let position = |document: &DocumentSummary| {
            let title = document
                .properties
                .get("title")
                .and_then(serde_json::Value::as_str);
            cursor_for_document(
                ordering,
                document.id,
                document.created_at,
                document.updated_at,
                title,
            )
        };
        loop {
            let rows = self
                .state
                .dependencies
                .document_repository
                .query_documents(&repo_query(scan.before(), scan.batch()))
                .await
                .map_err(workspace_backend_error)?;
            let fetched = rows.len();
            let scanned_to = rows.last().map(position);
            let readable = filter_readable_documents_with_relations(
                self.state,
                self.principal,
                &relations,
                rows,
            )
            .await
            .map_err(workspace_backend_error)?;
            if scan.absorb(fetched, scanned_to, readable, position) {
                break;
            }
        }
        let (documents, next) = scan.finish();
        let next_cursor = next
            .map(|cursor| {
                seal_query_cursor(
                    &self.state.cursor_key,
                    &cursor_aad_principal,
                    &cursor_aad_scope,
                    &cursor,
                )
            })
            .transpose()?;
        let mut snippets = Vec::new();
        if include_snippets
            && let Some(ref parsed) = parsed_search
            && !documents.is_empty()
        {
            let doc_ids: Vec<DocumentId> = documents.iter().map(|doc| doc.id).collect();
            let raw_snippets = self
                .state
                .dependencies
                .document_repository
                .load_search_snippets(&doc_ids, parsed)
                .await
                .map_err(workspace_backend_error)?;
            let mut snippet_doc_ids: Vec<DocumentId> = Vec::new();
            let mut seen_snippet_docs: HashSet<DocumentId> = HashSet::new();
            let mut scored_bodies: Vec<(DocumentId, String)> = Vec::new();
            for &doc_id in &doc_ids {
                let Some((title_text, body_text)) = raw_snippets.get(&doc_id) else {
                    continue;
                };
                if let Some(scored) = score_document_search(parsed, title_text, body_text)
                    && scored.matched_in_content
                {
                    let (_, marker_doc_ids) = collect_search_markers(body_text);
                    for did in marker_doc_ids {
                        if seen_snippet_docs.insert(did) {
                            snippet_doc_ids.push(did);
                        }
                    }
                    scored_bodies.push((doc_id, body_text.clone()));
                }
            }
            let mut doc_titles: HashMap<DocumentId, String> = HashMap::new();
            if !snippet_doc_ids.is_empty() {
                let summaries = self
                    .state
                    .dependencies
                    .document_repository
                    .get_document_summaries(&snippet_doc_ids)
                    .await
                    .map_err(workspace_backend_error)?;
                let active: Vec<DocumentSummary> = summaries
                    .into_iter()
                    .filter(|doc| doc.deleted_at.is_none())
                    .collect();
                if !active.is_empty() {
                    let readable = filter_readable_documents_with_relations(
                        self.state,
                        self.principal,
                        &relations,
                        active,
                    )
                    .await
                    .map_err(workspace_backend_error)?;
                    for doc in readable {
                        if let Some(title) = doc
                            .properties
                            .get("title")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|title| !title.is_empty())
                        {
                            doc_titles.insert(doc.id, title.to_owned());
                        }
                    }
                }
            }
            for (doc_id, body_text) in scored_bodies {
                if let Some(snippet) = extract_search_snippet_resolved(
                    &body_text,
                    parsed,
                    DEFAULT_SNIPPET_MAX_CHARS,
                    |uid| user_names.get(&uid).cloned(),
                    |did| doc_titles.get(&did).cloned(),
                ) {
                    snippets.push((doc_id, snippet));
                }
            }
        }
        Ok((
            ApiPage {
                items: documents.into_iter().map(api_document_summary).collect(),
                next_cursor,
            },
            snippets,
        ))
    }
}

#[async_trait::async_trait]
impl WorkspaceBackend for ServerWorkspaceBackend<'_> {
    async fn documents(
        &self,
        query: DocumentsQuery,
    ) -> Result<ApiPage<ApiDocumentSummary>, WorkspaceError> {
        if query.trashed && self.principal.is_public() {
            return Ok(ApiPage {
                items: Vec::new(),
                next_cursor: None,
            });
        }
        let before = query
            .before
            .as_deref()
            .map(DocumentId::parse)
            .transpose()
            .map_err(|_| workspace_invalid("Invalid document cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        let (relations, first_rows) = tokio::try_join!(
            effective_relations(self.state, self.principal),
            self.state.dependencies.document_repository.list_documents(
                scan.before(),
                scan.batch(),
                &query.filter.0,
                query.trashed,
            ),
        )
        .map_err(workspace_backend_error)?;
        let mut prefetched = Some(first_rows);
        loop {
            let rows = match prefetched.take() {
                Some(rows) => rows,
                None => self
                    .state
                    .dependencies
                    .document_repository
                    .list_documents(scan.before(), scan.batch(), &query.filter.0, query.trashed)
                    .await
                    .map_err(workspace_backend_error)?,
            };
            let fetched = rows.len();
            let scanned_to = rows.last().map(|document| document.id);
            let readable = filter_readable_documents_with_relations(
                self.state,
                self.principal,
                &relations,
                rows,
            )
            .await
            .map_err(workspace_backend_error)?;
            if scan.absorb(fetched, scanned_to, readable, |document| document.id) {
                break;
            }
        }
        let (documents, next) = scan.finish();
        Ok(ApiPage {
            items: documents.into_iter().map(api_document_summary).collect(),
            next_cursor: next.map(|id| id.to_string()),
        })
    }

    async fn query_documents(
        &self,
        query: DocumentQuery,
    ) -> Result<ApiPage<ApiDocumentSummary>, WorkspaceError> {
        let (page, _) = self.query_documents_with_snippets(query, false).await?;
        Ok(page)
    }

    async fn search_documents(
        &self,
        query: DocumentSearchQuery,
    ) -> Result<Vec<DocumentSearchHit>, WorkspaceError> {
        let Some(mut parsed) =
            parse_document_search_query(Some(&query.query)).map_err(workspace_invalid)?
        else {
            return Ok(Vec::new());
        };
        let folder = query
            .folder
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| {
                normalize_folder_key(value).ok_or_else(|| workspace_invalid("Invalid folder key"))
            })
            .transpose()?;
        let relations = effective_relations(self.state, self.principal)
            .await
            .map_err(workspace_backend_error)?;
        let has_positive_read = relations.iter().any(|rel| {
            AccessControl::relation_access(&rel.relation).can_read()
                || rel.relation == crate::auth::relation::ADMIN
        });
        if !has_positive_read {
            return Ok(Vec::new());
        }
        let user_names = self.expand_search_query(&mut parsed, &relations).await?;
        if parsed.has_unresolvable_tag() {
            return Ok(Vec::new());
        }

        let limit = usize::try_from(clamp_document_search_limit(
            query.limit.and_then(|value| i32::try_from(value).ok()),
        ))
        .unwrap_or(20);
        let batch_limit = i64::try_from((limit.saturating_mul(4)).clamp(100, 300)).unwrap_or(200);
        let mut seen_ids: Vec<DocumentId> = Vec::new();
        let mut matched: Vec<(DocumentSummary, String, DocumentSearchScore)> = Vec::new();
        let mut exact_pass = parsed.tokens.iter().any(|token| token.chars().count() >= 3);

        for _ in 0..5 {
            let repo_query = RepoDocumentSearchQuery {
                query: parsed.clone(),
                folder: folder.clone(),
                include_subfolders: query.include_subfolders,
                exclude_ids: seen_ids.clone(),
                limit: batch_limit,
            };
            let candidates = if exact_pass {
                self.state
                    .dependencies
                    .document_repository
                    .search_documents_exact(&repo_query)
                    .await
                    .map_err(workspace_backend_error)?
            } else {
                self.state
                    .dependencies
                    .document_repository
                    .search_documents(&repo_query)
                    .await
                    .map_err(workspace_backend_error)?
            };
            let fetched = candidates.len();
            if fetched == 0 {
                if exact_pass {
                    exact_pass = false;
                    continue;
                }
                break;
            }
            for candidate in &candidates {
                seen_ids.push(candidate.document.id);
            }
            let summaries: Vec<DocumentSummary> = candidates
                .iter()
                .map(|candidate| candidate.document.clone())
                .collect();
            let readable = filter_readable_documents_with_relations(
                self.state,
                self.principal,
                &relations,
                summaries,
            )
            .await
            .map_err(workspace_backend_error)?;
            let readable_ids: HashSet<DocumentId> = readable.iter().map(|doc| doc.id).collect();
            for candidate in candidates {
                if !readable_ids.contains(&candidate.document.id) {
                    continue;
                }
                let Some(scored) =
                    score_document_search(&parsed, &candidate.title_text, &candidate.body_text)
                else {
                    continue;
                };
                matched.push((candidate.document, candidate.body_text, scored));
            }
            if matched.len() >= limit {
                break;
            }
            if i64::try_from(fetched).unwrap_or(0) < batch_limit {
                if exact_pass {
                    exact_pass = false;
                    continue;
                }
                break;
            }
        }

        matched.sort_by(|left, right| {
            right
                .2
                .score
                .cmp(&left.2.score)
                .then_with(|| right.0.updated_at.cmp(&left.0.updated_at))
                .then_with(|| right.0.id.cmp(&left.0.id))
        });
        matched.truncate(limit);

        let mut snippet_doc_ids: Vec<DocumentId> = Vec::new();
        let mut seen_snippet_docs: HashSet<DocumentId> = HashSet::new();
        for (_, body_text, scored) in &matched {
            if !scored.matched_in_content {
                continue;
            }
            let (_, doc_ids) = collect_search_markers(body_text);
            for did in doc_ids {
                if seen_snippet_docs.insert(did) {
                    snippet_doc_ids.push(did);
                }
            }
        }
        let mut doc_titles: HashMap<DocumentId, String> = HashMap::new();
        if !snippet_doc_ids.is_empty() {
            let summaries = self
                .state
                .dependencies
                .document_repository
                .get_document_summaries(&snippet_doc_ids)
                .await
                .map_err(workspace_backend_error)?;
            let active: Vec<DocumentSummary> = summaries
                .into_iter()
                .filter(|doc| doc.deleted_at.is_none())
                .collect();
            if !active.is_empty() {
                let readable = filter_readable_documents_with_relations(
                    self.state,
                    self.principal,
                    &relations,
                    active,
                )
                .await
                .map_err(workspace_backend_error)?;
                for doc in readable {
                    if let Some(title) = doc
                        .properties
                        .get("title")
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|title| !title.is_empty())
                    {
                        doc_titles.insert(doc.id, title.to_owned());
                    }
                }
            }
        }

        Ok(matched
            .into_iter()
            .map(|(document, body_text, scored)| {
                let snippet = scored
                    .matched_in_content
                    .then(|| {
                        extract_search_snippet_resolved(
                            &body_text,
                            &parsed,
                            DEFAULT_SNIPPET_MAX_CHARS,
                            |uid| user_names.get(&uid).cloned(),
                            |did| doc_titles.get(&did).cloned(),
                        )
                    })
                    .flatten();
                DocumentSearchHit {
                    document: api_document_summary(document),
                    snippet,
                    matched_in_title: scored.matched_in_title,
                    matched_in_content: scored.matched_in_content,
                    score: scored.score,
                }
            })
            .collect())
    }

    async fn document(&self, id: DocumentId) -> Result<Option<ApiDocumentSummary>, WorkspaceError> {
        match document_with_access(self.state, self.principal, id)
            .await
            .map_err(workspace_backend_error)?
        {
            Some((document, access)) if access.can_read() => {
                if self.principal.is_public() && document.deleted_at.is_some() {
                    return Ok(None);
                }
                Ok(Some(api_document_summary(document)))
            }
            _ => Ok(None),
        }
    }

    async fn relations(&self) -> Result<Vec<ApiAccessRelation>, WorkspaceError> {
        let relations = effective_relations(self.state, self.principal)
            .await
            .map_err(workspace_backend_error)?;
        Ok(relations.into_iter().map(api_relation).collect())
    }

    async fn object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<ApiAccessRelation>, WorkspaceError> {
        if !valid_object_type(object_type) {
            return Err(workspace_invalid("Invalid object type"));
        }
        let object_id = if object_type == "folder" {
            normalize_folder_key(object_id)
                .ok_or_else(|| workspace_invalid("Invalid folder key"))?
        } else {
            DocumentId::parse(object_id).map_or_else(|_| object_id.to_string(), |id| id.to_string())
        };
        if !can_manage_relations(self.state, self.principal, object_type, &object_id)
            .await
            .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        let relations = self
            .state
            .dependencies
            .access_repository
            .list_object_relations(object_type, &object_id)
            .await
            .map_err(workspace_backend_error)?;
        Ok(relations.into_iter().map(api_relation).collect())
    }

    async fn folder_relations(
        &self,
        keys: &[String],
    ) -> Result<Vec<ApiAccessRelation>, WorkspaceError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let normalized_keys = keys
            .iter()
            .map(|key| normalize_folder_key(key))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| workspace_invalid("Invalid folder key"))?;
        if !can_manage_workspace(self.state, self.principal)
            .await
            .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        let relations = self
            .state
            .dependencies
            .access_repository
            .list_object_relations_for("folder", &normalized_keys)
            .await
            .map_err(workspace_backend_error)?;
        Ok(relations.into_iter().map(api_relation).collect())
    }

    async fn inherited_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<ApiAccessRelation>, WorkspaceError> {
        if !valid_object_type(object_type) {
            return Err(workspace_invalid("Invalid object type"));
        }
        let normalized_id = if object_type == "folder" {
            normalize_folder_key(object_id)
                .ok_or_else(|| workspace_invalid("Invalid folder key"))?
        } else {
            DocumentId::parse(object_id)
                .map_err(|_| workspace_invalid("Invalid document id"))?
                .to_string()
        };
        if !can_manage_relations(self.state, self.principal, object_type, &normalized_id)
            .await
            .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        let chain = if object_type == "folder" {
            parent_folder_key(&normalized_id)
                .map_or_default(|parent| AccessControl::folder_chain(&parent))
        } else {
            let document_id = DocumentId::parse(&normalized_id)
                .map_err(|_| workspace_invalid("Invalid document id"))?;
            let Some(summary) = self
                .state
                .dependencies
                .document_repository
                .get_document_summary(document_id)
                .await
                .map_err(workspace_backend_error)?
            else {
                return Ok(Vec::new());
            };
            summary
                .properties
                .get("folder")
                .and_then(serde_json::Value::as_str)
                .and_then(normalize_folder_key)
                .map_or_default(|folder| AccessControl::folder_chain(&folder))
        };
        if chain.is_empty() {
            return Ok(Vec::new());
        }
        let (folder_relations, system_relations) = tokio::try_join!(
            self.state
                .dependencies
                .access_repository
                .list_object_relations_for("folder", &chain),
            self.state
                .dependencies
                .access_repository
                .list_object_relations("system", WORKSPACE_SYSTEM),
        )
        .map_err(workspace_backend_error)?;
        Ok(
            resolve_inherited_relations(&chain, &folder_relations, &system_relations)
                .into_iter()
                .map(api_relation)
                .collect(),
        )
    }

    async fn user_activity(
        &self,
        query: UserPageQuery,
    ) -> Result<ApiPage<ApiUserActivityEntry>, WorkspaceError> {
        let before = query
            .before
            .as_deref()
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|_| workspace_invalid("Invalid activity cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        let (relations, first_rows) = tokio::try_join!(
            effective_relations(self.state, self.principal),
            self.state
                .dependencies
                .document_repository
                .list_user_activity(query.user_id, scan.before(), scan.batch()),
        )
        .map_err(workspace_backend_error)?;
        let mut prefetched = Some(first_rows);
        loop {
            let mut rows = match prefetched.take() {
                Some(rows) => rows,
                None => self
                    .state
                    .dependencies
                    .document_repository
                    .list_user_activity(query.user_id, scan.before(), scan.batch())
                    .await
                    .map_err(workspace_backend_error)?,
            };
            let fetched = rows.len();
            let scanned_to = rows.last().map(|entry| entry.last_event_id);
            let documents = rows.iter().map(|entry| entry.document.clone()).collect();
            let readable = filter_readable_documents_with_relations(
                self.state,
                self.principal,
                &relations,
                documents,
            )
            .await
            .map_err(workspace_backend_error)?
            .into_iter()
            .map(|document| document.id)
            .collect::<HashSet<_>>();
            rows.retain(|entry| readable.contains(&entry.document.id));
            if scan.absorb(fetched, scanned_to, rows, |entry| entry.last_event_id) {
                break;
            }
        }
        let (activity, next) = scan.finish();
        Ok(ApiPage {
            items: activity
                .into_iter()
                .map(|entry| ApiUserActivityEntry {
                    document: api_document_summary(entry.document),
                    last_activity_at: entry.last_activity_at.to_rfc3339(),
                    activity_count: entry.activity_count,
                })
                .collect(),
            next_cursor: next.map(|event_id| event_id.to_string()),
        })
    }

    async fn user_documents(
        &self,
        query: UserPageQuery,
    ) -> Result<ApiPage<ApiDocumentSummary>, WorkspaceError> {
        let before = parse_document_time_cursor(query.before.as_deref())
            .map_err(|()| workspace_invalid("Invalid document cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        let (relations, first_rows) = tokio::try_join!(
            effective_relations(self.state, self.principal),
            self.state
                .dependencies
                .document_repository
                .list_documents_created_by(query.user_id, scan.before(), scan.batch()),
        )
        .map_err(workspace_backend_error)?;
        let mut prefetched = Some(first_rows);
        loop {
            let rows = match prefetched.take() {
                Some(rows) => rows,
                None => self
                    .state
                    .dependencies
                    .document_repository
                    .list_documents_created_by(query.user_id, scan.before(), scan.batch())
                    .await
                    .map_err(workspace_backend_error)?,
            };
            let fetched = rows.len();
            let position = |document: &DocumentSummary| (document.created_at, document.id);
            let scanned_to = rows.last().map(position);
            let readable = filter_readable_documents_with_relations(
                self.state,
                self.principal,
                &relations,
                rows,
            )
            .await
            .map_err(workspace_backend_error)?;
            if scan.absorb(fetched, scanned_to, readable, position) {
                break;
            }
        }
        let (documents, next) = scan.finish();
        Ok(ApiPage {
            items: documents.into_iter().map(api_document_summary).collect(),
            next_cursor: next.map(|(created_at, id)| format!("{}|{id}", created_at.to_rfc3339())),
        })
    }

    async fn user_mentions(
        &self,
        query: UserPageQuery,
    ) -> Result<ApiPage<ApiUserMentionEntry>, WorkspaceError> {
        let before = parse_document_time_cursor(query.before.as_deref())
            .map_err(|()| workspace_invalid("Invalid mention cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        let (relations, first_rows) = tokio::try_join!(
            effective_relations(self.state, self.principal),
            self.state
                .dependencies
                .document_repository
                .list_documents_mentioning(query.user_id, scan.before(), scan.batch()),
        )
        .map_err(workspace_backend_error)?;
        let mut prefetched = Some(first_rows);
        loop {
            let mut rows = match prefetched.take() {
                Some(rows) => rows,
                None => self
                    .state
                    .dependencies
                    .document_repository
                    .list_documents_mentioning(query.user_id, scan.before(), scan.batch())
                    .await
                    .map_err(workspace_backend_error)?,
            };
            let fetched = rows.len();
            let position = |entry: &DocumentMention| (entry.mentioned_at, entry.document.id);
            let scanned_to = rows.last().map(position);
            let documents = rows.iter().map(|entry| entry.document.clone()).collect();
            let readable = filter_readable_documents_with_relations(
                self.state,
                self.principal,
                &relations,
                documents,
            )
            .await
            .map_err(workspace_backend_error)?
            .into_iter()
            .map(|document| document.id)
            .collect::<HashSet<_>>();
            rows.retain(|entry| readable.contains(&entry.document.id));
            if scan.absorb(fetched, scanned_to, rows, position) {
                break;
            }
        }
        let (mentions, next) = scan.finish();
        Ok(ApiPage {
            items: mentions
                .into_iter()
                .map(|entry| ApiUserMentionEntry {
                    document: api_document_summary(entry.document),
                    mentioned_at: entry.mentioned_at.to_rfc3339(),
                })
                .collect(),
            next_cursor: next
                .map(|(mentioned_at, id)| format!("{}|{id}", mentioned_at.to_rfc3339())),
        })
    }

    async fn user_comments(
        &self,
        query: UserPageQuery,
    ) -> Result<ApiPage<ApiUserCommentEntry>, WorkspaceError> {
        let before = parse_document_time_cursor(query.before.as_deref())
            .map_err(|()| workspace_invalid("Invalid comment cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        let (relations, first_rows) = tokio::try_join!(
            effective_relations(self.state, self.principal),
            self.state
                .dependencies
                .document_repository
                .list_documents_commented_by(query.user_id, scan.before(), scan.batch()),
        )
        .map_err(workspace_backend_error)?;
        let mut prefetched = Some(first_rows);
        loop {
            let mut rows = match prefetched.take() {
                Some(rows) => rows,
                None => self
                    .state
                    .dependencies
                    .document_repository
                    .list_documents_commented_by(query.user_id, scan.before(), scan.batch())
                    .await
                    .map_err(workspace_backend_error)?,
            };
            let fetched = rows.len();
            let position = |entry: &DocumentComment| (entry.commented_at, entry.document.id);
            let scanned_to = rows.last().map(position);
            let documents = rows.iter().map(|entry| entry.document.clone()).collect();
            let readable = filter_readable_documents_with_relations(
                self.state,
                self.principal,
                &relations,
                documents,
            )
            .await
            .map_err(workspace_backend_error)?
            .into_iter()
            .map(|document| document.id)
            .collect::<HashSet<_>>();
            rows.retain(|entry| readable.contains(&entry.document.id));
            if scan.absorb(fetched, scanned_to, rows, position) {
                break;
            }
        }
        let (comments, next) = scan.finish();
        Ok(ApiPage {
            items: comments
                .into_iter()
                .map(|entry| ApiUserCommentEntry {
                    document: api_document_summary(entry.document),
                    commented_at: entry.commented_at.to_rfc3339(),
                })
                .collect(),
            next_cursor: next
                .map(|(commented_at, id)| format!("{}|{id}", commented_at.to_rfc3339())),
        })
    }

    async fn uploaded_blobs(
        &self,
        query: UploadedBlobsQuery,
    ) -> Result<ApiPage<ApiUploadedBlobSummary>, WorkspaceError> {
        let Some(owner_id) = self.principal.subject_id.user_id() else {
            return Err(WorkspaceError::Unauthorized);
        };
        let kind = parse_blob_kind(query.kind.as_deref()).map_err(workspace_invalid)?;
        let search_tokens =
            parse_blob_search_tokens(query.q.as_deref()).map_err(workspace_invalid)?;
        let before = parse_blob_cursor(query.before.as_deref()).map_err(workspace_invalid)?;
        let page_size = query
            .limit
            .unwrap_or(DEFAULT_UPLOADED_BLOBS_LIMIT)
            .clamp(1, MAX_UPLOADED_BLOBS_LIMIT);
        let limit = usize::try_from(page_size).unwrap_or(DEFAULT_UPLOADED_BLOBS_LIMIT as usize);
        let mut rows = self
            .state
            .dependencies
            .document_repository
            .list_uploaded_blobs(&RepoUploadedBlobsQuery {
                owner_id,
                kind,
                search_tokens,
                before,
                limit: i64::from(page_size) + 1,
            })
            .await
            .map_err(workspace_backend_error)?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = has_more
            .then(|| {
                rows.last()
                    .map(|last| format_blob_cursor(last.created_at, last.id))
            })
            .flatten();
        Ok(ApiPage {
            items: rows
                .into_iter()
                .map(|row| ApiUploadedBlobSummary {
                    id: row.id,
                    name: row.name,
                    media_type: row.media_type,
                    size: row.size,
                    sha256: row.sha256,
                    created_at: row
                        .created_at
                        .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true),
                })
                .collect(),
            next_cursor,
        })
    }

    async fn set_relation(&self, input: SetRelationInput) -> Result<(), WorkspaceError> {
        let effect = self.set_relation_quiet(input).await?;
        if effect.inheritance_changed {
            let docs: Vec<DocumentId> = effect.affected_document.into_iter().collect();
            publish_inheritance_change(self.state, &docs)
                .await
                .map_err(workspace_backend_error)?;
        } else {
            for subject in effect.subjects {
                publish_subject_relations(self.state, &subject)
                    .await
                    .map_err(workspace_backend_error)?;
            }
        }
        Ok(())
    }

    async fn delete_relation(&self, input: DeleteRelationInput) -> Result<(), WorkspaceError> {
        let effect = self.delete_relation_quiet(input).await?;
        if effect.inheritance_changed {
            let docs: Vec<DocumentId> = effect.affected_document.into_iter().collect();
            publish_inheritance_change(self.state, &docs)
                .await
                .map_err(workspace_backend_error)?;
        } else {
            for subject in effect.subjects {
                publish_subject_relations(self.state, &subject)
                    .await
                    .map_err(workspace_backend_error)?;
            }
        }
        Ok(())
    }
}

pub(crate) fn page_size(requested: Option<u32>) -> u32 {
    requested
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE)
}

fn parse_document_time_cursor(
    cursor: Option<&str>,
) -> Result<Option<(chrono::DateTime<chrono::Utc>, DocumentId)>, ()> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    let (created_at, id) = cursor.split_once('|').ok_or(())?;
    let created_at = chrono::DateTime::parse_from_rfc3339(created_at)
        .map_err(|_| ())?
        .with_timezone(&chrono::Utc);
    let id = DocumentId::parse(id).map_err(|_| ())?;
    Ok(Some((created_at, id)))
}
