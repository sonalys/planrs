//! Row-to-domain mappers for PostgreSQL queries.

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{postgres::PgRow, types::Json};
use uuid::Uuid;

use super::column;
use crate::{
    adapters::document_cache::StoredDocument,
    crdt::CrdtDocument,
    ports::repository::{
        AccessRelation, ClientOwners, DocumentId, DocumentSummary, Invitation, InvitationId,
        ObjectId, RepositoryError, RepositoryResult, SubjectId, User, UserId, UserProfile,
        UserSummary, normalize_groups,
    },
};

/// The interval of `every_minutes`, as stored, in the `u32` of the port.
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

/// One event of a document's log tail.
pub(super) struct TailUpdate {
    id: i64,
    created_at: DateTime<Utc>,
    update: Vec<u8>,
}

pub(super) fn tail_update_from_row(row: &PgRow) -> RepositoryResult<TailUpdate> {
    Ok(TailUpdate {
        id: column(row, "id")?,
        created_at: column(row, "created_at")?,
        update: column(row, "update_data")?,
    })
}

/// The document `id`'s row (`snapshot`, `snapshot_event_id`,
/// `state_current`, `created_at`, `content_type`) with the events of its log
/// after the snapshot, oldest first; with `pages_by_id`, a page's document
/// is declared the page it is (DR-0068 6a-3b).
pub(super) fn stored_document(
    row: &PgRow,
    id: DocumentId,
    tail: Vec<TailUpdate>,
    pages_by_id: bool,
) -> RepositoryResult<StoredDocument> {
    let snapshot: Vec<u8> = column(row, "snapshot")?;
    let newest_update_at = tail.last().map(|update| update.created_at);
    let (events, updates): (Vec<i64>, Vec<Vec<u8>>) = tail
        .into_iter()
        .map(|update| (update.id, update.update))
        .unzip();
    let mut document = CrdtDocument::restore(&snapshot, &updates)
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    document
        .declare_from_row(
            pages_by_id,
            &id.to_string(),
            column::<Option<String>>(row, "content_type")?.as_deref(),
        )
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    // A load stores nothing (`NFR-RELIABILITY-006`); a snapshot behind the
    // log is written back with the next flush.
    Ok(StoredDocument {
        document,
        created_at: column(row, "created_at")?,
        snapshot_event_id: column(row, "snapshot_event_id")?,
        tail: events,
        snapshot_current: column(row, "state_current")?,
        newest_update_at,
        clients: client_owners(&column::<Json<Value>>(row, "crdt_clients")?.0),
    })
}

/// The `crdt_clients` column: a client id, as decimal text, to the id of the
/// member who writes under it, or null for the server (`FR-COLLAB-024`). An
/// entry that does not read is nobody's.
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

/// [`client_owners`] the other way, for the entries a change claims.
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
