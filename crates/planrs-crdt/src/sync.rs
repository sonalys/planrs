#[cfg(feature = "server")]
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use yrs::{Doc, ReadTxn, StateVector, Transact, Update, updates::decoder::Decode};

#[cfg(feature = "server")]
use crate::LocalChanges;
use crate::labels::root_labels;
#[cfg(feature = "server")]
use crate::update_skim::{MAX_TYPE_DEPTH, SkimError};
use crate::{CrdtDocument, CrdtError, lock, rich_text_bridge, update_skim};
pub const MAX_ROOTS: usize = 65_536;
pub(crate) const EMPTY_UPDATE: [u8; 2] = [0, 0];
#[derive(Clone, Default)]
pub(crate) struct UpdateRecorder {
    updates: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl UpdateRecorder {
    const KEY: &'static str = "update_recorder";
    #[cfg(feature = "server")]
    const EDIT_KEY: &'static str = "edit_recorder";
    pub(crate) fn subscribe(&self, doc: &Doc) {
        self.subscribe_as(doc, Self::KEY);
    }

    fn subscribe_as(&self, doc: &Doc, key: &'static str) {
        let updates = self.updates.clone();
        doc.transact_mut()
            .observe_update_v1(key, move |_txn, event| {
                lock(&updates).push(event.update.clone());
            });
    }
    #[cfg(feature = "server")]
    fn unsubscribe(doc: &Doc, key: &'static str) {
        let _ = doc.unobserve_update_v1(key);
    }

    pub(crate) fn len(&self) -> usize {
        lock(&self.updates).len()
    }

    fn truncate(&self, len: usize) {
        lock(&self.updates).truncate(len);
    }

    fn clear(&self) {
        lock(&self.updates).clear();
    }
    pub(crate) fn take(&self) -> Result<Vec<u8>, CrdtError> {
        let updates = std::mem::take(&mut *lock(&self.updates));
        if updates.is_empty() {
            return Ok(EMPTY_UPDATE.to_vec());
        }
        yrs::merge_updates_v1(&updates).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
    }
}

struct TrackDirtyGuard(Arc<AtomicBool>);

impl TrackDirtyGuard {
    fn begin(flag: &Arc<AtomicBool>) -> Self {
        flag.store(true, Ordering::Relaxed);
        Self(Arc::clone(flag))
    }
}

impl Drop for TrackDirtyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

impl CrdtDocument {
    pub fn enable_update_recording(&mut self) {
        if self.update_recorder.is_none() {
            let recorder = UpdateRecorder::default();
            recorder.subscribe(&self.doc);
            self.update_recorder = Some(recorder);
        }
        if self.entries_view.is_none() {
            self.absorb_local_changes();
            self.entries_view = Some(self.read_entries_view());
            self.label_view = Some(root_labels(&self.doc.transact()));
            if self.page.is_some() {
                self.property_view = self.get_properties().ok();
            }
        }
    }
    pub fn take_recorded_update(&mut self) -> Result<Vec<u8>, CrdtError> {
        self.update_recorder
            .as_ref()
            .map_or_else(|| Ok(EMPTY_UPDATE.to_vec()), UpdateRecorder::take)
    }
    pub fn clear_recorded_updates(&mut self) {
        if let Some(recorder) = &self.update_recorder {
            recorder.clear();
        }
    }
    #[cfg(feature = "server")]
    pub fn edit_and_encode_delta<T>(
        &mut self,
        edit: impl FnOnce(&mut Self) -> Result<T, CrdtError>,
    ) -> (Result<T, CrdtError>, Option<Vec<u8>>) {
        self.take_section_changes();
        self.properties_changed.store(false, Ordering::Relaxed);
        self.references_changed.store(false, Ordering::Relaxed);
        self.mentions_changed.store(false, Ordering::Relaxed);
        self.commenters_changed.store(false, Ordering::Relaxed);
        self.automations_changed.store(false, Ordering::Relaxed);
        self.page_blocks_changed.store(false, Ordering::Relaxed);
        lock(&self.notifications_dirty).clear();
        self.traces_changed.store(false, Ordering::Relaxed);
        let recorder = UpdateRecorder::default();
        recorder.subscribe_as(&self.doc, UpdateRecorder::EDIT_KEY);
        self.edit_recorder = Some(recorder.clone());
        let result = edit(self);
        self.edit_recorder = None;
        UpdateRecorder::unsubscribe(&self.doc, UpdateRecorder::EDIT_KEY);
        self.forget_tracked();
        self.local_changes = LocalChanges::default();
        self.structure_changed.store(false, Ordering::Relaxed);
        self.automation_storage_changed
            .store(false, Ordering::Relaxed);
        if recorder.len() == 0 {
            return (result, None);
        }
        match recorder.take() {
            Ok(delta) => (result, Some(delta)),
            Err(error) => (Err(error), Some(Vec::new())),
        }
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.encode_state", skip_all)
    )]
    pub fn encode_state(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }
    #[cfg(feature = "server")]
    pub fn held_clocks(&self) -> impl Fn(u64) -> u32 + '_ {
        let held = std::cell::OnceCell::new();
        move |client| {
            held.get_or_init(|| self.doc.transact().state_vector())
                .get(&yrs::block::ClientID::new(client))
        }
    }
    #[must_use]
    pub fn client_id(&self) -> u64 {
        self.doc.client_id().get()
    }
    #[must_use]
    pub fn take_structure_changed(&self) -> bool {
        self.structure_changed.swap(false, Ordering::Relaxed)
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.state_vector", skip_all)
    )]
    pub fn state_vector(&self) -> StateVector {
        self.doc.transact().state_vector()
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.encode_state_since", skip_all)
    )]
    pub fn encode_state_since(&self, state_vector: &StateVector) -> Vec<u8> {
        self.doc.transact().encode_state_as_update_v1(state_vector)
    }
    #[cfg(feature = "server")]
    #[tracing::instrument(name = "crdt.encode_rest", skip_all)]
    pub fn encode_rest(&self, known: &StateVector) -> Option<Vec<u8>> {
        let txn = self.doc.transact();
        let held = txn.state_vector();
        let mut shared = false;
        for (client, clock) in known.iter() {
            let ours = held.get(client);
            if *clock > ours {
                return None;
            }
            shared |= *clock > 0 && ours > 0;
        }
        shared.then(|| txn.encode_state_as_update_v1(known))
    }
    #[cfg(feature = "server")]
    pub fn take_section_changes(&self) -> Vec<String> {
        std::mem::take(&mut *lock(&self.section_changes))
            .into_iter()
            .collect()
    }
    #[cfg(feature = "server")]
    pub fn take_references_changed(&self) -> bool {
        self.references_changed.swap(false, Ordering::Relaxed)
    }
    pub fn take_mentions_changed(&self) -> bool {
        self.mentions_changed.swap(false, Ordering::Relaxed)
    }
    pub fn take_commenters_changed(&self) -> bool {
        self.commenters_changed.swap(false, Ordering::Relaxed)
    }
    #[cfg(feature = "server")]
    pub fn take_automations_changed(&self) -> bool {
        self.automations_changed.swap(false, Ordering::Relaxed)
    }
    #[cfg(feature = "server")]
    pub fn take_page_blocks_changed(&self) -> bool {
        self.page_blocks_changed.swap(false, Ordering::Relaxed)
    }
    #[cfg(feature = "server")]
    pub fn take_notifications_dirty(&self) -> crate::NotificationDirty {
        std::mem::take(&mut *lock(&self.notifications_dirty))
    }
    pub fn take_properties_changed(&self) -> bool {
        self.properties_changed.swap(false, Ordering::Relaxed)
    }
    pub fn take_search_text_changed(&self) -> bool {
        let mut dirty = lock(&self.search_dirty);
        let changed = dirty.any();
        dirty.clear();
        changed
    }
    pub fn take_traces_changed(&self) -> bool {
        self.traces_changed.swap(false, Ordering::Relaxed)
    }
    #[cfg(feature = "server")]
    pub fn check_update(&self, update: &ClientUpdate) -> Result<(), CrdtError> {
        let known = self.state_vector();
        self.check_update_with_state_vector(update, &known)
    }
    #[cfg(feature = "server")]
    pub fn check_update_with_state_vector(
        &self,
        update: &ClientUpdate,
        known: &StateVector,
    ) -> Result<(), CrdtError> {
        self.check_type_places(&update.type_anchors)?;
        let need_reached = !update.delete_set().is_empty();
        let mut reached: BTreeMap<u64, u32> = BTreeMap::new();
        for (client, ranges) in update.insertions(true).iter() {
            let mut clock = known.get(client);
            if ranges.len() <= 1 {
                for range in ranges.iter() {
                    if range.start > clock {
                        return Err(CrdtError::MissingPredecessors);
                    }
                    clock = clock.max(range.end);
                }
            } else {
                let mut sorted = ranges.iter().cloned().collect::<Vec<_>>();
                sorted.sort_unstable_by_key(|range| range.start);
                for range in sorted {
                    if range.start > clock {
                        return Err(CrdtError::MissingPredecessors);
                    }
                    clock = clock.max(range.end);
                }
            }
            if need_reached {
                reached.insert(client.get(), clock);
            }
        }
        if need_reached {
            for (client, ranges) in update.delete_set().iter() {
                let clock = reached
                    .get(&client.get())
                    .copied()
                    .unwrap_or_else(|| known.get(client));
                if ranges.iter().any(|range| range.end > clock) {
                    return Err(CrdtError::MissingPredecessors);
                }
            }
        }
        Ok(())
    }
    #[cfg(feature = "server")]
    fn check_type_places(&self, anchors: &[update_skim::Id]) -> Result<(), CrdtError> {
        if anchors.is_empty() {
            return Ok(());
        }
        let txn = self.doc.transact();
        for &(client, clock) in anchors {
            let beside = yrs::ID::new(yrs::block::ClientID::new(client), clock);
            let Some(place) = yrs::StickyIndex::from_id(beside, yrs::Assoc::After).get_offset(&txn)
            else {
                continue;
            };
            if let yrs::branch::BranchID::Root(name) = place.branch.id()
                && !update_skim::is_text_root(&name)
            {
                return Err(CrdtError::InvalidUpdate(
                    "a shared type is placed in a root of plain values".to_string(),
                ));
            }
        }
        Ok(())
    }
    pub(crate) fn root_count(&self) -> usize {
        self.doc.transact().root_refs().count()
    }
    #[cfg(feature = "server")]
    #[tracing::instrument(name = "crdt.apply_update_delta", skip_all)]
    pub fn apply_update_and_encode_delta(
        &mut self,
        update: ClientUpdate,
    ) -> Result<Option<Vec<u8>>, CrdtError> {
        self.check_update(&update)?;
        self.apply_checked_update_and_encode_delta(update)
    }
    #[cfg(feature = "server")]
    #[tracing::instrument(name = "crdt.apply_checked_update_delta", skip_all)]
    pub fn apply_checked_update_and_encode_delta(
        &mut self,
        update: ClientUpdate,
    ) -> Result<Option<Vec<u8>>, CrdtError> {
        self.take_section_changes();
        self.properties_changed.store(false, Ordering::Relaxed);
        self.references_changed.store(false, Ordering::Relaxed);
        self.mentions_changed.store(false, Ordering::Relaxed);
        self.commenters_changed.store(false, Ordering::Relaxed);
        self.automations_changed.store(false, Ordering::Relaxed);
        self.page_blocks_changed.store(false, Ordering::Relaxed);
        lock(&self.notifications_dirty).clear();
        self.traces_changed.store(false, Ordering::Relaxed);
        let before_shape = self.shape_snapshot_arc()?;
        self.structure_changed.store(false, Ordering::Relaxed);
        self.automation_storage_changed
            .store(false, Ordering::Relaxed);
        lock(&self.structure_dirty).clear();
        let track_dirty = TrackDirtyGuard::begin(&self.track_structure_dirty);
        let roots_before = update.names_root.then(|| self.root_count());
        let ClientUpdate {
            update,
            new_type_depth,
            ..
        } = update;
        let mut txn = std::mem::ManuallyDrop::new(self.doc.transact_mut());
        let applied = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            txn.apply_update(update)
                .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
            #[cfg(test)]
            assert!(
                !crate::tests::PANIC_WHILE_APPLYING.with(std::cell::Cell::get),
                "a panic inside Yrs, for the test"
            );
            txn.commit();
            if new_type_depth > 0
                && deepest_changed_type(txn.changed_parent_types()) + new_type_depth
                    > MAX_TYPE_DEPTH
            {
                return Err(CrdtError::InvalidUpdate(
                    SkimError::TypesTooDeep.to_string(),
                ));
            }
            let added = !txn.delete_set().is_empty() || txn.after_state() != txn.before_state();
            Ok(added.then(|| txn.encode_update_v1()))
        }));
        let Ok(applied) = applied else {
            drop(track_dirty);
            tracing::error!("Yrs panicked applying an update; the update is refused");
            let page = self.page.take();
            std::mem::forget(std::mem::take(self));
            self.page = page;
            return Err(CrdtError::InvalidUpdate(
                "the update cannot be applied".to_string(),
            ));
        };
        drop(std::mem::ManuallyDrop::into_inner(txn));
        drop(track_dirty);
        self.forget_tracked();
        let delta = applied?;
        if self.doc.transact().has_missing_updates() {
            return Err(CrdtError::MissingPredecessors);
        }
        if let Some(before) = roots_before {
            let after = self.root_count();
            if after > before && after > MAX_ROOTS {
                return Err(CrdtError::InvalidUpdate(format!(
                    "a document holds at most {MAX_ROOTS} roots"
                )));
            }
        }
        let structure_changed = self.structure_changed.swap(false, Ordering::Relaxed);
        let storage_changed = self
            .automation_storage_changed
            .swap(false, Ordering::Relaxed);
        if structure_changed || storage_changed {
            let dirty = std::mem::take(&mut *lock(&self.structure_dirty));
            self.validate_after_update(&dirty, before_shape.as_deref())?;
        }
        Ok(delta)
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.apply_update", skip_all, fields(bytes = update_bytes.len()))
    )]
    pub fn apply_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        self.absorb_local_changes();
        let decoded = decode_stored(update_bytes)?;
        let before_shape = self.shape_snapshot_arc()?;
        let needs_backup =
            !update_skim::can_apply_without_backup(&self.doc, &self.fields, update_bytes, &decoded);
        let backup = needs_backup.then(|| self.encode_state());
        let dirty_snapshot = needs_backup.then(|| self.snapshot_dirty());
        let roots_before = needs_backup.then(|| self.root_count());
        let recorded_count = self.update_recorder.as_ref().map(UpdateRecorder::len);
        #[cfg(feature = "server")]
        let edit_recorded_count = self.edit_recorder.as_ref().map(UpdateRecorder::len);
        #[cfg(not(feature = "server"))]
        let edit_recorded_count: Option<usize> = None;
        self.structure_changed.store(false, Ordering::Relaxed);
        self.automation_storage_changed
            .store(false, Ordering::Relaxed);
        lock(&self.structure_dirty).clear();
        let track_dirty = TrackDirtyGuard::begin(&self.track_structure_dirty);
        let result = (|| {
            self.doc
                .transact_mut()
                .apply_update(decoded)
                .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
            drop(track_dirty);
            if let Some(before) = roots_before {
                let after = self.root_count();
                if after > before && after > MAX_ROOTS {
                    return Err(CrdtError::InvalidUpdate(format!(
                        "a document holds at most {MAX_ROOTS} roots"
                    )));
                }
            }
            let structure_changed = self.structure_changed.swap(false, Ordering::Relaxed);
            let storage_changed = self
                .automation_storage_changed
                .swap(false, Ordering::Relaxed);
            if structure_changed || storage_changed {
                let dirty = std::mem::take(&mut *lock(&self.structure_dirty));
                self.validate_after_update(&dirty, before_shape.as_deref())?;
            }
            Ok(())
        })();
        #[cfg(feature = "server")]
        self.take_section_changes();
        if let Err(error) = result {
            if let Some(backup) = backup {
                self.rebuild_keeping(
                    &backup,
                    recorded_count,
                    edit_recorded_count,
                    false,
                    dirty_snapshot,
                );
            }
            return Err(error);
        }
        self.forget_tracked();
        Ok(())
    }
    fn snapshot_dirty(&self) -> DirtySnapshot {
        let mut flags = 0u16;
        #[cfg(feature = "server")]
        if self.references_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::REFERENCES;
        }
        if self.mentions_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::MENTIONS;
        }
        if self.commenters_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::COMMENTERS;
        }
        #[cfg(feature = "server")]
        if self.automations_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::AUTOMATIONS;
        }
        #[cfg(feature = "server")]
        if self.page_blocks_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::PAGE_BLOCKS;
        }
        if self.traces_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::TRACES;
        }
        if self.properties_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::PROPERTIES;
        }
        if self.structure_changed.load(Ordering::Relaxed) {
            flags |= DirtySnapshot::STRUCTURE;
        }
        DirtySnapshot {
            flags,
            #[cfg(feature = "server")]
            notifications_dirty: lock(&self.notifications_dirty).clone(),
            search_dirty: lock(&self.search_dirty).clone(),
            triggers_dirty: lock(&self.triggers_dirty).clone(),
            #[cfg(feature = "server")]
            section_changes: lock(&self.section_changes).clone(),
        }
    }
    fn restore_dirty(&self, snapshot: DirtySnapshot) {
        #[cfg(feature = "server")]
        self.references_changed
            .store(snapshot.has(DirtySnapshot::REFERENCES), Ordering::Relaxed);
        self.mentions_changed
            .store(snapshot.has(DirtySnapshot::MENTIONS), Ordering::Relaxed);
        self.commenters_changed
            .store(snapshot.has(DirtySnapshot::COMMENTERS), Ordering::Relaxed);
        #[cfg(feature = "server")]
        self.automations_changed
            .store(snapshot.has(DirtySnapshot::AUTOMATIONS), Ordering::Relaxed);
        #[cfg(feature = "server")]
        self.page_blocks_changed
            .store(snapshot.has(DirtySnapshot::PAGE_BLOCKS), Ordering::Relaxed);
        self.traces_changed
            .store(snapshot.has(DirtySnapshot::TRACES), Ordering::Relaxed);
        self.properties_changed
            .store(snapshot.has(DirtySnapshot::PROPERTIES), Ordering::Relaxed);
        self.structure_changed
            .store(snapshot.has(DirtySnapshot::STRUCTURE), Ordering::Relaxed);
        #[cfg(feature = "server")]
        {
            *lock(&self.notifications_dirty) = snapshot.notifications_dirty;
            *lock(&self.section_changes) = snapshot.section_changes;
        }
        *lock(&self.search_dirty) = snapshot.search_dirty;
        *lock(&self.triggers_dirty) = snapshot.triggers_dirty;
    }
    fn rebuild_keeping(
        &mut self,
        backup: &[u8],
        recorded_count: Option<usize>,
        edit_recorded_count: Option<usize>,
        leak: bool,
        dirty: Option<DirtySnapshot>,
    ) {
        let client_id = self.doc.client_id().get();
        let recorder = self.update_recorder.take();
        #[cfg(feature = "server")]
        let edit_recorder = self.edit_recorder.take();
        let local_changes = std::mem::take(&mut self.local_changes);
        let entries_view = self.entries_view.take();
        let page = self.page.take();
        let automation_page = self.automation_page.take();
        let automation_actor = self.automation_actor.take();
        let automation_labels = std::mem::take(&mut self.automation_labels);
        let automation_users = std::mem::take(&mut self.automation_users);
        let automation_groups = std::mem::take(&mut self.automation_groups);
        let document_writers = self.document_writers.take();
        let property_view = self.property_view.take();
        let label_view = self.label_view.take();
        let property_schema_context = self.property_schema_context.take();
        if leak {
            std::mem::forget(std::mem::take(self));
        }
        *self = Self::rebuild_with_client_id(backup, client_id);
        self.local_changes = local_changes;
        self.entries_view = entries_view;
        self.page = page;
        self.automation_page = automation_page;
        self.automation_actor = automation_actor;
        self.automation_labels = automation_labels;
        self.automation_users = automation_users;
        self.automation_groups = automation_groups;
        self.document_writers = document_writers;
        self.property_view = property_view;
        self.label_view = label_view;
        self.property_schema_context = property_schema_context;
        if let Some(dirty) = dirty {
            self.restore_dirty(dirty);
        }
        if let Some(recorder) = recorder {
            if let Some(recorded_count) = recorded_count {
                recorder.truncate(recorded_count);
            }
            recorder.subscribe(&self.doc);
            self.update_recorder = Some(recorder);
        }
        #[cfg(feature = "server")]
        if let Some(edit_recorder) = edit_recorder {
            if let Some(edit_recorded_count) = edit_recorded_count {
                edit_recorder.truncate(edit_recorded_count);
            }
            edit_recorder.subscribe_as(&self.doc, UpdateRecorder::EDIT_KEY);
            self.edit_recorder = Some(edit_recorder);
        }
        #[cfg(not(feature = "server"))]
        let _ = edit_recorded_count;
    }
    pub(crate) fn write_backup(&self) -> WriteBackup {
        #[cfg(feature = "server")]
        let edit_recorded_count = self.edit_recorder.as_ref().map(UpdateRecorder::len);
        #[cfg(not(feature = "server"))]
        let edit_recorded_count = None;
        WriteBackup {
            state: self.encode_state(),
            recorded_count: self.update_recorder.as_ref().map(UpdateRecorder::len),
            edit_recorded_count,
            dirty: self.snapshot_dirty(),
        }
    }
    pub(crate) fn discard_failed_write(&mut self, backup: WriteBackup) {
        #[cfg(feature = "server")]
        tracing::error!("an entry's label could not be written; the write is discarded");
        self.rebuild_keeping(
            &backup.state,
            backup.recorded_count,
            backup.edit_recorded_count,
            true,
            Some(backup.dirty),
        );
    }
    pub(crate) fn transact_guarded<R>(
        &mut self,
        guarded: bool,
        write: impl FnOnce(
            &Self,
            &mut yrs::TransactionMut<'_>,
        ) -> Result<R, rich_text_bridge::WriteError>,
    ) -> Result<R, CrdtError> {
        let unwritten =
            || CrdtError::InvalidSnapshot("an entry's label could not be written".into());
        if !guarded {
            let mut txn = self.doc.transact_mut();
            return write(self, &mut txn).map_err(|_| unwritten());
        }
        self.absorb_local_changes();
        let backup = self.write_backup();
        let mut txn = std::mem::ManuallyDrop::new(self.doc.transact_mut());
        let written =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| write(self, &mut txn)));
        if let Ok(Ok(written)) = written {
            drop(std::mem::ManuallyDrop::into_inner(txn));
            return Ok(written);
        }
        std::mem::forget(std::mem::ManuallyDrop::into_inner(txn));
        self.discard_failed_write(backup);
        Err(unwritten())
    }
    #[cfg(feature = "server")]
    pub fn merge_stored_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        self.absorb_local_changes();
        let merged = self.apply_update_unchecked(update_bytes);
        self.forget_tracked();
        merged
    }
    pub fn merge_trusted_update(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.absorb_local_changes();
        let merged = self.merge_unchecked(update_bytes);
        self.forget_tracked();
        merged
    }
    pub fn merge_local_update(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.merge_unchecked(update_bytes)
    }
    fn merge_unchecked(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.structure_changed.store(false, Ordering::Relaxed);
        let merged = self.apply_update_unchecked(update_bytes);
        #[cfg(feature = "server")]
        self.take_section_changes();
        let changed = self.structure_changed.swap(false, Ordering::Relaxed);
        merged.map(|()| changed)
    }
    #[expect(
        clippy::needless_pass_by_ref_mut,
        reason = "exclusive access is the contract"
    )]
    pub(crate) fn apply_update_unchecked(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        let update = decode_stored(update_bytes)?;
        self.doc
            .transact_mut()
            .apply_update(update)
            .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
    }
}
struct DirtySnapshot {
    flags: u16,
    #[cfg(feature = "server")]
    notifications_dirty: crate::NotificationDirty,
    search_dirty: crate::search_text::SearchTextDirty,
    triggers_dirty: crate::triggers::TriggerDirty,
    #[cfg(feature = "server")]
    section_changes: BTreeSet<String>,
}

