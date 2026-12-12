//! WebSocket write handling, commands, persistence, and access revalidation.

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
            PublishedUpdate, publish_awareness, publish_awareness_request, publish_update,
            release_awareness,
        },
        router::AppState,
        ws_protocol::{
            FrameWriter, UpdateRefusal, WsClientMessage, WsReply, WsServerMessage,
            WsSubscriptionMode, assemble_update, ends_update, send_error, send_frame,
            send_update_rejected, send_ws_message,
        },
    },
    crdt::PROPERTIES_SECTION,
    ports::repository::{DocumentCommand, DocumentId, UpdateOutcome, UserId},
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
    ) -> bool {
        // FR-COLLAB-018: every update gets exactly one answer, in order,
        // naming it by its update id. A chunked transfer is collected to its
        // last chunk, also when it will be refused, so that the answer can
        // name it; one that breaks off is answered on its last chunk, with
        // no id, since no complete update arrived.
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
        // Bytes that are not an update are named by their hash; they are
        // refused as invalid when stored.
        let update_id = crate::crdt::update_id(&update)
            .unwrap_or_else(|_| crate::crdt::update_hash_id(&update));
        match self.store_update(socket, document_id, &update).await {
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

    /// Stores a complete update and returns the event that holds it: its own,
    /// or the newest one when it added nothing (FR-COLLAB-020).
    async fn store_update(
        &mut self,
        socket: &mut WebSocket,
        document_id: DocumentId,
        update: &[u8],
    ) -> Result<i64, UpdateRefusal> {
        let has_writable_mode = self.subscriptions.values().any(|subscription| {
            subscription.document_id == document_id && subscription.mode.accepts_writes()
        });
        let actor_id = match (has_writable_mode, self.actor_id) {
            // The client wrote before its subscription was in place or after
            // it ended; it may send the update again once subscribed.
            (false, _) => return Err(UpdateRefusal::for_now("No writable subscription")),
            // The connection's session ended or never began
            // (FR-SESSION-011): that says nothing about the update.
            (true, None) => return Err(UpdateRefusal::for_now("Authentication required")),
            (true, Some(actor_id)) => match revalidate_write_access(
                self.state,
                socket,
                self.session_id,
                self.principal,
                document_id,
                self.subscriptions,
            )
            .await
            {
                Ok(true) => actor_id,
                Ok(false) => return Err(UpdateRefusal::of_update("Forbidden")),
                Err(error) => return Err(UpdateRefusal::from_error(error)),
            },
        };
        let outcome = persist_update(self.state, document_id, actor_id, update)
            .await
            .map_err(UpdateRefusal::from_error)?;
        Ok(outcome.event_id())
    }
}

pub(super) async fn handle_ws_command(
    state: &AppState,
    socket: &mut WebSocket,
    session_id: &str,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    actor_id: Option<UserId>,
    message: WsClientMessage,
) -> Result<(), HandlerError> {
    let document_id = message.document_id();
    if !subscriptions
        .values()
        .any(|subscription| subscription.document_id == document_id)
    {
        return Err("Subscribe to the document before sending commands"
            .to_string()
            .into());
    }
    if matches!(message, WsClientMessage::GetSection { .. }) {
        // FR-ACCESS-006: revalidate read access before serving section data.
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
        )
        .await?
    {
        return Err("Forbidden".to_string().into());
    }
    match process_ws_message(state, session_id, document_id, message, actor_id, is_write).await? {
        WsReply::Direct(message) => Ok(send_ws_message(socket, &message).await?),
        WsReply::BroadcastUpdate | WsReply::NoChange => Ok(()),
    }
}

async fn revalidate_write_access(
    state: &AppState,
    socket: &mut WebSocket,
    session_id: &str,
    principal: &AccessPrincipal,
    document_id: DocumentId,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
) -> Result<bool, HandlerError> {
    let now = Instant::now();
    {
        let writable = subscriptions
            .values()
            .filter(|subscription| subscription.document_id == document_id)
            .collect::<Vec<_>>();
        if writable.is_empty() {
            return Ok(false);
        }
        if writable
            .iter()
            .all(|subscription| !subscription.check_due(now))
        {
            return Ok(writable.iter().any(|subscription| subscription.can_write));
        }
    }
    // NFR-WS-005: the documents of the connection whose check is due are
    // checked with this one, in one bounded batch, so a burst of edits
    // across a page's entries and rows costs one check per window, not one
    // per document.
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
    Ok(alive
        .get(&document_id)
        .is_some_and(|(can_write, _, _)| *can_write))
}

/// The documents one write check covers (FR-COLLAB-004, NFR-WS-005): the
/// written `document_id` first, then at most `MAX_WRITE_CHECK_BATCH - 1`
/// others whose check is due at `now`. Those the connection can write go
/// first, as the ones a write is likeliest to reach next, and among them
/// the longest unchecked.
pub(in crate::controller) fn write_check_batch(
    subscriptions: &HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    document_id: DocumentId,
    now: Instant,
) -> Vec<DocumentId> {
    // Per due document: whether a subscription to it can write, and its
    // oldest check.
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

/// Selects the freshest cached `DocumentMeta` per document across all active
/// subscriptions deterministically so `apply_access_relations` never depends on
/// `HashMap` iteration order or unions divergent snapshots of the same document.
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

/// Re-evaluates all open subscriptions in memory against a fresh relation
/// snapshot using one shared `AccessControl` (`O(S + R)`). Returns the keys
/// whose read access was revoked.
pub(in crate::controller) fn evaluate_access_relations(
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    relations: &[AccessRelation],
) -> Vec<(DocumentId, WsSubscriptionMode)> {
    let mut revoked = Vec::new();
    if subscriptions.is_empty() {
        return revoked;
    }
    // Build one `AccessControl` over the freshest cached metadata per document
    // and evaluate via `document_access_by_id` so `document_context` never
    // unions a newer snapshot with an older cached copy in `MemoryStore`.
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

/// Applies a fresh relation snapshot to every open subscription on this
/// connection. Loads `inherit = none` policy rows for currently subscribed
/// documents/ancestors into the server-side evaluation copy (without adding
/// them to the client-bound `AccessChanged` payload, `FR-ACCESS-019`) so
/// revoking a direct grant on a private document immediately tears down its
/// subscription.
pub(super) async fn apply_access_relations(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    relations: Vec<AccessRelation>,
) -> Result<(), HandlerError> {
    let revoked = if subscriptions.is_empty() {
        Vec::new()
    } else {
        let metas = freshest_subscription_metas(subscriptions);
        let mut eval_relations = relations.clone();
        append_inheritance_breaks_for_metas(state, &metas, &mut eval_relations).await?;
        evaluate_access_relations(principal, subscriptions, &eval_relations)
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

/// Re-evaluates the subscriptions for one document after its folder, parent,
/// content type, or trash state changed.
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
            subscription.metas_updated_at = checked;
            subscription.metas_revision = revision;
        }
    }
    Ok(())
}

pub(in crate::controller) async fn process_ws_message(
    state: &AppState,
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
        // Updates arrive through `handle_update`.
        WsClientMessage::Update { .. } => {
            return Err("Invalid update command".to_string().into());
        }
    };

    let outcome = persist_command(
        state,
        document_id,
        actor_id.ok_or_else(|| "Authentication required".to_string())?,
        command,
    )
    .await?;
    Ok(match outcome {
        Persisted::Stored(_) => WsReply::BroadcastUpdate,
        // The command changed nothing, such as defining the shape the
        // document already has (FR-COLLAB-020).
        Persisted::Unchanged { .. } => WsReply::NoChange,
    })
}

#[tracing::instrument(
    name = "crdt.persist_update",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id, update_bytes = update.len())
)]
pub(in crate::controller) async fn persist_update(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    update: &[u8],
) -> Result<Persisted, HandlerError> {
    let outcome = state
        .dependencies
        .document_repository
        .append_update(document_id, actor_id, update)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    Ok(publish_outcome(state, document_id, outcome))
}

