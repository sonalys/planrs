//! Live events: what is published when documents, presence, or access
//! change, and who is told.

use super::access::effective_relations_for;
use super::error::HandlerError;
use super::router::AppState;
use super::ws_protocol::{
    FrameWriter, WsServerMessage, WsSubscriptionMode, awareness_frame, frames_with_update,
};
use crate::{
    auth::Role,
    ports::repository::{DocumentId, DocumentUpdate, SubjectId, UserId},
};
use bytes::Bytes;
use std::{
    ops::Deref,
    sync::{Arc, OnceLock},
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
    /// The session `session` (a token hash) was signed out. Only the
    /// connections opened with it end (`FR-AUTH-015`).
    SessionEnded { session: String },
}

#[derive(Clone)]
pub(super) enum AwarenessEvent {
    /// The frame that relays an awareness update, encoded once for every
    /// subscriber (NFR-WS-002).
    Update(Bytes),
    Request,
}

/// A stored update as it is relayed to a document's subscribers. Its frames
/// for `stream` and `document` subscribers are encoded by the first
/// subscriber that sends them and shared by the rest (NFR-WS-002).
pub(super) struct PublishedUpdate {
    document_id: DocumentId,
    event: DocumentUpdate,
    stream: OnceLock<Result<Vec<Bytes>, String>>,
    document: OnceLock<Result<Vec<Bytes>, String>>,
}

impl PublishedUpdate {
    pub(super) fn new(document_id: DocumentId, event: DocumentUpdate) -> Self {
        Self {
            document_id,
            event,
            stream: OnceLock::new(),
            document: OnceLock::new(),
        }
    }

    /// The update alone.
    pub(super) fn stream_frames(&self) -> Result<Vec<Bytes>, String> {
        self.stream
            .get_or_init(|| {
                frames_with_update(FrameWriter::new(), self.document_id, &self.event.update)
            })
            .clone()
    }

    /// The `document_event` with its update (FR-WS-009).
    pub(super) fn document_frames(&self) -> Result<Vec<Bytes>, String> {
        self.document
            .get_or_init(|| {
                let mut head = FrameWriter::new();
                head.message(&WsServerMessage::DocumentEvent {
                    document_id: self.document_id,
                    id: self.event.id,
                    actor_id: Some(self.event.actor_id),
                    created_at: Some(self.event.created_at.to_rfc3339()),
                    resync: false,
                })?;
                frames_with_update(head, self.document_id, &self.event.update)
            })
            .clone()
    }
}

impl Deref for PublishedUpdate {
    type Target = DocumentUpdate;

    fn deref(&self) -> &DocumentUpdate {
        &self.event
    }
}

