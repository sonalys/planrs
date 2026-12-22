use super::access::{direct_readable_document_ids, effective_relations_for};
use super::error::HandlerError;
use super::router::AppState;
use super::ws_protocol::{
    FrameWriter, WsServerMessage, WsSubscriptionMode, awareness_frame, frames_with_update,
};
use crate::{
    auth::{MEMBER_GROUP, Principal},
    ports::repository::{
        DocumentId, DocumentUpdate, NotificationReadCursor, RestoredDocumentSnapshot, SubjectId,
        UserId, UserNotificationRecord,
    },
};
use bytes::Bytes;
use std::{
    ops::Deref,
    sync::{Arc, OnceLock},
};
use tokio::sync::broadcast;

#[derive(Clone)]
pub(super) enum AccessEvent {
    Relations(Vec<crate::auth::AccessRelation>),
    DocumentChanged,
    Revoked { keep_session: Option<String> },
    SessionEnded { session: String },
}

#[derive(Clone)]
pub(super) enum AwarenessEvent {
    Update(Bytes),
    Request,
}

#[derive(Clone)]
pub(crate) enum NotificationEvent {
    Created(Box<UserNotificationRecord>),
    CursorUpdated(NotificationReadCursor),
    Refresh,
}

#[derive(Clone)]
pub(crate) enum RecurringTasksEvent {
    All,
    Users(Vec<UserId>),
}
pub(super) struct PublishedUpdate {
    document_id: DocumentId,
    event: DocumentUpdate,
    reset_epoch: Option<i64>,
    stream: OnceLock<Result<Vec<Bytes>, String>>,
    document: OnceLock<Result<Vec<Bytes>, String>>,
}

