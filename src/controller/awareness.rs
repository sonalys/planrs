//! Which connection publishes each awareness client of a document, so the
//! clients a connection published leave with it (DR-0036).
//!
//! An awareness update, in the Yjs encoding, lists for each client its id,
//! a clock, and its state as JSON; the state `null` means the client left.
//! The registry keeps the id, the clock, and the connection that published
//! it last, never the state (`NFR-PRESENCE-001`).

use crate::ports::repository::DocumentId;
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, PoisonError},
};
use yrs::encoding::{
    read::{Cursor, Read},
    write::Write,
};

/// The JSON state of a client that left.
const REMOVED_STATE: &str = "null";

type Clients = HashMap<u64, Owner>;

struct Owner {
    session_id: String,
    clock: u64,
}

struct Entry {
    client_id: u64,
    clock: u64,
    removed: bool,
}

#[derive(Default)]
pub(super) struct AwarenessOwners {
    documents: Mutex<HashMap<DocumentId, Clients>>,
}

impl AwarenessOwners {
    // Every statement leaves the map consistent, so a panic in another
    // holder leaves nothing to repair.
    fn lock(&self) -> MutexGuard<'_, HashMap<DocumentId, Clients>> {
        self.documents
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Records that `session_id` publishes the clients in `update`, then
    /// hands the update, unchanged, to `relay`. A malformed update is
    /// relayed without being recorded.
    ///
    /// `relay` runs under the registry lock, so subscribers receive a
    /// removal and a later publish of the same client in the order the
    /// registry saw them.
    pub(super) fn publish(
        &self,
        document_id: DocumentId,
        session_id: &str,
        update: String,
        relay: impl FnOnce(String),
    ) {
        let entries = decode(&update);
        let mut documents = self.lock();
        if let Some(entries) = entries {
            let clients = documents.entry(document_id).or_default();
            record(clients, session_id, &entries);
            if clients.is_empty() {
                documents.remove(&document_id);
            }
        }
        relay(update);
    }

    /// Forgets the clients `session_id` still owns on `document_id` and
    /// hands `relay` the update that removes them, if it owned any.
    pub(super) fn release(
        &self,
        document_id: DocumentId,
        session_id: &str,
        relay: impl FnOnce(String),
    ) {
        let mut documents = self.lock();
        let Some(clients) = documents.get_mut(&document_id) else {
            return;
        };
        let removed = take_owned(clients, session_id);
        if clients.is_empty() {
            documents.remove(&document_id);
        }
        if !removed.is_empty() {
            relay(encode_removal(&removed));
        }
    }

    /// [`Self::release`] for every document `session_id` published to.
    pub(super) fn release_all(&self, session_id: &str, mut relay: impl FnMut(DocumentId, String)) {
        self.lock().retain(|document_id, clients| {
            let removed = take_owned(clients, session_id);
            if !removed.is_empty() {
                relay(*document_id, encode_removal(&removed));
            }
            !clients.is_empty()
        });
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.lock().len()
    }
}

/// A client published again, through any connection, belongs to that
/// connection. A removal forgets a client only for the connection that owns
/// it: another connection passing on a timeout must not release it.
fn record(clients: &mut Clients, session_id: &str, entries: &[Entry]) {
    for entry in entries {
        if !entry.removed {
            clients.insert(
                entry.client_id,
                Owner {
                    session_id: session_id.to_owned(),
                    clock: entry.clock,
                },
            );
        } else if clients
            .get(&entry.client_id)
            .is_some_and(|owner| owner.session_id == session_id)
        {
            clients.remove(&entry.client_id);
        }
    }
}

fn take_owned(clients: &mut Clients, session_id: &str) -> Vec<(u64, u64)> {
    clients
        .extract_if(|_, owner| owner.session_id == session_id)
        .map(|(client_id, owner)| (client_id, owner.clock))
        .collect()
}

