//! The GraphQL schema and its HTTP endpoint.

use super::access::{AccessPrincipal, document_access_by_id};
use super::error::{ServiceError, client_message};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    ports::repository::{DocumentId, DocumentSummary, RepositoryError, SubjectId, UserId},
    services::{
        documents::{
            DocumentBatchOperation, apply_document_batch_service, clone_document_with_id_service,
            create_document_with_id_service, delete_document_service, restore_document_service,
            update_document_properties_service, validate_document_batch_size,
        },
        seed::WORKSPACE_FOLDER,
        workspace::{ActivityPerson, ServerWorkspaceBackend, page_size, resolve_activity_person},
    },
};
use axum::{
    Json,
    extract::{Extension, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use juniper::{EmptySubscription, FieldResult, GraphQLObject, RootNode, Variables, graphql_object};
use opentelemetry::trace::Status as OtelStatus;
use planrs_api::graphql::{
    AccessRelation as GraphqlAccessRelation, Document as GraphqlDocument,
    DocumentPage as GraphqlDocumentPage, UploadedBlob as GraphqlUploadedBlob,
    UploadedBlobPage as GraphqlUploadedBlobPage,
};
use planrs_api::{
    AccessRelation as ApiAccessRelation, DeleteRelationInput, DocumentFilter,
    DocumentSummary as ApiDocumentSummary, DocumentsQuery, Page as ApiPage, SetRelationInput,
    UploadedBlobsQuery, UserPageQuery, WorkspaceBackend, WorkspaceError, clamp_blob_limit,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    sync::{Arc, LazyLock},
};
use tracing_opentelemetry::OpenTelemetrySpanExt as _;

/// What kind of failure a GraphQL error is, as its `extensions.code`, so a
/// client can tell a refusal from a server that failed to store a request
/// (`FR-SYNC-038`, DR-0051). Every error the schema raises carries one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GraphqlErrorCode {
    /// The request is malformed or breaks a rule; sending it again fails again.
    BadRequest,
    Forbidden,
    NotFound,
    /// The server could not do it; the same request may succeed later.
    Internal,
}

impl GraphqlErrorCode {
    const fn as_str(self) -> &'static str {
        match self {
            Self::BadRequest => "BAD_REQUEST",
            Self::Forbidden => "FORBIDDEN",
            Self::NotFound => "NOT_FOUND",
            Self::Internal => "INTERNAL",
        }
    }
}

fn graphql_field_error(
    message: impl std::fmt::Display,
    code: GraphqlErrorCode,
) -> juniper::FieldError {
    let mut extensions = juniper::Object::with_capacity(1);
    extensions.add_field("code", juniper::Value::scalar(code.as_str().to_string()));
    juniper::FieldError::new(message, juniper::Value::Object(extensions))
}

fn graphql_service_error(error: ServiceError) -> juniper::FieldError {
    let code = match &error {
        ServiceError::BadRequest(_) => GraphqlErrorCode::BadRequest,
        ServiceError::Forbidden => GraphqlErrorCode::Forbidden,
        ServiceError::NotFound => GraphqlErrorCode::NotFound,
        ServiceError::Backend => GraphqlErrorCode::Internal,
    };
    graphql_field_error(error.message(), code)
}

