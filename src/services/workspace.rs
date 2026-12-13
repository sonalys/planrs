//! The server side of the workspace contract the browser also implements
//! locally: listings, relations, and their paging.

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
        DeleteRelationOutcome, DocumentComment, DocumentId, DocumentMention, DocumentSummary,
        SubjectId, UploadedBlobsQuery as RepoUploadedBlobsQuery, UserId,
    },
};
use planrs_api::{
    AccessRelation as ApiAccessRelation, DEFAULT_UPLOADED_BLOBS_LIMIT, DeleteRelationInput,
    DocumentSummary as ApiDocumentSummary, DocumentsQuery, MAX_UPLOADED_BLOBS_LIMIT,
    Page as ApiPage, SetRelationInput, UploadedBlobSummary as ApiUploadedBlobSummary,
    UploadedBlobsQuery, UserActivityEntry as ApiUserActivityEntry,
    UserCommentEntry as ApiUserCommentEntry, UserMentionEntry as ApiUserMentionEntry,
    UserPageQuery, WorkspaceBackend, WorkspaceError, format_blob_cursor, parse_blob_cursor,
    parse_blob_kind, parse_blob_search_tokens,
};
use serde::Serialize;
use std::collections::HashSet;

const DEFAULT_PAGE_SIZE: u32 = 50;

const MAX_PAGE_SIZE: u32 = 100;

#[derive(Serialize)]
pub(crate) struct ActivityPerson {
    pub(crate) id: String,
    pub(crate) username: Option<String>,
}

pub(crate) async fn resolve_activity_person(
    state: &AppState,
    id: Option<UserId>,
) -> Option<ActivityPerson> {
    let id = id?;
    let username = state
        .dependencies
        .user_repository
        .get_user_by_id(id)
        .await
        .ok()
        .flatten()
        .map(|user| user.username);
    Some(ActivityPerson {
        id: id.to_string(),
        username,
    })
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

/// A failed dependency of a workspace request. An error the caller caused is
/// `Invalid` and keeps its text; anything else is logged and is a `Backend`
/// failure the same request may get past later (`FR-SYNC-038`).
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

/// How many batches one listing request may scan for readable rows.
pub(crate) const MAX_PAGE_SCANS: usize = 16;

/// Builds one page of the rows a principal may read, and the cursor after
/// it.
///
/// Access is decided after a batch is fetched, not in the query, so a batch
/// can hold few readable rows, or none. The caller keeps fetching the batch
/// after [`PageScan::before`] and handing it to [`PageScan::absorb`] until
/// that says the scan is over: the page is full or the listing ended. A short
/// page therefore never means there is nothing left unless the cursor is
/// `None`. A scan that reaches `MAX_PAGE_SCANS` ends with what it found and a
/// cursor to resume from, so one request cannot walk a whole table of rows
/// the principal cannot read.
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
        Self {
            limit: usize::try_from(limit).unwrap_or(usize::MAX),
            batch: limit.saturating_mul(4).saturating_add(1),
            page: Vec::new(),
            before,
            next: None,
            scans: 0,
        }
    }

    /// How many rows to fetch per batch.
    pub(crate) fn batch(&self) -> i64 {
        i64::from(self.batch)
    }

    /// The cursor the next batch starts after.
    pub(crate) fn before(&self) -> Option<C> {
        self.before.clone()
    }

    /// Takes one batch: how many rows were fetched, the cursor of the last
    /// of them, and those the principal may read, in order. Returns whether
    /// the scan is over.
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
                // A readable row follows the page: resume after its last.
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

/// Postgres-backed implementation of the shared workspace contract. This is
/// the server half of the same operation set the browser executes locally.
pub(crate) struct ServerWorkspaceBackend<'a> {
    pub(crate) state: &'a AppState,
    pub(crate) principal: &'a AccessPrincipal,
}

/// Broadcast work produced by one relation mutation so batch callers
/// (`applyRelationChanges`) can coalesce notifications cleanly.
pub(crate) struct RelationChangeEffect {
    pub(crate) subjects: Vec<SubjectId>,
    pub(crate) inheritance_changed: bool,
    pub(crate) affected_document: Option<DocumentId>,
}

impl ServerWorkspaceBackend<'_> {
    /// Applies a `set_relation` edit without publishing live relation events,
    /// returning the affected subjects and inheritance target so callers (such
    /// as `applyRelationChanges`) can coalesce broadcasts.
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
            if input.relation != "none" {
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
        // Never create a relation for a document that does not exist. Purged
        // documents cannot be shared again, and malformed ids would otherwise
        // leave an unreachable grant behind forever.
        if input.relation == "owner" {
            if input.object_type != "document" {
                return Err(workspace_invalid("Only documents have owners"));
            }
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
            if document.is_none() {
                return Err(workspace_invalid("Document not found"));
            }
            if owner.is_none() {
                return Err(workspace_invalid(
                    "A document owner must be an existing user",
                ));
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
                "Transferred document ownership"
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
            if self
                .state
                .dependencies
                .document_repository
                .get_document_summary(document_id)
                .await
                .map_err(workspace_backend_error)?
                .is_none()
            {
                return Err(workspace_invalid("Document not found"));
            }
            if input.subject_id.is_inherit() {
                affected_document = Some(document_id);
            }
        }
        // Ownership cannot be demoted to a regular grant or `none`; transfer it instead.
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

    /// Applies a `delete_relation` edit without publishing live relation
    /// events, returning the affected subjects and inheritance target for
    /// broadcast coalescing.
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
        // Removing an owner would strand the document; transfer it instead.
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
}

#[async_trait::async_trait]
impl WorkspaceBackend for ServerWorkspaceBackend<'_> {
    async fn documents(
        &self,
        query: DocumentsQuery,
    ) -> Result<ApiPage<ApiDocumentSummary>, WorkspaceError> {
        // FR-TRASH-005: unauthenticated public-link principals never list
        // trashed documents.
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

    async fn document(&self, id: DocumentId) -> Result<Option<ApiDocumentSummary>, WorkspaceError> {
        match document_with_access(self.state, self.principal, id)
            .await
            .map_err(workspace_backend_error)?
        {
            Some((document, access)) if access.can_read() => {
                // FR-TRASH-005: a trashed document appears missing to the
                // public principal.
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
        // Folder sharing is admin-only, so one capability check covers the
        // whole ancestor chain.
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
            // FR-PROFILE-005: only what the caller may read is listed.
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
            // FR-PROFILE-007: only what the caller may read is listed.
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

/// A cursor that names a document and a time it is listed by (when it was
/// created, or when it tagged a member): `<rfc3339>|<document id>`.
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