/// Reads the entries of a base64 awareness update, or `None` when it is not
/// one.
fn decode(update: &str) -> Option<Vec<Entry>> {
    let bytes = BASE64.decode(update).ok()?;
    let mut cursor = Cursor::new(&bytes);
    let count: usize = cursor.read_var().ok()?;
    // `count` comes from the client: grow with the entries actually read.
    let mut entries = Vec::new();
    for _ in 0..count {
        let client_id = cursor.read_var().ok()?;
        let clock = cursor.read_var().ok()?;
        let removed = cursor.read_string().ok()? == REMOVED_STATE;
        entries.push(Entry {
            client_id,
            clock,
            removed,
        });
    }
    Some(entries)
}

/// The base64 awareness update that removes each `(client id, clock)`.
/// Yjs removes a client's state on an entry with the clock it already holds
/// and the state `null`.
fn encode_removal(removed: &[(u64, u64)]) -> String {
    let mut bytes = Vec::new();
    bytes.write_var(removed.len());
    for &(client_id, clock) in removed {
        bytes.write_var(client_id);
        bytes.write_var(clock);
        bytes.write_string(REMOVED_STATE);
    }
    BASE64.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(entries: &[(u64, u64, &str)]) -> String {
        let mut bytes = Vec::new();
        bytes.write_var(entries.len());
        for &(client_id, clock, state) in entries {
            bytes.write_var(client_id);
            bytes.write_var(clock);
            bytes.write_string(state);
        }
        BASE64.encode(bytes)
    }

    fn released(owners: &AwarenessOwners, document_id: DocumentId, session: &str) -> Vec<String> {
        let mut relayed = Vec::new();
        owners.release(document_id, session, |update| relayed.push(update));
        relayed
    }

    // FR-PRESENCE-016
    #[test]
    fn a_malformed_update_is_relayed_but_not_tracked() {
        let owners = AwarenessOwners::default();
        let document_id = DocumentId::new();
        for malformed in ["not base64!", "AQIDBA==", ""] {
            let mut relayed = None;
            owners.publish(document_id, "a", malformed.to_string(), |update| {
                relayed = Some(update);
            });
            assert_eq!(relayed.as_deref(), Some(malformed));
        }
        assert_eq!(owners.len(), 0);
    }

    // FR-PRESENCE-016
    #[test]
    fn only_the_owning_connection_forgets_or_releases_a_client() {
        let owners = AwarenessOwners::default();
        let document_id = DocumentId::new();
        owners.publish(document_id, "a", update(&[(42, 3, "{}")]), drop);

        // Another connection passing on a timeout does not take the client.
        owners.publish(document_id, "b", update(&[(42, 3, "null")]), drop);
        assert!(released(&owners, document_id, "b").is_empty());
        assert_eq!(
            released(&owners, document_id, "a"),
            [update(&[(42, 3, "null")])]
        );
        assert_eq!(owners.len(), 0);

        // The owner's own removal forgets the client.
        owners.publish(document_id, "a", update(&[(42, 4, "{}")]), drop);
        owners.publish(document_id, "a", update(&[(42, 5, "null")]), drop);
        assert!(released(&owners, document_id, "a").is_empty());
        assert_eq!(owners.len(), 0);
    }

    // FR-PRESENCE-016
    #[test]
    fn releasing_a_connection_covers_every_document_it_published_to() {
        let owners = AwarenessOwners::default();
        let first = DocumentId::new();
        let second = DocumentId::new();
        owners.publish(first, "a", update(&[(1, 1, "{}")]), drop);
        owners.publish(second, "a", update(&[(2, 7, "{}")]), drop);
        owners.publish(second, "b", update(&[(3, 1, "{}")]), drop);

        let mut relayed = Vec::new();
        owners.release_all("a", |document_id, update| {
            relayed.push((document_id, update));
        });
        relayed.sort_by_key(|(document_id, _)| *document_id == second);
        assert_eq!(
            relayed,
            [
                (first, update(&[(1, 1, "null")])),
                (second, update(&[(2, 7, "null")])),
            ]
        );
        // The other connection's client stays.
        assert_eq!(owners.len(), 1);
    }
}
