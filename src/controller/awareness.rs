use crate::ports::repository::DocumentId;
use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, MutexGuard, PoisonError},
};
use yrs::encoding::{
    read::{Cursor, Read},
    write::Write,
};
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
struct AwarenessState {
    documents: HashMap<DocumentId, Clients>,
    sessions: HashMap<String, HashSet<DocumentId>>,
}

impl AwarenessState {
    fn detach_session_document(&mut self, session_id: &str, document_id: DocumentId) {
        let remove_session = if let Some(docs) = self.sessions.get_mut(session_id) {
            docs.remove(&document_id);
            docs.is_empty()
        } else {
            false
        };
        if remove_session {
            self.sessions.remove(session_id);
        }
    }
}

#[derive(Default)]
pub(super) struct AwarenessOwners {
    state: Mutex<AwarenessState>,
}

impl AwarenessOwners {
    fn lock(&self) -> MutexGuard<'_, AwarenessState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
    pub(super) fn publish(
        &self,
        document_id: DocumentId,
        session_id: &str,
        update: &[u8],
        relay: impl FnOnce(&[u8]),
    ) {
        let entries = decode(update);
        if let Some(entries) = entries {
            let mut state = self.lock();
            let (owns_any, displaced, doc_empty) = {
                let clients = state.documents.entry(document_id).or_default();
                let displaced = record(clients, session_id, &entries);
                let owns_any = clients.values().any(|owner| owner.session_id == session_id);
                let mut detached_prev = Vec::new();
                for prev in displaced {
                    if !clients.values().any(|owner| owner.session_id == prev) {
                        detached_prev.push(prev);
                    }
                }
                (owns_any, detached_prev, clients.is_empty())
            };
            if doc_empty {
                state.documents.remove(&document_id);
            }
            if owns_any {
                state
                    .sessions
                    .entry(session_id.to_owned())
                    .or_default()
                    .insert(document_id);
            } else {
                state.detach_session_document(session_id, document_id);
            }
            for prev in displaced {
                state.detach_session_document(&prev, document_id);
            }
        }
        relay(update);
    }
    pub(super) fn release(
        &self,
        document_id: DocumentId,
        session_id: &str,
        relay: impl FnOnce(&[u8]),
    ) {
        let removed = {
            let mut state = self.lock();
            state.detach_session_document(session_id, document_id);
            let Some(clients) = state.documents.get_mut(&document_id) else {
                return;
            };
            let removed = take_owned(clients, session_id);
            if clients.is_empty() {
                state.documents.remove(&document_id);
            }
            removed
        };
        if !removed.is_empty() {
            relay(&encode_removal(&removed));
        }
    }
    pub(super) fn release_all(&self, session_id: &str, mut relay: impl FnMut(DocumentId, &[u8])) {
        let removals: Vec<(DocumentId, Vec<(u64, u64)>)> = {
            let mut state = self.lock();
            let Some(doc_ids) = state.sessions.remove(session_id) else {
                return;
            };
            let mut removals = Vec::with_capacity(doc_ids.len());
            for document_id in doc_ids {
                if let Some(clients) = state.documents.get_mut(&document_id) {
                    let removed = take_owned(clients, session_id);
                    if clients.is_empty() {
                        state.documents.remove(&document_id);
                    }
                    if !removed.is_empty() {
                        removals.push((document_id, removed));
                    }
                }
            }
            removals
        };
        for (document_id, removed) in removals {
            relay(document_id, &encode_removal(&removed));
        }
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.lock().documents.len()
    }

    #[cfg(test)]
    fn session_count(&self) -> usize {
        self.lock().sessions.len()
    }
}
fn record(clients: &mut Clients, session_id: &str, entries: &[Entry]) -> Vec<String> {
    let mut displaced = Vec::new();
    for entry in entries {
        if !entry.removed {
            if let Some(prev) = clients.insert(
                entry.client_id,
                Owner {
                    session_id: session_id.to_owned(),
                    clock: entry.clock,
                },
            ) && prev.session_id != session_id
                && !displaced.contains(&prev.session_id)
            {
                displaced.push(prev.session_id);
            }
        } else if clients
            .get(&entry.client_id)
            .is_some_and(|owner| owner.session_id == session_id)
        {
            clients.remove(&entry.client_id);
        }
    }
    displaced
}