impl DirtySnapshot {
    #[cfg(feature = "server")]
    const REFERENCES: u16 = 1 << 0;
    const MENTIONS: u16 = 1 << 1;
    const COMMENTERS: u16 = 1 << 2;
    #[cfg(feature = "server")]
    const AUTOMATIONS: u16 = 1 << 3;
    #[cfg(feature = "server")]
    const PAGE_BLOCKS: u16 = 1 << 4;
    const TRACES: u16 = 1 << 5;
    const PROPERTIES: u16 = 1 << 6;
    const STRUCTURE: u16 = 1 << 7;

    const fn has(&self, mask: u16) -> bool {
        self.flags & mask != 0
    }
}

pub(crate) struct WriteBackup {
    state: Vec<u8>,
    recorded_count: Option<usize>,
    edit_recorded_count: Option<usize>,
    dirty: DirtySnapshot,
}

pub fn update_id(update: &[u8]) -> Result<String, CrdtError> {
    let ranges =
        update_skim::ranges(update).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
    Ok(update_skim::id_of(&ranges).unwrap_or_else(|| update_hash_id(update)))
}
#[cfg(feature = "server")]
pub struct ClientUpdate {
    update: Update,
    new_type_depth: u32,
    clients: Vec<(u64, u32)>,
    names_root: bool,
    pub(crate) type_anchors: Vec<update_skim::Id>,
}