/// What became of a change: stored, and relayed as its subscribers share
/// it, or already held (`FR-COLLAB-020`).
pub(in crate::controller) enum Persisted {
    Stored(Arc<PublishedUpdate>),
    Unchanged { last_event_id: i64 },
}

impl Persisted {
    /// The event that holds the change: the stored one, or the newest the
    /// document had when it already held it.
    pub(in crate::controller) fn event_id(&self) -> i64 {
        match self {
            Self::Stored(event) => event.id,
            Self::Unchanged { last_event_id } => *last_event_id,
        }
    }

    /// The stored update, if the change was stored.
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

/// Makes a client's document command on the document the repository holds
/// and relays what it changed, as [`persist_update`] does for an update. The
/// server's edits to a document it holds share one CRDT client, and the
/// stored update holds only this edit (NFR-RELIABILITY-015,
/// NFR-RELIABILITY-018).
#[tracing::instrument(
    name = "crdt.persist_command",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id)
)]
async fn persist_command(
    state: &AppState,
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
    Ok(publish_outcome(state, document_id, outcome))
}

/// Relays a stored change; one that changed nothing is not relayed.
pub(in crate::controller) fn publish_outcome(
    state: &AppState,
    document_id: DocumentId,
    outcome: UpdateOutcome,
) -> Persisted {
    // FR-COLLAB-020: an update that added nothing was not stored, so there
    // is nothing to relay.
    let event = match outcome {
        UpdateOutcome::Stored(event) => event,
        UpdateOutcome::Unchanged { last_event_id } => {
            return Persisted::Unchanged { last_event_id };
        }
    };
    // FR-COLLAB-019: no access check follows. What access depends on (the
    // content type, folder, parent, and a blob's referrers) is kept out of
    // the CRDT, so an update cannot change it; the paths that change it
    // publish the change themselves.
    Persisted::Stored(publish_update(state, document_id, event))
}