impl PublishedUpdate {
    pub(super) fn new(document_id: DocumentId, event: DocumentUpdate) -> Self {
        Self {
            document_id,
            event,
            reset_epoch: None,
            stream: OnceLock::new(),
            document: OnceLock::new(),
        }
    }
    pub(super) fn new_reset(document_id: DocumentId, restored: RestoredDocumentSnapshot) -> Self {
        Self {
            document_id,
            event: DocumentUpdate {
                id: restored.event_id,
                actor_id: restored.actor_id,
                created_at: restored.created_at,
                update: restored.state,
                section_changes: restored.section_changes,
                detected_notifications: Vec::new(),
                removed_recurring_task_ids: Vec::new(),
                recurring_tasks_changed: false,
                folder_access_change: crate::ports::repository::FolderAccessChange::None,
            },
            reset_epoch: Some(restored.snapshot_epoch),
            stream: OnceLock::new(),
            document: OnceLock::new(),
        }
    }
    pub(super) const fn reset_epoch(&self) -> Option<i64> {
        self.reset_epoch
    }
    fn reset_frames(&self, epoch: i64) -> Result<Vec<Bytes>, String> {
        let mut head = FrameWriter::new();
        head.message(&WsServerMessage::DocumentReset {
            document_id: self.document_id,
            id: self.event.id,
            actor_id: Some(self.event.actor_id),
            created_at: Some(self.event.created_at.to_rfc3339()),
            epoch,
        })?;
        frames_with_update(head, self.document_id, &self.event.update)
    }
    pub(super) fn stream_frames(&self) -> Result<Vec<Bytes>, String> {
        self.stream
            .get_or_init(|| match self.reset_epoch {
                Some(epoch) => self.reset_frames(epoch),
                None => {
                    frames_with_update(FrameWriter::new(), self.document_id, &self.event.update)
                }
            })
            .clone()
    }
    pub(super) fn document_frames(&self) -> Result<Vec<Bytes>, String> {
        self.document
            .get_or_init(|| {
                if let Some(epoch) = self.reset_epoch {
                    self.reset_frames(epoch)
                } else {
                    let mut head = FrameWriter::new();
                    head.message(&WsServerMessage::DocumentEvent {
                        document_id: self.document_id,
                        id: self.event.id,
                        actor_id: Some(self.event.actor_id),
                        created_at: Some(self.event.created_at.to_rfc3339()),
                        resync: false,
                    })?;
                    frames_with_update(head, self.document_id, &self.event.update)
                }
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
    NotificationsChanged {
        notification: Option<serde_json::Value>,
        read_cursor: Option<serde_json::Value>,
    },
    NotificationsRefresh {
        force: bool,
    },
    RecurringTasksRefresh,
    Revoked,
}

pub(super) fn subscribe_updates(
    state: &AppState,
    document_id: DocumentId,
) -> broadcast::Receiver<Arc<PublishedUpdate>> {
    state.updates.subscribe(document_id)
}
pub(super) fn publish_update(
    state: &AppState,
    document_id: DocumentId,
    update: DocumentUpdate,
) -> Arc<PublishedUpdate> {
    let recurring_tasks_changed = update.recurring_tasks_changed;
    let published = Arc::new(PublishedUpdate::new(document_id, update));
    state.updates.publish(&document_id, published.clone());
    if recurring_tasks_changed {
        publish_recurring_tasks_changed(state, RecurringTasksEvent::All);
    }
    published
}

pub(super) fn publish_document_reset(
    state: &AppState,
    document_id: DocumentId,
    restored: RestoredDocumentSnapshot,
) -> Arc<PublishedUpdate> {
    let published = Arc::new(PublishedUpdate::new_reset(document_id, restored));
    state.updates.publish(&document_id, published.clone());
    publish_recurring_tasks_changed(state, RecurringTasksEvent::All);
    published
}

pub(crate) fn broadcast_document_update(
    state: &AppState,
    document_id: DocumentId,
    update: DocumentUpdate,
) {
    let _ = publish_update(state, document_id, update);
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
fn publish_access_event(state: &AppState, key: &str, event: AccessEvent) {
    state.access.publish(&key.to_string(), event);
}

pub(super) fn subscribe_notifications(
    state: &AppState,
    user_id: UserId,
) -> broadcast::Receiver<NotificationEvent> {
    state.notifications.subscribe(user_id)
}

pub(crate) fn publish_notification_event(
    state: &AppState,
    user_id: UserId,
    event: NotificationEvent,
) {
    state.notifications.publish(&user_id, event);
}

pub(crate) fn publish_notifications_refresh_all(state: &AppState) {
    for user_id in state.notifications.active_keys(|_| true) {
        state
            .notifications
            .publish(&user_id, NotificationEvent::Refresh);
    }
}

pub(super) fn subscribe_recurring_tasks(
    state: &AppState,
) -> broadcast::Receiver<RecurringTasksEvent> {
    state.recurring_tasks.subscribe()
}

pub(crate) fn publish_recurring_tasks_changed(state: &AppState, event: RecurringTasksEvent) {
    let _ = state.recurring_tasks.send(event);
}
async fn publish_active_user_relations(
    state: &AppState,
    active_users: Vec<(SubjectId, Vec<String>)>,
) -> Result<(), HandlerError> {
    if active_users.is_empty() {
        return Ok(());
    }
    let mut subject_set = std::collections::HashSet::new();
    let mut subjects = Vec::new();
    for (user_subject, groups) in &active_users {
        if subject_set.insert(user_subject.clone()) {
            subjects.push(user_subject.clone());
        }
        for group in groups {
            let group_subject = SubjectId::group(group);
            if subject_set.insert(group_subject.clone()) {
                subjects.push(group_subject);
            }
        }
    }
    let (all_relations, all_folder_breaks) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_subjects_relations(&subjects),
        state
            .dependencies
            .access_repository
            .list_folder_inheritance_breaks(),
    )?;
    let all_direct_docs = direct_readable_document_ids(&all_relations);
    let doc_breaks_by_id: std::collections::HashMap<DocumentId, crate::auth::AccessRelation> =
        if all_direct_docs.is_empty() {
            std::collections::HashMap::new()
        } else {
            state
                .dependencies
                .access_repository
                .list_inheritance_breaks(&all_direct_docs, &[])
                .await?
                .into_iter()
                .filter_map(|relation| {
                    let id = DocumentId::parse(relation.object_id.as_str()).ok()?;
                    Some((id, relation))
                })
                .collect()
        };
    let mut by_subject: std::collections::HashMap<SubjectId, Vec<crate::auth::AccessRelation>> =
        std::collections::HashMap::new();
    for relation in all_relations {
        by_subject
            .entry(relation.subject_id.clone())
            .or_default()
            .push(relation);
    }
    for (user_subject, groups) in active_users {
        let mut relations = by_subject.get(&user_subject).cloned().unwrap_or_default();
        for group in &groups {
            if let Some(group_relations) = by_subject.get(&SubjectId::group(group)) {
                relations.extend(group_relations.iter().cloned());
            }
        }
        for doc_id in direct_readable_document_ids(&relations) {
            if let Some(brk) = doc_breaks_by_id.get(&doc_id) {
                relations.push(brk.clone());
            }
        }
        let principal = Principal::authenticated(groups);
        relations.extend(crate::auth::principal_relevant_folder_breaks(
            &principal,
            &relations,
            &all_folder_breaks,
        ));
        publish_access_event(
            state,
            &access_subject_key(&user_subject),
            AccessEvent::Relations(relations),
        );
    }
    Ok(())
}
pub(crate) async fn publish_inheritance_change(
    state: &AppState,
    affected_documents: &[DocumentId],
) -> Result<(), HandlerError> {
    if !affected_documents.is_empty() {
        let mut notified = std::collections::HashSet::with_capacity(affected_documents.len());
        let mut all_docs = Vec::with_capacity(affected_documents.len());
        for &doc_id in affected_documents {
            if notified.insert(doc_id) {
                all_docs.push(doc_id);
            }
            match state
                .dependencies
                .document_repository
                .list_descendant_ids(doc_id)
                .await
            {
                Ok(descendants) => {
                    for descendant in descendants {
                        if notified.insert(descendant) {
                            all_docs.push(descendant);
                        }
                    }
                }
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        document_id = %doc_id,
                        "Failed to list descendants for inheritance change notification"
                    );
                }
            }
        }
        match state
            .dependencies
            .document_repository
            .list_referencing_blob_ids(&all_docs)
            .await
        {
            Ok(blobs) => {
                for blob_id in blobs {
                    if notified.insert(blob_id) {
                        all_docs.push(blob_id);
                    }
                }
            }
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to list referencing blobs for inheritance change notification"
                );
            }
        }
        for doc_id in all_docs {
            publish_document_access_change(state, doc_id);
        }
    }

    let active_keys = state.access.active_keys(|key| key.starts_with("subject:"));
    if active_keys.is_empty() {
        return Ok(());
    }
    let mut public_active = false;
    let mut active_user_ids = std::collections::HashSet::new();
    for key in active_keys {
        let Some(raw) = key.strip_prefix("subject:") else {
            continue;
        };
        if raw == SubjectId::PUBLIC {
            public_active = true;
        } else if let Ok(user_id) = UserId::parse(raw) {
            active_user_ids.insert(user_id);
        }
    }
    if public_active {
        let relations =
            effective_relations_for(state, &SubjectId::public(), &Principal::Public).await?;
        publish_access_event(
            state,
            &access_subject_key(&SubjectId::public()),
            AccessEvent::Relations(relations),
        );
    }
    if !active_user_ids.is_empty() {
        let users = state.dependencies.user_repository.list_users().await?;
        let mut active_users: Vec<(SubjectId, Vec<String>)> = Vec::new();
        for user in users {
            if active_user_ids.remove(&user.id) {
                active_users.push((SubjectId::user(user.id), user.groups));
            }
        }
        for remaining in active_user_ids {
            active_users.push((SubjectId::user(remaining), vec![MEMBER_GROUP.to_string()]));
        }
        publish_active_user_relations(state, active_users).await?;
    }
    Ok(())
}

