use super::{MAX_WRITE_CHECK_BATCH, Subscription, WsSession};
use crate::{
    auth::{AccessControl, AccessLevel, AccessRelation, DocumentMeta},
    controller::{
        access::{
            AccessPrincipal, append_inheritance_breaks_for_metas, document_access_context,
            document_access_contexts_with_relations, effective_access, effective_relations,
        },
        error::HandlerError,
        events::{
            PublishedUpdate, publish_awareness, publish_awareness_request,
            publish_inheritance_change, publish_update, release_awareness,
        },
        router::AppState,
        ws_protocol::{
            FrameWriter, UpdateRefusal, WsClientMessage, WsReply, WsServerMessage,
            WsSubscriptionMode, assemble_update, ends_update, send_error, send_frame,
            send_update_rejected, send_ws_message,
        },
    },
    crdt::PROPERTIES_SECTION,
    ports::repository::{
        DocumentCommand, DocumentId, FolderAccessChange, RepositoryError, UpdateOutcome, UserId,
    },
    services::validation::ValidationPool,
};
use axum::extract::ws::WebSocket;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Instant,
};

impl WsSession<'_> {
    pub(super) async fn handle_update(
        &mut self,
        socket: &mut WebSocket,
        document_id: DocumentId,
        payload: &[u8],
        epoch: i64,
    ) -> bool {
        let update = match assemble_update(self.assemblers, document_id, payload) {
            Ok(None) => return true,
            Ok(Some(update)) => update,
            Err(_) if !ends_update(payload) => return true,
            Err(refusal) => {
                return send_update_rejected(socket, document_id, None, refusal)
                    .await
                    .is_ok();
            }
        };
        let update_id = match ValidationPool::global().update_id(update.clone()).await {
            Ok(update_id) => update_id,
            Err(error) => {
                return send_update_rejected(
                    socket,
                    document_id,
                    None,
                    UpdateRefusal::for_now(error.to_string()),
                )
                .await
                .is_ok();
            }
        };
        match self.store_update(socket, document_id, &update, epoch).await {
            Ok(id) => send_ws_message(
                socket,
                &WsServerMessage::UpdateAck {
                    document_id,
                    update_id,
                    id,
                },
            )
            .await
            .is_ok(),
            Err(refusal) => send_update_rejected(socket, document_id, Some(update_id), refusal)
                .await
                .is_ok(),
        }
    }
    async fn store_update(
        &mut self,
        socket: &mut WebSocket,
        document_id: DocumentId,
        update: &[u8],
        epoch: i64,
    ) -> Result<i64, UpdateRefusal> {
        let has_writable_mode = self.subscriptions.values().any(|subscription| {
            subscription.document_id == document_id && subscription.mode.accepts_writes()
        });
        let actor_id = match (has_writable_mode, self.actor_id) {
            (false, _) => return Err(UpdateRefusal::for_now("No writable subscription")),
            (true, None) => return Err(UpdateRefusal::for_now("Authentication required")),
            (true, Some(actor_id)) => actor_id,
        };
        for force in [false, true] {
            let (can_write, generation) = revalidate_write_access(
                self.state,
                socket,
                self.session_id,
                self.principal,
                document_id,
                self.subscriptions,
                force,
                true,
            )
            .await
            .map_err(UpdateRefusal::from_error)?;
            if !can_write {
                return Err(UpdateRefusal::of_update("Forbidden"));
            }
            match persist_update_fenced_async(
                self.state_arc,
                document_id,
                actor_id,
                update,
                Some(generation),
                Some(epoch),
            )
            .await
            {
                Ok(outcome) => return Ok(outcome.event_id()),
                Err(HandlerError::Repository(RepositoryError::PermissionGenerationChanged))
                    if !force => {}
                Err(error) => return Err(UpdateRefusal::from_error(error)),
            }
        }
        Err(UpdateRefusal::from_error(
            RepositoryError::PermissionGenerationChanged.into(),
        ))
    }
}