#[derive(GraphQLObject)]
struct GraphqlActivityPerson {
    id: String,
    username: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentActivity {
    author: Option<GraphqlActivityPerson>,
    author_at: Option<String>,
    last_editor: Option<GraphqlActivityPerson>,
    last_editor_at: Option<String>,
    deleted_by: Option<GraphqlActivityPerson>,
    deleted_at: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentEvent {
    id: String,
    actor_id: String,
    created_at: String,
    update_base64: String,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentEventPage {
    items: Vec<GraphqlDocumentEvent>,
    next_cursor: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlUserActivityEntry {
    document: GraphqlDocument,
    last_activity_at: String,
    activity_count: i32,
}

#[derive(GraphQLObject)]
struct GraphqlUserActivityPage {
    items: Vec<GraphqlUserActivityEntry>,
    next_cursor: Option<String>,
}

/// A document that tags a member, and when it registered them
/// (`FR-PROFILE-005`).
#[derive(GraphQLObject)]
struct GraphqlUserMentionEntry {
    document: GraphqlDocument,
    mentioned_at: String,
}

#[derive(GraphQLObject)]
struct GraphqlUserMentionPage {
    items: Vec<GraphqlUserMentionEntry>,
    next_cursor: Option<String>,
}

/// A document where a member has an active comment, and when it registered
/// them (`FR-PROFILE-007`).
#[derive(GraphQLObject)]
struct GraphqlUserCommentEntry {
    document: GraphqlDocument,
    commented_at: String,
}

#[derive(GraphQLObject)]
struct GraphqlUserCommentPage {
    items: Vec<GraphqlUserCommentEntry>,
    next_cursor: Option<String>,
}

/// `firstName`, `lastName`, and `avatarUrl` come from single sign-on and are
/// `null` for other accounts (`FR-OIDC-052`).
#[derive(GraphQLObject)]
struct GraphqlUserInfo {
    id: String,
    username: String,
    groups: Vec<String>,
    first_name: Option<String>,
    last_name: Option<String>,
    avatar_url: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDirectoryUser {
    id: String,
    username: String,
    groups: Vec<String>,
    first_name: Option<String>,
    last_name: Option<String>,
    avatar_url: Option<String>,
}

pub(super) struct GraphqlContext {
    state: Arc<AppState>,
    principal: AccessPrincipal,
    user: Option<AuthenticatedUser>,
}

impl juniper::Context for GraphqlContext {}

fn graphql_backend(context: &GraphqlContext) -> ServerWorkspaceBackend<'_> {
    ServerWorkspaceBackend {
        state: context.state.as_ref(),
        principal: &context.principal,
    }
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "passed to `map_err`, which hands over the error by value"
)]
fn graphql_error(error: WorkspaceError) -> juniper::FieldError {
    let code = match &error {
        WorkspaceError::Unauthorized => GraphqlErrorCode::Forbidden,
        WorkspaceError::NotFound => GraphqlErrorCode::NotFound,
        WorkspaceError::Invalid { .. } => GraphqlErrorCode::BadRequest,
        // The server is never offline from its own point of view.
        WorkspaceError::Offline | WorkspaceError::Backend { .. } => GraphqlErrorCode::Internal,
    };
    graphql_field_error(error.message(), code)
}

/// A request the caller made wrong: it fails the same way every time.
fn graphql_message(message: impl std::fmt::Display) -> juniper::FieldError {
    graphql_field_error(message, GraphqlErrorCode::BadRequest)
}

fn graphql_not_found() -> juniper::FieldError {
    graphql_field_error("Not found", GraphqlErrorCode::NotFound)
}

fn graphql_repository_error(error: RepositoryError) -> juniper::FieldError {
    let code = if error.is_caller_error() {
        GraphqlErrorCode::BadRequest
    } else {
        GraphqlErrorCode::Internal
    };
    graphql_field_error(client_message(error), code)
}

fn graphql_document(document: ApiDocumentSummary) -> GraphqlDocument {
    GraphqlDocument::from_parts(
        document.id.to_string(),
        document.created_at,
        document.updated_at,
        document.deleted_at,
        document.deleted_by.map(|id| id.to_string()),
        serde_json::to_string(&document.properties).unwrap_or_else(|_| "{}".to_string()),
    )
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "passed to `map`, which hands over the summary by value"
)]
fn graphql_summary_document(document: DocumentSummary) -> GraphqlDocument {
    GraphqlDocument::from_parts(
        document.id.to_string(),
        document.created_at.to_rfc3339(),
        document.updated_at.to_rfc3339(),
        document.deleted_at.map(|value| value.to_rfc3339()),
        document.deleted_by.map(|id| id.to_string()),
        serde_json::to_string(&document.properties).unwrap_or_else(|_| "{}".to_string()),
    )
}

fn graphql_page(page: ApiPage<ApiDocumentSummary>) -> GraphqlDocumentPage {
    GraphqlDocumentPage {
        items: page.items.into_iter().map(graphql_document).collect(),
        next_cursor: page.next_cursor,
    }
}

fn graphql_relation(relation: ApiAccessRelation) -> GraphqlAccessRelation {
    GraphqlAccessRelation {
        subject_id: relation.subject_id.to_string(),
        object_type: relation.object_type,
        object_id: relation.object_id.to_string(),
        relation: relation.relation,
    }
}

fn graphql_filter(
    filter_json: Option<&str>,
) -> Result<BTreeMap<String, String>, juniper::FieldError> {
    let Some(filter_json) = filter_json.filter(|value| !value.trim().is_empty()) else {
        return Ok(BTreeMap::new());
    };
    serde_json::from_str(filter_json)
        .map_err(|error| graphql_message(format!("Invalid document filter: {error}")))
}

pub(super) struct GraphqlQuery;

#[graphql_object]
impl GraphqlQuery {
    async fn me(context: &GraphqlContext) -> FieldResult<Option<GraphqlUserInfo>> {
        let Some(user) = context.user.as_ref() else {
            return Ok(None);
        };
        // The session carries the account but not its profile.
        let profile = context
            .state
            .dependencies
            .user_repository
            .get_user_by_id(user.user_id)
            .await
            .map_err(graphql_repository_error)?
            .map_or_default(|account| account.profile);
        Ok(Some(GraphqlUserInfo {
            id: user.user_id.to_string(),
            username: user.username.clone(),
            groups: user.groups.clone(),
            first_name: profile.first_name,
            last_name: profile.last_name,
            avatar_url: profile.avatar_url,
        }))
    }

    async fn users(context: &GraphqlContext) -> FieldResult<Vec<GraphqlDirectoryUser>> {
        if context.user.is_none() {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        }
        // Members of built-in `admin` reach the workspace (FR-ACCESS-005, DR-0094).
        let (users, member_ids) = tokio::try_join!(
            context.state.dependencies.user_repository.list_users(),
            context
                .state
                .dependencies
                .access_repository
                .list_workspace_member_ids(WORKSPACE_FOLDER),
        )
        .map_err(graphql_repository_error)?;
        let member_ids: HashSet<_> = member_ids.into_iter().collect();
        Ok(users
            .into_iter()
            .filter(|user| {
                user.groups
                    .iter()
                    .any(|group| group == crate::auth::ADMIN_GROUP)
                    || member_ids.contains(&user.id)
            })
            .map(|user| GraphqlDirectoryUser {
                id: user.id.to_string(),
                username: user.username,
                groups: user.groups,
                first_name: user.profile.first_name,
                last_name: user.profile.last_name,
                avatar_url: user.profile.avatar_url,
            })
            .collect())
    }

    async fn documents(
        context: &GraphqlContext,
        filter_json: Option<String>,
        before: Option<String>,
        limit: Option<i32>,
        trashed: Option<bool>,
    ) -> FieldResult<GraphqlDocumentPage> {
        let filter = graphql_filter(filter_json.as_deref())?;
        let page = graphql_backend(context)
            .documents(DocumentsQuery {
                filter: DocumentFilter(filter),
                before,
                limit: Some(graphql_limit(limit.unwrap_or(100))),
                trashed: trashed.unwrap_or(false),
            })
            .await
            .map_err(graphql_error)?;
        Ok(graphql_page(page))
    }

    async fn document(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<Option<GraphqlDocument>> {
        let id = graphql_document_id(&id)?;
        graphql_backend(context)
            .document(id)
            .await
            .map(|document| document.map(graphql_document))
            .map_err(graphql_error)
    }

    async fn relations(
        context: &GraphqlContext,
        subject_id: Option<String>,
        object_type: Option<String>,
        object_id: Option<String>,
    ) -> FieldResult<Vec<GraphqlAccessRelation>> {
        let relations = graphql_backend(context)
            .relations()
            .await
            .map_err(graphql_error)?;
        Ok(relations
            .into_iter()
            .filter(|relation| {
                subject_id
                    .as_deref()
                    .is_none_or(|value| relation.subject_id.as_str() == value)
                    && object_type
                        .as_deref()
                        .is_none_or(|value| relation.object_type == value)
                    && object_id
                        .as_deref()
                        .is_none_or(|value| relation.object_id.as_str() == value)
            })
            .map(graphql_relation)
            .collect())
    }

    async fn object_relations(
        context: &GraphqlContext,
        object_type: String,
        object_id: String,
    ) -> FieldResult<Vec<GraphqlAccessRelation>> {
        graphql_backend(context)
            .object_relations(&object_type, &object_id)
            .await
            .map(|relations| relations.into_iter().map(graphql_relation).collect())
            .map_err(graphql_error)
    }

    async fn folder_relations(
        context: &GraphqlContext,
        keys: Vec<String>,
    ) -> FieldResult<Vec<GraphqlAccessRelation>> {
        graphql_backend(context)
            .folder_relations(&keys)
            .await
            .map(|relations| relations.into_iter().map(graphql_relation).collect())
            .map_err(graphql_error)
    }

    async fn inherited_relations(
        context: &GraphqlContext,
        object_type: String,
        object_id: String,
    ) -> FieldResult<Vec<GraphqlAccessRelation>> {
        graphql_backend(context)
            .inherited_relations(&object_type, &object_id)
            .await
            .map(|relations| relations.into_iter().map(graphql_relation).collect())
            .map_err(graphql_error)
    }

    async fn user_activity(
        context: &GraphqlContext,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlUserActivityPage> {
        let user_id = UserId::parse(&user_id).map_err(|_| graphql_message("Invalid user id"))?;
        let page = graphql_backend(context)
            .user_activity(UserPageQuery {
                user_id,
                before,
                limit: Some(graphql_limit(limit.unwrap_or(20))),
            })
            .await
            .map_err(graphql_error)?;
        Ok(GraphqlUserActivityPage {
            items: page
                .items
                .into_iter()
                .map(|entry| GraphqlUserActivityEntry {
                    document: graphql_document(entry.document),
                    last_activity_at: entry.last_activity_at,
                    // GraphQL `Int` is 32 bits; a larger count reads as the maximum.
                    activity_count: i32::try_from(entry.activity_count.max(0)).unwrap_or(i32::MAX),
                })
                .collect(),
            next_cursor: page.next_cursor,
        })
    }

    async fn user_documents(
        context: &GraphqlContext,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlDocumentPage> {
        let user_id = UserId::parse(&user_id).map_err(|_| graphql_message("Invalid user id"))?;
        let page = graphql_backend(context)
            .user_documents(UserPageQuery {
                user_id,
                before,
                limit: Some(graphql_limit(limit.unwrap_or(20))),
            })
            .await
            .map_err(graphql_error)?;
        Ok(graphql_page(page))
    }

    /// The documents that tag the member and that the caller may read,
    /// most recently tagged first (`FR-PROFILE-005`).
    async fn user_mentions(
        context: &GraphqlContext,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlUserMentionPage> {
        let user_id = UserId::parse(&user_id).map_err(|_| graphql_message("Invalid user id"))?;
        let page = graphql_backend(context)
            .user_mentions(UserPageQuery {
                user_id,
                before,
                limit: Some(graphql_limit(limit.unwrap_or(20))),
            })
            .await
            .map_err(graphql_error)?;
        Ok(GraphqlUserMentionPage {
            items: page
                .items
                .into_iter()
                .map(|entry| GraphqlUserMentionEntry {
                    document: graphql_document(entry.document),
                    mentioned_at: entry.mentioned_at,
                })
                .collect(),
            next_cursor: page.next_cursor,
        })
    }

    /// The documents where the member has an active comment and that the
    /// caller may read, most recently commented first (`FR-PROFILE-007`).
    async fn user_comments(
        context: &GraphqlContext,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlUserCommentPage> {
        let user_id = UserId::parse(&user_id).map_err(|_| graphql_message("Invalid user id"))?;
        let page = graphql_backend(context)
            .user_comments(UserPageQuery {
                user_id,
                before,
                limit: Some(graphql_limit(limit.unwrap_or(20))),
            })
            .await
            .map_err(graphql_error)?;
        Ok(GraphqlUserCommentPage {
            items: page
                .items
                .into_iter()
                .map(|entry| GraphqlUserCommentEntry {
                    document: graphql_document(entry.document),
                    commented_at: entry.commented_at,
                })
                .collect(),
            next_cursor: page.next_cursor,
        })
    }

    /// The signed-in member's own stored uploaded blobs, newest first, with
    /// optional kind filter, substring search, and keyset cursor
    /// (`FR-BLOB-050`–`054`, DR-0110).
    async fn uploaded_blobs(
        context: &GraphqlContext,
        q: Option<String>,
        kind: Option<String>,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlUploadedBlobPage> {
        let page = graphql_backend(context)
            .uploaded_blobs(UploadedBlobsQuery {
                q,
                kind,
                before,
                limit: Some(clamp_blob_limit(limit)),
            })
            .await
            .map_err(graphql_error)?;
        Ok(GraphqlUploadedBlobPage {
            items: page
                .items
                .into_iter()
                .map(|blob| GraphqlUploadedBlob {
                    id: blob.id.to_string(),
                    name: blob.name,
                    media_type: blob.media_type,
                    size: i32::try_from(blob.size).unwrap_or(i32::MAX),
                    sha256: blob.sha256,
                    created_at: blob.created_at,
                })
                .collect(),
            next_cursor: page.next_cursor,
        })
    }

    async fn document_activity(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<GraphqlDocumentActivity> {
        let document_id = graphql_document_id(&id)?;
        let summary = match super::access::document_with_access(
            &context.state,
            &context.principal,
            document_id,
        )
        .await
        {
            Ok(Some((summary, access))) if access.can_read() => summary,
            Ok(Some(_) | None) => return Err(graphql_not_found()),
            Err(error) => return Err(graphql_repository_error(error)),
        };
        let activity = context
            .state
            .dependencies
            .document_repository
            .get_document_activity(document_id)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let person = |person: Option<ActivityPerson>| {
            person.map(|person| GraphqlActivityPerson {
                id: person.id,
                username: person.username,
            })
        };
        let (author, last_editor, deleted_by) = tokio::join!(
            resolve_activity_person(&context.state, activity.author_id),
            resolve_activity_person(&context.state, activity.last_editor_id),
            resolve_activity_person(&context.state, summary.deleted_by),
        );
        Ok(GraphqlDocumentActivity {
            author: person(author),
            author_at: activity.author_at.map(|value| value.to_rfc3339()),
            last_editor: person(last_editor),
            last_editor_at: activity.last_editor_at.map(|value| value.to_rfc3339()),
            deleted_by: person(deleted_by),
            deleted_at: summary.deleted_at.map(|value| value.to_rfc3339()),
        })
    }

    async fn document_events(
        context: &GraphqlContext,
        id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlDocumentEventPage> {
        let document_id = graphql_document_id(&id)?;
        match document_access_by_id(&context.state, &context.principal, document_id).await {
            Ok(Some(access)) if access.can_read() => {}
            Ok(Some(_) | None) => return Err(graphql_not_found()),
            Err(error) => return Err(graphql_repository_error(error)),
        }
        let before = before
            .as_deref()
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|_| graphql_message("Invalid event cursor"))?;
        let limit = page_size(limit.map(graphql_limit));
        let mut events = context
            .state
            .dependencies
            .document_repository
            .list_updates(document_id, before, i64::from(limit) + 1)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let has_more = events.len() > limit as usize;
        events.truncate(limit as usize);
        let next_cursor = has_more
            .then(|| events.last().map(|event| event.id.to_string()))
            .flatten();
        Ok(GraphqlDocumentEventPage {
            items: events
                .into_iter()
                .map(|event| GraphqlDocumentEvent {
                    id: event.id.to_string(),
                    actor_id: event.actor_id.to_string(),
                    created_at: event.created_at.to_rfc3339(),
                    update_base64: BASE64.encode(event.update),
                })
                .collect(),
            next_cursor,
        })
    }
}

fn graphql_json_object(json: &str) -> FieldResult<Value> {
    let value: Value = serde_json::from_str(json)
        .map_err(|error| graphql_message(format!("Invalid properties JSON: {error}")))?;
    if !value.is_object() {
        return Err(graphql_message("Properties must be a JSON object"));
    }
    Ok(value)
}

fn graphql_document_id(id: &str) -> FieldResult<DocumentId> {
    DocumentId::parse(id).map_err(|_| graphql_message("Invalid document id"))
}

pub(super) struct GraphqlMutation;

#[derive(juniper::GraphQLInputObject)]
struct RelationChangeInput {
    subject_id: String,
    object_type: String,
    object_id: String,
    /// Omitted or empty removes the grant.
    relation: Option<String>,
}

/// One document to create or clone in `applyDocumentBatch`.
#[derive(juniper::GraphQLInputObject)]
#[graphql(name = "DocumentBatchOperation")]
struct DocumentBatchOperationInput {
    /// Client-chosen `UUIDv7` of the new document.
    id: String,
    /// Clone this document; omitted creates an empty one.
    source_id: Option<String>,
    properties_json: String,
    /// CRDT update applied to the new document as the caller, standard base64.
    update_base64: Option<String>,
}

#[graphql_object]
impl GraphqlMutation {
    async fn create_document(
        context: &GraphqlContext,
        properties_json: String,
        id: Option<String>,
    ) -> FieldResult<GraphqlDocument> {
        let properties = graphql_json_object(&properties_json)?;
        let requested = id.as_deref().map(graphql_document_id).transpose()?;
        create_document_with_id_service(&context.state, &context.principal, properties, requested)
            .await
            .map(graphql_summary_document)
            .map_err(graphql_service_error)
    }

    async fn clone_document(
        context: &GraphqlContext,
        source_id: String,
        properties_json: String,
        id: Option<String>,
    ) -> FieldResult<GraphqlDocument> {
        let source = graphql_document_id(&source_id)?;
        let properties = graphql_json_object(&properties_json)?;
        let requested = id.as_deref().map(graphql_document_id).transpose()?;
        clone_document_with_id_service(
            &context.state,
            &context.principal,
            source,
            properties,
            requested,
        )
        .await
        .map(graphql_summary_document)
        .map_err(graphql_service_error)
    }

    /// Creates and clones documents as one all-or-nothing unit, in order.
    async fn apply_document_batch(
        context: &GraphqlContext,
        operations: Vec<DocumentBatchOperationInput>,
    ) -> FieldResult<Vec<GraphqlDocument>> {
        // Refuse an oversized batch before parsing every operation in it.
        validate_document_batch_size(operations.len()).map_err(graphql_service_error)?;
        let operations = operations
            .into_iter()
            .map(|operation| {
                Ok(DocumentBatchOperation {
                    id: graphql_document_id(&operation.id)?,
                    source_id: operation
                        .source_id
                        .as_deref()
                        .map(graphql_document_id)
                        .transpose()?,
                    properties: graphql_json_object(&operation.properties_json)?,
                    update: operation
                        .update_base64
                        .as_deref()
                        .map(|update| BASE64.decode(update))
                        .transpose()
                        .map_err(|_| graphql_message("Invalid update: not valid base64"))?,
                })
            })
            .collect::<FieldResult<Vec<_>>>()?;
        apply_document_batch_service(&context.state, &context.principal, operations)
            .await
            .map(|documents| {
                documents
                    .into_iter()
                    .map(graphql_summary_document)
                    .collect()
            })
            .map_err(graphql_service_error)
    }

    async fn update_document_properties(
        context: &GraphqlContext,
        id: String,
        properties_json: String,
    ) -> FieldResult<GraphqlDocument> {
        let document_id = graphql_document_id(&id)?;
        let properties = graphql_json_object(&properties_json)?;
        update_document_properties_service(
            &context.state,
            &context.principal,
            document_id,
            properties,
        )
        .await
        .map(graphql_summary_document)
        .map_err(graphql_service_error)
    }

    async fn delete_document(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        let document_id = graphql_document_id(&id)?;
        delete_document_service(&context.state, &context.principal, document_id)
            .await
            .map_err(graphql_service_error)
    }

    async fn restore_document(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<GraphqlDocument> {
        let document_id = graphql_document_id(&id)?;
        restore_document_service(&context.state, &context.principal, document_id)
            .await
            .map(graphql_summary_document)
            .map_err(graphql_service_error)
    }

    async fn set_relation(
        context: &GraphqlContext,
        subject_id: String,
        object_type: String,
        object_id: String,
        relation: String,
    ) -> FieldResult<bool> {
        let subject_id =
            SubjectId::parse(&subject_id).map_err(|_| graphql_message("Invalid user id"))?;
        graphql_backend(context)
            .set_relation(SetRelationInput {
                subject_id,
                object_type,
                object_id: object_id.into(),
                relation,
            })
            .await
            .map_err(graphql_error)?;
        Ok(true)
    }

    async fn delete_relation(
        context: &GraphqlContext,
        subject_id: String,
        object_type: String,
        object_id: String,
    ) -> FieldResult<bool> {
        let subject_id =
            SubjectId::parse(&subject_id).map_err(|_| graphql_message("Invalid user id"))?;
        graphql_backend(context)
            .delete_relation(DeleteRelationInput {
                subject_id,
                object_type,
                object_id: object_id.into(),
            })
            .await
            .map_err(graphql_error)?;
        Ok(true)
    }

    async fn apply_relation_changes(
        context: &GraphqlContext,
        changes: Vec<RelationChangeInput>,
    ) -> FieldResult<bool> {
        let backend = graphql_backend(context);
        let mut affected_subjects = Vec::new();
        let mut seen_subjects = HashSet::new();
        let mut inheritance_changed = false;
        let mut affected_documents = Vec::new();
        let mut seen_documents = HashSet::new();
        let mut outcome: FieldResult<bool> = Ok(true);
        for change in changes {
            let Ok(subject_id) = SubjectId::parse(&change.subject_id) else {
                outcome = Err(graphql_message("Invalid user id"));
                break;
            };
            let result = match change.relation.as_deref().filter(|value| !value.is_empty()) {
                Some(relation) => {
                    backend
                        .set_relation_quiet(SetRelationInput {
                            subject_id,
                            object_type: change.object_type,
                            object_id: change.object_id.into(),
                            relation: relation.to_string(),
                        })
                        .await
                }
                None => {
                    backend
                        .delete_relation_quiet(DeleteRelationInput {
                            subject_id,
                            object_type: change.object_type,
                            object_id: change.object_id.into(),
                        })
                        .await
                }
            };
            match result {
                Ok(effect) => {
                    if effect.inheritance_changed {
                        inheritance_changed = true;
                        if let Some(doc_id) = effect.affected_document
                            && seen_documents.insert(doc_id)
                        {
                            affected_documents.push(doc_id);
                        }
                    }
                    for subject in effect.subjects {
                        if seen_subjects.insert(subject.clone()) {
                            affected_subjects.push(subject);
                        }
                    }
                }
                Err(error) => {
                    outcome = Err(graphql_error(error));
                    break;
                }
            }
        }
        // Coalesce broadcasts: when any edit toggled `inherit`, one
        // `publish_inheritance_change` refreshes every active session and
        // revalidates affected document subscriptions; otherwise publish once
        // per unique affected subject.
        if inheritance_changed {
            if let Err(error) =
                super::events::publish_inheritance_change(&context.state, &affected_documents)
                    .await
                    .map_err(|error| graphql_message(error.into_client_message()))
                && outcome.is_ok()
            {
                outcome = Err(error);
            }
        } else {
            for subject in affected_subjects {
                if let Err(error) =
                    super::events::publish_subject_relations(&context.state, &subject)
                        .await
                        .map_err(|error| graphql_message(error.into_client_message()))
                    && outcome.is_ok()
                {
                    outcome = Err(error);
                }
            }
        }
        outcome
    }
}

type GraphqlSchema = RootNode<GraphqlQuery, GraphqlMutation, EmptySubscription<GraphqlContext>>;

/// The schema holds no state, so one instance serves every request.
fn graphql_schema() -> &'static GraphqlSchema {
    static SCHEMA: LazyLock<GraphqlSchema> = LazyLock::new(|| {
        GraphqlSchema::new(GraphqlQuery, GraphqlMutation, EmptySubscription::new())
    });
    &SCHEMA
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GraphqlRequest {
    pub(super) query: String,
    pub(super) variables: Option<Value>,
    #[serde(alias = "operation_name")]
    pub(super) operation_name: Option<String>,
}

/// Extracts a low-cardinality GraphQL operation name for tracing spans without
/// reading variable values or string literals (`NFR-OBS-005`).
fn graphql_operation_name(operation_name: Option<&str>, query: &str) -> String {
    if let Some(name) = operation_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        return name.chars().take(128).collect();
    }
    let trimmed = skip_graphql_trivia(query);
    for keyword in ["query", "mutation", "subscription"] {
        if let Some(after) = trimmed.strip_prefix(keyword)
            && after
                .chars()
                .next()
                .is_some_and(|ch| !is_graphql_name_cont(ch))
        {
            let rest = skip_graphql_trivia(after);
            if let Some(name) = leading_graphql_name(rest) {
                return name.chars().take(128).collect();
            }
            if let Some(field) = first_selection_name(rest) {
                return field.chars().take(128).collect();
            }
            return keyword.to_string();
        }
    }
    first_selection_name(trimmed).map_or_else(
        || "anonymous".to_string(),
        |name| name.chars().take(128).collect(),
    )
}

fn skip_graphql_trivia(mut input: &str) -> &str {
    loop {
        input = input.trim_start_matches(|ch: char| ch.is_whitespace() || ch == ',');
        if let Some(after_hash) = input.strip_prefix('#') {
            match after_hash.find('\n') {
                Some(idx) => input = &after_hash[idx + 1..],
                None => return "",
            }
        } else {
            return input;
        }
    }
}

fn is_graphql_name_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_'
}

fn is_graphql_name_cont(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

fn leading_graphql_name(input: &str) -> Option<&str> {
    let mut chars = input.char_indices();
    let (_, first) = chars.next()?;
    if !is_graphql_name_start(first) {
        return None;
    }
    let end = chars
        .find(|(_, ch)| !is_graphql_name_cont(*ch))
        .map_or(input.len(), |(idx, _)| idx);
    Some(&input[..end])
}

fn first_selection_name(input: &str) -> Option<&str> {
    let open = input.find('{')?;
    let body = skip_graphql_trivia(&input[open + 1..]);
    let first = leading_graphql_name(body)?;
    let after = skip_graphql_trivia(&body[first.len()..]);
    // If an alias (`alias: field`) is present, report the canonical field name.
    if let Some(rest) = after.strip_prefix(':') {
        let target = skip_graphql_trivia(rest);
        return leading_graphql_name(target).or(Some(first));
    }
    Some(first)
}

#[tracing::instrument(
    name = "graphql.request",
    skip_all,
    fields(
        graphql.operation.name = tracing::field::Empty,
        graphql.errors.count = tracing::field::Empty,
    )
)]
pub(super) async fn execute_graphql(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(request): Json<GraphqlRequest>,
) -> Response {
    let span = tracing::Span::current();
    let operation_name = graphql_operation_name(request.operation_name.as_deref(), &request.query);
    span.record("graphql.operation.name", operation_name.as_str());

    let principal = AccessPrincipal::from_extension(user.as_ref()).with_relations_memo();
    let user = user.map(|Extension(user)| user);
    let context = GraphqlContext {
        state,
        principal,
        user,
    };
    let variables: Variables = match request.variables {
        Some(value) => match serde_json::from_value(value) {
            Ok(variables) => variables,
            Err(error) => {
                span.record("graphql.errors.count", 1_u64);
                return (
                    StatusCode::BAD_REQUEST,
                    format!("Invalid variables: {error}"),
                )
                    .into_response();
            }
        },
        None => Variables::new(),
    };
    match juniper::execute(
        &request.query,
        request.operation_name.as_deref(),
        graphql_schema(),
        &variables,
        &context,
    )
    .await
    {
        Ok((data, errors)) => {
            let error_json: Vec<Value> = errors
                .iter()
                .map(|error| graphql_error_json(error.error()))
                .collect();
            span.record("graphql.errors.count", errors.len() as u64);
            let has_internal = error_json
                .iter()
                .any(|entry| entry["extensions"]["code"].as_str() == Some("INTERNAL"));
            if has_internal {
                span.set_status(OtelStatus::error("GraphQL internal error"));
            }
            Json(serde_json::json!({
                "data": data,
                "errors": error_json,
            }))
            .into_response()
        }
        Err(error) => {
            span.record("graphql.errors.count", 1_u64);
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "data": null,
                    "errors": [{ "message": error.to_string() }]
                })),
            )
                .into_response()
        }
    }
}

/// One error of a response: its message, and the `extensions` (with its
/// `code`, DR-0051) when the error has any.
fn graphql_error_json(error: &juniper::FieldError) -> Value {
    let extensions = serde_json::to_value(error.extensions()).unwrap_or(Value::Null);
    if extensions.is_object() {
        serde_json::json!({ "message": error.message(), "extensions": extensions })
    } else {
        serde_json::json!({ "message": error.message() })
    }
}

/// A GraphQL `limit` argument as a row count: at least 1, at most 1000.
fn graphql_limit(requested: i32) -> u32 {
    u32::try_from(requested.clamp(1, 1000)).unwrap_or(1)
}

#[cfg(test)]
mod error_code_tests {
    use super::{
        GraphqlErrorCode, ServiceError, WorkspaceError, graphql_error, graphql_error_json,
        graphql_message, graphql_repository_error, graphql_service_error,
    };
    use crate::ports::repository::RepositoryError;

    /// The code as a client reads it from the response.
    fn code_of(error: &juniper::FieldError) -> Option<String> {
        graphql_error_json(error)["extensions"]["code"]
            .as_str()
            .map(ToString::to_string)
    }

    // FR-SYNC-038: a server that failed to store a request says so in a
    // code, not only in a message the client would have to recognise.
    #[test]
    fn a_backend_failure_carries_the_internal_code() {
        let error = graphql_service_error(ServiceError::Backend);
        assert_eq!(error.message(), "Internal error");
        assert_eq!(code_of(&error).as_deref(), Some("INTERNAL"));

        let error = graphql_error(WorkspaceError::Backend {
            message: "Internal server error".to_string(),
        });
        assert_eq!(code_of(&error).as_deref(), Some("INTERNAL"));

        let error =
            graphql_repository_error(RepositoryError::storage("Failed to store")("disk full"));
        assert_eq!(error.message(), "Internal server error");
        assert_eq!(code_of(&error).as_deref(), Some("INTERNAL"));
    }

    // FR-SYNC-038: a refusal is told apart from a failure.
    #[test]
    fn a_refusal_carries_a_code_of_its_kind() {
        for (error, code) in [
            (
                graphql_service_error(ServiceError::Forbidden),
                GraphqlErrorCode::Forbidden,
            ),
            (
                graphql_service_error(ServiceError::NotFound),
                GraphqlErrorCode::NotFound,
            ),
            (
                graphql_service_error(ServiceError::BadRequest("Invalid".to_string())),
                GraphqlErrorCode::BadRequest,
            ),
            (
                graphql_error(WorkspaceError::Unauthorized),
                GraphqlErrorCode::Forbidden,
            ),
            (
                graphql_error(WorkspaceError::NotFound),
                GraphqlErrorCode::NotFound,
            ),
            (
                graphql_repository_error(RepositoryError::DocumentTrashed),
                GraphqlErrorCode::BadRequest,
            ),
            // FR-COLLAB-021
            (
                graphql_repository_error(RepositoryError::MissingPredecessors),
                GraphqlErrorCode::BadRequest,
            ),
            (
                graphql_message("Invalid user id"),
                GraphqlErrorCode::BadRequest,
            ),
        ] {
            assert_eq!(code_of(&error).as_deref(), Some(code.as_str()));
        }
    }

    // NFR-OBS-005
    #[test]
    fn graphql_operation_name_is_extracted_without_variables() {
        use super::graphql_operation_name;

        assert_eq!(
            graphql_operation_name(Some("LoadWorkspace"), "query Ignored { me { id } }"),
            "LoadWorkspace"
        );
        assert_eq!(
            graphql_operation_name(
                None,
                "mutation UpdateDoc($secret: String!) { updateDocument(title: \"s3cr3t\") { id } }"
            ),
            "UpdateDoc"
        );
        assert_eq!(
            graphql_operation_name(
                None,
                "# leading comment\nquery { documents(limit: 10) { id } }"
            ),
            "documents"
        );
        assert_eq!(graphql_operation_name(None, "{ current: me { id } }"), "me");
        assert_eq!(graphql_operation_name(None, "   "), "anonymous");
    }
}
