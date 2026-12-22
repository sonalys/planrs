use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{postgres::PgRow, types::Json};
use uuid::Uuid;

use super::column;
use crate::{
    adapters::document_cache::StoredDocument,
    crdt::CrdtDocument,
    ports::repository::{
        AccessRelation, ClientOwners, DirectoryUserRecord, DocumentId, DocumentSummary, Invitation,
        InvitationId, ObjectId, RepositoryError, RepositoryResult, SubjectId, User, UserId,
        UserProfile, UserSummary, normalize_groups,
    },
};
pub(super) fn every_minutes_from_row(row: &PgRow) -> RepositoryResult<Option<u32>> {
    column::<Option<i32>>(row, "every_minutes")?
        .map(|minutes| {
            u32::try_from(minutes).map_err(RepositoryError::corrupt(
                "A stored automation interval is negative",
            ))
        })
        .transpose()
}

pub(super) fn user_id_from_row(row: &PgRow, name: &str) -> RepositoryResult<UserId> {
    Ok(UserId::from(column::<Uuid>(row, name)?))
}

pub(super) fn optional_user_id_from_row(
    row: &PgRow,
    name: &str,
) -> RepositoryResult<Option<UserId>> {
    Ok(column::<Option<Uuid>>(row, name)?.map(UserId::from))
}

pub(super) fn user_from_row(row: &PgRow) -> RepositoryResult<User> {
    Ok(User {
        id: user_id_from_row(row, "id")?,
        username: column(row, "username")?,
        password_hash: column(row, "password_hash")?,
        groups: normalize_groups(column::<Vec<String>>(row, "groups")?),
        profile: user_profile_from_row(row)?,
        oidc_managed: column(row, "oidc_managed")?,
    })
}

pub(super) fn user_summary_from_row(row: &PgRow) -> RepositoryResult<UserSummary> {
    Ok(UserSummary {
        id: user_id_from_row(row, "id")?,
        username: column(row, "username")?,
        groups: normalize_groups(column::<Vec<String>>(row, "groups")?),
        profile: user_profile_from_row(row)?,
    })
}

pub(super) fn directory_user_record_from_row(row: &PgRow) -> RepositoryResult<DirectoryUserRecord> {
    Ok(DirectoryUserRecord {
        summary: user_summary_from_row(row)?,
        deleted_at: column(row, "deleted_at")?,
    })
}

fn user_profile_from_row(row: &PgRow) -> RepositoryResult<UserProfile> {
    Ok(UserProfile {
        first_name: column(row, "first_name")?,
        last_name: column(row, "last_name")?,
        avatar_url: column(row, "avatar_url")?,
    })
}

pub(super) fn invitation_from_row(row: &PgRow) -> RepositoryResult<Invitation> {
    Ok(Invitation {
        id: InvitationId::from(column::<Uuid>(row, "id")?),
        groups: normalize_groups(column::<Vec<String>>(row, "groups")?),
        username: column(row, "username")?,
        username_pinned: column(row, "username_pinned")?,
        created_by: user_id_from_row(row, "created_by")?,
        created_at: column(row, "created_at")?,
        expires_at: column(row, "expires_at")?,
        used_at: column(row, "used_at")?,
        used_by: optional_user_id_from_row(row, "used_by")?,
        revoked_at: column(row, "revoked_at")?,
        archived_at: column(row, "archived_at")?,
    })
}

pub(super) fn access_relation_from_row(row: &PgRow) -> RepositoryResult<AccessRelation> {
    let subject_id: String = column(row, "subject_id")?;
    Ok(AccessRelation {
        subject_id: SubjectId::parse(&subject_id)
            .map_err(RepositoryError::corrupt("Invalid access relation subject"))?,
        object_type: column(row, "object_type")?,
        object_id: ObjectId::from(column::<String>(row, "object_id")?),
        relation: column(row, "relation")?,
    })
}

pub(super) fn document_summary_from_row(row: &PgRow) -> RepositoryResult<DocumentSummary> {
    let deleted_by = optional_user_id_from_row(row, "deleted_by")?;
    Ok(DocumentSummary {
        id: DocumentId::from(column::<Uuid>(row, "id")?),
        created_at: column(row, "created_at")?,
        updated_at: column(row, "updated_at")?,
        deleted_at: column(row, "deleted_at")?,
        deleted_by,
        properties: column::<Json<Value>>(row, "properties")?.0,
    })
}
pub(super) struct TailUpdate {
    id: i64,
    created_at: DateTime<Utc>,
    update: Vec<u8>,
}