pub(super) async fn handle_ws_command(
    state: &Arc<AppState>,
    socket: &mut WebSocket,
    session_id: &str,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    actor_id: Option<UserId>,
    message: WsClientMessage,
) -> Result<(), HandlerError> {
    let Some(document_id) = message.document_id() else {
        return Err("Invalid command".to_string().into());
    };
    if !subscriptions
        .values()
        .any(|subscription| subscription.document_id == document_id)
    {
        return Err("Subscribe to the document before sending commands"
            .to_string()
            .into());
    }
    if matches!(message, WsClientMessage::GetSection { .. }) {
        revalidate_document_access(state, socket, principal, subscriptions, document_id).await?;
        if !subscriptions
            .values()
            .any(|subscription| subscription.document_id == document_id)
        {
            release_awareness(state, session_id, document_id);
            return Ok(());
        }
    }
    let is_write = matches!(
        message,
        WsClientMessage::DefineShape { .. } | WsClientMessage::SetSection { .. }
    );
    if is_write
        && !revalidate_write_access(
            state,
            socket,
            session_id,
            principal,
            document_id,
            subscriptions,
            false,
            false,
        )
        .await?
        .0
    {
        return Err("Forbidden".to_string().into());
    }
    match process_ws_message_inner(
        state,
        Some(state),
        session_id,
        document_id,
        message,
        actor_id,
        is_write,
    )
    .await?
    {
        WsReply::Direct(message) => Ok(send_ws_message(socket, &message).await?),
        WsReply::BroadcastUpdate | WsReply::NoChange => Ok(()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn revalidate_write_access(
    state: &AppState,
    socket: &mut WebSocket,
    session_id: &str,
    principal: &AccessPrincipal,
    document_id: DocumentId,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    force: bool,
    fenced: bool,
) -> Result<(bool, i64), HandlerError> {
    let now = Instant::now();
    if !force
        && fenced
        && state
            .dependencies
            .access_repository
            .enforces_write_generation_fence()
    {
        let writable = subscriptions
            .values()
            .filter(|subscription| subscription.document_id == document_id)
            .collect::<Vec<_>>();
        let Some(first) = writable.first() else {
            return Ok((false, 0));
        };
        let sub_gen = first.permission_generation;
        if writable.iter().any(|subscription| subscription.can_write)
            && writable.iter().all(|subscription| {
                subscription.permission_generation == sub_gen && !subscription.check_due(now)
            })
        {
            return Ok((true, sub_gen));
        }
    }
    let current_generation = state
        .dependencies
        .access_repository
        .permission_generation()
        .await?;
    {
        let writable = subscriptions
            .values()
            .filter(|subscription| subscription.document_id == document_id)
            .collect::<Vec<_>>();
        if writable.is_empty() {
            return Ok((false, current_generation));
        }
        if !force
            && writable.iter().all(|subscription| {
                subscription.permission_generation == current_generation
                    && !subscription.check_due(now)
            })
        {
            return Ok((
                writable.iter().any(|subscription| subscription.can_write),
                current_generation,
            ));
        }
    }
    let generation = current_generation;
    let due = write_check_batch(subscriptions, document_id, now);
    let due_set: HashSet<DocumentId> = due.iter().copied().collect();
    let (summaries, relations) = tokio::try_join!(
        state
            .dependencies
            .document_repository
            .get_document_summaries(&due),
        effective_relations(state, principal),
    )?;
    let (control, chains) =
        document_access_contexts_with_relations(state, principal, &summaries, relations).await?;
    let mut alive: HashMap<DocumentId, (bool, bool, Vec<DocumentMeta>)> =
        HashMap::with_capacity(summaries.len());
    for (summary, chain) in summaries.iter().zip(chains) {
        let deleted = summary.deleted_at.is_some();
        let access = effective_access(principal, control.document_access(&chain[0]), deleted);
        if access.can_read() {
            alive.insert(summary.id, (access.can_write(), deleted, chain));
        }
    }
    let checked = Instant::now();
    let revision = super::next_meta_revision();
    let mut revoked_keys = Vec::new();
    for (key, subscription) in subscriptions.iter_mut() {
        if !due_set.contains(&subscription.document_id) {
            continue;
        }
        if let Some((can_write, deleted, metas)) = alive.get(&subscription.document_id) {
            subscription.can_write = *can_write;
            subscription.deleted = *deleted;
            subscription.metas.clone_from(metas);
            subscription.last_access_check = checked;
            subscription.permission_generation = generation;
            subscription.metas_updated_at = checked;
            subscription.metas_revision = revision;
        } else {
            revoked_keys.push(key.clone());
        }
    }
    if !revoked_keys.is_empty() {
        let mut writer = FrameWriter::new();
        let mut revoked_docs = HashSet::new();
        for key in revoked_keys {
            if let Some(subscription) = subscriptions.remove(&key) {
                subscription.task.abort();
                if revoked_docs.insert(subscription.document_id) {
                    writer.message(&WsServerMessage::Error {
                        document_id: Some(subscription.document_id),
                        message: "Document not found".to_string(),
                    })?;
                }
            }
        }
        for revoked_id in revoked_docs {
            if !subscriptions
                .values()
                .any(|subscription| subscription.document_id == revoked_id)
            {
                release_awareness(state, session_id, revoked_id);
            }
        }
        if !writer.is_empty() {
            send_frame(socket, writer.finish()).await?;
        }
    }
    Ok((
        alive
            .get(&document_id)
            .is_some_and(|(can_write, _, _)| *can_write),
        generation,
    ))
}
pub(in crate::controller) fn write_check_batch(
    subscriptions: &HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    document_id: DocumentId,
    now: Instant,
) -> Vec<DocumentId> {
    let mut others: HashMap<DocumentId, (bool, Instant)> = HashMap::new();
    for subscription in subscriptions.values() {
        if subscription.document_id == document_id || !subscription.check_due(now) {
            continue;
        }
        let other = others
            .entry(subscription.document_id)
            .or_insert((false, subscription.last_access_check));
        other.0 |= subscription.can_write;
        other.1 = other.1.min(subscription.last_access_check);
    }
    let mut others: Vec<(DocumentId, (bool, Instant))> = others.into_iter().collect();
    others.sort_unstable_by_key(|(_, (can_write, checked))| (!*can_write, *checked));
    std::iter::once(document_id)
        .chain(
            others
                .into_iter()
                .map(|(id, _)| id)
                .take(MAX_WRITE_CHECK_BATCH - 1),
        )
        .collect()
}
fn freshest_subscription_metas(
    subscriptions: &HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
) -> Vec<DocumentMeta> {
    #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    struct MetaRank {
        updated_at: Instant,
        revision: u64,
        is_root: bool,
        subscription_doc: uuid::Uuid,
    }

    let mut all_metas: HashMap<DocumentId, (MetaRank, DocumentMeta)> = HashMap::new();
    for subscription in subscriptions.values() {
        for (index, meta) in subscription.metas.iter().enumerate() {
            let rank = MetaRank {
                updated_at: subscription.metas_updated_at,
                revision: subscription.metas_revision,
                is_root: index == 0,
                subscription_doc: subscription.document_id.as_uuid(),
            };
            match all_metas.entry(meta.id) {
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert((rank, meta.clone()));
                }
                std::collections::hash_map::Entry::Occupied(mut slot) => {
                    if rank > slot.get().0 {
                        slot.insert((rank, meta.clone()));
                    }
                }
            }
        }
    }
    all_metas.into_values().map(|(_, meta)| meta).collect()
}
pub(in crate::controller) fn evaluate_access_relations(
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    relations: &[AccessRelation],
) -> Vec<(DocumentId, WsSubscriptionMode)> {
    let mut revoked = Vec::new();
    if subscriptions.is_empty() {
        return revoked;
    }
    let control = AccessControl::for_principal(
        principal.auth_principal(),
        relations.to_vec(),
        freshest_subscription_metas(subscriptions),
    );
    let checked = Instant::now();
    for (key, subscription) in subscriptions.iter_mut() {
        let access = subscription
            .metas
            .first()
            .map_or(AccessLevel::None, |meta| {
                effective_access(
                    principal,
                    control.document_access_by_id(meta.id),
                    subscription.deleted,
                )
            });
        if access.can_read() {
            subscription.can_write = access.can_write();
            subscription.last_access_check = checked;
        } else {
            revoked.push(key.clone());
        }
    }
    revoked
}
pub(super) async fn apply_access_relations(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    relations: Vec<AccessRelation>,
) -> Result<(), HandlerError> {
    let generation = state
        .dependencies
        .access_repository
        .permission_generation()
        .await?;
    let revoked = if subscriptions.is_empty() {
        Vec::new()
    } else {
        let metas = freshest_subscription_metas(subscriptions);
        let mut eval_relations = relations.clone();
        append_inheritance_breaks_for_metas(state, &metas, &mut eval_relations).await?;
        let revoked = evaluate_access_relations(principal, subscriptions, &eval_relations);
        for subscription in subscriptions.values_mut() {
            subscription.permission_generation = generation;
        }
        revoked
    };
    let mut writer = FrameWriter::new();
    for key in revoked {
        if let Some(subscription) = subscriptions.remove(&key) {
            subscription.task.abort();
            writer.message(&WsServerMessage::Error {
                document_id: Some(subscription.document_id),
                message: "Document not found".to_string(),
            })?;
        }
    }
    writer.message(&WsServerMessage::AccessChanged { relations })?;
    send_frame(socket, writer.finish()).await?;
    Ok(())
}
pub(super) async fn revalidate_document_access(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    document_id: DocumentId,
) -> Result<(), HandlerError> {
    let keys = subscriptions
        .iter()
        .filter(|(_, subscription)| subscription.document_id == document_id)
        .map(|(key, _)| key.clone())
        .collect::<Vec<_>>();
    if keys.is_empty() {
        return Ok(());
    }
    let generation = state
        .dependencies
        .access_repository
        .permission_generation()
        .await?;
    let Some(summary) = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await?
    else {
        for key in keys {
            if let Some(subscription) = subscriptions.remove(&key) {
                subscription.task.abort();
            }
        }
        send_error(socket, Some(document_id), "Document not found".to_string()).await?;
        return Ok(());
    };
    let deleted = summary.deleted_at.is_some();
    let (control, metas) = document_access_context(state, principal, &summary).await?;
    let access = effective_access(principal, control.document_access(&metas[0]), deleted);
    if !access.can_read() {
        for key in keys {
            if let Some(subscription) = subscriptions.remove(&key) {
                subscription.task.abort();
            }
        }
        send_error(socket, Some(document_id), "Document not found".to_string()).await?;
        return Ok(());
    }
    let checked = Instant::now();
    let revision = super::next_meta_revision();
    for key in keys {
        if let Some(subscription) = subscriptions.get_mut(&key) {
            subscription.metas.clone_from(&metas);
            subscription.can_write = access.can_write();
            subscription.deleted = deleted;
            subscription.last_access_check = checked;
            subscription.permission_generation = generation;
            subscription.metas_updated_at = checked;
            subscription.metas_revision = revision;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(in crate::controller) async fn process_ws_message(
    state: &AppState,
    session_id: &str,
    document_id: DocumentId,
    message: WsClientMessage,
    actor_id: Option<UserId>,
    can_write: bool,
) -> Result<WsReply, HandlerError> {
    process_ws_message_inner(
        state,
        None,
        session_id,
        document_id,
        message,
        actor_id,
        can_write,
    )
    .await
}

async fn process_ws_message_inner(
    state: &AppState,
    state_arc: Option<&Arc<AppState>>,
    session_id: &str,
    document_id: DocumentId,
    message: WsClientMessage,
    actor_id: Option<UserId>,
    can_write: bool,
) -> Result<WsReply, HandlerError> {
    if !can_write
        && matches!(
            &message,
            WsClientMessage::DefineShape { .. } | WsClientMessage::SetSection { .. }
        )
    {
        return Err("Forbidden".to_string().into());
    }
    if let WsClientMessage::Awareness { update, .. } = message {
        publish_awareness(state, session_id, document_id, &update);
        return Ok(WsReply::NoChange);
    }
    if matches!(&message, WsClientMessage::AwarenessRequest { .. }) {
        publish_awareness_request(state, document_id);
        return Ok(WsReply::NoChange);
    }
    if matches!(
        &message,
        WsClientMessage::Subscribe { .. } | WsClientMessage::Unsubscribe { .. }
    ) {
        return Err("Invalid subscription command".to_string().into());
    }

    let command = match message {
        WsClientMessage::DefineShape { name, sections, .. } => DocumentCommand::DefineShape {
            name,
            sections: sections.into_iter().collect(),
        },
        WsClientMessage::SetSection { operation, .. } => DocumentCommand::SetSection(operation),
        WsClientMessage::GetSection { section, .. } => {
            let loaded = state
                .dependencies
                .document_repository
                .load_document(document_id)
                .await?
                .ok_or_else(|| "Document not found".to_string())?;
            let document = loaded.document();
            if section != PROPERTIES_SECTION {
                document
                    .section_type(&section)
                    .map_err(|error| error.to_string())?;
            }
            let value = document
                .get_section(&section)
                .map_err(|error| error.to_string())?;
            return Ok(WsReply::Direct(WsServerMessage::Section {
                document_id,
                section,
                present: value.is_some(),
                value,
            }));
        }
        WsClientMessage::Subscribe { .. } | WsClientMessage::Unsubscribe { .. } => {
            return Err("Invalid subscription command".to_string().into());
        }
        WsClientMessage::Awareness { .. } | WsClientMessage::AwarenessRequest { .. } => {
            return Err("Invalid awareness command".to_string().into());
        }
        WsClientMessage::Update { .. } | WsClientMessage::RefreshNotifications => {
            return Err("Invalid update command".to_string().into());
        }
    };

    let outcome = persist_command_inner(
        state,
        state_arc,
        document_id,
        actor_id.ok_or_else(|| "Authentication required".to_string())?,
        command,
    )
    .await?;
    Ok(match outcome {
        Persisted::Stored(_) => WsReply::BroadcastUpdate,
        Persisted::Unchanged { .. } => WsReply::NoChange,
    })
}

#[cfg(test)]
pub(in crate::controller) async fn persist_update(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    update: &[u8],
) -> Result<Persisted, HandlerError> {
    persist_update_fenced_inner(state, None, document_id, actor_id, update, None, None).await
}

async fn persist_update_fenced_async(
    state: &Arc<AppState>,
    document_id: DocumentId,
    actor_id: UserId,
    update: &[u8],
    expected_permission_generation: Option<i64>,
    expected_snapshot_epoch: Option<i64>,
) -> Result<Persisted, HandlerError> {
    persist_update_fenced_inner(
        state,
        Some(state),
        document_id,
        actor_id,
        update,
        expected_permission_generation,
        expected_snapshot_epoch,
    )
    .await
}

#[tracing::instrument(
    name = "crdt.persist_update",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id, update_bytes = update.len())
)]
async fn persist_update_fenced_inner(
    state: &AppState,
    state_arc: Option<&Arc<AppState>>,
    document_id: DocumentId,
    actor_id: UserId,
    update: &[u8],
    expected_permission_generation: Option<i64>,
    expected_snapshot_epoch: Option<i64>,
) -> Result<Persisted, HandlerError> {
    let outcome = state
        .dependencies
        .document_repository
        .append_update_fenced(
            document_id,
            actor_id,
            update,
            expected_permission_generation,
            expected_snapshot_epoch,
        )
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let persisted = publish_outcome(state, document_id, outcome);
    if let Persisted::Stored(ref published) = persisted {
        publish_folder_access_change(state, published).await;
        if !published.detected_notifications.is_empty() {
            if let Some(state_arc) = state_arc {
                crate::controller::notifications::spawn_document_notifications(
                    Arc::clone(state_arc),
                    document_id,
                    published.actor_id,
                    published.detected_notifications.clone(),
                );
            } else {
                crate::controller::notifications::dispatch_document_notifications(
                    state,
                    document_id,
                    published.actor_id,
                    &published.detected_notifications,
                )
                .await;
            }
        }
        if !published.removed_recurring_task_ids.is_empty() {
            if let Some(state_arc) = state_arc {
                crate::controller::notifications::spawn_dismiss_removed_recurring_task_notifications(
                    Arc::clone(state_arc),
                    document_id,
                    published.removed_recurring_task_ids.clone(),
                    published.created_at,
                );
            } else {
                crate::controller::notifications::dismiss_removed_recurring_task_notifications(
                    state,
                    document_id,
                    &published.removed_recurring_task_ids,
                    published.created_at,
                )
                .await;
            }
        }
    }
    Ok(persisted)
}
pub(in crate::controller) enum Persisted {
    Stored(Arc<PublishedUpdate>),
    Unchanged { last_event_id: i64 },
}

impl Persisted {
    pub(in crate::controller) fn event_id(&self) -> i64 {
        match self {
            Self::Stored(event) => event.id,
            Self::Unchanged { last_event_id } => *last_event_id,
        }
    }
    #[cfg(test)]
    pub(in crate::controller) fn stored(
        &self,
    ) -> Option<&crate::ports::repository::DocumentUpdate> {
        match self {
            Self::Stored(event) => Some(event),
            Self::Unchanged { .. } => None,
        }
    }
}
#[tracing::instrument(
    name = "crdt.persist_command",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id)
)]
async fn persist_command_inner(
    state: &AppState,
    state_arc: Option<&Arc<AppState>>,
    document_id: DocumentId,
    actor_id: UserId,
    command: DocumentCommand,
) -> Result<Persisted, HandlerError> {
    let outcome = state
        .dependencies
        .document_repository
        .apply_command(document_id, actor_id, command)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let persisted = publish_outcome(state, document_id, outcome);
    if let Persisted::Stored(ref published) = persisted {
        publish_folder_access_change(state, published).await;
        if !published.detected_notifications.is_empty() {
            if let Some(state_arc) = state_arc {
                crate::controller::notifications::spawn_document_notifications(
                    Arc::clone(state_arc),
                    document_id,
                    published.actor_id,
                    published.detected_notifications.clone(),
                );
            } else {
                crate::controller::notifications::dispatch_document_notifications(
                    state,
                    document_id,
                    published.actor_id,
                    &published.detected_notifications,
                )
                .await;
            }
        }
        if !published.removed_recurring_task_ids.is_empty() {
            if let Some(state_arc) = state_arc {
                crate::controller::notifications::spawn_dismiss_removed_recurring_task_notifications(
                    Arc::clone(state_arc),
                    document_id,
                    published.removed_recurring_task_ids.clone(),
                    published.created_at,
                );
            } else {
                crate::controller::notifications::dismiss_removed_recurring_task_notifications(
                    state,
                    document_id,
                    &published.removed_recurring_task_ids,
                    published.created_at,
                )
                .await;
            }
        }
    }
    Ok(persisted)
}
pub(in crate::controller) async fn publish_folder_access_change(
    state: &AppState,
    published: &PublishedUpdate,
) {
    match published.folder_access_change {
        FolderAccessChange::None => {}
        FolderAccessChange::BroadcastAll => {
            if let Err(error) = publish_inheritance_change(state, &[]).await {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to publish folder access change"
                );
            }
        }
    }
}

pub(in crate::controller) fn publish_outcome(
    state: &AppState,
    document_id: DocumentId,
    outcome: UpdateOutcome,
) -> Persisted {
    let event = match outcome {
        UpdateOutcome::Stored(event) => event,
        UpdateOutcome::Unchanged { last_event_id } => {
            return Persisted::Unchanged { last_event_id };
        }
    };
    Persisted::Stored(publish_update(state, document_id, event))
}
