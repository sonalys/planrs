use super::access::{
    AccessPrincipal, can_manage_workspace, document_access_by_id,
    document_access_contexts_with_relations, document_with_access, effective_access,
    effective_relations,
};
use super::automations::document_automations_for_principal;
use super::blobs::{BlobReferenceError, add_blob_reference_for_principal, from_another_origin};
use super::error::{ApiErrorCode, ApiOpError, ServiceError, api_error_response, client_message};
use super::events::{
    NotificationEvent, publish_document_access_change, publish_document_reset,
    publish_notification_event,
};
use super::groups::{create_group_op, delete_group_op};
use super::invitations::{
    CreatedInvitationResult, archive_invitation_op, create_invitation_op, list_invitations_op,
    revoke_invitation_op,
};
use super::link_previews::{LinkPreviewImageResult, LinkPreviewResult, preview_link_op};
use super::plugins::{
    admin_plugin_logs_op, admin_plugin_store_op, admin_plugins_op, clear_plugin_storage_op,
    inspect_plugin_op, inspect_plugin_update_op, install_plugin_op, plugin_error, remove_plugin_op,
    restart_plugin_background_op, update_plugin_op, upgrade_plugin_op,
};
use super::repositories::{
    add_repository_op, admin_repositories_op, admin_repositories_status_op, remove_repository_op,
};
use super::router::AppState;
use super::session::{AuthenticatedUser, AuthenticatedUserProfile, SessionHash};
use super::themes::{
    admin_theme_store_op, admin_themes_op, inspect_theme_op, inspect_theme_update_op,
    install_theme_op, remove_theme_op, theme_error, update_theme_op, upgrade_theme_op,
};
use super::users::{create_user_op, delete_user_op, update_user_op};
use super::ws_session::publish_outcome;
use crate::{
    ports::repository::{
        AutomationSchedule, DocumentCommand, DocumentId, DocumentSnapshotSummary, DocumentSummary,
        Invitation, RepositoryError, SubjectId, UserId, UserProfile, UserSummary,
    },
    services::{
        documents::{
            DocumentBatchOperation, apply_document_batch_service, create_document_with_id_service,
            delete_document_service, ensure_user_profile_document_service,
            get_user_profile_document_service, restore_document_service,
            update_document_properties_service, validate_document_batch_size,
        },
        property_schemas::{
            get_folder_property_schema_service, list_folder_property_schemas_service,
            set_folder_property_schema_service,
        },
        seed::WORKSPACE_FOLDER,
        themes::{UpdateAppearanceRequest, UserAppearanceView},
        workspace::{ActivityPerson, RelationChangeBatchItem, ServerWorkspaceBackend, page_size},
    },
};
use axum::{
    Json,
    extract::{Extension, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use juniper::{EmptySubscription, FieldResult, GraphQLObject, RootNode, Variables, graphql_object};
use opentelemetry::trace::Status as OtelStatus;
use planrs_api::graphql::{
    AccessRelation as GraphqlAccessRelation, ActivityPerson as GraphqlActivityPerson,
    DirectoryUser as GraphqlDirectoryUser, Document as GraphqlDocument,
    DocumentActivity as GraphqlDocumentActivity,
    DocumentAutomationStatus as GraphqlDocumentAutomationStatus,
    DocumentPage as GraphqlDocumentPage, DocumentSearchHit as GraphqlDocumentSearchHit,
    FolderPropertySchema as GraphqlFolderPropertySchema, GroupSummary as GraphqlGroupSummary,
    PluginCatalog as GraphqlPluginCatalog,
    ResolvedFolderPropertySchema as GraphqlResolvedFolderPropertySchema,
    ThemeCatalog as GraphqlThemeCatalog, UploadedBlob as GraphqlUploadedBlob,
    UploadedBlobPage as GraphqlUploadedBlobPage, UserActivityEntry as GraphqlUserActivityEntry,
    UserActivityPage as GraphqlUserActivityPage, UserAppearance as GraphqlUserAppearance,
    UserFavorite as GraphqlUserFavorite, UserFavoriteInput as GraphqlUserFavoriteInput,
    UserViewPreference as GraphqlUserViewPreference,
    UserViewPreferenceInput as GraphqlUserViewPreferenceInput,
};
use planrs_api::{
    AccessRelation as ApiAccessRelation, CollectionFilterGroup, DeleteRelationInput,
    DocumentFilter, DocumentGroupBy, DocumentQuery, DocumentSearchQuery, DocumentSortBy,
    DocumentSummary as ApiDocumentSummary, DocumentsQuery, Page as ApiPage, SetRelationInput,
    SortDirection, UploadedBlobsQuery, UserFavoriteRecord, UserPageQuery, UserViewPreferenceRecord,
    WorkspaceBackend, WorkspaceError, clamp_blob_limit, clamp_document_search_limit,
    clamp_query_limit, validate_favorites,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, LazyLock},
};
use tracing_opentelemetry::OpenTelemetrySpanExt as _;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GraphqlErrorCode {
    BadRequest,
    Forbidden,
    NotFound,
    Conflict,
    UnprocessableEntity,
    PluginsOff,
    Internal,
}

impl GraphqlErrorCode {
    const fn as_str(self) -> &'static str {
        match self {
            Self::BadRequest => "BAD_REQUEST",
            Self::Forbidden => "FORBIDDEN",
            Self::NotFound => "NOT_FOUND",
            Self::Conflict => "CONFLICT",
            Self::UnprocessableEntity => "UNPROCESSABLE_ENTITY",
            Self::PluginsOff => "PLUGINS_OFF",
            Self::Internal => "INTERNAL",
        }
    }
}

fn graphql_problems_error(
    message: String,
    code: GraphqlErrorCode,
    problems: Vec<(String, String)>,
) -> juniper::FieldError {
    let problem_values = problems
        .into_iter()
        .map(|(field, message)| {
            let mut entry = juniper::Object::with_capacity(2);
            entry.add_field("field", juniper::Value::scalar(field));
            entry.add_field("message", juniper::Value::scalar(message));
            juniper::Value::Object(entry)
        })
        .collect::<Vec<_>>();
    let mut extensions = juniper::Object::with_capacity(3);
    extensions.add_field("code", juniper::Value::scalar(code.as_str().to_string()));
    extensions.add_field("planrs_error", juniper::Value::scalar(true));
    extensions.add_field("problems", juniper::Value::List(problem_values));
    juniper::FieldError::new(message, juniper::Value::Object(extensions))
}

fn graphql_op_error(error: ApiOpError) -> juniper::FieldError {
    match error {
        ApiOpError::BadRequest(message) => {
            graphql_field_error(message, GraphqlErrorCode::BadRequest)
        }
        ApiOpError::Forbidden(message) => graphql_field_error(message, GraphqlErrorCode::Forbidden),
        ApiOpError::NotFound(message) => graphql_field_error(message, GraphqlErrorCode::NotFound),
        ApiOpError::Conflict(message) => graphql_field_error(message, GraphqlErrorCode::Conflict),
        ApiOpError::UnprocessableEntity(message) => {
            graphql_field_error(message, GraphqlErrorCode::UnprocessableEntity)
        }
        ApiOpError::PluginsOff => graphql_field_error(
            "Plugins are turned off on this server.",
            GraphqlErrorCode::PluginsOff,
        ),
        ApiOpError::Problems { message, problems } => {
            graphql_problems_error(message, GraphqlErrorCode::UnprocessableEntity, problems)
        }
        ApiOpError::Internal(message) => graphql_field_error(message, GraphqlErrorCode::Internal),
    }
}