pub(super) enum HubEvent {
    Update {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
        event: Arc<PublishedUpdate>,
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
) -> broadcast::Receiver<Arc<PublishedUpdate>> {
    state.updates.subscribe(document_id)
}

/// Relays a stored update to the document's subscribers and returns it as
/// they share it: the update's bytes are never copied for a relay.
pub(super) fn publish_update(
    state: &AppState,
    document_id: DocumentId,
    update: DocumentUpdate,
) -> Arc<PublishedUpdate> {
    let published = Arc::new(PublishedUpdate::new(document_id, update));
    state.updates.publish(&document_id, published.clone());
    published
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

pub(crate) async fn publish_subject_relations(
    state: &AppState,
    subject_id: &SubjectId,
) -> Result<(), HandlerError> {
    // A role grant changes access for every connected user with that role, so
    // fan the effective snapshot out to each active user channel without
    // querying grants for offline users or re-fetching the role's grants per
    // user.
    if let Some(role_name) = subject_id.role_name() {
        let users = state.dependencies.user_repository.list_users().await?;
        let active_subjects: Vec<SubjectId> = users
            .into_iter()
            .filter(|user| user.role == role_name)
            .map(|user| SubjectId::user(user.id))
            .filter(|user_subject| {
                state
                    .access
                    .has_listeners(&access_subject_key(user_subject))
            })
            .collect();
        if active_subjects.is_empty() {
            return Ok(());
        }
        let mut subjects = Vec::with_capacity(active_subjects.len() + 1);
        subjects.push(subject_id.clone());
        subjects.extend(active_subjects.iter().cloned());
        let all_relations = state
            .dependencies
            .access_repository
            .list_subjects_relations(&subjects)
            .await?;
        let mut role_relations = Vec::new();
        let mut by_user: std::collections::HashMap<SubjectId, Vec<crate::auth::AccessRelation>> =
            std::collections::HashMap::with_capacity(active_subjects.len());
        for relation in all_relations {
            if relation.subject_id == *subject_id {
                role_relations.push(relation);
            } else {
                by_user
                    .entry(relation.subject_id.clone())
                    .or_default()
                    .push(relation);
            }
        }
        for user_subject in active_subjects {
            let mut relations = by_user.remove(&user_subject).unwrap_or_default();
            relations.extend(role_relations.iter().cloned());
            publish_access_event(
                state,
                &access_subject_key(&user_subject),
                AccessEvent::Relations(relations),
            );
        }
        return Ok(());
    }
    let key = access_subject_key(subject_id);
    if !state.access.has_listeners(&key) {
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
    publish_access_event(state, &key, AccessEvent::Relations(relations));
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

/// Ends the open connections made with the signed-out session `session` (a
/// token hash) of `user_id`; the account's other connections stay open.
pub(super) fn end_session_connections(state: &AppState, user_id: UserId, session: &str) {
    publish_access_event(
        state,
        &access_subject_key(&SubjectId::user(user_id)),
        AccessEvent::SessionEnded {
            session: session.to_string(),
        },
    );
}

pub(crate) fn publish_document_access_change(state: &AppState, document_id: DocumentId) {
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

/// Relays an awareness update from the connection `session_id`, which owns
/// the clients it publishes from then on (DR-0036).
pub(super) fn publish_awareness(
    state: &AppState,
    session_id: &str,
    document_id: DocumentId,
    update: &[u8],
) {
    state
        .awareness_owners
        .publish(document_id, session_id, update, |update| {
            relay_awareness(state, document_id, update);
        });
}

/// FR-PRESENCE-016: removes, for every other subscriber, the awareness
/// clients the connection `session_id` still owns on a document it left.
pub(super) fn release_awareness(state: &AppState, session_id: &str, document_id: DocumentId) {
    state
        .awareness_owners
        .release(document_id, session_id, |update| {
            relay_awareness(state, document_id, update);
        });
}

/// FR-PRESENCE-016: [`release_awareness`] for every document, when the
/// connection `session_id` ends.
pub(super) fn release_all_awareness(state: &AppState, session_id: &str) {
    state
        .awareness_owners
        .release_all(session_id, |document_id, update| {
            relay_awareness(state, document_id, update);
        });
}

/// Encodes the relay frame once and hands it to every subscriber
/// (NFR-WS-002).
fn relay_awareness(state: &AppState, document_id: DocumentId, update: &[u8]) {
    match awareness_frame(document_id, update) {
        Ok(frame) => state
            .awareness
            .publish(&document_id, AwarenessEvent::Update(frame)),
        Err(error) => tracing::warn!(%document_id, %error, "Awareness update not relayed"),
    }
}

pub(super) fn publish_awareness_request(state: &AppState, document_id: DocumentId) {
    state
        .awareness
        .publish(&document_id, AwarenessEvent::Request);
}

#[cfg(test)]
mod tests {
    use super::*;

    // NFR-WS-002
    #[test]
    fn relay_frames_are_encoded_once() {
        let document_id = DocumentId::new();
        let published = PublishedUpdate::new(
            document_id,
            DocumentUpdate {
                id: 3,
                actor_id: UserId::new(),
                created_at: chrono::Utc::now(),
                update: vec![1, 2, 3],
                section_changes: Vec::new(),
            },
        );
        for frames in [
            [published.stream_frames(), published.stream_frames()],
            [published.document_frames(), published.document_frames()],
        ] {
            let [first, second] = frames.map(Result::unwrap);
            // The second subscriber shares the first one's bytes.
            assert_eq!(first[0].as_ptr(), second[0].as_ptr());
        }

        let state = crate::controller::tests::test_state();
        let mut subscribers = [
            subscribe_awareness(&state, document_id),
            subscribe_awareness(&state, document_id),
        ];
        relay_awareness(&state, document_id, &[1, 2, 3]);
        let frames = subscribers
            .each_mut()
            .map(|subscriber| match subscriber.try_recv() {
                Ok(AwarenessEvent::Update(frame)) => frame,
                _ => panic!("an awareness frame is relayed"),
            });
        assert_eq!(frames[0].as_ptr(), frames[1].as_ptr());
    }
}
