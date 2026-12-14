use std::{
    collections::HashMap,
    hash::Hash,
    sync::{Mutex, MutexGuard, PoisonError},
};

use tokio::sync::broadcast;
const FIRST_SWEEP: usize = 64;

pub(super) struct Topics<K, T> {
    capacity: usize,
    inner: Mutex<Inner<K, T>>,
}

struct Inner<K, T> {
    channels: HashMap<K, broadcast::Sender<T>>,
    sweep_at: usize,
}

impl<K: Eq + Hash, T: Clone> Topics<K, T> {
    pub(super) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            inner: Mutex::new(Inner {
                channels: HashMap::new(),
                sweep_at: FIRST_SWEEP,
            }),
        }
    }
    fn lock(&self) -> MutexGuard<'_, Inner<K, T>> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }
    pub(super) fn subscribe(&self, key: K) -> broadcast::Receiver<T> {
        let mut inner = self.lock();
        if inner.channels.len() >= inner.sweep_at {
            inner
                .channels
                .retain(|_, sender| sender.receiver_count() > 0);
            inner.sweep_at = (inner.channels.len() * 2).max(FIRST_SWEEP);
        }
        inner
            .channels
            .entry(key)
            .or_insert_with(|| broadcast::channel(self.capacity).0)
            .subscribe()
    }
    pub(super) fn has_listeners(&self, key: &K) -> bool {
        self.lock()
            .channels
            .get(key)
            .is_some_and(|sender| sender.receiver_count() > 0)
    }
    pub(super) fn active_keys(&self, predicate: impl Fn(&K) -> bool) -> Vec<K>
    where
        K: Clone,
    {
        self.lock()
            .channels
            .iter()
            .filter(|(key, sender)| sender.receiver_count() > 0 && predicate(key))
            .map(|(key, _)| key.clone())
            .collect()
    }
    pub(super) fn publish(&self, key: &K, value: T) {
        let mut inner = self.lock();
        let Some(sender) = inner.channels.get(key) else {
            return;
        };
        if sender.send(value).is_err() {
            inner.channels.remove(key);
        }
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.lock().channels.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_topic_lives_only_while_someone_listens() {
        let topics = Topics::<u32, &str>::new(8);
        topics.publish(&1, "lost");
        assert_eq!(topics.len(), 0);

        let mut first = topics.subscribe(1);
        let mut second = topics.subscribe(1);
        topics.publish(&1, "hello");
        assert_eq!(first.try_recv().unwrap(), "hello");
        assert_eq!(second.try_recv().unwrap(), "hello");
        assert_eq!(topics.len(), 1);
        drop(first);
        topics.publish(&1, "still here");
        assert_eq!(second.try_recv().unwrap(), "still here");
        drop(second);
        topics.publish(&1, "lost");
        assert_eq!(topics.len(), 0);
    }
    #[test]
    fn abandoned_topics_are_swept_without_a_publish() {
        let topics = Topics::<usize, ()>::new(1);
        for key in 0..10 * FIRST_SWEEP {
            drop(topics.subscribe(key));
        }
        assert!(topics.len() <= FIRST_SWEEP);
        let mut kept: Vec<_> = (0..2 * FIRST_SWEEP)
            .map(|key| topics.subscribe(key))
            .collect();
        for key in 10_000..10_000 + 10 * FIRST_SWEEP {
            drop(topics.subscribe(key));
        }
        for key in 0..kept.len() {
            topics.publish(&key, ());
        }
        assert!(kept.iter_mut().all(|receiver| receiver.try_recv().is_ok()));
    }
}
