//! Live events: what is published when documents, presence, or access
//! change, and who is told.

use super::access::effective_relations_for;
use super::error::HandlerError;
use super::router::AppState;
use super::ws_protocol::WsSubscriptionMode;
use crate::{
    auth::Role,
    ports::repository::{DocumentId, DocumentUpdate, SubjectId, UserId},
};
use tokio::sync::broadcast;

#[derive(Clone)]
pub(super) enum AccessEvent {
    /// The subject's own relation list changed. Clients rebuild their WASM
    /// authorization model from this authoritative snapshot.
    Relations(Vec<crate::auth::AccessRelation>),
    /// A document's folder/parent/content type or trash state changed. The
    /// server re-evaluates subscriptions for that document.
    DocumentChanged,
    /// The subject's account was removed, or its role or password changed.
    /// Its open connections end, except those opened with `keep_session`;
    /// a client that still has a valid session reconnects as the principal
    /// it now is.
    Revoked { keep_session: Option<String> },
}

#[derive(Clone)]
pub(super) enum AwarenessEvent {
    Update(String),
    Request,
}

pub(super) enum HubEvent {
    Update {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
        event: DocumentUpdate,
    },
    Awareness {
        document_id: DocumentId,
        event: AwarenessEvent,
    },
    Resync {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
    },
    AccessChanged {
        document_id: Option<DocumentId>,
        relations: Option<Vec<crate::auth::AccessRelation>>,
    },
    /// The principal behind this connection is no longer current.
    Revoked,
}

pub(super) fn subscribe_updates(
    state: &AppState,
    document_id: DocumentId,
) -> broadcast::Receiver<DocumentUpdate> {
    state.updates.subscribe(document_id)
}

pub(super) fn publish_update(state: &AppState, document_id: DocumentId, update: DocumentUpdate) {
    state.updates.publish(&document_id, update);
}

pub(super) fn access_subject_key(subject_id: &SubjectId) -> String {
    format!("subject:{subject_id}")
}

pub(super) fn access_document_key(document_id: DocumentId) -> String {
    format!("document:{document_id}")
}

pub(super) fn subscribe_access_events(
    state: &AppState,
    key: String,
) -> broadcast::Receiver<AccessEvent> {
    state.access.subscribe(key)
}

/// Access events reach the sockets that are connected now. A socket that
/// connects later reads the current relations when it opens, so nothing is
/// kept for it.
fn publish_access_event(state: &AppState, key: &str, event: AccessEvent) {
    state.access.publish(&key.to_string(), event);
}

pub(super) async fn publish_subject_relations(
    state: &AppState,
    subject_id: &SubjectId,
) -> Result<(), HandlerError> {
    // A role grant changes access for every user with that role, so fan the
    // effective snapshot out to each affected user channel.
    if let Some(role_name) = subject_id.role_name() {
        let role = Role::parse(role_name);
        let users = state.dependencies.user_repository.list_users().await?;
        for user in users {
            if user.role != role_name {
                continue;
            }
            let user_subject = SubjectId::user(user.id);
            let relations = effective_relations_for(state, &user_subject, role, role_name).await?;
            publish_access_event(
                state,
                &access_subject_key(&user_subject),
                AccessEvent::Relations(relations),
            );
        }
        return Ok(());
    }
    let (role, role_name) = match subject_id.user_id() {
        Some(user_id) => state
            .dependencies
            .user_repository
            .get_user_by_id(user_id)
            .await?
            .map_or_else(
                || (Role::Member, Role::Member.as_str().to_string()),
                |user| (Role::parse(&user.role), user.role),
            ),
        None => (Role::Public, Role::Public.as_str().to_string()),
    };
    let relations = effective_relations_for(state, subject_id, role, &role_name).await?;
    publish_access_event(
        state,
        &access_subject_key(subject_id),
        AccessEvent::Relations(relations),
    );
    Ok(())
}

/// Ends the open connections of a user whose account, role, or password
/// changed, except those opened with the session `keep_session` (a token
/// hash). A connection keeps the principal it was opened with, so without
/// this a removed member would keep reading and writing until they left.
pub(super) fn end_live_sessions(state: &AppState, user_id: UserId, keep_session: Option<&str>) {
    publish_access_event(
        state,
        &access_subject_key(&SubjectId::user(user_id)),
        AccessEvent::Revoked {
            keep_session: keep_session.map(ToString::to_string),
        },
    );
}

pub(super) fn publish_document_access_change(state: &AppState, document_id: DocumentId) {
    publish_access_event(
        state,
        &access_document_key(document_id),
        AccessEvent::DocumentChanged,
    );
}

pub(super) fn subscribe_awareness(
    state: &AppState,
    document_id: DocumentId,
) -> broadcast::Receiver<AwarenessEvent> {
    state.awareness.subscribe(document_id)
}

pub(super) fn publish_awareness(state: &AppState, document_id: DocumentId, update: String) {
    state
        .awareness
        .publish(&document_id, AwarenessEvent::Update(update));
}

pub(super) fn publish_awareness_request(state: &AppState, document_id: DocumentId) {
    state
        .awareness
        .publish(&document_id, AwarenessEvent::Request);
}