#[cfg(feature = "server")]
impl ClientUpdate {
    pub fn clients(&self) -> &[(u64, u32)] {
        &self.clients
    }
}

#[cfg(feature = "server")]
impl std::ops::Deref for ClientUpdate {
    type Target = Update;

    fn deref(&self) -> &Update {
        &self.update
    }
}
#[cfg(feature = "server")]
pub fn decode_update(update: &[u8]) -> Result<ClientUpdate, CrdtError> {
    let invalid = |reason: &dyn std::fmt::Display| CrdtError::InvalidUpdate(reason.to_string());
    let skim = update_skim::skim(update).map_err(|error| invalid(&error))?;
    let decoded = std::panic::catch_unwind(|| Update::decode_v1(update))
        .map_err(|_| invalid(&"the update cannot be read"))?
        .map_err(|error| invalid(&error))?;
    let ranges: update_skim::Ranges = decoded
        .insertions(true)
        .iter()
        .filter_map(|(client, ranges)| {
            let from = ranges.iter().map(|range| range.start).min()?;
            let to = ranges.iter().map(|range| range.end).max()?;
            Some((client.get(), (from, to)))
        })
        .collect();
    if ranges != skim.ranges {
        tracing::error!("an update reads differently before and after decoding; refused");
        return Err(invalid(&"the update cannot be read"));
    }
    Ok(ClientUpdate {
        update: decoded,
        new_type_depth: skim.new_type_depth,
        clients: skim
            .ranges
            .iter()
            .map(|(client, (_, end))| (*client, *end))
            .collect(),
        names_root: skim.names_root,
        type_anchors: skim.type_anchors,
    })
}
#[cfg(feature = "server")]
const MAX_STATE_VECTOR_BYTES: usize = 64 * 1024;
#[cfg(feature = "server")]
pub fn decode_state_vector(bytes: &[u8]) -> Option<StateVector> {
    if bytes.is_empty() || bytes.len() > MAX_STATE_VECTOR_BYTES {
        return None;
    }
    std::panic::catch_unwind(|| StateVector::decode_v1(bytes))
        .ok()?
        .ok()
}
pub(crate) fn decode_stored(update: &[u8]) -> Result<Update, CrdtError> {
    Update::decode_v1(update).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
}
#[cfg(feature = "server")]
fn deepest_changed_type(changed: &[yrs::branch::BranchPtr]) -> u32 {
    let mut deepest = 0u32;
    let mut below_root = 0u32;
    for branch in changed {
        match branch.id() {
            yrs::branch::BranchID::Root(_) => {
                deepest = deepest.max(below_root);
                below_root = 0;
            }
            yrs::branch::BranchID::Nested(_) => below_root += 1,
        }
    }
    deepest.max(below_root)
}
#[must_use]
pub fn update_hash_id(update: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;
    let digest = Sha256::digest(update);
    let mut id = String::with_capacity(18);
    id.push_str("h:");
    for byte in digest.iter().take(8) {
        let _ = write!(id, "{byte:02x}");
    }
    id
}