fn take_owned(clients: &mut Clients, session_id: &str) -> Vec<(u64, u64)> {
    clients
        .extract_if(|_, owner| owner.session_id == session_id)
        .map(|(client_id, owner)| (client_id, owner.clock))
        .collect()
}
fn decode(update: &[u8]) -> Option<Vec<Entry>> {
    let mut cursor = Cursor::new(update);
    let count: usize = cursor.read_var().ok()?;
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
fn encode_removal(removed: &[(u64, u64)]) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.write_var(removed.len());
    for &(client_id, clock) in removed {
        bytes.write_var(client_id);
        bytes.write_var(clock);
        bytes.write_string(REMOVED_STATE);
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(entries: &[(u64, u64, &str)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.write_var(entries.len());
        for &(client_id, clock, state) in entries {
            bytes.write_var(client_id);
            bytes.write_var(clock);
            bytes.write_string(state);
        }
        bytes
    }

    fn released(owners: &AwarenessOwners, document_id: DocumentId, session: &str) -> Vec<Vec<u8>> {
        let mut relayed = Vec::new();
        owners.release(document_id, session, |update| relayed.push(update.to_vec()));
        relayed
    }
    #[test]
    fn a_malformed_update_is_relayed_but_not_tracked() {
        let owners = AwarenessOwners::default();
        let document_id = DocumentId::new();
        for malformed in [&b"not an update"[..], &[1, 2, 3, 4], &[]] {
            let mut relayed = None;
            owners.publish(document_id, "a", malformed, |update| {
                relayed = Some(update.to_vec());
            });
            assert_eq!(relayed.as_deref(), Some(malformed));
        }
        assert_eq!(owners.len(), 0);
        assert_eq!(owners.session_count(), 0);
    }
    #[test]
    fn only_the_owning_connection_forgets_or_releases_a_client() {
        let owners = AwarenessOwners::default();
        let document_id = DocumentId::new();
        owners.publish(document_id, "a", &update(&[(42, 3, "{}")]), |_| {});
        owners.publish(document_id, "b", &update(&[(42, 3, "null")]), |_| {});
        assert!(released(&owners, document_id, "b").is_empty());
        assert_eq!(
            released(&owners, document_id, "a"),
            [update(&[(42, 3, "null")])]
        );
        assert_eq!(owners.len(), 0);
        assert_eq!(owners.session_count(), 0);
        owners.publish(document_id, "a", &update(&[(42, 4, "{}")]), |_| {});
        owners.publish(document_id, "a", &update(&[(42, 5, "null")]), |_| {});
        assert!(released(&owners, document_id, "a").is_empty());
        assert_eq!(owners.len(), 0);
        assert_eq!(owners.session_count(), 0);
    }
    #[test]
    fn releasing_a_connection_covers_every_document_it_published_to() {
        let owners = AwarenessOwners::default();
        let first = DocumentId::new();
        let second = DocumentId::new();
        owners.publish(first, "a", &update(&[(1, 1, "{}")]), |_| {});
        owners.publish(second, "a", &update(&[(2, 7, "{}")]), |_| {});
        owners.publish(second, "b", &update(&[(3, 1, "{}")]), |_| {});

        let mut relayed = Vec::new();
        owners.release_all("a", |document_id, update| {
            relayed.push((document_id, update.to_vec()));
        });
        relayed.sort_by_key(|(document_id, _)| *document_id == second);
        assert_eq!(
            relayed,
            [
                (first, update(&[(1, 1, "null")])),
                (second, update(&[(2, 7, "null")])),
            ]
        );
        assert_eq!(owners.len(), 1);
        assert_eq!(owners.session_count(), 1);
    }
    #[test]
    fn relay_runs_without_holding_the_owners_mutex_and_cleans_displaced_sessions() {
        let owners = AwarenessOwners::default();
        let doc = DocumentId::new();
        let mut publish_unlocked = false;
        owners.publish(doc, "a", &update(&[(7, 1, "{}")]), |_| {
            publish_unlocked = owners.state.try_lock().is_ok();
        });
        assert!(publish_unlocked);

        owners.publish(doc, "b", &update(&[(7, 2, "{}")]), |_| {});
        assert_eq!(owners.session_count(), 1);

        let mut release_unlocked = false;
        owners.release(doc, "b", |_| {
            release_unlocked = owners.state.try_lock().is_ok();
        });
        assert!(release_unlocked);
        assert_eq!(owners.len(), 0);
        assert_eq!(owners.session_count(), 0);

        owners.publish(doc, "c", &update(&[(9, 1, "{}")]), |_| {});
        let mut release_all_unlocked = false;
        owners.release_all("c", |_, _| {
            release_all_unlocked = owners.state.try_lock().is_ok();
        });
        assert!(release_all_unlocked);
        assert_eq!(owners.len(), 0);
        assert_eq!(owners.session_count(), 0);
    }
}