fn graphql_field_error(
    message: impl std::fmt::Display,
    code: GraphqlErrorCode,
) -> juniper::FieldError {
    let mut extensions = juniper::Object::with_capacity(2);
    extensions.add_field("code", juniper::Value::scalar(code.as_str().to_string()));
    extensions.add_field("planrs_error", juniper::Value::scalar(true));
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

fn graphql_appearance(view: UserAppearanceView) -> GraphqlUserAppearance {
    GraphqlUserAppearance {
        theme_selection: view.theme_selection.as_str().to_string(),
        theme_installation_id: view.theme_installation_id.map(|id| id.to_string()),
        theme_options_json: serde_json::to_string(&view.theme_options)
            .unwrap_or_else(|_| "{}".to_string()),
        custom_theme_json: view
            .custom_theme
            .and_then(|manifest| serde_json::to_string(&manifest).ok()),
    }
}

fn format_utc(value: chrono::DateTime<chrono::Utc>) -> String {
    value.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)
}

fn graphql_automation_status(schedule: AutomationSchedule) -> GraphqlDocumentAutomationStatus {
    GraphqlDocumentAutomationStatus {
        automation: schedule.automation,
        every_minutes: schedule
            .every_minutes
            .map(|value| i32::try_from(value).unwrap_or(i32::MAX)),
        next_run_at: schedule.next_run_at.map(format_utc),
        schedule_error: schedule.schedule_error,
        anchor_at: schedule.anchor_at.map(format_utc),
        last_run_at: schedule.last_run_at.map(format_utc),
        last_result_json: schedule
            .last_result
            .and_then(|value| serde_json::to_string(&value).ok()),
        plugin_triggers: schedule.plugin_triggers,
    }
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
struct GraphqlDocumentSnapshotHistorySummary {
    id: String,
    event_id: String,
    actor_id: Option<String>,
    created_at: String,
    size_bytes: i32,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentSnapshotHistoryPage {
    items: Vec<GraphqlDocumentSnapshotHistorySummary>,
    next_cursor: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentSnapshotHistory {
    id: String,
    event_id: String,
    actor_id: Option<String>,
    created_at: String,
    snapshot_base64: String,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentSnapshotSummary {
    id: String,
    counter: i32,
    actor: Option<GraphqlActivityPerson>,
    created_at: String,
    size_bytes: i32,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentSnapshotPage {
    items: Vec<GraphqlDocumentSnapshotSummary>,
    next_cursor: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentSnapshot {
    id: String,
    counter: i32,
    actor: Option<GraphqlActivityPerson>,
    created_at: String,
    size_bytes: i32,
    snapshot_base64: String,
}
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

#[derive(GraphQLObject)]
struct GraphqlUserNotification {
    id: String,
    kind: String,
    title: String,
    body: String,
    actor_id: Option<String>,
    document_id: Option<String>,
    action_json: String,
    dedup_key: Option<String>,
    created_at: String,
    read_at: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlNotificationReadCursor {
    read_at: String,
    notification_id: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlNotificationPage {
    items: Vec<GraphqlUserNotification>,
    next_cursor: Option<String>,
    read_cursor: Option<GraphqlNotificationReadCursor>,
}

fn graphql_user_notification(
    record: crate::ports::repository::UserNotificationRecord,
) -> GraphqlUserNotification {
    GraphqlUserNotification {
        id: record.id,
        kind: record.kind.as_str().to_string(),
        title: record.title,
        body: record.body,
        actor_id: record.actor_id.map(|id| id.to_string()),
        document_id: record.document_id.map(|id| id.to_string()),
        action_json: serde_json::to_string(&record.action).unwrap_or_else(|_| "{}".to_string()),
        dedup_key: record.dedup_key,
        created_at: record.created_at,
        read_at: record.read_at,
    }
}

fn graphql_notification_read_cursor(
    cursor: crate::ports::repository::NotificationReadCursor,
) -> GraphqlNotificationReadCursor {
    GraphqlNotificationReadCursor {
        read_at: cursor.read_at,
        notification_id: cursor.notification_id,
    }
}
#[derive(GraphQLObject)]
struct GraphqlUserInfo {
    id: String,
    username: String,
    groups: Vec<String>,
    first_name: Option<String>,
    last_name: Option<String>,
    avatar_url: Option<String>,
    oidc_managed: bool,
}

#[derive(GraphQLObject)]
struct GraphqlInvitation {
    id: String,
    groups: Vec<String>,
    username: Option<String>,
    username_pinned: bool,
    created_by: String,
    created_at: String,
    expires_at: String,
    used_at: Option<String>,
    used_by: Option<String>,
    revoked_at: Option<String>,
    archived_at: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentSnippet {
    document_id: String,
    snippet: String,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentQueryPage {
    items: Vec<GraphqlDocument>,
    next_cursor: Option<String>,
    snippets: Vec<GraphqlDocumentSnippet>,
}

#[derive(GraphQLObject)]
struct GraphqlCreatedInvitation {
    invitation: GraphqlInvitation,
    code: String,
}

#[derive(GraphQLObject)]
struct GraphqlLinkPreviewImage {
    id: String,
    media_type: String,
    size: i32,
}

#[derive(GraphQLObject)]
struct GraphqlLinkPreview {
    url: String,
    title: String,
    description: Option<String>,
    site: String,
    image: Option<GraphqlLinkPreviewImage>,
}

fn graphql_directory_user(user: UserSummary) -> GraphqlDirectoryUser {
    GraphqlDirectoryUser {
        id: user.id.to_string(),
        username: user.username,
        groups: user.groups,
        first_name: user.profile.first_name,
        last_name: user.profile.last_name,
        avatar_url: user.profile.avatar_url,
        deleted_at: None,
    }
}

fn graphql_directory_user_record(
    record: crate::ports::repository::DirectoryUserRecord,
) -> GraphqlDirectoryUser {
    let deleted = record.deleted_at.is_some();
    GraphqlDirectoryUser {
        id: record.summary.id.to_string(),
        username: record.summary.username,
        groups: if deleted {
            Vec::new()
        } else {
            record.summary.groups
        },
        first_name: record.summary.profile.first_name,
        last_name: record.summary.profile.last_name,
        avatar_url: record.summary.profile.avatar_url,
        deleted_at: record.deleted_at.map(|value| value.to_rfc3339()),
    }
}

fn graphql_invitation(invitation: Invitation) -> GraphqlInvitation {
    GraphqlInvitation {
        id: invitation.id.to_string(),
        groups: invitation.groups,
        username: invitation.username,
        username_pinned: invitation.username_pinned,
        created_by: invitation.created_by.to_string(),
        created_at: invitation.created_at.to_rfc3339(),
        expires_at: invitation.expires_at.to_rfc3339(),
        used_at: invitation.used_at.map(|ts| ts.to_rfc3339()),
        used_by: invitation.used_by.map(|id| id.to_string()),
        revoked_at: invitation.revoked_at.map(|ts| ts.to_rfc3339()),
        archived_at: invitation.archived_at.map(|ts| ts.to_rfc3339()),
    }
}

fn graphql_created_invitation(created: CreatedInvitationResult) -> GraphqlCreatedInvitation {
    GraphqlCreatedInvitation {
        invitation: graphql_invitation(created.invitation),
        code: created.code,
    }
}

fn graphql_link_preview(preview: LinkPreviewResult) -> GraphqlLinkPreview {
    GraphqlLinkPreview {
        url: preview.url,
        title: preview.title,
        description: preview.description,
        site: preview.site,
        image: preview.image.map(
            |LinkPreviewImageResult {
                 id,
                 media_type,
                 size,
             }| {
                GraphqlLinkPreviewImage {
                    id: id.to_string(),
                    media_type,
                    size: i32::try_from(size).unwrap_or(i32::MAX),
                }
            },
        ),
    }
}

pub(super) struct GraphqlContext {
    state: Arc<AppState>,
    principal: AccessPrincipal,
    user: Option<AuthenticatedUser>,
    profile: Option<AuthenticatedUserProfile>,
    session_hash: Option<SessionHash>,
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
        WorkspaceError::Offline | WorkspaceError::Backend { .. } => GraphqlErrorCode::Internal,
    };
    graphql_field_error(error.message(), code)
}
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
        let (profile, oidc_managed) = match context.profile.as_ref() {
            Some(cached) => (cached.profile.clone(), cached.oidc_managed),
            None => context
                .state
                .dependencies
                .user_repository
                .get_user_by_id(user.user_id)
                .await
                .map_err(graphql_repository_error)?
                .map_or_else(
                    || (UserProfile::default(), false),
                    |account| (account.profile, account.oidc_managed),
                ),
        };
        Ok(Some(GraphqlUserInfo {
            id: user.user_id.to_string(),
            username: user.username.clone(),
            groups: user.groups.clone(),
            first_name: profile.first_name,
            last_name: profile.last_name,
            avatar_url: profile.avatar_url,
            oidc_managed,
        }))
    }

    async fn users(
        context: &GraphqlContext,
        include_deleted: Option<bool>,
    ) -> FieldResult<Vec<GraphqlDirectoryUser>> {
        if context.user.is_none() {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        }
        let include_deleted = include_deleted.unwrap_or(false);
        let is_admin = can_manage_workspace(&context.state, &context.principal)
            .await
            .map_err(graphql_repository_error)?;
        if include_deleted {
            if is_admin {
                let users = context
                    .state
                    .dependencies
                    .user_repository
                    .list_users_including_deleted()
                    .await
                    .map_err(graphql_repository_error)?;
                return Ok(users
                    .into_iter()
                    .map(graphql_directory_user_record)
                    .collect());
            }
            let (users, member_ids) = tokio::try_join!(
                context
                    .state
                    .dependencies
                    .user_repository
                    .list_users_including_deleted(),
                context
                    .state
                    .dependencies
                    .access_repository
                    .list_workspace_member_ids(WORKSPACE_FOLDER),
            )
            .map_err(graphql_repository_error)?;
            let member_ids: HashSet<_> = member_ids.into_iter().collect();
            return Ok(users
                .into_iter()
                .filter(|record| {
                    record
                        .summary
                        .groups
                        .iter()
                        .any(|group| group == crate::auth::ADMIN_GROUP)
                        || member_ids.contains(&record.summary.id)
                })
                .map(graphql_directory_user_record)
                .collect());
        }
        if is_admin {
            let users = context
                .state
                .dependencies
                .user_repository
                .list_users()
                .await
                .map_err(graphql_repository_error)?;
            return Ok(users.into_iter().map(graphql_directory_user).collect());
        }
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
            .map(graphql_directory_user)
            .collect())
    }
    async fn groups(context: &GraphqlContext) -> FieldResult<Vec<GraphqlGroupSummary>> {
        if context.user.is_none() {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        }
        let groups = context
            .state
            .dependencies
            .user_repository
            .list_groups()
            .await
            .map_err(graphql_repository_error)?;
        Ok(groups
            .into_iter()
            .map(|group| GraphqlGroupSummary {
                name: group.name,
                builtin: group.builtin,
            })
            .collect())
    }
    async fn theme_catalog(context: &GraphqlContext) -> FieldResult<GraphqlThemeCatalog> {
        let Some(themes) = context.state.dependencies.themes.as_ref() else {
            return Ok(GraphqlThemeCatalog {
                workspace_default_id: None,
                themes_json: "[]".to_string(),
            });
        };
        let view = themes
            .catalog(context.user.is_some())
            .await
            .map_err(|error| graphql_op_error(theme_error(error)))?;
        Ok(GraphqlThemeCatalog {
            workspace_default_id: view.workspace_default_id.map(|id| id.to_string()),
            themes_json: serde_json::to_string(&view.themes).unwrap_or_else(|_| "[]".to_string()),
        })
    }
    async fn my_appearance(context: &GraphqlContext) -> FieldResult<GraphqlUserAppearance> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let Some(themes) = context.state.dependencies.themes.as_ref() else {
            return Err(graphql_not_found());
        };
        themes
            .user_appearance(*user.user_id)
            .await
            .map(graphql_appearance)
            .map_err(|error| graphql_op_error(theme_error(error)))
    }
    async fn plugin_catalog(context: &GraphqlContext) -> FieldResult<GraphqlPluginCatalog> {
        if context.user.is_none() {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        }
        let Some(plugins) = context.state.dependencies.plugins.as_ref() else {
            return Ok(GraphqlPluginCatalog {
                plugins_json: "[]".to_string(),
            });
        };
        let catalog = plugins
            .catalog_from_db()
            .await
            .map_err(|error| graphql_op_error(plugin_error(error)))?;
        Ok(GraphqlPluginCatalog {
            plugins_json: serde_json::to_string(&catalog.plugins)
                .unwrap_or_else(|_| "[]".to_string()),
        })
    }
    async fn document_automations(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<Vec<GraphqlDocumentAutomationStatus>> {
        let document_id = graphql_document_id(&id)?;
        document_automations_for_principal(&context.state, &context.principal, document_id)
            .await
            .map(|schedules| {
                schedules
                    .into_iter()
                    .map(graphql_automation_status)
                    .collect()
            })
            .map_err(graphql_service_error)
    }
    async fn invitations(context: &GraphqlContext) -> FieldResult<Vec<GraphqlInvitation>> {
        list_invitations_op(&context.state, context.user.as_ref())
            .await
            .map(|items| items.into_iter().map(graphql_invitation).collect())
            .map_err(graphql_op_error)
    }
    async fn admin_repositories(context: &GraphqlContext) -> FieldResult<String> {
        admin_repositories_op(&context.state, context.user.as_ref())
            .await
            .map_err(graphql_op_error)
    }
    async fn admin_repositories_status(context: &GraphqlContext) -> FieldResult<String> {
        admin_repositories_status_op(&context.state, context.user.as_ref())
            .await
            .map_err(graphql_op_error)
    }
    async fn admin_plugins(context: &GraphqlContext) -> FieldResult<String> {
        admin_plugins_op(&context.state, context.user.as_ref())
            .await
            .map_err(graphql_op_error)
    }
    async fn admin_plugin_store(context: &GraphqlContext) -> FieldResult<String> {
        admin_plugin_store_op(&context.state, context.user.as_ref())
            .await
            .map_err(graphql_op_error)
    }
    async fn admin_plugin_logs(
        context: &GraphqlContext,
        id: String,
        after: Option<String>,
        before: Option<String>,
        level: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<String> {
        admin_plugin_logs_op(
            &context.state,
            context.user.as_ref(),
            &id,
            after.as_deref(),
            before.as_deref(),
            level.as_deref(),
            limit,
        )
        .await
        .map_err(graphql_op_error)
    }
    async fn admin_themes(context: &GraphqlContext) -> FieldResult<String> {
        admin_themes_op(&context.state, context.user.as_ref())
            .await
            .map_err(graphql_op_error)
    }
    async fn admin_theme_store(context: &GraphqlContext) -> FieldResult<String> {
        admin_theme_store_op(&context.state, context.user.as_ref())
            .await
            .map_err(graphql_op_error)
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

    #[allow(clippy::too_many_arguments)]
    async fn query_documents(
        context: &GraphqlContext,
        folder: Option<String>,
        filter_rules_json: Option<String>,
        search: Option<String>,
        sort_by: Option<String>,
        sort_dir: Option<String>,
        group_by: Option<String>,
        cursor: Option<String>,
        limit: Option<i32>,
        include_snippets: Option<bool>,
    ) -> FieldResult<GraphqlDocumentQueryPage> {
        let filter = filter_rules_json
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(CollectionFilterGroup::parse_json)
            .transpose()
            .map_err(graphql_message)?;
        let sort_by = DocumentSortBy::parse(sort_by.as_deref()).map_err(graphql_message)?;
        let sort_dir =
            SortDirection::parse(sort_dir.as_deref(), sort_by).map_err(graphql_message)?;
        let group_by = DocumentGroupBy::parse(group_by.as_deref()).map_err(graphql_message)?;
        let (page, snippets) = graphql_backend(context)
            .query_documents_with_snippets(
                DocumentQuery {
                    folder,
                    filter,
                    search,
                    sort_by,
                    sort_dir,
                    group_by,
                    cursor,
                    limit: Some(clamp_query_limit(limit)),
                },
                include_snippets.unwrap_or(false),
            )
            .await
            .map_err(graphql_error)?;
        Ok(GraphqlDocumentQueryPage {
            items: page.items.into_iter().map(graphql_document).collect(),
            next_cursor: page.next_cursor,
            snippets: snippets
                .into_iter()
                .map(|(document_id, snippet)| GraphqlDocumentSnippet {
                    document_id: document_id.to_string(),
                    snippet,
                })
                .collect(),
        })
    }

    async fn search_documents(
        context: &GraphqlContext,
        query: String,
        folder: Option<String>,
        include_subfolders: Option<bool>,
        limit: Option<i32>,
    ) -> FieldResult<Vec<GraphqlDocumentSearchHit>> {
        let hits = graphql_backend(context)
            .search_documents(DocumentSearchQuery {
                query,
                folder,
                include_subfolders: include_subfolders.unwrap_or(true),
                limit: Some(clamp_document_search_limit(limit)),
            })
            .await
            .map_err(graphql_error)?;
        Ok(hits
            .into_iter()
            .map(|hit| GraphqlDocumentSearchHit {
                document: graphql_document(hit.document),
                snippet: hit.snippet,
                matched_in_title: hit.matched_in_title,
                matched_in_content: hit.matched_in_content,
                score: hit.score,
            })
            .collect())
    }

    async fn my_favorites(context: &GraphqlContext) -> FieldResult<Vec<GraphqlUserFavorite>> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let favorites = context
            .state
            .dependencies
            .user_repository
            .list_user_favorites(user.user_id)
            .await
            .map_err(graphql_repository_error)?;
        Ok(favorites
            .into_iter()
            .map(|entry| GraphqlUserFavorite {
                target_type: entry.target_type,
                target_id: entry.target_id,
                position: entry.position,
            })
            .collect())
    }

    async fn my_view_preferences(
        context: &GraphqlContext,
    ) -> FieldResult<Vec<GraphqlUserViewPreference>> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let prefs = context
            .state
            .dependencies
            .user_repository
            .list_user_view_preferences(user.user_id)
            .await
            .map_err(graphql_repository_error)?;
        Ok(prefs
            .into_iter()
            .map(|entry| GraphqlUserViewPreference {
                scope_key: entry.scope_key,
                view_mode: entry.view_mode.as_str().to_string(),
                sort_by: entry.sort_by.as_str().to_string(),
                sort_dir: entry.sort_dir.as_str().to_string(),
                group_by: entry.group_by.as_str().to_string(),
            })
            .collect())
    }

    async fn my_notifications(
        context: &GraphqlContext,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlNotificationPage> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        super::notifications::drain_pending_notifications(&context.state).await;
        let mut cursor = match before.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                Some(planrs_api::parse_notification_page_cursor(raw).map_err(graphql_message)?)
            }
            _ => None,
        };
        let page_limit = planrs_api::clamp_notifications_limit(limit);
        let (read_cursor, relations, first_batch) = tokio::try_join!(
            async {
                context
                    .state
                    .dependencies
                    .user_repository
                    .get_notification_read_cursor(user.user_id)
                    .await
                    .map_err(graphql_repository_error)
            },
            async {
                effective_relations(&context.state, &context.principal)
                    .await
                    .map_err(graphql_repository_error)
            },
            async {
                context
                    .state
                    .dependencies
                    .user_repository
                    .list_user_notifications(user.user_id, cursor, page_limit + 1)
                    .await
                    .map_err(graphql_repository_error)
            },
        )?;
        let mut prefetched = Some(first_batch);
        let mut kept: Vec<crate::ports::repository::UserNotificationRecord> =
            Vec::with_capacity(page_limit + 1);
        let mut has_more = false;
        let mut exhausted = false;
        let mut last_scanned_key: Option<(chrono::DateTime<chrono::Utc>, uuid::Uuid)> = None;
        for _ in 0..5 {
            let batch = if let Some(first) = prefetched.take() {
                first
            } else {
                context
                    .state
                    .dependencies
                    .user_repository
                    .list_user_notifications(user.user_id, cursor, page_limit + 1)
                    .await
                    .map_err(graphql_repository_error)?
            };
            if batch.is_empty() {
                exhausted = true;
                break;
            }
            let fetched_full = batch.len() > page_limit;
            let last_batch_key = batch.last().and_then(|item| {
                let ts = chrono::DateTime::parse_from_rfc3339(&item.created_at)
                    .ok()?
                    .with_timezone(&chrono::Utc);
                let id = uuid::Uuid::parse_str(&item.id).ok()?;
                Some((ts, id))
            });
            let mut doc_ids = Vec::new();
            let mut seen_docs = HashSet::new();
            for item in &batch {
                if let Some(doc_id) = item.document_id
                    && seen_docs.insert(doc_id)
                {
                    doc_ids.push(doc_id);
                }
                let crate::ports::repository::NotificationAction::Redirect {
                    document_id: ref target_str,
                    ..
                } = item.action;
                if let Ok(target_doc_id) = DocumentId::parse(target_str)
                    && seen_docs.insert(target_doc_id)
                {
                    doc_ids.push(target_doc_id);
                }
            }
            let readable_docs: HashSet<DocumentId> = if doc_ids.is_empty() {
                HashSet::new()
            } else {
                let summaries = context
                    .state
                    .dependencies
                    .document_repository
                    .get_document_summaries(&doc_ids)
                    .await
                    .map_err(graphql_repository_error)?;
                let (control, chains) = document_access_contexts_with_relations(
                    &context.state,
                    &context.principal,
                    &summaries,
                    relations.clone(),
                )
                .await
                .map_err(graphql_repository_error)?;
                summaries
                    .iter()
                    .zip(chains)
                    .filter_map(|(summary, metas)| {
                        if summary.deleted_at.is_some() {
                            return None;
                        }
                        let access = effective_access(
                            &context.principal,
                            control.document_access(&metas[0]),
                            false,
                        );
                        access.can_read().then_some(summary.id)
                    })
                    .collect()
            };
            for mut item in batch {
                if item
                    .document_id
                    .is_some_and(|doc_id| !readable_docs.contains(&doc_id))
                {
                    continue;
                }
                let crate::ports::repository::NotificationAction::Redirect {
                    document_id: ref target_str,
                    ..
                } = item.action;
                if let Ok(target_doc_id) = DocumentId::parse(target_str)
                    && Some(target_doc_id) != item.document_id
                    && !readable_docs.contains(&target_doc_id)
                {
                    if let Some(owner_doc_id) = item.document_id {
                        item.action = crate::ports::repository::NotificationAction::Redirect {
                            document_id: owner_doc_id.to_string(),
                            block_id: None,
                            property: None,
                            label: None,
                        };
                    } else {
                        continue;
                    }
                }
                if kept.len() == page_limit {
                    has_more = true;
                    break;
                }
                kept.push(item);
            }
            if has_more {
                break;
            }
            if !fetched_full {
                exhausted = true;
                break;
            }
            let Some(next_key) = last_batch_key else {
                exhausted = true;
                break;
            };
            last_scanned_key = Some(next_key);
            cursor = Some(next_key);
        }
        let next_cursor = if has_more {
            kept.last().and_then(|item| {
                let ts = chrono::DateTime::parse_from_rfc3339(&item.created_at)
                    .ok()?
                    .with_timezone(&chrono::Utc);
                let id = uuid::Uuid::parse_str(&item.id).ok()?;
                Some(planrs_api::format_notification_page_cursor(ts, id))
            })
        } else if !exhausted {
            last_scanned_key.map(|(ts, id)| planrs_api::format_notification_page_cursor(ts, id))
        } else {
            None
        };
        Ok(GraphqlNotificationPage {
            items: kept.into_iter().map(graphql_user_notification).collect(),
            next_cursor,
            read_cursor: read_cursor.map(graphql_notification_read_cursor),
        })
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

    async fn user_profile_document(
        context: &GraphqlContext,
        user_id: String,
    ) -> FieldResult<Option<GraphqlDocument>> {
        let user_id = UserId::parse(&user_id).map_err(|_| graphql_message("Invalid user id"))?;
        get_user_profile_document_service(&context.state, &context.principal, user_id)
            .await
            .map(|document| document.map(graphql_summary_document))
            .map_err(graphql_service_error)
    }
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
        let summary =
            match document_with_access(&context.state, &context.principal, document_id).await {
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
        let [author, last_editor, deleted_by] = resolve_activity_people(
            context,
            [
                activity.author_id,
                activity.last_editor_id,
                summary.deleted_by,
            ],
        )
        .await;
        Ok(GraphqlDocumentActivity {
            author: person(author),
            author_at: activity.author_at.map(|value| value.to_rfc3339()),
            last_editor: person(last_editor),
            last_editor_at: activity.last_editor_at.map(|value| value.to_rfc3339()),
            deleted_by: person(deleted_by),
            deleted_at: summary.deleted_at.map(|value| value.to_rfc3339()),
        })
    }

    async fn document_writers(context: &GraphqlContext, id: String) -> FieldResult<Vec<String>> {
        if context.user.is_none() {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        }
        let document_id = graphql_document_id(&id)?;
        match super::access::document_writers(&context.state, &context.principal, document_id).await
        {
            Ok(Some(writers)) => Ok(writers
                .into_iter()
                .map(|user_id| user_id.to_string())
                .collect()),
            Ok(None) => Err(graphql_not_found()),
            Err(error) => Err(graphql_repository_error(error)),
        }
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

    async fn document_snapshot_histories(
        context: &GraphqlContext,
        id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlDocumentSnapshotHistoryPage> {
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
            .map_err(|_| graphql_message("Invalid history cursor"))?;
        let limit = page_size(limit.map(graphql_limit));
        let mut histories = context
            .state
            .dependencies
            .document_repository
            .list_snapshot_histories(document_id, before, i64::from(limit) + 1)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let has_more = histories.len() > limit as usize;
        histories.truncate(limit as usize);
        let next_cursor = has_more
            .then(|| histories.last().map(|history| history.id.to_string()))
            .flatten();
        Ok(GraphqlDocumentSnapshotHistoryPage {
            items: histories
                .into_iter()
                .map(|history| GraphqlDocumentSnapshotHistorySummary {
                    id: history.id.to_string(),
                    event_id: history.event_id.to_string(),
                    actor_id: history.actor_id.map(|actor| actor.to_string()),
                    created_at: history.created_at.to_rfc3339(),
                    size_bytes: i32::try_from(history.size_bytes).unwrap_or(i32::MAX),
                })
                .collect(),
            next_cursor,
        })
    }

    async fn document_snapshot_history(
        context: &GraphqlContext,
        id: String,
        history_id: String,
    ) -> FieldResult<Option<GraphqlDocumentSnapshotHistory>> {
        let document_id = graphql_document_id(&id)?;
        match document_access_by_id(&context.state, &context.principal, document_id).await {
            Ok(Some(access)) if access.can_read() => {}
            Ok(Some(_) | None) => return Err(graphql_not_found()),
            Err(error) => return Err(graphql_repository_error(error)),
        }
        let history_id = history_id
            .parse::<i64>()
            .map_err(|_| graphql_message("Invalid history id"))?;
        let history = context
            .state
            .dependencies
            .document_repository
            .get_snapshot_history(document_id, history_id)
            .await
            .map_err(graphql_repository_error)?;
        Ok(history.map(|history| GraphqlDocumentSnapshotHistory {
            id: history.id.to_string(),
            event_id: history.event_id.to_string(),
            actor_id: history.actor_id.map(|actor| actor.to_string()),
            created_at: history.created_at.to_rfc3339(),
            snapshot_base64: BASE64.encode(history.snapshot),
        }))
    }

    async fn document_snapshots(
        context: &GraphqlContext,
        id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlDocumentSnapshotPage> {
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
            .map_err(|_| graphql_message("Invalid snapshot cursor"))?;
        let limit = page_size(limit.map(graphql_limit));
        let mut snapshots = context
            .state
            .dependencies
            .document_repository
            .list_document_snapshots(document_id, before, i64::from(limit) + 1)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let has_more = snapshots.len() > limit as usize;
        snapshots.truncate(limit as usize);
        let next_cursor = has_more
            .then(|| {
                snapshots
                    .last()
                    .map(|snapshot| snapshot.counter.to_string())
            })
            .flatten();
        let actors = resolve_activity_people_map(
            context,
            snapshots.iter().map(|snapshot| snapshot.actor_id),
        )
        .await;
        Ok(GraphqlDocumentSnapshotPage {
            items: snapshots
                .into_iter()
                .map(|snapshot| graphql_document_snapshot_summary(&snapshot, &actors))
                .collect(),
            next_cursor,
        })
    }

    async fn document_snapshot(
        context: &GraphqlContext,
        id: String,
        snapshot_id: String,
    ) -> FieldResult<Option<GraphqlDocumentSnapshot>> {
        let document_id = graphql_document_id(&id)?;
        match document_access_by_id(&context.state, &context.principal, document_id).await {
            Ok(Some(access)) if access.can_read() => {}
            Ok(Some(_) | None) => return Err(graphql_not_found()),
            Err(error) => return Err(graphql_repository_error(error)),
        }
        let snapshot_id = snapshot_id
            .parse::<i64>()
            .map_err(|_| graphql_message("Invalid snapshot id"))?;
        let Some(snapshot) = context
            .state
            .dependencies
            .document_repository
            .get_document_snapshot(document_id, snapshot_id)
            .await
            .map_err(graphql_repository_error)?
        else {
            return Ok(None);
        };
        let actors = resolve_activity_people_map(context, [snapshot.actor_id]).await;
        Ok(Some(GraphqlDocumentSnapshot {
            id: snapshot.id.to_string(),
            counter: i32::try_from(snapshot.counter).unwrap_or(i32::MAX),
            actor: snapshot
                .actor_id
                .and_then(|actor_id| actors.get(&actor_id))
                .map(graphql_activity_person),
            created_at: snapshot.created_at.to_rfc3339(),
            size_bytes: i32::try_from(snapshot.size_bytes).unwrap_or(i32::MAX),
            snapshot_base64: BASE64.encode(snapshot.snapshot),
        }))
    }

    async fn folder_property_schemas(
        context: &GraphqlContext,
    ) -> FieldResult<Vec<GraphqlFolderPropertySchema>> {
        let records = list_folder_property_schemas_service(&context.state, &context.principal)
            .await
            .map_err(graphql_service_error)?;
        Ok(records
            .into_iter()
            .map(graphql_folder_property_schema)
            .collect())
    }

    async fn folder_property_schema(
        context: &GraphqlContext,
        folder_key: String,
    ) -> FieldResult<GraphqlResolvedFolderPropertySchema> {
        let resolved =
            get_folder_property_schema_service(&context.state, &context.principal, &folder_key)
                .await
                .map_err(graphql_service_error)?;
        Ok(graphql_resolved_folder_property_schema(resolved))
    }
}

fn graphql_folder_property_schema(
    record: planrs_api::FolderPropertySchemaRecord,
) -> GraphqlFolderPropertySchema {
    GraphqlFolderPropertySchema {
        folder_key: record.folder_key,
        entries_json: serde_json::to_string(&record.entries).unwrap_or_else(|_| "[]".to_string()),
        version: record.version.to_string(),
        updated_at: record.updated_at,
    }
}

fn graphql_resolved_folder_property_schema(
    resolved: planrs_api::ResolvedFolderPropertySchema,
) -> GraphqlResolvedFolderPropertySchema {
    GraphqlResolvedFolderPropertySchema {
        folder_key: resolved.folder_key,
        version: resolved.version.to_string(),
        effective_version: resolved.effective_version.to_string(),
        own_entries_json: serde_json::to_string(&resolved.own_entries)
            .unwrap_or_else(|_| "[]".to_string()),
        inherited_entries_json: serde_json::to_string(&resolved.inherited_entries)
            .unwrap_or_else(|_| "[]".to_string()),
        effective_entries_json: serde_json::to_string(&resolved.effective_entries)
            .unwrap_or_else(|_| "[]".to_string()),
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
    relation: Option<String>,
}
#[derive(juniper::GraphQLInputObject)]
#[graphql(name = "DocumentBatchOperation")]
struct DocumentBatchOperationInput {
    id: String,
    properties_json: String,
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

    async fn apply_document_batch(
        context: &GraphqlContext,
        operations: Vec<DocumentBatchOperationInput>,
    ) -> FieldResult<Vec<GraphqlDocument>> {
        validate_document_batch_size(operations.len()).map_err(graphql_service_error)?;
        let operations = operations
            .into_iter()
            .map(|operation| {
                Ok(DocumentBatchOperation {
                    id: graphql_document_id(&operation.id)?,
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
        let updated = update_document_properties_service(
            &context.state,
            &context.principal,
            document_id,
            properties,
        )
        .await
        .map(graphql_summary_document)
        .map_err(graphql_service_error)?;
        context.principal.invalidate_relations();
        Ok(updated)
    }

    async fn delete_document(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        let document_id = graphql_document_id(&id)?;
        let deleted = delete_document_service(&context.state, &context.principal, document_id)
            .await
            .map_err(graphql_service_error)?;
        context.principal.invalidate_relations();
        Ok(deleted)
    }

    async fn restore_document(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<GraphqlDocument> {
        let document_id = graphql_document_id(&id)?;
        let restored = restore_document_service(&context.state, &context.principal, document_id)
            .await
            .map(graphql_summary_document)
            .map_err(graphql_service_error)?;
        context.principal.invalidate_relations();
        Ok(restored)
    }

    async fn ensure_user_profile_document(
        context: &GraphqlContext,
    ) -> FieldResult<GraphqlDocument> {
        let document = ensure_user_profile_document_service(&context.state, &context.principal)
            .await
            .map(graphql_summary_document)
            .map_err(graphql_service_error)?;
        context.principal.invalidate_relations();
        Ok(document)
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
        let has_owner_transfer = changes
            .iter()
            .any(|change| change.relation.as_deref() == Some("owner"));
        if !has_owner_transfer {
            let mut items = Vec::with_capacity(changes.len());
            for change in changes {
                let Ok(subject_id) = SubjectId::parse(&change.subject_id) else {
                    return Err(graphql_message("Invalid user id"));
                };
                let relation = change.relation.filter(|value| !value.is_empty());
                items.push(RelationChangeBatchItem {
                    subject_id,
                    object_type: change.object_type,
                    object_id: change.object_id,
                    relation,
                });
            }
            let effect = backend
                .apply_non_owner_relation_changes_batch(items)
                .await
                .map_err(graphql_error)?;
            if effect.inheritance_changed {
                super::events::publish_inheritance_change(
                    &context.state,
                    &effect.affected_documents,
                )
                .await
                .map_err(|error| graphql_message(error.into_client_message()))?;
            } else {
                for subject in effect.subjects {
                    super::events::publish_subject_relations(&context.state, &subject)
                        .await
                        .map_err(|error| graphql_message(error.into_client_message()))?;
                }
            }
            return Ok(true);
        }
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
    async fn update_my_appearance(
        context: &GraphqlContext,
        patch_json: String,
    ) -> FieldResult<GraphqlUserAppearance> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let Some(themes) = context.state.dependencies.themes.as_ref() else {
            return Err(graphql_not_found());
        };
        let request: UpdateAppearanceRequest = serde_json::from_str(&patch_json)
            .map_err(|error| graphql_message(format!("Invalid appearance patch JSON: {error}")))?;
        themes
            .update_user_appearance(*user.user_id, request)
            .await
            .map(graphql_appearance)
            .map_err(|error| graphql_op_error(theme_error(error)))
    }
    async fn add_blob_reference(
        context: &GraphqlContext,
        blob_id: String,
        document_id: String,
    ) -> FieldResult<bool> {
        if context.user.is_none() {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        }
        match add_blob_reference_for_principal(
            &context.state,
            &context.principal,
            &blob_id,
            &document_id,
        )
        .await
        {
            Ok(()) => {
                context.principal.invalidate_relations();
                Ok(true)
            }
            Err(BlobReferenceError::Conflict(message)) => {
                Err(graphql_field_error(message, GraphqlErrorCode::Conflict))
            }
            Err(BlobReferenceError::Service(error)) => Err(graphql_service_error(error)),
        }
    }
    async fn create_user(
        context: &GraphqlContext,
        username: String,
        password: String,
        groups: Option<Vec<String>>,
    ) -> FieldResult<GraphqlDirectoryUser> {
        create_user_op(
            &context.state,
            context.user.as_ref(),
            username,
            password,
            groups,
        )
        .await
        .map(graphql_directory_user)
        .map_err(graphql_op_error)
    }
    #[allow(clippy::too_many_arguments)]
    async fn update_user(
        context: &GraphqlContext,
        id: String,
        username: Option<String>,
        password: Option<String>,
        groups: Option<Vec<String>>,
        first_name: Option<String>,
        last_name: Option<String>,
        avatar_url: Option<String>,
    ) -> FieldResult<GraphqlDirectoryUser> {
        update_user_op(
            &context.state,
            context.user.as_ref(),
            context.session_hash.as_ref(),
            &id,
            username,
            password,
            groups,
            first_name,
            last_name,
            avatar_url,
        )
        .await
        .map(graphql_directory_user)
        .map_err(graphql_op_error)
    }
    async fn delete_user(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        delete_user_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn create_group(
        context: &GraphqlContext,
        name: String,
    ) -> FieldResult<GraphqlGroupSummary> {
        create_group_op(&context.state, context.user.as_ref(), name)
            .await
            .map(|group| GraphqlGroupSummary {
                name: group.name,
                builtin: group.builtin,
            })
            .map_err(graphql_op_error)
    }
    async fn delete_group(context: &GraphqlContext, name: String) -> FieldResult<bool> {
        delete_group_op(&context.state, context.user.as_ref(), name)
            .await
            .map_err(graphql_op_error)
    }
    async fn create_invitation(
        context: &GraphqlContext,
        groups: Option<Vec<String>>,
        username: Option<String>,
        pin_username: Option<bool>,
    ) -> FieldResult<GraphqlCreatedInvitation> {
        create_invitation_op(
            &context.state,
            context.user.as_ref(),
            groups,
            username,
            pin_username.unwrap_or(false),
        )
        .await
        .map(graphql_created_invitation)
        .map_err(graphql_op_error)
    }
    async fn revoke_invitation(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        revoke_invitation_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn archive_invitation(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        archive_invitation_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn preview_link(
        context: &GraphqlContext,
        document_id: String,
        url: String,
    ) -> FieldResult<GraphqlLinkPreview> {
        preview_link_op(&context.state, context.user.as_ref(), &document_id, &url)
            .await
            .map(graphql_link_preview)
            .map_err(graphql_op_error)
    }
    async fn add_repository(context: &GraphqlContext, url: String) -> FieldResult<String> {
        add_repository_op(&context.state, context.user.as_ref(), url)
            .await
            .map_err(graphql_op_error)
    }
    async fn remove_repository(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        remove_repository_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn inspect_plugin(context: &GraphqlContext, input_json: String) -> FieldResult<String> {
        inspect_plugin_op(&context.state, context.user.as_ref(), &input_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn install_plugin(context: &GraphqlContext, input_json: String) -> FieldResult<String> {
        install_plugin_op(&context.state, context.user.as_ref(), &input_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn update_plugin(
        context: &GraphqlContext,
        id: String,
        patch_json: String,
    ) -> FieldResult<String> {
        update_plugin_op(&context.state, context.user.as_ref(), &id, &patch_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn remove_plugin(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        remove_plugin_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn inspect_plugin_update(
        context: &GraphqlContext,
        id: String,
        input_json: String,
    ) -> FieldResult<String> {
        inspect_plugin_update_op(&context.state, context.user.as_ref(), &id, &input_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn upgrade_plugin(
        context: &GraphqlContext,
        id: String,
        input_json: String,
    ) -> FieldResult<String> {
        upgrade_plugin_op(&context.state, context.user.as_ref(), &id, &input_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn restart_plugin_background(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<String> {
        restart_plugin_background_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn clear_plugin_storage(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        clear_plugin_storage_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn inspect_theme(context: &GraphqlContext, input_json: String) -> FieldResult<String> {
        inspect_theme_op(&context.state, context.user.as_ref(), &input_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn install_theme(context: &GraphqlContext, input_json: String) -> FieldResult<String> {
        install_theme_op(&context.state, context.user.as_ref(), &input_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn update_theme(
        context: &GraphqlContext,
        id: String,
        patch_json: String,
    ) -> FieldResult<String> {
        update_theme_op(&context.state, context.user.as_ref(), &id, &patch_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn remove_theme(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        remove_theme_op(&context.state, context.user.as_ref(), &id)
            .await
            .map_err(graphql_op_error)
    }
    async fn inspect_theme_update(
        context: &GraphqlContext,
        id: String,
        input_json: String,
    ) -> FieldResult<String> {
        inspect_theme_update_op(&context.state, context.user.as_ref(), &id, &input_json)
            .await
            .map_err(graphql_op_error)
    }
    async fn upgrade_theme(
        context: &GraphqlContext,
        id: String,
        input_json: String,
    ) -> FieldResult<String> {
        upgrade_theme_op(&context.state, context.user.as_ref(), &id, &input_json)
            .await
            .map_err(graphql_op_error)
    }

    async fn set_my_favorites(
        context: &GraphqlContext,
        items: Vec<GraphqlUserFavoriteInput>,
    ) -> FieldResult<Vec<GraphqlUserFavorite>> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let validated: Vec<UserFavoriteRecord> = validate_favorites(
            items
                .into_iter()
                .map(|item| (item.target_type, item.target_id))
                .collect(),
        )
        .map_err(graphql_message)?;
        let saved = context
            .state
            .dependencies
            .user_repository
            .replace_user_favorites(user.user_id, &validated)
            .await
            .map_err(graphql_repository_error)?;
        Ok(saved
            .into_iter()
            .map(|entry| GraphqlUserFavorite {
                target_type: entry.target_type,
                target_id: entry.target_id,
                position: entry.position,
            })
            .collect())
    }

    async fn set_my_view_preference(
        context: &GraphqlContext,
        input: GraphqlUserViewPreferenceInput,
    ) -> FieldResult<GraphqlUserViewPreference> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let record = UserViewPreferenceRecord::validate_parts(
            &input.scope_key,
            &input.view_mode,
            &input.sort_by,
            &input.sort_dir,
            &input.group_by,
        )
        .map_err(graphql_message)?;
        let saved = context
            .state
            .dependencies
            .user_repository
            .set_user_view_preference(user.user_id, &record)
            .await
            .map_err(graphql_repository_error)?;
        Ok(GraphqlUserViewPreference {
            scope_key: saved.scope_key,
            view_mode: saved.view_mode.as_str().to_string(),
            sort_by: saved.sort_by.as_str().to_string(),
            sort_dir: saved.sort_dir.as_str().to_string(),
            group_by: saved.group_by.as_str().to_string(),
        })
    }

    async fn set_my_notification_read_cursor(
        context: &GraphqlContext,
        read_at: String,
        notification_id: Option<String>,
    ) -> FieldResult<GraphqlNotificationReadCursor> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let (parsed_read_at, parsed_id) =
            planrs_api::validate_read_cursor_input(&read_at, notification_id.as_deref())
                .map_err(graphql_message)?;
        let now = chrono::Utc::now();
        if parsed_read_at > now + chrono::Duration::minutes(5) {
            return Err(graphql_message("readAt must not be in the future"));
        }
        let effective_read_at = parsed_read_at.min(now);
        let effective_id = if effective_read_at < parsed_read_at {
            None
        } else {
            parsed_id
        };
        let saved = context
            .state
            .dependencies
            .user_repository
            .advance_notification_read_cursor(
                user.user_id,
                effective_read_at,
                effective_id.as_deref(),
            )
            .await
            .map_err(graphql_repository_error)?;
        publish_notification_event(
            &context.state,
            user.user_id,
            NotificationEvent::CursorUpdated(saved.clone()),
        );
        Ok(graphql_notification_read_cursor(saved))
    }

    async fn mark_my_notification_read(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<Option<GraphqlUserNotification>> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let parsed_id = uuid::Uuid::parse_str(id.trim())
            .map_err(|_| graphql_message("Invalid notification id"))?;
        let updated = context
            .state
            .dependencies
            .user_repository
            .mark_user_notification_read(user.user_id, parsed_id)
            .await
            .map_err(graphql_repository_error)?;
        if let Some(ref record) = updated {
            publish_notification_event(
                &context.state,
                user.user_id,
                NotificationEvent::Created(Box::new(record.clone())),
            );
        }
        Ok(updated.map(graphql_user_notification))
    }

    async fn set_folder_property_schema(
        context: &GraphqlContext,
        folder_key: String,
        entries_json: String,
    ) -> FieldResult<GraphqlResolvedFolderPropertySchema> {
        let entries: Vec<planrs_api::PropertySchemaEntry> = serde_json::from_str(&entries_json)
            .map_err(|error| graphql_message(format!("Invalid property schema JSON: {error}")))?;
        let resolved = set_folder_property_schema_service(
            &context.state,
            &context.principal,
            &folder_key,
            entries,
        )
        .await
        .map_err(graphql_service_error)?;
        Ok(graphql_resolved_folder_property_schema(resolved))
    }

    async fn restore_document_snapshot_history(
        context: &GraphqlContext,
        id: String,
        history_id: String,
    ) -> FieldResult<GraphqlDocumentSnapshotHistorySummary> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let document_id = graphql_document_id(&id)?;
        let summary =
            match document_with_access(&context.state, &context.principal, document_id).await {
                Ok(Some((summary, access))) if access.can_write() => summary,
                Ok(Some((_, access))) if access.can_read() => {
                    return Err(graphql_field_error(
                        "Forbidden",
                        GraphqlErrorCode::Forbidden,
                    ));
                }
                Ok(Some(_) | None) => return Err(graphql_not_found()),
                Err(error) => return Err(graphql_repository_error(error)),
            };
        let history_id = history_id
            .parse::<i64>()
            .map_err(|_| graphql_message("Invalid history id"))?;
        if summary.deleted_at.is_some() {
            return Err(graphql_repository_error(RepositoryError::DocumentTrashed));
        }
        let target = context
            .state
            .dependencies
            .document_repository
            .get_snapshot_history(document_id, history_id)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let archived = context
            .state
            .dependencies
            .document_repository
            .archive_document_snapshot(document_id, Some(user.user_id))
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let outcome = context
            .state
            .dependencies
            .document_repository
            .apply_command(
                document_id,
                user.user_id,
                DocumentCommand::RestoreSnapshot {
                    snapshot: target.snapshot,
                },
            )
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let persisted = publish_outcome(&context.state, document_id, outcome);
        if let crate::controller::ws_session::Persisted::Stored(ref published) = persisted {
            crate::controller::ws_session::publish_folder_access_change(&context.state, published)
                .await;
        }
        context.principal.invalidate_relations();
        Ok(GraphqlDocumentSnapshotHistorySummary {
            id: archived.id.to_string(),
            event_id: archived.event_id.to_string(),
            actor_id: archived.actor_id.map(|actor| actor.to_string()),
            created_at: archived.created_at.to_rfc3339(),
            size_bytes: i32::try_from(archived.size_bytes).unwrap_or(i32::MAX),
        })
    }

    async fn create_document_snapshot(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<GraphqlDocumentSnapshotSummary> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let document_id = graphql_document_id(&id)?;
        let summary =
            match document_with_access(&context.state, &context.principal, document_id).await {
                Ok(Some((summary, access))) if access.can_write() => summary,
                Ok(Some((_, access))) if access.can_read() => {
                    return Err(graphql_field_error(
                        "Forbidden",
                        GraphqlErrorCode::Forbidden,
                    ));
                }
                Ok(Some(_) | None) => return Err(graphql_not_found()),
                Err(error) => return Err(graphql_repository_error(error)),
            };
        if summary.deleted_at.is_some() {
            return Err(graphql_repository_error(RepositoryError::DocumentTrashed));
        }
        let snapshot = context
            .state
            .dependencies
            .document_repository
            .create_document_snapshot(document_id, user.user_id)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let actors = resolve_activity_people_map(context, [snapshot.actor_id]).await;
        Ok(graphql_document_snapshot_summary(&snapshot, &actors))
    }

    async fn restore_document_snapshot(
        context: &GraphqlContext,
        id: String,
        snapshot_id: String,
    ) -> FieldResult<GraphqlDocumentSnapshotSummary> {
        let Some(user) = context.user.as_ref() else {
            return Err(graphql_field_error(
                "Unauthorized",
                GraphqlErrorCode::Forbidden,
            ));
        };
        let document_id = graphql_document_id(&id)?;
        let summary =
            match document_with_access(&context.state, &context.principal, document_id).await {
                Ok(Some((summary, access))) if access.can_write() => summary,
                Ok(Some((_, access))) if access.can_read() => {
                    return Err(graphql_field_error(
                        "Forbidden",
                        GraphqlErrorCode::Forbidden,
                    ));
                }
                Ok(Some(_) | None) => return Err(graphql_not_found()),
                Err(error) => return Err(graphql_repository_error(error)),
            };
        let snapshot_id = snapshot_id
            .parse::<i64>()
            .map_err(|_| graphql_message("Invalid snapshot id"))?;
        if summary.deleted_at.is_some() {
            return Err(graphql_repository_error(RepositoryError::DocumentTrashed));
        }
        let restored = context
            .state
            .dependencies
            .document_repository
            .restore_document_snapshot(document_id, snapshot_id, user.user_id)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(graphql_not_found)?;
        let snapshot = restored.snapshot.clone();
        let _ = publish_document_reset(&context.state, document_id, restored);
        publish_document_access_change(&context.state, document_id);
        context.principal.invalidate_relations();
        let actors = resolve_activity_people_map(context, [snapshot.actor_id]).await;
        Ok(graphql_document_snapshot_summary(&snapshot, &actors))
    }
}

type GraphqlSchema = RootNode<GraphqlQuery, GraphqlMutation, EmptySubscription<GraphqlContext>>;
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
    if let Some(rest) = after.strip_prefix(':') {
        let target = skip_graphql_trivia(rest);
        return leading_graphql_name(target).or(Some(first));
    }
    Some(first)
}

async fn resolve_activity_people(
    context: &GraphqlContext,
    ids: [Option<UserId>; 3],
) -> [Option<ActivityPerson>; 3] {
    let resolved = resolve_activity_people_map(context, ids).await;
    let lookup = |id: Option<UserId>| -> Option<ActivityPerson> {
        let id = id?;
        resolved.get(&id).map(|person| ActivityPerson {
            id: person.id.clone(),
            username: person.username.clone(),
        })
    };
    [lookup(ids[0]), lookup(ids[1]), lookup(ids[2])]
}

fn graphql_activity_person(person: &ActivityPerson) -> GraphqlActivityPerson {
    GraphqlActivityPerson {
        id: person.id.clone(),
        username: person.username.clone(),
    }
}

fn graphql_document_snapshot_summary(
    snapshot: &DocumentSnapshotSummary,
    actors: &HashMap<UserId, ActivityPerson>,
) -> GraphqlDocumentSnapshotSummary {
    GraphqlDocumentSnapshotSummary {
        id: snapshot.id.to_string(),
        counter: i32::try_from(snapshot.counter).unwrap_or(i32::MAX),
        actor: snapshot
            .actor_id
            .and_then(|actor_id| actors.get(&actor_id))
            .map(graphql_activity_person),
        created_at: snapshot.created_at.to_rfc3339(),
        size_bytes: i32::try_from(snapshot.size_bytes).unwrap_or(i32::MAX),
    }
}

async fn resolve_activity_people_map(
    context: &GraphqlContext,
    ids: impl IntoIterator<Item = Option<UserId>>,
) -> HashMap<UserId, ActivityPerson> {
    let session_user = context.profile.as_ref().and(context.user.as_ref());
    let mut resolved = HashMap::new();
    let mut unique = Vec::new();
    for id in ids.into_iter().flatten() {
        if let Some(user) = session_user.filter(|user| user.user_id == id) {
            resolved.entry(id).or_insert_with(|| ActivityPerson {
                id: id.to_string(),
                username: Some(user.username.clone()),
            });
            continue;
        }
        if !unique.contains(&id) {
            unique.push(id);
        }
    }
    if !unique.is_empty() {
        let fetched = context
            .state
            .dependencies
            .user_repository
            .get_user_summaries_by_ids_including_deleted(&unique)
            .await
            .unwrap_or_default();
        for id in unique {
            let username = fetched.get(&id).map(|user| user.username.clone());
            resolved.insert(
                id,
                ActivityPerson {
                    id: id.to_string(),
                    username,
                },
            );
        }
    }
    resolved
}

#[tracing::instrument(
    name = "graphql.request",
    skip_all,
    fields(
        graphql.operation.name = tracing::field::Empty,
        graphql.errors.count = tracing::field::Empty,
    )
)]
pub(super) async fn execute_graphql_http(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    profile: Option<Extension<AuthenticatedUserProfile>>,
    session_hash: Option<Extension<SessionHash>>,
    headers: HeaderMap,
    payload: Result<Json<GraphqlRequest>, JsonRejection>,
) -> Response {
    if from_another_origin(&headers) {
        return api_error_response(
            StatusCode::FORBIDDEN,
            ApiErrorCode::Forbidden,
            "Cross-origin request forbidden",
        );
    }
    let request = match payload {
        Ok(request) => request,
        Err(rejection) => return rejection.into_response(),
    };
    execute_graphql_with_session(State(state), user, profile, session_hash, request).await
}

#[cfg(test)]
pub(super) async fn execute_graphql(
    state: State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    request: Json<GraphqlRequest>,
) -> Response {
    execute_graphql_with_session(state, user, None, None, request).await
}

pub(super) async fn execute_graphql_with_session(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    profile: Option<Extension<AuthenticatedUserProfile>>,
    session_hash: Option<Extension<SessionHash>>,
    Json(request): Json<GraphqlRequest>,
) -> Response {
    let span = tracing::Span::current();
    let operation_name = graphql_operation_name(request.operation_name.as_deref(), &request.query);
    span.record("graphql.operation.name", operation_name.as_str());

    let principal = AccessPrincipal::from_extension(user.as_ref()).with_relations_memo();
    let user = user.map(|Extension(user)| user);
    let profile = profile.map(|Extension(profile)| profile);
    let session_hash = session_hash.map(|Extension(hash)| hash);
    let context = GraphqlContext {
        state,
        principal,
        user,
        profile,
        session_hash,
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
fn graphql_error_json(error: &juniper::FieldError) -> Value {
    let extensions = serde_json::to_value(error.extensions()).unwrap_or(Value::Null);
    if extensions.is_object() {
        serde_json::json!({ "message": error.message(), "extensions": extensions })
    } else {
        serde_json::json!({ "message": error.message() })
    }
}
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
    fn code_of(error: &juniper::FieldError) -> Option<String> {
        graphql_error_json(error)["extensions"]["code"]
            .as_str()
            .map(ToString::to_string)
    }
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