pub(super) fn tail_updates_from_row(row: &PgRow) -> RepositoryResult<Vec<TailUpdate>> {
    let ids: Vec<i64> = column(row, "tail_ids")?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let created_ats: Vec<DateTime<Utc>> = column(row, "tail_created_ats")?;
    let updates: Vec<Vec<u8>> = column(row, "tail_updates")?;
    if ids.len() != created_ats.len() || ids.len() != updates.len() {
        return Err(RepositoryError::corrupt(
            "Stored document update tail arrays have mismatched lengths",
        )("mismatched tail arrays"));
    }
    Ok(ids
        .into_iter()
        .zip(created_ats)
        .zip(updates)
        .map(|((id, created_at), update)| TailUpdate {
            id,
            created_at,
            update,
        })
        .collect())
}
pub(super) struct RawStoredDocument {
    pub(super) id: DocumentId,
    pub(super) snapshot: Vec<u8>,
    pub(super) tail: Vec<TailUpdate>,
    pub(super) content_type: Option<String>,
    pub(super) properties: Value,
    pub(super) created_at: DateTime<Utc>,
    pub(super) snapshot_event_id: i64,
    pub(super) snapshot_epoch: i64,
    pub(super) snapshot_current: bool,
    pub(super) crdt_clients: Value,
    pub(super) pages_by_id: bool,
}

pub(super) fn raw_stored_document(
    row: &PgRow,
    id: DocumentId,
    tail: Vec<TailUpdate>,
    pages_by_id: bool,
) -> RepositoryResult<RawStoredDocument> {
    let properties = column::<Json<Value>>(row, "properties")?.0;
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(RawStoredDocument {
        id,
        snapshot: column(row, "snapshot")?,
        tail,
        content_type,
        properties,
        created_at: column(row, "created_at")?,
        snapshot_event_id: column(row, "snapshot_event_id")?,
        snapshot_epoch: column(row, "snapshot_epoch")?,
        snapshot_current: column(row, "state_current")?,
        crdt_clients: column::<Json<Value>>(row, "crdt_clients")?.0,
        pages_by_id,
    })
}

pub(super) fn restore_stored_document(raw: RawStoredDocument) -> RepositoryResult<StoredDocument> {
    let newest_update_at = raw.tail.last().map(|update| update.created_at);
    let (events, updates): (Vec<i64>, Vec<Vec<u8>>) = raw
        .tail
        .into_iter()
        .map(|update| (update.id, update.update))
        .unzip();
    let mut document = CrdtDocument::restore(&raw.snapshot, &updates)
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    let is_workspace_index = raw.content_type.as_deref() == Some("workspace-index");
    let skip_notifications = is_workspace_index
        || raw.content_type.as_deref() == Some(crate::auth::USER_PROFILE_CONTENT_TYPE);
    document
        .declare_from_row(
            raw.pages_by_id,
            &raw.id.to_string(),
            raw.content_type.as_deref(),
        )
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    let initial_sql_properties =
        crate::services::planning::crdt_properties_uninitialized(&document)
            .then_some(raw.properties);
    Ok(StoredDocument {
        document,
        created_at: raw.created_at,
        snapshot_event_id: raw.snapshot_event_id,
        snapshot_epoch: raw.snapshot_epoch,
        tail: events,
        snapshot_current: raw.snapshot_current,
        newest_update_at,
        clients: client_owners(&raw.crdt_clients),
        is_workspace_index,
        skip_notifications,
        initial_sql_properties,
    })
}
fn client_owners(stored: &Value) -> ClientOwners {
    stored
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(client, owner)| {
            let owner = owner
                .as_str()
                .and_then(|owner| Uuid::parse_str(owner).ok())
                .map(UserId::from);
            Some((client.parse().ok()?, owner))
        })
        .collect()
}
pub(super) fn client_owners_json<'a>(
    claims: impl IntoIterator<Item = (&'a u64, &'a Option<UserId>)>,
) -> Value {
    Value::Object(
        claims
            .into_iter()
            .map(|(client, owner)| {
                let owner = owner.map_or(Value::Null, |owner| Value::String(owner.to_string()));
                (client.to_string(), owner)
            })
            .collect(),
    )
}