pub(crate) async fn publish_subject_relations(
    state: &AppState,
    subject_id: &SubjectId,
) -> Result<(), HandlerError> {
    if subject_id.is_inherit() {
        return publish_inheritance_change(state, &[]).await;
    }
    if let Some(group_name) = subject_id.group_name() {
        let users = state.dependencies.user_repository.list_users().await?;
        let active_users: Vec<(SubjectId, Vec<String>)> = users
            .into_iter()
            .filter(|user| user.groups.iter().any(|group| group == group_name))
            .map(|user| (SubjectId::user(user.id), user.groups))
            .filter(|(user_subject, _)| {
                state
                    .access
                    .has_listeners(&access_subject_key(user_subject))
            })
            .collect();
        return publish_active_user_relations(state, active_users).await;
    }
    let key = access_subject_key(subject_id);
    if !state.access.has_listeners(&key) {
        return Ok(());
    }
    let principal = match subject_id.user_id() {
        Some(user_id) => state
            .dependencies
            .user_repository
            .get_user_by_id(user_id)
            .await?
            .map_or_else(
                || Principal::authenticated([MEMBER_GROUP]),
                |user| Principal::authenticated(user.groups),
            ),
        None => Principal::Public,
    };
    let relations = effective_relations_for(state, subject_id, &principal).await?;
    publish_access_event(state, &key, AccessEvent::Relations(relations));
    Ok(())
}
pub(super) fn end_live_sessions(state: &AppState, user_id: UserId, keep_session: Option<&str>) {
    publish_access_event(
        state,
        &access_subject_key(&SubjectId::user(user_id)),
        AccessEvent::Revoked {
            keep_session: keep_session.map(ToString::to_string),
        },
    );
}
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
pub(super) fn release_awareness(state: &AppState, session_id: &str, document_id: DocumentId) {
    state
        .awareness_owners
        .release(document_id, session_id, |update| {
            relay_awareness(state, document_id, update);
        });
}
pub(super) fn release_all_awareness(state: &AppState, session_id: &str) {
    state
        .awareness_owners
        .release_all(session_id, |document_id, update| {
            relay_awareness(state, document_id, update);
        });
}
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
                detected_notifications: Vec::new(),
                removed_recurring_task_ids: Vec::new(),
                recurring_tasks_changed: false,
                folder_access_change: crate::ports::repository::FolderAccessChange::None,
            },
        );
        for frames in [
            [published.stream_frames(), published.stream_frames()],
            [published.document_frames(), published.document_frames()],
        ] {
            let [first, second] = frames.map(Result::unwrap);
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
